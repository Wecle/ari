import type { BeforeToolCallResult } from '@wecle/ari-kernel';
import type { PermissionEvaluation } from '@wecle/ari-runtime';
import type { FileDiffDetails } from '@wecle/ari-tools-local';
import type { ApprovalDecision, PendingApproval } from './state';

export const DEFAULT_ABORT_DENY_REASON = 'Turn aborted.';
export const DEFAULT_USER_REJECT_REASON = 'User rejected tool call.';

/** Formats the approval drawer header title, including `(1 of N queued)` when items wait behind. */
export function formatApprovalDrawerTitle(queuedCount = 0): string {
  const waiting = Math.max(0, Math.floor(queuedCount));
  if (waiting > 0) {
    return ` ⚠ Tool Approval Required (1 of ${waiting + 1} queued) `;
  }
  return ' ⚠ Tool Approval Required ';
}

/** Formats the bottom status message while awaiting interactive tool approval. */
export function formatApprovalStatusMessage(toolName: string, queuedCount = 0): string {
  const waiting = Math.max(0, Math.floor(queuedCount));
  if (waiting > 0) {
    return `awaiting approval: ${toolName} (1 of ${waiting + 1} queued)`;
  }
  return `awaiting approval: ${toolName}`;
}

export interface ApprovalQueueStatusMeta {
  /** Number of additional approval requests waiting behind the active item (`0` when none). */
  queuedCount: number;
  /** Tool name currently occupying the active front-of-queue slot, if any. */
  activeToolName: string | null;
  /** True only when a brand-new interactive `PendingApproval` prompt has just opened. */
  isNewPrompt: boolean;
}

export interface ApprovalQueueOutcome {
  /** User decision, or `'auto_allow'` / `'auto_deny'` if resolved via front-of-queue re-eval. */
  decision: ApprovalDecision | 'auto_allow' | 'auto_deny';
  /** Whether an interactive approval drawer was actually presented for this tool call. */
  prompted: boolean;
  /** Kernel hook result returned to `beforeToolCall`. */
  result: BeforeToolCallResult;
}

export interface CreateApprovalQueueOptions<TCtx = unknown> {
  /** Turn-scoped abort signal; aborting immediately drains & denies active + queued requests. */
  signal: AbortSignal;
  /**
   * Synchronous policy evaluator. Invoked initially before queueing AND re-invoked when a queued
   * item reaches the front of the FIFO queue so `[a]` (`session_rule`), `[s]` (`save_local`), or
   * `autoApprove` toggles take effect immediately on sibling parallel tool calls.
   */
  evaluatePolicy: (toolName: string, input: unknown, ctx: TCtx) => PermissionEvaluation;
  /** Optional diff preview loader executed only after an item reaches the front and still requires `ask`. */
  loadDiff?: (toolName: string, input: unknown, ctx: TCtx) => Promise<FileDiffDetails | null>;
  /**
   * Synchronizes TUI `state.pendingApproval` and `state.pendingApprovalQueueCount`.
   * Fired whenever the active prompt opens/closes OR when parallel requests join the waiting queue.
   */
  onPendingChange: (pending: PendingApproval | null, meta: ApprovalQueueStatusMeta) => void;
  /** Invoked inside the FIFO lock before advancing when user chooses `[a]` (`session_rule`). */
  onSessionRule?: (rule: string) => Promise<void> | void;
  /** Invoked inside the FIFO lock before advancing when user chooses `[s]` (`save_local`). */
  onSaveLocalRule?: (rule: string) => Promise<void> | void;
  abortReason?: string;
  rejectReason?: string;
}

interface QueuedRequest<TCtx> {
  toolName: string;
  input: unknown;
  ctx: TCtx;
  resolve: (outcome: ApprovalQueueOutcome) => void;
}

export interface ApprovalQueue<TCtx = unknown> {
  /** Enqueues an interactive approval request in FIFO order and returns detailed outcome metadata. */
  enqueueApproval: (toolName: string, input: unknown, ctx: TCtx) => Promise<ApprovalQueueOutcome>;
  /** Full `beforeToolCall` permission evaluator supporting fast-path allow/deny, headless, & FIFO queue. */
  evaluateToolPermission: (
    toolName: string,
    input: unknown,
    ctx: TCtx,
    options?: { headless?: boolean },
  ) => Promise<BeforeToolCallResult>;
  /** Number of items currently waiting behind the active front-of-queue request. */
  getQueuedCount: () => number;
  /** Whether a request currently holds the front-of-queue slot. */
  isActive: () => boolean;
}

