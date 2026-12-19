import type { BeforeToolCallResult } from '@wecle/ari-kernel';
import type { PermissionAction, PermissionEvaluation } from '@wecle/ari-runtime';
import type {
  AcpPermissionOption,
  AcpPermissionOptionKind,
  AcpRequestPermissionParams,
  AcpRequestPermissionResult,
  AcpToolCallContent,
  AcpToolCallLocation,
  AcpToolKind,
} from './types';

export interface AcpApprovalCallInput<TCtx> {
  toolCallId: string;
  toolName: string;
  input: unknown;
  ctx: TCtx;
}

export interface CreateAcpApprovalQueueOptions<TCtx> {
  sessionId: string;
  signal: AbortSignal;
  evaluatePolicy: (toolName: string, input: unknown, ctx: TCtx) => PermissionEvaluation;
  buildToolMeta: (
    toolName: string,
    input: unknown,
    ctx: TCtx,
  ) => Promise<{
    title: string;
    kind: AcpToolKind;
    rawInput: Record<string, unknown>;
    locations: AcpToolCallLocation[];
    content: AcpToolCallContent[];
  }>;
  requestPermission: (
    params: AcpRequestPermissionParams,
    signal: AbortSignal,
  ) => Promise<AcpRequestPermissionResult>;
  addSessionRule: (action: PermissionAction, rule: string) => Promise<void> | void;
  abortReason?: string;
  rejectReason?: string;
}

interface QueuedPermissionItem<TCtx> {
  call: AcpApprovalCallInput<TCtx>;
  resolve: (result: BeforeToolCallResult) => void;
}

export interface AcpApprovalQueue<TCtx> {
  evaluateToolPermission: (
    call: AcpApprovalCallInput<TCtx>,
    options?: { headless?: boolean },
  ) => Promise<BeforeToolCallResult>;
}

function resolveSelectedOptionKind(
  options: readonly AcpPermissionOption[],
  optionId: string,
): AcpPermissionOptionKind {
  const matched = options.find((opt) => opt.optionId === optionId);
  if (matched) return matched.kind;
  const normalized = optionId.trim().toLowerCase().replace(/-/g, '_');
  if (
    normalized === 'allow_once' ||
    normalized === 'allow_always' ||
    normalized === 'reject_once' ||
    normalized === 'reject_always'
  ) {
    return normalized;
  }
  return 'reject_once';
}

/**
 * Turn-scoped FIFO permission bridge for ACP `session/request_permission`:
 * - Serializes concurrent `ask` tool calls so parallel tools prompt the client one at a time.
 * - Re-evaluates permission rules at the front of the FIFO queue after `allow_always` /
 *   `reject_always` or mid-turn `session/set_mode` updates, automatically approving or denying
 *   queued sibling calls without redundant prompts.
 * - Drains immediately when `signal` aborts (`session/cancel`).
 */
