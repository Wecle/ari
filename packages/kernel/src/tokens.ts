import { isToolUIPart, type ModelMessage, type ProviderMetadata, type UIMessage } from 'ai';
import { hasText, readStoredOutput } from './attachments';
import {
  hasReasoningMetadata,
  lastTurnStartIndex,
  type ReasoningReplay,
  stringify,
  toolNameOf,
} from './messages';
import type { ModelErrorCode, ToolSpec, Usage } from './model-port';
import { compactionDataSchema, contextDataSchema, noticeDataSchema } from './parts';

/**
 * Token estimation without a tokenizer (design §7, §13). It is meant to err slightly high: a context
 * guessed too big only compacts a little early, one guessed too small gets rejected. Chinese counts
 * 1.05 tokens a character (calibrated against real gateway usage with safety headroom); plain ASCII
 * words a third of a token per character; and ASCII runs that look like identifiers, hashes,
 * base64, URLs or compact JSON (a run of 8 or more characters that holds a digit or is a quarter
 * punctuation) half a token per character, because a tokenizer splits those into many short pieces.
 * It is used for the size of new content on top of the provider's real usage, for a context nothing
 * has been measured for yet, and for the usage of model calls that never reported any.
 */

const ASCII_CHARS_PER_TOKEN = 3;
/** Runs of ids, hex, base64, urls and compact JSON: about two characters a token. */
const DENSE_ASCII_CHARS_PER_TOKEN = 2;
const DENSE_RUN_MIN_CHARS = 8;
const DENSE_RUN_PUNCTUATION_RATIO = 0.25;
const CJK_TOKENS_PER_CHAR = 1.05;
const OTHER_TOKENS_PER_CHAR = 1;
const EMOJI_TOKENS_PER_CHAR = 2;
const MESSAGE_OVERHEAD_TOKENS = 4;
/**
 * Measured on the real gateway (task 17-0): an image costs about its pixel count / 853 tokens. For a
 * 2048px long side that is about 2766 at 16:9, 3687 at 4:3 and 4916 for a square; 3700 is the 4:3 figure.
 */
export const IMAGE_TOKENS = 3700;
export const OTHER_FILE_TOKENS = 500;
const CONTEXT_WRAPPER_TOKENS = 12;

/** Han, kana, hangul, CJK symbols and punctuation, fullwidth forms, and the astral CJK extensions. */
function isCjk(code: number): boolean {
  return (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xa000 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xffef) ||
    (code >= 0x20000 && code <= 0x3ffff)
  );
}

const isPrintableNonSpaceAscii = (code: number) => code > 0x20 && code < 0x7f;
const isAsciiLetter = (code: number) =>
  (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
const isAsciiDigit = (code: number) => code >= 0x30 && code <= 0x39;

/** Tokens of a run of printable ASCII without whitespace. */
function asciiRunTokens(text: string, start: number, end: number): number {
  const length = end - start;
  if (length < DENSE_RUN_MIN_CHARS) return length / ASCII_CHARS_PER_TOKEN;
  let punctuation = 0;
  let digit = false;
  for (let i = start; i < end; i++) {
    const code = text.charCodeAt(i);
    if (isAsciiDigit(code)) digit = true;
    else if (!isAsciiLetter(code)) punctuation += 1;
  }
  const dense = digit || punctuation / length >= DENSE_RUN_PUNCTUATION_RATIO;
  return length / (dense ? DENSE_ASCII_CHARS_PER_TOKEN : ASCII_CHARS_PER_TOKEN);
}

export function estimateTextTokens(text: string): number {
  let tokens = 0;
  let runStart = -1;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (isPrintableNonSpaceAscii(code)) {
      if (runStart < 0) runStart = i;
      continue;
    }
    if (runStart >= 0) {
      tokens += asciiRunTokens(text, runStart, i);
      runStart = -1;
    }
    if (code < 0x80) {
      tokens += 1 / ASCII_CHARS_PER_TOKEN;
    } else {
      const point = text.codePointAt(i) ?? code;
      if (point > 0xffff) i += 1;
      if (isCjk(point)) tokens += CJK_TOKENS_PER_CHAR;
      else if (point > 0xffff) tokens += EMOJI_TOKENS_PER_CHAR;
      else tokens += OTHER_TOKENS_PER_CHAR;
    }
  }
  if (runStart >= 0) tokens += asciiRunTokens(text, runStart, text.length);
  return Math.ceil(tokens);
}

