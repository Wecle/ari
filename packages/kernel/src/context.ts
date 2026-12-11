import type { ModelMessage, UIMessage } from 'ai';
import type { KernelClock } from './clock';
import {
  activatedToolsIn,
  type ClearOutcome,
  COMPACTION_CIRCUIT_BREAKER,
  carriedPinnedContexts,
  clearOldResults,
  compactionOf,
  MIN_GROWTH_BETWEEN_SUMMARIES_TOKENS,
  planCut,
  type ResolvedCompaction,
} from './compaction';
import type { AgentEvent, TurnEnd } from './events';
import { lastTurnStartIndex, type ReasoningReplay } from './messages';
import type { ToolSpec, Usage } from './model-port';
import type { InitialTokenAnchor } from './profile';
import { callSharedPrefixSummarizer, summarizeInChunks } from './summarizer';
import {
  addUsage,
  estimateMessageTokens,
  estimateTextTokens,
  estimateToolSpecsTokens,
} from './tokens';

type Base = { runId: string; parentRunId?: string };

/** What the Turn has spent so far; `run_end` reports it. */
export interface TurnAccount {
  /** Provider-reported: step_end usage plus summary calls. */
  usage: Usage;
  /** Estimated usage of calls that reported none; undefined while there were none. */
  estimated: Usage | undefined;
  steps: number;
}

export function addEstimated(account: TurnAccount, usage: Usage) {
  account.estimated = account.estimated ? addUsage(account.estimated, usage) : usage;
}

export type PrepareResult = { kind: 'ok' } | { kind: 'aborted' } | { kind: 'ended'; end: TurnEnd };
export type ReactiveResult =
  | { kind: 'compacted' }
  | { kind: 'aborted' }
  /** Summaries are off, tripped, impossible or failed: the overflow stands. */
  | { kind: 'unavailable' };

/** `event` is the `compaction` event the caller yields once it has handled the result. */
type SummarizeResult =
  | { kind: 'applied'; event: AgentEvent }
  | { kind: 'failed'; event: AgentEvent }
  | { kind: 'impossible' }
  /** `event`: chunks that finished before the abort reported usage; the host records it. */
  | { kind: 'aborted'; event?: AgentEvent };

/** Provider usage of the latest step, as the starting point for sizing the context (design §7). */
interface Anchor {
  /** Input plus output of that call: everything up to and including its assistant message. */
  tokens: number;
  /** Messages of `body` that figure covers. */
  covers: number;
  /** What clearing had saved when the request was sent. */
  saved: number;
}

type Phase = 'none' | 'old' | 'current';

const plusUsage = (total: Usage | undefined, next: Usage | undefined) =>
  next === undefined ? total : total === undefined ? next : addUsage(total, next);

/**
 * The history of one Turn as the model sees it, and the three compaction levels that shape it
 * (design §7). It lives only for the Turn: the kernel keeps nothing between Turns, so the next
 * Turn starts again from what the host passes in.
 *
 * `body` is every message in time order and only grows; the stored messages are never edited. The
 * model's view is a summary marker (if any), then `body` from `keptFrom`, with old results cleared.
 * Reasoning blocks are never touched: clearing only replaces tool results, and a summary drops
 * whole messages together with their reasoning. The system prompt and tool list are not touched
 * here either: they stay the Turn's frozen ones.
 */
export class TurnContext {
  private marker: UIMessage | null;
  private readonly body: UIMessage[];
  private keptFrom = 0;
  private readonly currentTurnStart: number;
  private readonly reasoningReplay: ReasoningReplay;
  private specs: ToolSpec[];
  private phase: Phase = 'none';
  /** Locked Level 2 clear boundary: slots `< clearedUntilSlot` stay cleared until the next batch. */
  private clearedUntilSlot: number | null = null;
  /** Total non-exempt tool slots present when the Level 2 clear boundary was last locked/advanced. */
  private slotsAtLastClear = 0;
  private plan: { outcome: ClearOutcome; bodyLength: number } | null = null;
  private reportedCleared = 0;
  /** What clearing saved in the request most recently prepared. */
  private requestSaved = 0;
  /** Whether the one reactive summary of the Turn has been spent (applied or not). */
  private reactiveSpent = false;
  /** Where `body` stood when the last summary was applied. */
  private lastSummaryBodyLength: number | null = null;
  /** Where `body` stood when no cut could be found; the search waits for it to grow. */
  private noCutAtBodyLength: number | null = null;
  private anchor: Anchor | null = null;
  private failures = 0;
  private fixedTokens: number;

