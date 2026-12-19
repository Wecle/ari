import { randomUUID } from 'node:crypto';
import type { BeforeToolCallResult } from '@wecle/ari-kernel';
import type { PermissionEvaluation } from '@wecle/ari-runtime';
import type { FileDiffDetails } from '@wecle/ari-tools-local';

export type WebApprovalDecision = 'once' | 'session_rule' | 'save_local' | 'deny';

export interface PendingWebApproval {
  approvalId: string;
  runId: string;
  sessionId: string;
  toolName: string;
  inputPreview: string;
  reason: string;
  suggestedRule: string;
  diff: FileDiffDetails | null;
  queuedCount: number;
  createdAtMs: number;
}

export interface ResolveWebApprovalResult {
  found: boolean;
  decision?: WebApprovalDecision;
  rule?: string;
}

export interface CreateWebApprovalQueueOptions<TCtx> {
  runId: string;
  sessionId: string;
  signal: AbortSignal;
  evaluatePolicy: (toolName: string, input: unknown, ctx: TCtx) => PermissionEvaluation;
  loadDiff: (toolName: string, input: unknown, ctx: TCtx) => Promise<FileDiffDetails | null>;
  onSessionRule: (rule: string) => Promise<void> | void;
  onSaveLocalRule: (rule: string) => Promise<void> | void;
  abortReason?: string;
  rejectReason?: string;
}

interface QueuedWebApproval<TCtx> {
  toolName: string;
  input: unknown;
  ctx: TCtx;
  resolve: (result: BeforeToolCallResult) => void;
}

export interface WebApprovalQueue<TCtx> {
  evaluateToolPermission: (
    toolName: string,
    input: unknown,
    ctx: TCtx,
    options?: { headless?: boolean },
  ) => Promise<BeforeToolCallResult>;
  getPendingApprovals: () => PendingWebApproval[];
  resolveApproval: (
    approvalId: string,
    decision: WebApprovalDecision,
  ) => Promise<ResolveWebApprovalResult>;
}

const DEFAULT_WEB_ABORT_REASON = 'Turn aborted.';
const DEFAULT_WEB_REJECT_REASON = 'User rejected tool call.';

function formatInputPreview(input: unknown): string {
  try {
    const raw = JSON.stringify(input ?? {});
    return raw.length > 220 ? `${raw.slice(0, 220)}…` : raw;
  } catch {
    return String(input ?? '');
  }
}

/**
 * Turn-scoped async FIFO tool-approval queue for HTTP/SSE Web turns:
 * 1. Serializes concurrent `ask` tool calls so only one head-of-queue prompt is active at a time
 *    while reporting live `queuedCount` for waiting sibling calls.
 * 2. Re-evaluates `evaluatePolicy` when each queued call reaches the head of the queue (after prior
 *    `session_rule` / `save_local` rule persistence finishes), auto-approving matching sibling calls.
 * 3. Waits in `resolveApproval` until rule persistence completes and the queue advances either to the
 *    next interactive prompt or idle state, eliminating polling races after `POST .../approvals/:id`.
 * 4. Drains active and queued items cleanly to `'deny'` on `AbortSignal` abort.
 */
