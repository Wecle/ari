import { isToolUIPart, type UIMessage } from 'ai';
import { labelOrPlaceholder, readStoredOutput } from './attachments';
import {
  hasResult,
  isTurnStart,
  lastTurnStartIndex,
  type ReasoningReplay,
  toolNameOf,
} from './messages';
import type { ModelPort } from './model-port';
import {
  type CompactionData,
  compactionDataSchema,
  contextDataSchema,
  type PinnedContext,
} from './parts';
import { LOAD_SKILL_TOOL_NAME } from './skills';
import { estimateMessageTokens, estimateTextTokens, estimateToolOutputTokens } from './tokens';

export { isTurnStart };

type Part = UIMessage['parts'][number];

/** Replaces an old tool result in the model's view (design §7.2). */
export const CLEARED_RESULT = '[旧工具结果已清理]';
/** Same treatment for the `data-context` of an earlier Turn (design §9.3). */
export const CLEARED_CONTEXT = '[旧上下文已清理]';

/**
 * Name of the kernel's `tool_search` tool (design §5.3). Its results are never cleared, and the
 * tools it activated are carried over in the compaction marker. `activatedToolsOf` is the one
 * place that reads its result.
 */
export const TOOL_SEARCH_TOOL_NAME = 'tool_search';

/** Gap that keeps level 2 before level 3 and leaves room for a summary (design §7.3). */
export const COMPACTION_MARGIN_TOKENS = 4_000;

export const DEFAULT_CLEAR_THRESHOLD_RATIO = 0.72;
/** Minimum window share required below `summary.thresholdTokens - COMPACTION_MARGIN_TOKENS` when clamping the default clear threshold on smaller windows. */
const MIN_DEFAULT_CLEAR_RATIO = 0.6;
export const DEFAULT_KEEP_RECENT_RESULTS = 5;
export const DEFAULT_CLEAR_BATCH_STEP = 5;
export const DEFAULT_SUMMARY_MAX_OUTPUT_TOKENS = 4_000;
/**
 * Window assumed for the summary model when the host names a model but not its window. What does
 * not fit goes to the summary model in chunks, so a small assumption costs extra calls, a large
 * one a rejected call. 32k is below every model we expect a host to pick.
 */
export const DEFAULT_SUMMARY_INPUT_WINDOW_TOKENS = 32_000;
/**
 * After a summary, the next threshold-triggered one waits until this many tokens have been added:
 * when what is kept alone is already over the threshold, summarizing again on every step would
 * only spend model calls (design §7.3's guard against compacting on each step).
 */
export const MIN_GROWTH_BETWEEN_SUMMARIES_TOKENS = COMPACTION_MARGIN_TOKENS;
/** Failures in a row after which no more summaries are attempted in a Turn (design §7.3). */
export const COMPACTION_CIRCUIT_BREAKER = 3;

/**
 * Cache-aware shared-prefix summarization config (P1-3). When `isWarm()` returns true, the kernel
 * reuses the main request's byte-identical `system`, `tools`, and prefix `messages`, appending a
 * tool-disabled compaction user prompt. On tool-call hallucination, overflow, or failure it
 * transparently falls back to the isolated `summary.model`.
 */
export interface SharedPrefixCompactionConfig {
  /** Whether the main model's prompt prefix cache is expected to still be warm. */
  isWarm: () => boolean;
  /** Model port for the shared-prefix summary (e.g. main model billed as compaction). Defaults to the profile's model. */
  model?: ModelPort;
  /** Custom compaction instruction appended as the final user message. */
  prompt?: string;
  /** Optional providerOptions override; defaults to the current step's providerOptions. */
  providerOptions?: Record<string, Record<string, unknown>>;
}