  constructor(
    private readonly args: {
      config: ResolvedCompaction;
      system: string;
      specs: ToolSpec[];
      base: Base;
      generateId(): string;
      clock: KernelClock;
      signal: AbortSignal;
      idleTimeoutMs: number;
      account: TurnAccount;
      /** Called with the summary message; the host gets it with the next `step_end`. */
      persist(message: UIMessage): void;
      history: UIMessage[];
      userMessage: UIMessage;
      /** Optional stateless token anchor from the last completed assistant message in `history`. */
      initialAnchor?: InitialTokenAnchor;
      /** How stored reasoning blocks are replayed & counted. Default `'preserve'`. */
      reasoningReplay?: ReasoningReplay;
      /**
       * Optional builder converting a `UIMessage[]` prefix into byte-identical `ModelMessage[]`
       * for shared-prefix summarization (P1-3). Returns `null` to fall back to isolated summary.
       */
      buildMessages?(view: UIMessage[]): Promise<ModelMessage[] | null>;
    },
  ) {
    const first = args.history[0];
    const leading =
      first !== undefined &&
      compactionOf(first) !== null &&
      first.parts.every((part) => part.type === 'data-compaction');
    this.marker = leading ? (first as UIMessage) : null;
    const rest = leading ? args.history.slice(1) : args.history;
    this.body = [...rest, args.userMessage];
    this.currentTurnStart = rest.length;
    this.reasoningReplay = args.reasoningReplay ?? 'preserve';
    this.specs = args.specs;
    this.fixedTokens = estimateTextTokens(args.system) + estimateToolSpecsTokens(args.specs);

    // P0-3: stateless first-step token anchor with conservative floor guard (>= 50% of heuristic
    // estimate) to guard against gateways that omit cacheReadTokens from reported usage.
    if (args.initialAnchor) {
      const { tokens, afterMessageId } = args.initialAnchor;
      if (
        typeof tokens === 'number' &&
        Number.isFinite(tokens) &&
        tokens > 0 &&
        typeof afterMessageId === 'string' &&
        afterMessageId.length > 0
      ) {
        const index = this.body.findIndex((message) => message.id === afterMessageId);
        if (index >= 0) {
          const covers = index + 1;
          const markerTokens = this.marker ? estimateMessageTokens(this.marker) : 0;
          const estimatedAnchorTokens =
            this.fixedTokens + markerTokens + this.bodyTokensRange(this.keptFrom, covers);
          if (tokens >= estimatedAnchorTokens * 0.5) {
            this.anchor = { tokens, covers, saved: 0 };
          }
        }
      }
    }
  }

  /**
   * The tools this step shows the model; a hook can narrow them per step. It moves the fixed part
   * of the estimate. A real usage figure already measured with the earlier set stays as it is.
   */
  setSpecs(specs: ToolSpec[]) {
    this.specs = specs;
    this.fixedTokens = estimateTextTokens(this.args.system) + estimateToolSpecsTokens(specs);
  }

  /** A message the Turn added (a step, a reminder). */
  append(message: UIMessage) {
    this.body.push(message);
  }

  /** Call right after the step's assistant message was appended. */
  noteUsage(usage: Usage) {
    this.anchor =
      usage.inputTokens > 0
        ? {
            tokens: usage.totalTokens ?? usage.inputTokens + usage.outputTokens,
            covers: this.body.length,
            saved: this.requestSaved,
          }
        : null;
  }

  /** Every message id in the history, summarized away or not. */
  messageIds(): Set<string> {
    return new Set(this.body.map((message) => message.id));
  }

  /** Every tool call id in the history, summarized away or not: a new call must not reuse one. */
  toolCallIds(): Set<string> {
    const ids = new Set<string>();
    for (const message of this.body) {
      for (const part of message.parts) if ('toolCallId' in part) ids.add(part.toolCallId);
    }
    return ids;
  }

  /** What the model is shown: before dangling calls are patched and parts are resolved. */
  view(): UIMessage[] {
    const kept = this.currentPlan()?.messages ?? this.rawKept();
    return this.marker ? [this.marker, ...kept] : kept;
  }

  private bodyMessageTokens(message: UIMessage, index: number, turnStart: number): number {
    if (this.reasoningReplay === 'encrypted_only') {
      return estimateMessageTokens(message, { reasoning: 'encrypted_only' });
    }
    if (this.reasoningReplay === 'current_turn') {
      return estimateMessageTokens(message, {
        reasoning: turnStart >= 0 && index < turnStart ? 'none' : 'all',
      });
    }
    return estimateMessageTokens(message);
  }