/**
 * Version of the output counter below, recorded with every settlement that used it (`outcome_detail`).
 * Change the version whenever a constant changes, so an old settlement can be told from a new one.
 */
export const STREAM_OUTPUT_ESTIMATOR_VERSION = 'stream-output-v1';

/**
 * Tokens per character of model output, by class of character. Settling what a user pays must not overcharge for
 * what they did not get, so these are the calibrated central values, not the deliberately high ones of
 * `estimateTextTokens`, which sizes a context before the call. Fitted on 42 single-step Agent replies of the
 * development database (38 Chinese-dominant, 4 mixed or English) against the output tokens their provider reported:
 * the median error is 0, 80% of the calls fall within -23%..+20%, and the largest error on the mixed ones is 20%.
 * There is no pure-English sample; the ASCII letter figure is the usual 4 characters a token. Settlements record
 * the version, so a later recalibration is told apart.
 */
export const STREAM_OUTPUT_TOKENS_PER_CHAR = {
  cjk: 0.85,
  asciiLetter: 0.25,
  digit: 0.5,
  asciiPunctuation: 1,
  whitespace: 0.2,
  otherNonAscii: 0.8,
  emoji: 2,
} as const;

/** Counts the output of one call by character class as it is forwarded; the classes make it additive over pieces. */
export function createStreamOutputCounter() {
  const counts = {
    cjk: 0,
    asciiLetter: 0,
    digit: 0,
    asciiPunctuation: 0,
    whitespace: 0,
    otherNonAscii: 0,
    emoji: 0,
  };
  return {
    add(text: string) {
      for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code < 0x80) {
          if (isAsciiLetter(code)) counts.asciiLetter += 1;
          else if (isAsciiDigit(code)) counts.digit += 1;
          else if (isPrintableNonSpaceAscii(code)) counts.asciiPunctuation += 1;
          else counts.whitespace += 1;
          continue;
        }
        const point = text.codePointAt(i) ?? code;
        if (point > 0xffff) i += 1;
        if (isCjk(point)) counts.cjk += 1;
        else if (point > 0xffff) counts.emoji += 1;
        else counts.otherNonAscii += 1;
      }
    },
    /** Whether anything at all was added. */
    get empty() {
      return Object.values(counts).every((count) => count === 0);
    },
    tokens() {
      let tokens = 0;
      for (const key of Object.keys(counts) as Array<keyof typeof counts>)
        tokens += counts[key] * STREAM_OUTPUT_TOKENS_PER_CHAR[key];
      return Math.ceil(tokens);
    },
  };
}

/** The tokens of `text` as model output, by the same counter. */
export function countStreamOutputTokens(text: string): number {
  const counter = createStreamOutputCounter();
  counter.add(text);
  return counter.tokens();
}

export function estimateJsonTokens(value: unknown): number {
  return estimateTextTokens(stringify(value));
}

type Part = UIMessage['parts'][number];

/** An image file costs IMAGE_TOKENS and any other file OTHER_FILE_TOKENS, wherever the file sits. */
export const estimateFileTokens = (mediaType: string) =>
  mediaType.startsWith('image/') ? IMAGE_TOKENS : OTHER_FILE_TOKENS;

const FILE_TOKENS_KEY = 'agentKernel';

/**
 * A file part whose host swaps it for text before every model call (a text file, say) costs what that text will,
 * which the kernel cannot know from the media type. The host that created the part says it here, in the part's
 * `providerMetadata`, and the estimate uses it in place of the flat price of the media type.
 */
export function fileTokensMetadata(tokens: number): ProviderMetadata {
  return { [FILE_TOKENS_KEY]: { tokens: Math.max(0, Math.ceil(tokens)) } };
}