/** Level 1 is `toolDefaults.maxResultChars`. Both levels below are on by default. */
export interface CompactionConfig {
  /** Level 2: replace old tool results with a placeholder (design §7.2). `false` turns it off. */
  clearOldResults?:
    | false
    | {
        /** Share of the context window above which it starts. Default 0.72. */
        thresholdRatio?: number;
        /** The newest results that always stay. Default 5. */
        keepRecentResults?: number;
        /** New tool results required before advancing a locked clear boundary. Default 5. */
        clearBatchStep?: number;
      };
  /** Level 3: summarize the old part of the history (design §7.3). `false` turns it off. */
  summary?:
    | false
    | {
        /**
         * The model that writes the summary: the host's cheap one. The kernel names no model, so
         * without it the profile's own model writes it.
         */
        model?: ModelPort;
        /** Cap on the summary. Default 4000. */
        maxOutputTokens?: number;
        /**
         * The summary model's own context window, which bounds how much one call sends to it (what
         * does not fit goes in further calls, in order). Default
         * `DEFAULT_SUMMARY_INPUT_WINDOW_TOKENS` when `model` is set, the agent's window when the
         * profile's own model writes the summary.
         */
        inputWindowTokens?: number;
        /** Raw text kept after the cut. Default `min(20000, 30% of the window)`. */
        keepRecentTokens?: number;
        /** Headroom under the window. Default `min(16000, 15% of the window)`. */
        reserveTokens?: number;
        /** Optional warm-cache shared-prefix summarization strategy with automatic fallback to `model`. */
        sharedPrefix?: SharedPrefixCompactionConfig;
      };
}

export interface ResolvedSharedPrefixCompaction {
  isWarm: () => boolean;
  model: ModelPort;
  prompt?: string;
  providerOptions?: Record<string, Record<string, unknown>>;
}

export interface ResolvedCompaction {
  contextWindowTokens: number;
  maxOutputTokensPerStep: number;
  clear: { thresholdTokens: number; keepRecentResults: number; clearBatchStep: number } | null;
  summary: {
    model: ModelPort;
    maxOutputTokens: number;
    inputWindowTokens: number;
    keepRecentTokens: number;
    thresholdTokens: number;
    sharedPrefix: ResolvedSharedPrefixCompaction | null;
  } | null;
}

function fail(message: string): never {
  throw new Error(`Invalid compaction config: ${message}`);
}

const isPositiveInteger = (n: unknown): n is number =>
  typeof n === 'number' && Number.isInteger(n) && n > 0;

/**
 * Fills in the defaults and checks the thresholds (design §7.3): level 2 must sit more than 4000
 * tokens under level 3, and level 3 more than 4000 over what is kept, or a small window would
 * compact on every step. Throws on a bad combination; a host calls it at startup.
 */