  /** Tokens of `body[from..to)` as they will be sent under the active `reasoningReplay`. */
  private bodyTokensRange(from: number, to: number): number {
    const turnStart = this.reasoningReplay === 'current_turn' ? lastTurnStartIndex(this.body) : -1;
    let tokens = 0;
    for (let i = from; i < to; i++) {
      tokens += this.bodyMessageTokens(this.body[i] as UIMessage, i, turnStart);
    }
    return tokens;
  }

  /** Tokens of `body[from..)` as they will be sent. */
  private bodyTokens(from: number): number {
    return this.bodyTokensRange(from, this.body.length);
  }

  // --- sizing --------------------------------------------------------------------------------

  private rawKept(): UIMessage[] {
    return this.body.slice(this.keptFrom);
  }

  private currentPlan(): ClearOutcome | null {
    return this.plan && this.plan.bodyLength === this.body.length ? this.plan.outcome : null;
  }

  private savedTokens(): number {
    return this.currentPlan()?.savedTokens ?? 0;
  }

  /**
   * Input tokens of the next request: the provider's real figure for the previous step plus an
   * estimate for what came after it, or an estimate of everything when nothing was measured since
   * the view last changed.
   */
  private usedTokens(saved: number): number {
    if (this.anchor) {
      const added = this.bodyTokens(this.anchor.covers);
      return Math.max(0, this.anchor.tokens + added - Math.max(0, saved - this.anchor.saved));
    }
    const marker = this.marker ? estimateMessageTokens(this.marker) : 0;
    return Math.max(0, this.fixedTokens + marker + this.bodyTokens(this.keptFrom) - saved);
  }

  /**
   * After a summary, the next threshold-triggered one waits for new content: when what is kept
   * alone is over the threshold, summarizing on every step would only spend model calls.
   */
  private hasGrownSinceSummary(): boolean {
    return (
      this.lastSummaryBodyLength === null ||
      this.bodyTokens(this.lastSummaryBodyLength) >= MIN_GROWTH_BETWEEN_SUMMARIES_TOKENS
    );
  }

  private get breakerOpen() {
    return this.failures >= COMPACTION_CIRCUIT_BREAKER;
  }

  // --- the levels ----------------------------------------------------------------------------

  /**
   * Before the model is called for `step`: clear old results when the context passes the level-2
   * threshold, then summarize when it passes the level-3 one. Ends the Turn when the context is
   * over the window and summaries have stopped working.
   */
  async *prepare(
    step: number,
    options?: { providerOptions?: Record<string, Record<string, unknown>> },
  ): AsyncGenerator<AgentEvent, PrepareResult> {
    const { config } = this.args;
    // Cleaning comes first, and only if it is not enough is there a summary. A summary that
    // does happen starts the view over, so what was cleared is then not reported at all.
    const cleared = this.clearing(step);

    const summary = config.summary;
    if (
      summary &&
      !this.breakerOpen &&
      this.usedTokens(this.savedTokens()) > summary.thresholdTokens &&
      this.hasGrownSinceSummary()
    ) {
      const result = yield* this.summarize(step, 'threshold', options);
      if (result.kind === 'aborted') {
        if (result.event) yield result.event;
        return { kind: 'aborted' };
      }
      if (result.kind === 'applied') {
        yield result.event;
        yield* this.clearing(step);
      } else {
        yield* cleared;
        if (result.kind === 'failed') yield result.event;
        if (result.kind === 'impossible' && this.overWindow()) {
          // Nothing can be summarized and the next answer might not fit: the Turn alone is too big.
          return {
            kind: 'ended',
            end: {
              reason: 'error',
              code: 'context_overflow',
              message: '当前这一轮的内容本身已超过模型窗口，无法压缩。',
            },
          };
        }
      }
    } else {
      yield* cleared;
    }

    if (this.breakerOpen && this.overWindow()) {
      return {
        kind: 'ended',
        end: {
          reason: 'error',
          code: 'context_overflow',
          message: `上下文已超过模型窗口，而摘要压缩已连续失败 ${COMPACTION_CIRCUIT_BREAKER} 次，本轮不再尝试`,
        },
      };
    }
    return { kind: 'ok' };
  }