function fileTokens(part: { mediaType: string; providerMetadata?: ProviderMetadata }): number {
  const hinted = part.providerMetadata?.[FILE_TOKENS_KEY]?.tokens;
  return typeof hinted === 'number' && Number.isFinite(hinted) && hinted >= 0
    ? hinted
    : estimateFileTokens(part.mediaType);
}

/**
 * What a stored tool output costs the model: for a stored wrapper (`{ content, attachments?, details? }`),
 * only the text of `content` plus each attachment by media type and label (`details` and attachment URLs
 * are never sent to the model, so they cost 0); anything else as JSON, which for a plain string is its text.
 */
export function estimateToolOutputTokens(output: unknown): number {
  const stored = readStoredOutput(output);
  if (stored === null) return estimateJsonTokens(output);
  return (stored.attachments ?? []).reduce(
    (n, attachment) =>
      n +
      estimateFileTokens(attachment.mediaType) +
      (hasText(attachment.label) ? estimateTextTokens(attachment.label) : 0),
    estimateTextTokens(stored.content),
  );
}

export type ReasoningTokenMode = 'all' | 'encrypted_only' | 'none';

function estimatePart(part: Part, reasoning: ReasoningTokenMode): number {
  if (part.type === 'text') return estimateTextTokens(part.text);
  if (part.type === 'reasoning') {
    if (reasoning === 'none') return 0;
    if (reasoning === 'encrypted_only' && !hasReasoningMetadata(part)) return 0;
    return estimateTextTokens(part.text);
  }
  if (isToolUIPart(part)) {
    let tokens = estimateTextTokens(toolNameOf(part)) + MESSAGE_OVERHEAD_TOKENS;
    if (part.input !== undefined) tokens += estimateJsonTokens(part.input);
    if (part.state === 'output-available') tokens += estimateToolOutputTokens(part.output);
    else if (part.state === 'output-error') tokens += estimateTextTokens(part.errorText);
    return tokens;
  }
  if (part.type === 'file') return fileTokens(part);
  if (part.type === 'data-compaction') {
    const data = compactionDataSchema.safeParse(part.data);
    return data.success
      ? (data.data.pinnedContexts ?? []).reduce(
          (n, carried) => n + estimateTextTokens(carried.text) + CONTEXT_WRAPPER_TOKENS,
          estimateTextTokens(data.data.summary),
        )
      : 0;
  }
  if (part.type === 'data-notice') {
    const data = noticeDataSchema.safeParse(part.data);
    return data.success ? estimateTextTokens(data.data.text) : 0;
  }
  if (part.type === 'data-context') {
    const data = contextDataSchema.safeParse(part.data);
    return data.success ? estimateTextTokens(data.data.text) + CONTEXT_WRAPPER_TOKENS : 0;
  }
  return 0;
}

const caches: Record<ReasoningTokenMode, WeakMap<UIMessage, number>> = {
  all: new WeakMap<UIMessage, number>(),
  encrypted_only: new WeakMap<UIMessage, number>(),
  none: new WeakMap<UIMessage, number>(),
};

/**
 * What one message costs the model under the given reasoning counting mode (default `'all'`).
 * Messages are treated as immutable, so the result is cached per object and mode.
 */
export function estimateMessageTokens(
  message: UIMessage,
  options?: { reasoning?: ReasoningTokenMode },
): number {
  const mode: ReasoningTokenMode = options?.reasoning ?? 'all';
  const cache = caches[mode];
  let tokens = cache.get(message);
  if (tokens === undefined) {
    tokens =
      MESSAGE_OVERHEAD_TOKENS + message.parts.reduce((n, part) => n + estimatePart(part, mode), 0);
    cache.set(message, tokens);
  }
  return tokens;
}

export function estimateMessagesTokens(
  messages: UIMessage[],
  options?: { reasoningReplay?: ReasoningReplay },
): number {
  const replay = options?.reasoningReplay ?? 'preserve';
  if (replay === 'preserve') {
    return messages.reduce((n, message) => n + estimateMessageTokens(message), 0);
  }
  if (replay === 'encrypted_only') {
    return messages.reduce(
      (n, message) => n + estimateMessageTokens(message, { reasoning: 'encrypted_only' }),
      0,
    );
  }
  const turnStart = lastTurnStartIndex(messages);
  return messages.reduce(
    (n, message, index) =>
      n +
      estimateMessageTokens(message, {
        reasoning: turnStart >= 0 && index < turnStart ? 'none' : 'all',
      }),
    0,
  );
}