export function resolveCompaction(profile: {
  limits: { contextWindowTokens: number; maxOutputTokensPerStep: number };
  compaction?: CompactionConfig;
  model: ModelPort;
}): ResolvedCompaction {
  const { contextWindowTokens: window, maxOutputTokensPerStep: maxOutput } = profile.limits;
  if (!isPositiveInteger(window) || !isPositiveInteger(maxOutput) || maxOutput >= window) {
    fail('limits need positive integers with maxOutputTokensPerStep below contextWindowTokens');
  }
  const config = profile.compaction ?? {};

  const explicitClearRatio =
    config.clearOldResults !== false && config.clearOldResults?.thresholdRatio !== undefined;
  let clear: ResolvedCompaction['clear'] = null;
  if (config.clearOldResults !== false) {
    const ratio = config.clearOldResults?.thresholdRatio ?? DEFAULT_CLEAR_THRESHOLD_RATIO;
    const keepRecentResults =
      config.clearOldResults?.keepRecentResults ?? DEFAULT_KEEP_RECENT_RESULTS;
    const clearBatchStep = config.clearOldResults?.clearBatchStep ?? DEFAULT_CLEAR_BATCH_STEP;
    if (!(typeof ratio === 'number' && ratio > 0 && ratio < 1)) {
      fail('clearOldResults.thresholdRatio must be between 0 and 1');
    }
    if (!(Number.isInteger(keepRecentResults) && keepRecentResults >= 0)) {
      fail('clearOldResults.keepRecentResults must be a non-negative integer');
    }
    if (!isPositiveInteger(clearBatchStep)) {
      fail('clearOldResults.clearBatchStep must be a positive integer');
    }
    clear = { thresholdTokens: Math.floor(window * ratio), keepRecentResults, clearBatchStep };
  }

  let summary: ResolvedCompaction['summary'] = null;
  if (config.summary !== false) {
    const options = config.summary ?? {};
    const reserve = options.reserveTokens ?? Math.min(16_000, Math.floor(window * 0.15));
    const keepRecentTokens = options.keepRecentTokens ?? Math.min(20_000, Math.floor(window * 0.3));
    const maxOutputTokens = options.maxOutputTokens ?? DEFAULT_SUMMARY_MAX_OUTPUT_TOKENS;
    if (!(Number.isInteger(reserve) && reserve >= 0)) {
      fail('summary.reserveTokens must be a non-negative integer');
    }
    if (!isPositiveInteger(keepRecentTokens)) {
      fail('summary.keepRecentTokens must be a positive integer');
    }
    if (!isPositiveInteger(maxOutputTokens)) {
      fail('summary.maxOutputTokens must be a positive integer');
    }
    const inputWindowTokens =
      options.inputWindowTokens ?? (options.model ? DEFAULT_SUMMARY_INPUT_WINDOW_TOKENS : window);
    if (
      !isPositiveInteger(inputWindowTokens) ||
      inputWindowTokens <= maxOutputTokens + COMPACTION_MARGIN_TOKENS
    ) {
      fail(
        `summary.inputWindowTokens must be an integer above maxOutputTokens + ${COMPACTION_MARGIN_TOKENS}`,
      );
    }
    const thresholdTokens = window - maxOutput - reserve;
    if (thresholdTokens <= keepRecentTokens + COMPACTION_MARGIN_TOKENS) {
      fail(
        `the summary threshold (${thresholdTokens}) must exceed keepRecent (${keepRecentTokens}) + ${COMPACTION_MARGIN_TOKENS}; use a larger window (64k or more is advised)`,
      );
    }
    // On medium/smaller windows (e.g. 64k with 8k output, or 30k with 1k output) where the default
    // 0.72 ratio sits within the margin of level 3 yet >= 0.6 still fits cleanly, clamp the default
    // clear threshold to sit just under the margin while still rejecting genuinely cramped windows
    // (such as 32k/4k) and any explicit thresholdRatio that violates the margin.
    if (clear && !explicitClearRatio) {
      const maxAllowed = thresholdTokens - COMPACTION_MARGIN_TOKENS - 1;
      if (
        clear.thresholdTokens >= thresholdTokens - COMPACTION_MARGIN_TOKENS &&
        maxAllowed >= Math.floor(window * MIN_DEFAULT_CLEAR_RATIO)
      ) {
        clear = { ...clear, thresholdTokens: maxAllowed };
      }
    }
    if (clear && clear.thresholdTokens >= thresholdTokens - COMPACTION_MARGIN_TOKENS) {
      fail(
        `the clear threshold (${clear.thresholdTokens}) must be below the summary threshold (${thresholdTokens}) - ${COMPACTION_MARGIN_TOKENS}`,
      );
    }
    let sharedPrefix: ResolvedSharedPrefixCompaction | null = null;
    if (options.sharedPrefix !== undefined) {
      const sp = options.sharedPrefix;
      if (typeof sp !== 'object' || sp === null || typeof sp.isWarm !== 'function') {
        fail('summary.sharedPrefix.isWarm must be a function');
      }
      if (sp.model !== undefined && typeof sp.model.stream !== 'function') {
        fail('summary.sharedPrefix.model must be a ModelPort');
      }
      if (sp.prompt !== undefined && (typeof sp.prompt !== 'string' || sp.prompt.trim() === '')) {
        fail('summary.sharedPrefix.prompt must be a non-empty string');
      }
      sharedPrefix = {
        isWarm: sp.isWarm,
        model: sp.model ?? profile.model,
        ...(sp.prompt === undefined ? {} : { prompt: sp.prompt }),
        ...(sp.providerOptions === undefined ? {} : { providerOptions: sp.providerOptions }),
      };
    }
    summary = {
      model: options.model ?? profile.model,
      maxOutputTokens,
      inputWindowTokens,
      keepRecentTokens,
      thresholdTokens,
      sharedPrefix,
    };
  }
  return {
    contextWindowTokens: window,
    maxOutputTokensPerStep: maxOutput,
    clear,
    summary,
  };
}

/** For hosts: fail at startup, not on the first long conversation. */
export function assertValidCompaction(profile: Parameters<typeof resolveCompaction>[0]): void {
  resolveCompaction(profile);
}