  /** Whether the next request might not fit: what it holds plus the answer room passes the window. */
  private overWindow(): boolean {
    const { config } = this.args;
    return (
      this.usedTokens(this.savedTokens()) + config.maxOutputTokensPerStep >
      config.contextWindowTokens
    );
  }

  /**
   * The model rejected the request as too long: summarize so the caller can retry it. Once per
   * Turn, not once per step.
   */
  async *compactAfterOverflow(
    step: number,
    options?: { providerOptions?: Record<string, Record<string, unknown>> },
  ): AsyncGenerator<AgentEvent, ReactiveResult> {
    if (!this.args.config.summary || this.breakerOpen || this.reactiveSpent) {
      return { kind: 'unavailable' };
    }
    this.reactiveSpent = true;
    const result = yield* this.summarize(step, 'reactive', options);
    switch (result.kind) {
      case 'applied':
        yield result.event;
        yield* this.clearing(step);
        return { kind: 'compacted' };
      case 'aborted':
        if (result.event) yield result.event;
        return { kind: 'aborted' };
      case 'failed':
        yield result.event;
        return { kind: 'unavailable' };
      default:
        return { kind: 'unavailable' };
    }
  }

  /**
   * Level 2 (design §7.2 + P0-2 hysteresis quantized batch clearing). Earlier Turns first; the
   * current Turn's own results only when that was not enough. Once the threshold is crossed and at
   * least one item is cleared, the clear boundary (`clearedUntilSlot`) is locked so subsequent
   * single tool results do not slide the boundary and bust prompt KV-cache. A new batch is cleared
   * only after at least `clearBatchStep` new tool results accumulate AND context re-crosses the
   * threshold.
   */
  private clearing(step: number): AgentEvent[] {
    const clear = this.args.config.clear;
    if (!clear) {
      this.plan = null;
      this.requestSaved = 0;
      return [];
    }
    const currentTurnStart = Math.max(0, this.currentTurnStart - this.keptFrom);
    const make = (includeCurrentTurn: boolean, lockedUntilSlot?: number) =>
      clearOldResults(this.rawKept(), {
        currentTurnStart,
        keepRecentResults: clear.keepRecentResults,
        includeCurrentTurn,
        ...(lockedUntilSlot === undefined ? {} : { lockedUntilSlot }),
      });
    const set = (outcome: ClearOutcome) => {
      this.plan = { outcome, bodyLength: this.body.length };
      this.requestSaved = outcome.savedTokens;
      return outcome;
    };

    let outcome: ClearOutcome;
    if (this.phase === 'none') {
      if (this.usedTokens(0) > clear.thresholdTokens) {
        this.phase = 'old';
        outcome = set(make(false));
        if (this.usedTokens(outcome.savedTokens) > clear.thresholdTokens) {
          this.phase = 'current';
          outcome = set(make(true));
        }
        if (outcome.cleared > 0) {
          this.clearedUntilSlot = outcome.clearedUntilSlot;
          this.slotsAtLastClear = outcome.totalSlots;
        } else {
          // Nothing was actually cleared (e.g. <= keepRecentResults slots and no old contexts):
          // keep phase as 'none' without locking an empty boundary.
          this.phase = 'none';
          outcome = set({
            messages: this.rawKept(),
            cleared: 0,
            savedTokens: 0,
            totalSlots: outcome.totalSlots,
            clearedUntilSlot: 0,
          });
        }
      } else {
        outcome = set({
          messages: this.rawKept(),
          cleared: 0,
          savedTokens: 0,
          totalSlots: 0,
          clearedUntilSlot: 0,
        });
      }
    } else {
      // Replay the locked boundary so the prompt prefix stays byte-identical between batches.
      const locked = this.clearedUntilSlot ?? 0;
      outcome = set(make(this.phase === 'current', locked));
      const addedSlots = outcome.totalSlots - this.slotsAtLastClear;
      if (
        addedSlots >= clear.clearBatchStep &&
        this.usedTokens(outcome.savedTokens) > clear.thresholdTokens
      ) {
        if (this.phase === 'old') {
          const oldBatch = make(false);
          if (oldBatch.clearedUntilSlot > locked) {
            outcome = set(oldBatch);
          }
          if (this.usedTokens(outcome.savedTokens) > clear.thresholdTokens) {
            this.phase = 'current';
            const curBatch = make(true);
            if (curBatch.clearedUntilSlot >= (this.clearedUntilSlot ?? 0)) {
              outcome = set(curBatch);
            }
          }
        } else {
          const curBatch = make(true);
          if (curBatch.clearedUntilSlot >= locked) {
            outcome = set(curBatch);
          }
        }
        this.clearedUntilSlot = Math.max(locked, outcome.clearedUntilSlot);
        this.slotsAtLastClear = outcome.totalSlots;
      }
    }

    if (outcome.cleared <= this.reportedCleared) return [];
    this.reportedCleared = outcome.cleared;
    return [
      {
        type: 'compaction',
        ...this.args.base,
        level: 'clear_old_results',
        step,
        cleared: outcome.cleared,
      },
    ];
  }

