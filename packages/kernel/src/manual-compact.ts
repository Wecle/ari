import type { UIMessage } from 'ai';
import { type KernelClock, systemClock } from './clock';
import {
  activatedToolsIn,
  carriedPinnedContexts,
  compactionOf,
  DEFAULT_SUMMARY_MAX_OUTPUT_TOKENS,
  planCut,
} from './compaction';
import type { ReasoningReplay } from './messages';
import type { ModelPort, Usage } from './model-port';
import type { InitialTokenAnchor } from './profile';
import { summarizeInChunks } from './summarizer';
import { estimateMessagesTokens, estimateTextTokens } from './tokens';

const DEFAULT_IDLE_TIMEOUT_MS = 90_000;

export function isCompactionMarker(message: UIMessage): boolean {
  return (
    compactionOf(message) !== null && message.parts.every((part) => part.type === 'data-compaction')
  );
}

/**
 * Projects an append-only persisted session log into the active model-facing `history` expected by
 * `runTurn({ history })`: starts from the latest pure `data-compaction` marker (if any), followed
 * by the kept messages from `firstKeptMessageId` onward (excluding superseded compaction markers).
 */
export function projectCompactedHistory(messages: readonly UIMessage[]): UIMessage[] {
  let latestMarkerIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (isCompactionMarker(messages[i] as UIMessage)) {
      latestMarkerIdx = i;
      break;
    }
  }
  if (latestMarkerIdx < 0) return [...messages];

  const marker = messages[latestMarkerIdx] as UIMessage;
  const data = compactionOf(marker);
  if (!data) return [...messages];

  if (!data.firstKeptMessageId) {
    // Entire conversation up to this marker was compacted; only messages appended after it stay raw.
    const afterMarker = messages.slice(latestMarkerIdx + 1).filter((m) => !isCompactionMarker(m));
    return [marker, ...afterMarker];
  }

  const keptIdx = messages.findIndex((m) => m.id === data.firstKeptMessageId);
  if (keptIdx < 0) {
    const afterMarker = messages.slice(latestMarkerIdx + 1).filter((m) => !isCompactionMarker(m));
    return [marker, ...afterMarker];
  }

  const kept = messages.slice(keptIdx).filter((m) => m.id !== marker.id && !isCompactionMarker(m));
  return [marker, ...kept];
}

export interface ContextUsageSnapshot {
  /** Active tokens currently occupying the model context window. */
  usedTokens: number;
  /** Configured context window capacity in tokens. */
  windowTokens: number;
  /** Usage fraction `usedTokens / windowTokens` (may exceed 1 before compaction). */
  ratio: number;
  /** Percentage rounded to nearest integer (`0..100+`). */
  percent: number;
  /** Number of messages in the active model view (post-compaction projection). */
  activeMessages: number;
  /** Total persisted messages in the append-only session log. */
  totalMessages: number;
  /** Number of compaction markers recorded in the session log. */
  compactionCount: number;
  /** `'provider'` when anchored on real provider usage; `'estimate'` otherwise. */
  source: 'provider' | 'estimate';
}

export interface EstimateContextUsageInput {
  system: string;
  messages: readonly UIMessage[];
  contextWindowTokens: number;
  /** Optional provider-reported token anchor from the last completed step. */
  anchor?: InitialTokenAnchor;
  /** Optional estimated token overhead for tool schemas (e.g. `estimateToolSpecsTokens`). */
  toolSpecsTokens?: number;
}

/**
 * Estimates current context window utilization for a session, matching `TurnContext`'s projection
 * and provider-anchor sizing rules.
 */
export function estimateContextUsage(input: EstimateContextUsageInput): ContextUsageSnapshot {
  const activeView = projectCompactedHistory(input.messages);
  const compactionCount = input.messages.reduce(
    (sum, m) => sum + (isCompactionMarker(m) ? 1 : 0),
    0,
  );
  const fixedTokens = estimateTextTokens(input.system) + (input.toolSpecsTokens ?? 0);
  const heuristicTotal = fixedTokens + estimateMessagesTokens(activeView);

  let usedTokens = heuristicTotal;
  let source: 'provider' | 'estimate' = 'estimate';

  if (
    input.anchor &&
    typeof input.anchor.tokens === 'number' &&
    Number.isFinite(input.anchor.tokens) &&
    input.anchor.tokens > 0 &&
    input.anchor.afterMessageId
  ) {
    const anchorIdx = activeView.findIndex((m) => m.id === input.anchor?.afterMessageId);
    if (anchorIdx >= 0) {
      const covered = activeView.slice(0, anchorIdx + 1);
      const after = activeView.slice(anchorIdx + 1);
      const coveredHeuristic = fixedTokens + estimateMessagesTokens(covered);
      if (input.anchor.tokens >= coveredHeuristic * 0.5) {
        usedTokens = input.anchor.tokens + estimateMessagesTokens(after);
        source = 'provider';
      }
    }
  }

  const windowTokens = Math.max(1, input.contextWindowTokens);
  const ratio = usedTokens / windowTokens;
  return {
    usedTokens,
    windowTokens,
    ratio,
    percent: Math.round(ratio * 100),
    activeMessages: activeView.length,
    totalMessages: input.messages.length,
    compactionCount,
    source,
  };
}