// --- reading the history -------------------------------------------------------------------

/** The summary a `data-compaction` message carries, if it is one. */
export function compactionOf(message: UIMessage): CompactionData | null {
  for (const part of message.parts) {
    if (part.type !== 'data-compaction') continue;
    const parsed = compactionDataSchema.safeParse(part.data);
    if (parsed.success) return parsed.data;
  }
  return null;
}

/** The first JSON object in `text` that has an `activated` array of names, or null. */
function activatedInText(text: string): string[] | null {
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    // Walk to the matching brace, skipping braces inside JSON strings.
    let depth = 0;
    let inString = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (ch === '\\') i += 1;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}' && --depth === 0) {
        try {
          const parsed: unknown = JSON.parse(text.slice(start, i + 1));
          const names = namesOf(parsed);
          if (names) return names;
        } catch {
          // not JSON; try the next opening brace
        }
        break;
      }
    }
  }
  return null;
}

function namesOf(value: unknown): string[] | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const activated = (value as { activated?: unknown }).activated;
  return Array.isArray(activated)
    ? activated.filter((name): name is string => typeof name === 'string')
    : null;
}

/**
 * Tools a `tool_search` result activated (task 6 fixes what the tool returns; this is the one
 * place that reads it). The object is `{ activated: string[] }`, found in any of these shapes:
 * - the object itself;
 * - a string that is that object as JSON;
 * - a stored tool output wrapper `{ content, attachments?, details? }` whose `content` holds it;
 * - a string with that object as JSON somewhere in prose, the first one that has an `activated`
 *   array (text before and after it is ignored);
 * - an array of content parts `{ type: 'text', text }`, each part read as the string cases and the
 *   names of all parts joined.
 * Anything else activates nothing. Non-string names are dropped.
 */
export function activatedToolsOf(output: unknown): string[] {
  if (typeof output === 'string') return activatedInText(output) ?? [];
  const stored = readStoredOutput(output);
  if (stored !== null) return activatedInText(stored.content) ?? [];
  if (Array.isArray(output)) {
    const names = new Set<string>();
    for (const part of output) {
      if (typeof part !== 'object' || part === null) continue;
      const { type, text } = part as { type?: unknown; text?: unknown };
      if (type === 'text' && typeof text === 'string') {
        for (const name of activatedInText(text) ?? []) names.add(name);
      }
    }
    return [...names];
  }
  return namesOf(output) ?? [];
}

/** Tools activated by `tool_search` calls in these messages, in order of first activation. */
export function activatedToolsIn(messages: UIMessage[]): string[] {
  const names = new Set<string>();
  for (const message of messages) {
    for (const part of message.parts) {
      if (
        isToolUIPart(part) &&
        toolNameOf(part) === TOOL_SEARCH_TOOL_NAME &&
        part.state === 'output-available'
      ) {
        for (const name of activatedToolsOf(part.output)) names.add(name);
      }
    }
  }
  return [...names];
}

/**
 * The tools a model view has activated, in order of first activation: what a leading summary
 * marker carries, then what `tool_search` results in the messages activated. This is how the
 * kernel knows which deferred tools to show; it keeps no state of its own (design §5.3).
 */
export function activatedToolsInView(view: UIMessage[]): string[] {
  const names = new Set<string>();
  for (const message of view) {
    for (const name of compactionOf(message)?.activatedTools ?? []) names.add(name);
  }
  for (const name of activatedToolsIn(view)) names.add(name);
  return [...names];
}

/** The valid pinned `data-context` parts of `messages`, in order. */
function pinnedPartsIn(messages: UIMessage[]): PinnedContext[] {
  const found: PinnedContext[] = [];
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type !== 'data-context') continue;
      const context = contextDataSchema.safeParse(part.data);
      if (context.success && context.data.pin) {
        found.push({ ...context.data.pin, text: context.data.text });
      }
    }
  }
  return found;
}

/**
 * The version of each pinned key the model sees in a view, as the model sees it: what a leading summary marker
 * carries comes first, the messages after it override, and within a source the last one wins. A host compares
 * these with what it would send now, and sends a part again only when they differ (design §9.3).
 */