export function createAcpApprovalQueue<TCtx>(
  options: CreateAcpApprovalQueueOptions<TCtx>,
): AcpApprovalQueue<TCtx> {
  const abortReason = options.abortReason ?? 'Turn cancelled.';
  const rejectReason = options.rejectReason ?? 'User rejected tool call.';

  const waiters: QueuedPermissionItem<TCtx>[] = [];
  let active = false;
  let abortListenerAttached = false;

  const syncAbortListener = () => {
    const shouldAttach = (active || waiters.length > 0) && !options.signal.aborted;
    if (shouldAttach && !abortListenerAttached) {
      options.signal.addEventListener('abort', onAbort, { once: true });
      abortListenerAttached = true;
    } else if (!shouldAttach && abortListenerAttached) {
      options.signal.removeEventListener('abort', onAbort);
      abortListenerAttached = false;
    }
  };

  const onAbort = () => {
    abortListenerAttached = false;
    const drained = waiters.splice(0, waiters.length);
    active = false;
    for (const item of drained) {
      item.resolve({ type: 'deny', reason: abortReason });
    }
  };

  const processItem = async (item: QueuedPermissionItem<TCtx>): Promise<void> => {
    if (options.signal.aborted) {
      item.resolve({ type: 'deny', reason: abortReason });
      return;
    }

    // Re-evaluate at the front of the queue so prior `allow_always` / `session/set_mode` apply.
    const evalRes = options.evaluatePolicy(item.call.toolName, item.call.input, item.call.ctx);
    if (evalRes.decision === 'allow') {
      item.resolve({ type: 'allow' });
      return;
    }
    if (evalRes.decision === 'deny') {
      item.resolve({ type: 'deny', reason: evalRes.reason });
      return;
    }

    const suggestedRule = evalRes.suggestedRule ?? item.call.toolName;
    let meta: Awaited<ReturnType<typeof options.buildToolMeta>>;
    try {
      meta = await options.buildToolMeta(item.call.toolName, item.call.input, item.call.ctx);
    } catch {
      meta = {
        title: item.call.toolName,
        kind: 'other',
        rawInput: {},
        locations: [],
        content: [],
      };
    }

    if (options.signal.aborted) {
      item.resolve({ type: 'deny', reason: abortReason });
      return;
    }

    const permissionOptions: AcpPermissionOption[] = [
      {
        optionId: 'allow_once',
        name: 'Allow once',
        kind: 'allow_once',
      },
      {
        optionId: 'allow_always',
        name: `Always allow (${suggestedRule})`,
        kind: 'allow_always',
      },
      {
        optionId: 'reject_once',
        name: 'Reject',
        kind: 'reject_once',
      },
    ];

    let response: AcpRequestPermissionResult;
    try {
      response = await options.requestPermission(
        {
          sessionId: options.sessionId,
          toolCall: {
            toolCallId: item.call.toolCallId,
            title: meta.title,
            name: item.call.toolName,
            kind: meta.kind,
            status: 'pending',
            rawInput: meta.rawInput,
            ...(meta.locations.length > 0 ? { locations: meta.locations } : {}),
            ...(meta.content.length > 0 ? { content: meta.content } : {}),
          },
          options: permissionOptions,
        },
        options.signal,
      );
    } catch {
      item.resolve({
        type: 'deny',
        reason: options.signal.aborted ? abortReason : rejectReason,
      });
      return;
    }

    if (options.signal.aborted) {
      item.resolve({ type: 'deny', reason: abortReason });
      return;
    }

    const outcome = response?.outcome;
    if (!outcome || outcome.outcome === 'cancelled') {
      item.resolve({ type: 'deny', reason: 'Permission request cancelled.' });
      return;
    }

    const kind = resolveSelectedOptionKind(permissionOptions, outcome.optionId);
    if (kind === 'allow_once') {
      item.resolve({ type: 'allow' });
      return;
    }

    if (kind === 'allow_always') {
      await Promise.resolve(options.addSessionRule('allow', suggestedRule)).catch(() => {});
      item.resolve({ type: 'allow' });
      return;
    }

    if (kind === 'reject_always') {
      await Promise.resolve(options.addSessionRule('deny', suggestedRule)).catch(() => {});
      item.resolve({ type: 'deny', reason: rejectReason });
      return;
    }

    item.resolve({ type: 'deny', reason: rejectReason });
  };

  const pump = async (first: QueuedPermissionItem<TCtx>): Promise<void> => {
    let current: QueuedPermissionItem<TCtx> | undefined = first;
    while (current && !options.signal.aborted) {
      await processItem(current);
      if (options.signal.aborted) return;
      current = waiters.shift();
    }
    if (!options.signal.aborted) {
      active = false;
      syncAbortListener();
    }
  };

  return {
    async evaluateToolPermission(call, evalOpts) {
      const initial = options.evaluatePolicy(call.toolName, call.input, call.ctx);
      if (initial.decision === 'allow') return { type: 'allow' };
      if (initial.decision === 'deny') return { type: 'deny', reason: initial.reason };
      if (evalOpts?.headless) return { type: 'deny', reason: initial.reason };
      if (options.signal.aborted) return { type: 'deny', reason: abortReason };

      return new Promise<BeforeToolCallResult>((resolve) => {
        const queued: QueuedPermissionItem<TCtx> = { call, resolve };
        if (!active) {
          active = true;
          syncAbortListener();
          void pump(queued);
          return;
        }
        waiters.push(queued);
        syncAbortListener();
      });
    },
  };
}