  /** Level 3 (design §7.3 + P1-3 shared-prefix & shrinkage proof). */
  private async *summarize(
    step: number,
    trigger: 'threshold' | 'reactive',
    options?: { providerOptions?: Record<string, Record<string, unknown>> },
  ): AsyncGenerator<AgentEvent, SummarizeResult> {
    const { config, base, account } = this.args;
    const summary = config.summary;
    if (!summary) return { kind: 'impossible' };
    // The same history has the same answer: look again only after it has grown.
    if (this.noCutAtBodyLength === this.body.length) return { kind: 'impossible' };
    const cut = planCut({
      body: this.body,
      from: this.keptFrom,
      keepRecentTokens: summary.keepRecentTokens,
      reasoningReplay: this.reasoningReplay,
    });
    if (cut === null) {
      this.noCutAtBodyLength = this.body.length;
      return { kind: 'impossible' };
    }

    yield { type: 'compaction_start', ...base, level: 'summary', step, trigger };

    const compacted = this.body.slice(this.keptFrom, cut);
    const previous = this.marker ? compactionOf(this.marker) : null;

    let preUsage: Usage | undefined;
    let preEstimated: Usage | undefined;
    let preChunks = 0;
    let sharedOk: { summary: string; usage: Usage } | null = null;

    const sp = summary.sharedPrefix;
    if (sp && this.args.buildMessages) {
      let warm = false;
      try {
        warm = sp.isWarm() === true;
      } catch {
        warm = false;
      }
      if (warm) {
        const viewKept = this.currentPlan()?.messages ?? this.rawKept();
        const prefixView = viewKept.slice(0, cut - this.keptFrom);
        const prefixWithMarker = this.marker ? [this.marker, ...prefixView] : prefixView;
        let prefixMessages: ModelMessage[] | null = null;
        try {
          prefixMessages = await this.args.buildMessages(prefixWithMarker);
        } catch {
          prefixMessages = null;
        }
        if (prefixMessages && prefixMessages.length > 0) {
          preChunks = 1;
          const spOptions = sp.providerOptions ?? options?.providerOptions;
          const spCall = await callSharedPrefixSummarizer({
            model: sp.model,
            system: this.args.system,
            tools: this.specs,
            prefixMessages,
            ...(sp.prompt === undefined ? {} : { prompt: sp.prompt }),
            maxOutputTokens: summary.maxOutputTokens,
            signal: this.args.signal,
            clock: this.args.clock,
            idleTimeoutMs: this.args.idleTimeoutMs,
            ...(spOptions ? { providerOptions: spOptions } : {}),
          });
          if (spCall.kind === 'aborted') {
            addEstimated(account, spCall.estimatedUsage);
            return { kind: 'aborted' };
          }
          if (spCall.kind === 'ok') {
            sharedOk = { summary: spCall.summary, usage: spCall.usage };
          } else {
            preUsage = plusUsage(preUsage, spCall.usage);
            preEstimated = plusUsage(preEstimated, spCall.estimatedUsage);
          }
        }
      }
    }

    let summaryText: string;
    let totalUsage: Usage;
    let totalEstimated: Usage | undefined = preEstimated;
    let totalChunks: number;

    if (sharedOk) {
      summaryText = sharedOk.summary;
      totalUsage = sharedOk.usage;
      totalChunks = preChunks;
    } else {
      const call = await summarizeInChunks({
        model: summary.model,
        messages: compacted,
        previousSummary: previous?.summary ?? null,
        inputWindowTokens: summary.inputWindowTokens,
        maxOutputTokens: summary.maxOutputTokens,
        signal: this.args.signal,
        clock: this.args.clock,
        idleTimeoutMs: this.args.idleTimeoutMs,
      });

      const mergedUsage = plusUsage(preUsage, call.usage);
      const mergedEstimated = plusUsage(
        preEstimated,
        call.kind === 'ok' ? undefined : call.estimatedUsage,
      );
      const mergedChunks = preChunks + call.chunks;

      if (call.kind === 'aborted') {
        if (mergedUsage) account.usage = addUsage(account.usage, mergedUsage);
        if (mergedEstimated) addEstimated(account, mergedEstimated);
        // An abort after some chunks finished: their usage was billed and is in `account.usage`, so
        // the host gets it through a failed `compaction` event, the only way it records summary usage.
        // The abort is not a failure of the summary, so the breaker is not touched.
        if (!mergedUsage) return { kind: 'aborted' };
        return {
          kind: 'aborted',
          event: {
            type: 'compaction',
            ...base,
            level: 'summary',
            step,
            trigger,
            status: 'failed',
            chunks: mergedChunks,
            reason: '已中止',
            usage: mergedUsage,
            ...(mergedEstimated ? { estimatedUsage: mergedEstimated } : {}),
          },
        };
      }
      if (call.kind === 'failed') {
        if (mergedUsage) account.usage = addUsage(account.usage, mergedUsage);
        if (mergedEstimated) addEstimated(account, mergedEstimated);
        // One failure however many chunks it took: the breaker counts compactions, not calls.
        this.failures += 1;
        return {
          kind: 'failed',
          event: {
            type: 'compaction',
            ...base,
            level: 'summary',
            step,
            trigger,
            status: 'failed',
            chunks: mergedChunks,
            reason: call.reason,
            ...(mergedUsage ? { usage: mergedUsage } : {}),
            ...(mergedEstimated ? { estimatedUsage: mergedEstimated } : {}),
          },
        };
      }

      summaryText = call.summary;
      totalUsage = mergedUsage ?? call.usage;
      totalEstimated = mergedEstimated;
      totalChunks = mergedChunks;
    }

    const marker: UIMessage = {
      id: this.args.generateId(),
      role: 'user',
      metadata: { turnId: base.runId },
      parts: [
        {
          type: 'data-compaction',
          data: {
            summary: summaryText,
            firstKeptMessageId: (this.body[cut] as UIMessage).id,
            // What earlier summaries and this one's compacted part activated: still activated.
            activatedTools: [
              ...new Set([...(previous?.activatedTools ?? []), ...activatedToolsIn(compacted)]),
            ],
            pinnedContexts: carriedPinnedContexts({
              previous,
              compacted,
              kept: this.body.slice(cut),
            }),
          },
        },
      ],
    };

    // P1-3 shrinkage proof: reject committing a summary that is not smaller than the compacted
    // region and does not shrink total context tokens.
    const replacedTokens =
      (this.marker ? estimateMessageTokens(this.marker) : 0) +
      this.bodyTokensRange(this.keptFrom, cut);
    const summaryTokens = estimateMessageTokens(marker);
    const beforeTokens = this.usedTokens(0);
    const afterTokens = this.fixedTokens + summaryTokens + this.bodyTokens(cut);
    if (summaryTokens >= replacedTokens && afterTokens >= beforeTokens) {
      account.usage = addUsage(account.usage, totalUsage);
      if (totalEstimated) addEstimated(account, totalEstimated);
      this.failures += 1;
      return {
        kind: 'failed',
        event: {
          type: 'compaction',
          ...base,
          level: 'summary',
          step,
          trigger,
          status: 'failed',
          chunks: totalChunks,
          reason: '摘要未缩小上下文（收缩证明未通过），已放弃替换',
          usage: totalUsage,
          ...(totalEstimated ? { estimatedUsage: totalEstimated } : {}),
        },
      };
    }

    account.usage = addUsage(account.usage, totalUsage);
    if (totalEstimated) addEstimated(account, totalEstimated);
    this.failures = 0;
    this.marker = marker;
    this.keptFrom = cut;
    this.lastSummaryBodyLength = this.body.length;
    this.anchor = null;
    this.phase = 'none';
    this.clearedUntilSlot = null;
    this.slotsAtLastClear = 0;
    this.plan = null;
    this.requestSaved = 0;
    this.reportedCleared = 0;
    this.args.persist(marker);
    return {
      kind: 'applied',
      event: {
        type: 'compaction',
        ...base,
        level: 'summary',
        step,
        trigger,
        status: 'applied',
        chunks: totalChunks,
        usage: totalUsage,
        ...(totalEstimated ? { estimatedUsage: totalEstimated } : {}),
      },
    };
  }
}