export function pinnedContextsInView(view: UIMessage[]): Map<string, string> {
  const versions = new Map<string, string>();
  for (const message of view) {
    for (const carried of compactionOf(message)?.pinnedContexts ?? []) {
      versions.set(carried.key, carried.version);
    }
  }
  for (const pin of pinnedPartsIn(view)) versions.set(pin.key, pin.version);
  return versions;
}

/**
 * The pinned contexts a new marker carries (design §9.3): per key the newest one among what the previous marker
 * carried and the parts of `compacted`, except keys the messages that stay raw (`kept`) already have, whatever
 * their version. A key keeps the place where it first appeared, so the order does not shuffle between markers.
 */
export function carriedPinnedContexts(args: {
  previous: CompactionData | null;
  compacted: UIMessage[];
  kept: UIMessage[];
}): PinnedContext[] {
  const newest = new Map<string, PinnedContext>();
  for (const pin of [...(args.previous?.pinnedContexts ?? []), ...pinnedPartsIn(args.compacted)]) {
    newest.set(pin.key, pin);
  }
  const stays = new Set(pinnedPartsIn(args.kept).map((pin) => pin.key));
  return [...newest.values()].filter((pin) => !stays.has(pin.key));
}

// --- level 2: clearing old results -------------------------------------------------------------

export interface ClearOutcome {
  messages: UIMessage[];
  /** Results and per-Turn contexts replaced by a placeholder. */
  cleared: number;
  /** Estimated tokens that saves. */
  savedTokens: number;
  /** Total non-exempt tool result slots present in `messages`. */
  totalSlots: number;
  /** Exclusive index in `slots` up to which tool results were cleared (`0..clearedUntilSlot - 1`). */
  clearedUntilSlot: number;
}

interface Slot {
  message: number;
  part: number;
}

/**
 * Results level 2 never clears and does not count among the newest `keepRecentResults`:
 * `tool_search` (its activation is read back from the history) and `load_skill` (a skill is an
 * instruction the model keeps following). Level 3 still summarizes both away with the rest.
 * `read_skill_reference` is not exempt: a reference can be cleared and read again.
 */
const isExemptFromClearing = (toolName: string) =>
  toolName === TOOL_SEARCH_TOOL_NAME || toolName === LOAD_SKILL_TOOL_NAME;

/**
 * Replaces old tool results with a placeholder in a copy of `messages` (design §7.2). The newest
 * `keepRecentResults` results always stay, `tool_search` and `load_skill` results are neither
 * counted nor cleared, and the `data-context` of earlier Turns goes the same way. Results of the Turn that starts at
 * `currentTurnStart` are only touched with `includeCurrentTurn`, which the caller asks for only
 * when clearing earlier Turns was not enough. When `lockedUntilSlot` is passed, replays that exact
 * slot boundary instead of sliding with `slots.length`, keeping the prompt prefix cache-stable
 * between batch clears (P0-2). Calls and their answers share one part, so nothing is split; the
 * stored messages are never changed.
 */