/**
 * Creates a turn-scoped async FIFO tool-approval queue that:
 * 1. Serializes parallel `ask` tool calls so concurrent calls never overwrite `state.pendingApproval`.
 * 2. Re-evaluates permission policy with the latest settings & `autoApprove` when each queued call
 *    acquires the front of the queue (after prior `[a]`/`[s]` rule persistence completes).
 * 3. Immediately drains and denies both the active prompt and all waiting queued calls on `AbortSignal`
 *    abort with zero leaked event listeners or orphaned Promises.
 */
export function createApprovalQueue<TCtx = unknown>(
  options: CreateApprovalQueueOptions<TCtx>,
): ApprovalQueue<TCtx> {
  const abortReason = options.abortReason ?? DEFAULT_ABORT_DENY_REASON;
  const rejectReason = options.rejectReason ?? DEFAULT_USER_REJECT_REASON;

  const waiters: QueuedRequest<TCtx>[] = [];
  let active = false;
  let activeToolName: string | null = null;
  let currentPending: PendingApproval | null = null;
  let cancelActiveStep: (() => void) | null = null;
  let abortListenerAttached = false;
  let epoch = 0;

  const makeAbortOutcome = (): ApprovalQueueOutcome => ({
    decision: 'deny',
    prompted: false,
    result: { type: 'deny', reason: abortReason },
  });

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
    const cancelCurrent = cancelActiveStep;
    cancelActiveStep = null;
    currentPending = null;
    active = false;
    activeToolName = null;

    options.onPendingChange(null, { queuedCount: 0, activeToolName: null, isNewPrompt: false });

    if (cancelCurrent) {
      cancelCurrent();
    }
    for (const item of drained) {
      item.resolve(makeAbortOutcome());
    }
  }

  function raceWithActiveAbort<T>(
    work: () => Promise<T>,
  ): Promise<{ aborted: true } | { aborted: false; value: T }> {
    if (options.signal.aborted) {
      return Promise.resolve({ aborted: true });
    }
    return new Promise((resolve) => {
      let settled = false;
      cancelActiveStep = () => {
        if (settled) return;
        settled = true;
        cancelActiveStep = null;
        resolve({ aborted: true });
      };
      work().then(
        (value) => {
          if (settled) return;
          settled = true;
          if (cancelActiveStep) cancelActiveStep = null;
          resolve({ aborted: false, value });
        },
        () => {
          if (settled) return;
          settled = true;
          if (cancelActiveStep) cancelActiveStep = null;
          resolve({ aborted: true });
        },
      );
    });
  }

  async function processFrontItem(item: QueuedRequest<TCtx>, myEpoch: number): Promise<void> {
    if (options.signal.aborted || myEpoch !== epoch) {
      item.resolve(makeAbortOutcome());
      return;
    }

    // Re-evaluate permission policy at the front of the queue with latest rules & autoApprove.
    const evalRes = options.evaluatePolicy(item.toolName, item.input, item.ctx);
    if (evalRes.decision === 'allow') {
      item.resolve({
        decision: 'auto_allow',
        prompted: false,
        result: { type: 'allow' },
      });
      return;
    }
    if (evalRes.decision === 'deny') {
      item.resolve({
        decision: 'auto_deny',
        prompted: false,
        result: { type: 'deny', reason: evalRes.reason },
      });
      return;
    }

    let diff: FileDiffDetails | null = null;
    const loadDiff = options.loadDiff;
    if (loadDiff) {
      const diffOutcome = await raceWithActiveAbort(() =>
        loadDiff(item.toolName, item.input, item.ctx).catch(() => null),
      );
      if (diffOutcome.aborted || options.signal.aborted || myEpoch !== epoch) {
        item.resolve(makeAbortOutcome());
        return;
      }
      diff = diffOutcome.value;
    }

    const decisionOutcome = await new Promise<
      { aborted: true } | { aborted: false; decision: ApprovalDecision }
    >((resolvePrompt) => {
      if (options.signal.aborted || myEpoch !== epoch) {
        resolvePrompt({ aborted: true });
        return;
      }
      let settled = false;
      cancelActiveStep = () => {
        if (settled) return;
        settled = true;
        cancelActiveStep = null;
        resolvePrompt({ aborted: true });
      };
      const handleDecision = (picked: ApprovalDecision) => {
        if (settled) return;
        settled = true;
        cancelActiveStep = null;
        currentPending = null;
        options.onPendingChange(null, {
          queuedCount: waiters.length,
          activeToolName,
          isNewPrompt: false,
        });
        resolvePrompt({ aborted: false, decision: picked });
      };

      const pending: PendingApproval = {
        toolName: item.toolName,
        inputPreview: JSON.stringify(item.input ?? {}).slice(0, 180),
        ...(evalRes.suggestedRule ? { suggestedRule: evalRes.suggestedRule } : {}),
        reason: evalRes.reason,
        ...(diff ? { diff } : {}),
        resolve: handleDecision,
      };
      currentPending = pending;
      options.onPendingChange(pending, {
        queuedCount: waiters.length,
        activeToolName: item.toolName,
        isNewPrompt: true,
      });
    });

    if (decisionOutcome.aborted || options.signal.aborted || myEpoch !== epoch) {
      item.resolve({
        decision: 'deny',
        prompted: true,
        result: { type: 'deny', reason: abortReason },
      });
      return;
    }

    const picked = decisionOutcome.decision;
    if (picked === 'once') {
      item.resolve({
        decision: 'once',
        prompted: true,
        result: { type: 'allow' },
      });
      return;
    }

    if (picked === 'session_rule') {
      const ruleToAdd = evalRes.suggestedRule ?? item.toolName;
      if (options.onSessionRule) {
        const persistRes = await raceWithActiveAbort(async () => {
          await Promise.resolve(options.onSessionRule?.(ruleToAdd)).catch(() => {});
        });
        if (persistRes.aborted || options.signal.aborted || myEpoch !== epoch) {
          item.resolve({
            decision: 'deny',
            prompted: true,
            result: { type: 'deny', reason: abortReason },
          });
          return;
        }
      }
      item.resolve({
        decision: 'session_rule',
        prompted: true,
        result: { type: 'allow' },
      });
      return;
    }

    if (picked === 'save_local') {
      const ruleToSave = evalRes.suggestedRule ?? item.toolName;
      if (options.onSaveLocalRule) {
        const persistRes = await raceWithActiveAbort(async () => {
          await Promise.resolve(options.onSaveLocalRule?.(ruleToSave)).catch(() => {});
        });
        if (persistRes.aborted || options.signal.aborted || myEpoch !== epoch) {
          item.resolve({
            decision: 'deny',
            prompted: true,
            result: { type: 'deny', reason: abortReason },
          });
          return;
        }
      }
      item.resolve({
        decision: 'save_local',
        prompted: true,
        result: { type: 'allow' },
      });
      return;
    }

    item.resolve({
      decision: 'deny',
      prompted: true,
      result: { type: 'deny', reason: rejectReason },
    });
  }

  async function pumpQueue(initialItem: QueuedRequest<TCtx>): Promise<void> {
    const myEpoch = epoch;
    let nextItem: QueuedRequest<TCtx> | undefined = initialItem;

    while (nextItem && !options.signal.aborted && myEpoch === epoch) {
      activeToolName = nextItem.toolName;
      await processFrontItem(nextItem, myEpoch);
      if (options.signal.aborted || myEpoch !== epoch) {
        return;
      }
      nextItem = waiters.shift();
      if (!nextItem) {
        active = false;
        activeToolName = null;
        currentPending = null;
        syncAbortListener();
        options.onPendingChange(null, {
          queuedCount: 0,
          activeToolName: null,
          isNewPrompt: false,
        });
        return;
      }
      options.onPendingChange(null, {
        queuedCount: waiters.length,
        activeToolName: nextItem.toolName,
        isNewPrompt: false,
      });
    }
  }

  function enqueueApproval(
    toolName: string,
    input: unknown,
    ctx: TCtx,
  ): Promise<ApprovalQueueOutcome> {
    if (options.signal.aborted) {
      return Promise.resolve(makeAbortOutcome());
    }

    return new Promise<ApprovalQueueOutcome>((resolve) => {
      const req: QueuedRequest<TCtx> = { toolName, input, ctx, resolve };
      if (!active) {
        active = true;
        activeToolName = toolName;
        syncAbortListener();
        void pumpQueue(req);
        return;
      }

      waiters.push(req);
      syncAbortListener();
      options.onPendingChange(currentPending, {
        queuedCount: waiters.length,
        activeToolName,
        isNewPrompt: false,
      });
    });
  }

  async function evaluateToolPermission(
    toolName: string,
    input: unknown,
    ctx: TCtx,
    evalOpts?: { headless?: boolean },
  ): Promise<BeforeToolCallResult> {
    const initial = options.evaluatePolicy(toolName, input, ctx);
    if (initial.decision === 'allow') return { type: 'allow' };
    if (initial.decision === 'deny') return { type: 'deny', reason: initial.reason };
    if (evalOpts?.headless) return { type: 'deny', reason: initial.reason };
    if (options.signal.aborted) return { type: 'deny', reason: abortReason };

    const outcome = await enqueueApproval(toolName, input, ctx);
    return outcome.result;
  }

  return {
    enqueueApproval,
    evaluateToolPermission,
    getQueuedCount: () => waiters.length,
    isActive: () => active,
  };
}