export function createWebApprovalQueue<TCtx>(
  options: CreateWebApprovalQueueOptions<TCtx>,
): WebApprovalQueue<TCtx> {
  const abortReason = options.abortReason ?? DEFAULT_WEB_ABORT_REASON;
  const rejectReason = options.rejectReason ?? DEFAULT_WEB_REJECT_REASON;

  const waiters: QueuedWebApproval<TCtx>[] = [];
  let active = false;
  let currentPending: PendingWebApproval | null = null;
  let activeDecisionHandler:
    | ((decision: WebApprovalDecision) => Promise<ResolveWebApprovalResult>)
    | null = null;
  let cancelActiveWait: (() => void) | null = null;
  let transitionWaiters: (() => void)[] = [];
  let abortListenerAttached = false;
  let epoch = 0;

  function notifyTransitionSettled(): void {
    const callbacks = transitionWaiters;
    transitionWaiters = [];
    for (const cb of callbacks) cb();
  }

  function syncAbortListener(): void {
    const shouldAttach = (active || waiters.length > 0) && !options.signal.aborted;
    if (shouldAttach && !abortListenerAttached) {
      options.signal.addEventListener('abort', handleAbort, { once: true });
      abortListenerAttached = true;
    } else if (!shouldAttach && abortListenerAttached) {
      options.signal.removeEventListener('abort', handleAbort);
      abortListenerAttached = false;
    }
  }

  function handleAbort(): void {
    abortListenerAttached = false;
    epoch += 1;
    const drained = waiters.splice(0, waiters.length);
    const cancelCurrent = cancelActiveWait;
    cancelActiveWait = null;
    activeDecisionHandler = null;
    currentPending = null;
    active = false;

    if (cancelCurrent) cancelCurrent();
    for (const item of drained) {
      item.resolve({ type: 'deny', reason: abortReason });
    }
    notifyTransitionSettled();
  }

  function raceWithAbort<T>(
    work: () => Promise<T>,
  ): Promise<{ aborted: true } | { aborted: false; value: T }> {
    if (options.signal.aborted) {
      return Promise.resolve({ aborted: true });
    }
    return new Promise((resolve) => {
      let settled = false;
      cancelActiveWait = () => {
        if (settled) return;
        settled = true;
        cancelActiveWait = null;
        resolve({ aborted: true });
      };
      work().then(
        (value) => {
          if (settled) return;
          settled = true;
          cancelActiveWait = null;
          resolve({ aborted: false, value });
        },
        () => {
          if (settled) return;
          settled = true;
          cancelActiveWait = null;
          resolve({ aborted: true });
        },
      );
    });
  }

  async function processFrontItem(item: QueuedWebApproval<TCtx>, myEpoch: number): Promise<void> {
    if (options.signal.aborted || myEpoch !== epoch) {
      item.resolve({ type: 'deny', reason: abortReason });
      return;
    }

    // Re-evaluate policy once reaching queue head so newly added session/local rules take effect.
    const evalRes = options.evaluatePolicy(item.toolName, item.input, item.ctx);
    if (evalRes.decision === 'allow') {
      item.resolve({ type: 'allow' });
      return;
    }
    if (evalRes.decision === 'deny') {
      item.resolve({ type: 'deny', reason: evalRes.reason });
      return;
    }

    const diffOutcome = await raceWithAbort(() =>
      options.loadDiff(item.toolName, item.input, item.ctx).catch(() => null),
    );
    if (diffOutcome.aborted || options.signal.aborted || myEpoch !== epoch) {
      item.resolve({ type: 'deny', reason: abortReason });
      return;
    }

    const suggestedRule = evalRes.suggestedRule ?? item.toolName;
    const approvalId = randomUUID();
    const pending: PendingWebApproval = {
      approvalId,
      runId: options.runId,
      sessionId: options.sessionId,
      toolName: item.toolName,
      inputPreview: formatInputPreview(item.input),
      reason: evalRes.reason,
      suggestedRule,
      diff: diffOutcome.value,
      queuedCount: waiters.length,
      createdAtMs: Date.now(),
    };

    const decisionOutcome = await new Promise<
      | { aborted: true }
      | {
          aborted: false;
          decision: WebApprovalDecision;
          savedRule?: string;
        }
    >((resolvePrompt) => {
      if (options.signal.aborted || myEpoch !== epoch) {
        resolvePrompt({ aborted: true });
        return;
      }

      let settled = false;
      cancelActiveWait = () => {
        if (settled) return;
        settled = true;
        cancelActiveWait = null;
        activeDecisionHandler = null;
        currentPending = null;
        resolvePrompt({ aborted: true });
      };

      activeDecisionHandler = async (decision: WebApprovalDecision) => {
        if (settled) return { found: false };
        settled = true;
        cancelActiveWait = null;
        activeDecisionHandler = null;
        currentPending = null;

        let savedRule: string | undefined;
        try {
          if (decision === 'session_rule') {
            savedRule = suggestedRule;
            await Promise.resolve(options.onSessionRule(suggestedRule));
          } else if (decision === 'save_local') {
            savedRule = suggestedRule;
            await Promise.resolve(options.onSaveLocalRule(suggestedRule));
          }
        } catch (err) {
          const waitFail = new Promise<void>((resolveTransition) => {
            transitionWaiters.push(resolveTransition);
          });
          resolvePrompt({ aborted: false, decision: 'deny' });
          await waitFail;
          throw err;
        }

        const waitNextPromptOrIdle = new Promise<void>((resolveTransition) => {
          transitionWaiters.push(resolveTransition);
        });

        resolvePrompt({
          aborted: false,
          decision,
          ...(savedRule ? { savedRule } : {}),
        });

        await waitNextPromptOrIdle;
        return {
          found: true,
          decision,
          ...(savedRule ? { rule: savedRule } : {}),
        };
      };

      currentPending = pending;
      notifyTransitionSettled();
    });

    if (decisionOutcome.aborted || options.signal.aborted || myEpoch !== epoch) {
      item.resolve({ type: 'deny', reason: abortReason });
      return;
    }

    if (decisionOutcome.decision === 'deny') {
      item.resolve({ type: 'deny', reason: rejectReason });
      return;
    }

    item.resolve({ type: 'allow' });
  }

  async function pumpQueue(initialItem: QueuedWebApproval<TCtx>): Promise<void> {
    const myEpoch = epoch;
    let nextItem: QueuedWebApproval<TCtx> | undefined = initialItem;

    while (nextItem && !options.signal.aborted && myEpoch === epoch) {
      await processFrontItem(nextItem, myEpoch);
      if (options.signal.aborted || myEpoch !== epoch) {
        notifyTransitionSettled();
        return;
      }
      nextItem = waiters.shift();
      if (!nextItem) {
        active = false;
        currentPending = null;
        activeDecisionHandler = null;
        syncAbortListener();
        notifyTransitionSettled();
        return;
      }
    }
    notifyTransitionSettled();
  }

  function enqueue(toolName: string, input: unknown, ctx: TCtx): Promise<BeforeToolCallResult> {
    if (options.signal.aborted) {
      return Promise.resolve({ type: 'deny', reason: abortReason });
    }
    return new Promise<BeforeToolCallResult>((resolve) => {
      const item: QueuedWebApproval<TCtx> = { toolName, input, ctx, resolve };
      if (!active) {
        active = true;
        syncAbortListener();
        void pumpQueue(item);
        return;
      }
      waiters.push(item);
      if (currentPending) {
        currentPending = {
          ...currentPending,
          queuedCount: waiters.length,
        };
      }
      syncAbortListener();
    });
  }

  return {
    async evaluateToolPermission(toolName, input, ctx, evalOpts) {
      const initial = options.evaluatePolicy(toolName, input, ctx);
      if (initial.decision === 'allow') return { type: 'allow' };
      if (initial.decision === 'deny') return { type: 'deny', reason: initial.reason };
      if (evalOpts?.headless) return { type: 'deny', reason: initial.reason };
      if (options.signal.aborted) return { type: 'deny', reason: abortReason };
      return enqueue(toolName, input, ctx);
    },

    getPendingApprovals() {
      if (!currentPending) return [];
      return [{ ...currentPending, queuedCount: waiters.length }];
    },

    async resolveApproval(approvalId, decision) {
      if (!currentPending || currentPending.approvalId !== approvalId || !activeDecisionHandler) {
        return { found: false };
      }
      return activeDecisionHandler(decision);
    },
  };
}