export function clearOldResults(
  messages: UIMessage[],
  options: {
    currentTurnStart: number;
    keepRecentResults: number;
    includeCurrentTurn: boolean;
    /** Replay a previously locked boundary (clear slots `0..lockedUntilSlot - 1` only). */
    lockedUntilSlot?: number;
  },
): ClearOutcome {
  const slots: Slot[] = [];
  messages.forEach((message, mi) => {
    message.parts.forEach((part, pi) => {
      if (!isToolUIPart(part) || !hasResult(part)) return;
      if (isExemptFromClearing(toolNameOf(part))) return;
      const body = part.state === 'output-error' ? part.errorText : part.output;
      if (body === CLEARED_RESULT) return;
      slots.push({ message: mi, part: pi });
    });
  });
  const clear = new Set<string>();
  let clearedUntilSlot = 0;
  if (options.lockedUntilSlot !== undefined) {
    const limit = Math.min(Math.max(0, options.lockedUntilSlot), slots.length);
    for (let i = 0; i < limit; i++) {
      const slot = slots[i] as Slot;
      clear.add(`${slot.message}:${slot.part}`);
    }
    clearedUntilSlot = limit;
  } else {
    const protectedFrom = Math.max(0, slots.length - options.keepRecentResults);
    slots.forEach((slot, i) => {
      if (i >= protectedFrom) return;
      if (slot.message >= options.currentTurnStart && !options.includeCurrentTurn) return;
      clear.add(`${slot.message}:${slot.part}`);
      clearedUntilSlot = i + 1;
    });
  }

  let cleared = 0;
  let savedTokens = 0;
  const placeholderTokens = estimateTextTokens(CLEARED_RESULT);
  const out = messages.map((message, mi) => {
    let changed = false;
    const parts = message.parts.map((part, pi) => {
      if (clear.has(`${mi}:${pi}`) && isToolUIPart(part)) {
        changed = true;
        cleared += 1;
        if (part.state === 'output-error') {
          savedTokens += estimateTextTokens(part.errorText) - placeholderTokens;
          return { ...part, errorText: CLEARED_RESULT } as Part;
        }
        // What an attachment was is left as words: its label, or a placeholder; the file itself goes.
        const output = (part as { output?: unknown }).output;
        const stored = readStoredOutput(output);
        const attachments = stored?.attachments ?? [];
        const replacement =
          attachments.length > 0
            ? [CLEARED_RESULT, ...attachments.map(labelOrPlaceholder)].join('\n')
            : CLEARED_RESULT;
        savedTokens += estimateToolOutputTokens(output) - estimateTextTokens(replacement);
        return { ...part, output: replacement } as Part;
      }
      if (mi < options.currentTurnStart && part.type === 'data-context') {
        const context = contextDataSchema.safeParse(part.data);
        // A pinned part is how the host knows what the model can see: it stays as it was.
        if (context.success && !context.data.pin && context.data.text !== CLEARED_CONTEXT) {
          changed = true;
          cleared += 1;
          savedTokens +=
            estimateTextTokens(context.data.text) - estimateTextTokens(CLEARED_CONTEXT);
          return { ...part, data: { text: CLEARED_CONTEXT } } as Part;
        }
      }
      return part;
    });
    return changed ? { ...message, parts } : message;
  });
  return {
    messages: out,
    cleared,
    savedTokens: Math.max(0, savedTokens),
    totalSlots: slots.length,
    clearedUntilSlot,
  };
}

// --- level 3: where to cut -------------------------------------------------------------------

/**
 * Where summary compaction cuts `body`: the index of the first message that stays raw, or null
 * when there is nothing to summarize. The messages after the cut hold at most `keepRecentTokens`
 * where that is possible. The cut prefers a Turn start; a Turn too long for that is cut at a Step,
 * that is, in front of an assistant message, which holds a call together with its results. A
 * reminder is never the first kept message. Only indexes after `from` qualify, so every cut
 * summarizes something.
 */
export function planCut(args: {
  body: UIMessage[];
  from: number;
  keepRecentTokens: number;
  reasoningReplay?: ReasoningReplay;
}): number | null {
  const { body, from, keepRecentTokens } = args;
  const replay = args.reasoningReplay ?? 'preserve';
  const turnStart = replay === 'current_turn' ? lastTurnStartIndex(body) : -1;
  const cost = body.map((message, index) => {
    if (replay === 'encrypted_only') {
      return estimateMessageTokens(message, { reasoning: 'encrypted_only' });
    }
    if (replay === 'current_turn') {
      return estimateMessageTokens(message, {
        reasoning: turnStart >= 0 && index < turnStart ? 'none' : 'all',
      });
    }
    return estimateMessageTokens(message);
  });
  const isCandidate = (i: number) =>
    i > from && (isTurnStart(body[i] as UIMessage) || body[i]?.role === 'assistant');
  const candidates: number[] = [];
  for (let i = from + 1; i < body.length; i++) if (isCandidate(i)) candidates.push(i);
  if (candidates.length === 0) return null;

  // Tokens kept when cutting in front of each index.
  const tail = new Array<number>(body.length + 1).fill(0);
  for (let i = body.length - 1; i >= 0; i--) tail[i] = (tail[i + 1] ?? 0) + (cost[i] ?? 0);

  const fitting = candidates.filter((i) => (tail[i] ?? 0) <= keepRecentTokens);
  if (fitting.length === 0) return candidates[candidates.length - 1] ?? null;
  const turnCut = fitting.find((i) => isTurnStart(body[i] as UIMessage));
  return turnCut ?? (fitting[0] as number);
}