export interface CompactHistoryInput {
  model: ModelPort;
  system: string;
  messages: readonly UIMessage[];
  contextWindowTokens: number;
  /** Optional user guidance for what to preserve during manual compaction (e.g. `/compact keep auth details`). */
  focusInstruction?: string;
  /** Raw recent tokens to keep uncompacted. Defaults to `0` (summarize the whole active history). */
  keepRecentTokens?: number;
  maxOutputTokens?: number;
  inputWindowTokens?: number;
  anchor?: InitialTokenAnchor;
  toolSpecsTokens?: number;
  reasoningReplay?: ReasoningReplay;
  signal: AbortSignal;
  clock?: KernelClock;
  idleTimeoutMs?: number;
  generateId: () => string;
}

export type CompactHistoryResult =
  | {
      kind: 'applied';
      marker: UIMessage;
      summary: string;
      before: ContextUsageSnapshot;
      after: ContextUsageSnapshot;
      savedTokens: number;
      compactedMessages: number;
      usage: Usage;
      chunks: number;
    }
  | {
      kind: 'skipped';
      reason: string;
      before: ContextUsageSnapshot;
      after: ContextUsageSnapshot;
    }
  | {
      kind: 'failed';
      reason: string;
      before: ContextUsageSnapshot;
      usage?: Usage;
      chunks: number;
    }
  | {
      kind: 'aborted';
      before: ContextUsageSnapshot;
      usage?: Usage;
      chunks: number;
    };

/**
 * Proactively summarizes a session's active history into an append-only `data-compaction` marker
 * message (identical format to the kernel's automatic level-3 compaction), preserving activated
 * deferred tools and pinned contexts so subsequent `runTurn()` calls immediately run on a leaner
 * context window.
 */
export async function compactHistory(input: CompactHistoryInput): Promise<CompactHistoryResult> {
  const before = estimateContextUsage({
    system: input.system,
    messages: input.messages,
    contextWindowTokens: input.contextWindowTokens,
    ...(input.anchor ? { anchor: input.anchor } : {}),
    ...(input.toolSpecsTokens !== undefined ? { toolSpecsTokens: input.toolSpecsTokens } : {}),
  });

  const activeView = projectCompactedHistory(input.messages);
  const first = activeView[0];
  const hasLeadingMarker = first !== undefined && isCompactionMarker(first);
  const previous = hasLeadingMarker ? compactionOf(first) : null;
  const body = hasLeadingMarker ? activeView.slice(1) : activeView;

  if (body.length === 0) {
    return {
      kind: 'skipped',
      reason: '当前会话没有可压缩的新对话内容。',
      before,
      after: before,
    };
  }

  let cut = body.length;
  const keepRecent = input.keepRecentTokens ?? 0;
  if (keepRecent > 0) {
    const planned = planCut({
      body,
      from: 0,
      keepRecentTokens: keepRecent,
      ...(input.reasoningReplay ? { reasoningReplay: input.reasoningReplay } : {}),
    });
    if (planned !== null) cut = planned;
  }

  const compacted = body.slice(0, cut);
  const kept = body.slice(cut);
  const maxOutputTokens = input.maxOutputTokens ?? DEFAULT_SUMMARY_MAX_OUTPUT_TOKENS;
  const inputWindowTokens = input.inputWindowTokens ?? input.contextWindowTokens;

  const call = await summarizeInChunks({
    model: input.model,
    messages: compacted,
    previousSummary: previous?.summary ?? null,
    inputWindowTokens,
    maxOutputTokens,
    ...(input.focusInstruction ? { focusInstruction: input.focusInstruction } : {}),
    signal: input.signal,
    clock: input.clock ?? systemClock,
    idleTimeoutMs: input.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
  });

  if (call.kind === 'aborted') {
    return {
      kind: 'aborted',
      before,
      ...(call.usage ? { usage: call.usage } : {}),
      chunks: call.chunks,
    };
  }

  if (call.kind === 'failed') {
    return {
      kind: 'failed',
      reason: call.reason,
      before,
      ...(call.usage ? { usage: call.usage } : {}),
      chunks: call.chunks,
    };
  }

  const marker: UIMessage = {
    id: input.generateId(),
    role: 'user',
    parts: [
      {
        type: 'data-compaction',
        data: {
          summary: call.summary,
          firstKeptMessageId: kept[0]?.id ?? '',
          activatedTools: [
            ...new Set([...(previous?.activatedTools ?? []), ...activatedToolsIn(compacted)]),
          ],
          pinnedContexts: carriedPinnedContexts({
            previous,
            compacted,
            kept,
          }),
        },
      },
    ],
  };

  const after = estimateContextUsage({
    system: input.system,
    messages: [...input.messages, marker],
    contextWindowTokens: input.contextWindowTokens,
    ...(input.toolSpecsTokens !== undefined ? { toolSpecsTokens: input.toolSpecsTokens } : {}),
  });

  // Guard against degenerate zero-shrinkage compaction only when there's no focus rewrite requested.
  const savedTokens = Math.max(0, before.usedTokens - after.usedTokens);
  return {
    kind: 'applied',
    marker,
    summary: call.summary,
    before,
    after,
    savedTokens,
    compactedMessages: compacted.length,
    usage: call.usage,
    chunks: call.chunks,
  };
}