export function estimateToolSpecsTokens(specs: ToolSpec[]): number {
  return specs.reduce(
    (n, spec) =>
      n +
      estimateTextTokens(spec.name) +
      estimateTextTokens(spec.description) +
      estimateJsonTokens(spec.inputSchema),
    0,
  );
}

function estimateModelContent(content: ModelMessage['content']): number {
  if (typeof content === 'string') return estimateTextTokens(content);
  let tokens = 0;
  for (const part of content as { type: string; [key: string]: unknown }[]) {
    switch (part.type) {
      case 'text':
      case 'reasoning':
        tokens += estimateTextTokens(String(part.text ?? ''));
        break;
      case 'tool-call':
        tokens += estimateTextTokens(String(part.toolName ?? '')) + estimateJsonTokens(part.input);
        break;
      case 'tool-result': {
        const output = part.output as { type?: unknown; value?: unknown } | undefined;
        tokens +=
          output?.type === 'content' && Array.isArray(output.value)
            ? estimateModelContent(output.value as ModelMessage['content'])
            : estimateJsonTokens(output?.value ?? output);
        break;
      }
      case 'image':
        tokens += IMAGE_TOKENS;
        break;
      case 'file':
        tokens += estimateFileTokens(String(part.mediaType ?? ''));
        break;
      default:
        tokens += estimateJsonTokens(part);
    }
  }
  return tokens;
}

/** What a request that went to the model cost in input: system, tool schemas and every message. */
export function estimateRequestTokens(req: {
  system: string;
  tools: ToolSpec[];
  messages: ModelMessage[];
}): number {
  return (
    estimateTextTokens(req.system) +
    estimateToolSpecsTokens(req.tools) +
    req.messages.reduce(
      (n, message) => n + MESSAGE_OVERHEAD_TOKENS + estimateModelContent(message.content),
      0,
    )
  );
}

export function zeroUsage(): Usage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
  };
}

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    ...(a.usageSource || b.usageSource ? { usageSource: 'unknown' as const } : {}),
    ...(a.totalTokens !== undefined || b.totalTokens !== undefined
      ? {
          totalTokens:
            (a.totalTokens ?? a.inputTokens + a.outputTokens) +
            (b.totalTokens ?? b.inputTokens + b.outputTokens),
        }
      : {}),
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
  };
}

/**
 * Usage of a model call that ended without a `finish` event, so the provider reported none. Input
 * is the whole request; output is whatever had arrived (`reasoningText` is the part of it spent
 * thinking). Always an estimate, never to be mixed with the provider's own figures.
 */
export function estimateAbandonedCallUsage(args: {
  request: { system: string; tools: ToolSpec[]; messages: ModelMessage[] };
  outputTokens: number;
  reasoningTokens: number;
}): Usage {
  return {
    ...zeroUsage(),
    inputTokens: estimateRequestTokens(args.request),
    outputTokens: args.outputTokens,
    reasoningTokens: args.reasoningTokens,
  };
}

/** How a model call stopped without a `finish` event. */
export type UnfinishedEnd =
  | 'idle_timeout'
  | 'aborted'
  /** The stream closed without saying how the call ended. */
  | 'closed'
  /** The port threw instead of returning an error event. */
  | 'threw'
  | ModelErrorCode;

/**
 * Whether a call that never reported usage may still have been billed (design §13): once the
 * provider streamed anything it started work, and a dropped connection, an idle timeout or an
 * abort leaves it running or finished on its side. A refusal that arrived before any output
 * (rate limit, auth, invalid request, context overflow, a plain server error) did no work.
 */
export function mayHaveBeenBilled(sawEvent: boolean, end: UnfinishedEnd): boolean {
  if (sawEvent) return true;
  return (
    end === 'idle_timeout' ||
    end === 'aborted' ||
    end === 'closed' ||
    end === 'transport' ||
    end === 'timeout'
  );
}
