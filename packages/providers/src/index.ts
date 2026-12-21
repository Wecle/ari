import { AsyncLocalStorage } from 'node:async_hooks';
import { createAnthropic } from '@ai-sdk/anthropic';
import { getModelCapabilities } from '@ai-sdk/anthropic/internal';
import { createGoogle } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import {
  fromAiSdk,
  type ModelPort,
  type ModelStreamEvent,
  type ReasoningReplay,
  type ToolResultMedia,
} from '@wecle/ari-kernel';
import {
  type AriConfig,
  type AuthContext,
  type ConfigStore,
  type CredentialStore,
  getEffectiveProvider,
  type ProviderDefinition,
  type ResolvedActiveModel,
  resolveActiveModel,
  resolveProviderAuth,
  type WireApi,
} from '@wecle/ari-runtime/auth';

export type ProviderReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type ProviderReasoningSummary = 'auto' | 'concise' | 'detailed' | 'off';

export interface BuildModelPortOptions {
  /** Optional custom fetch implementation (primarily for tests). */
  fetch?: typeof fetch;
  /** Optional default reasoning effort for supported providers (Anthropic, OpenAI Responses, Chat). */
  reasoningEffort?: ProviderReasoningEffort;
  /** Optional reasoning summary mode for OpenAI Responses (`'auto'` by default when unset). */
  reasoningSummary?: ProviderReasoningSummary;
  /** Invoked whenever an upstream SSE keep-alive heartbeat frame is observed on the stream. */
  onKeepAlive?: () => void;
}

export interface BuildGatewayModelPortOptions extends BuildModelPortOptions {
  wireApi: WireApi;
  baseUrl: string;
  modelId: string;
  /** Credential token sent to the gateway (optional if `fetch` or `headers` already injects auth). */
  apiKey?: string;
  /** `'oauth'` sends `Authorization: Bearer` even on Anthropic/Google endpoints (useful for host JWT gateways). */
  authType?: 'api_key' | 'oauth';
  /** Optional static headers attached to every upstream request. */
  headers?: Record<string, string>;
  /** Optional provider identifier used for protocol heuristics (e.g. Claude over Chat Completions). */
  providerId?: string;
  /** Override whether Anthropic prompt caching is injected (defaults to protocol heuristic). */
  cacheControl?: boolean;
}

export interface ResolveReasoningReplayInput {
  providerId?: string;
  wireApi?: WireApi;
  modelId?: string;
  override?: ReasoningReplay;
}

export interface AnthropicCacheControlInput {
  providerId?: string;
  wireApi?: WireApi;
  modelId?: string;
}

const EPHEMERAL_CACHE_CONTROL = { type: 'ephemeral' } as const;
const CACHE_FALLBACK_TTL_MS = 30 * 60_000;
const CACHE_FALLBACK_MAX_ENTRIES = 2_000;
const DEFAULT_UNKNOWN_ANTHROPIC_MAX_OUTPUT_TOKENS = 4_096;
const MIN_ANTHROPIC_THINKING_BUDGET = 1_024;
const MIN_ANTHROPIC_OUTPUT_RESERVE = 256;
const ANTHROPIC_THINKING_BUDGETS: Record<Exclude<ProviderReasoningEffort, 'none'>, number> = {
  low: 2_048,
  medium: 8_192,
  high: 16_384,
  xhigh: 16_384,
  max: 16_384,
};

const NON_CACHE_400_PATTERN =
  /context[_ ]?(?:length|window)|prompt is too long|input length|input is too long|request too large|payload too large|too many tokens|maximum context|token limit|exceeds? the (?:model|max)|moderation|content[_ ]?(?:policy|filter)|data_inspection_failed|inappropriate content|prohibited_content|harm_category|\bunsafe\b|safety|违规|敏感|审核|invalid_api_key|authentication|unauthorized/i;
const CACHE_CONTROL_ERROR_PATTERN = /cache[_ ]?control/i;
const ANTHROPIC_THINKING_ERROR_PATTERN =
  /\b(?:thinking|budget[_ ]?tokens)\b|output[_ ]?config\.effort|['"`](?:adaptive|effort|summarized|display)['"`]|adaptive\s+thinking/i;
const SYSTEM_ARRAY_CONTENT_ERROR_PATTERN =
  /messages(?:\[0\]|\.0)\.content|(?:messages(?:\[0\]|\.0)|system)[^.\n]{0,60}(?:content[^.\n]{0,40}string|expected a string|must be a string)|(?:expected a string|must be a string)[^.\n]{0,60}(?:messages(?:\[0\]|\.0)|system)/i;
const GENERIC_UNSUPPORTED_PARAM_PATTERN =
  /(?:unknown|unrecognized|unsupported|unexpected|extra)\s+(?:parameter|field|argument|property)|extra inputs are not permitted|additional properties are not allowed|check the model parameters|invalid model parameters/i;
const UNRELATED_PARAM_HINT_PATTERN =
  /\b(?:image_url|input_image|video_url|audio|reasoning|reasoning_effort|response_format|json_schema|strict|max_tokens|max_output_tokens|tool_choice|temperature|top_p|seed)\b/i;

interface StreamCallContext {
  cacheRetention?: 'default' | 'none';
  injectedAnthropicCacheControl?: boolean;
  injectedAnthropicThinking?: boolean;
}

interface DegradedScopeEntry {
  cacheControl: boolean;
  anthropicThinking: boolean;
  expiresAt: number;
}

const streamCallStore = new AsyncLocalStorage<StreamCallContext>();
const streamActivitySink = new AsyncLocalStorage<{ emit: () => void }>();
const degradedScopes = new Map<string, DegradedScopeEntry>();

/** Clears the in-process 400/422 gateway parameter degradation cache (intended for tests). */
export function resetProviderCompatibilityCache(): void {
  degradedScopes.clear();
}

function readDegradedScope(scopeKey: string): DegradedScopeEntry | undefined {
  const entry = degradedScopes.get(scopeKey);
  if (!entry) return undefined;
  if (Date.now() >= entry.expiresAt) {
    degradedScopes.delete(scopeKey);
    return undefined;
  }
  return entry;
}

function markScopeDegraded(
  scopeKey: string,
  patch: { cacheControl?: boolean; anthropicThinking?: boolean },
): void {
  const prev = readDegradedScope(scopeKey);
  if (degradedScopes.size >= CACHE_FALLBACK_MAX_ENTRIES && !prev) {
    const oldestKey = degradedScopes.keys().next().value;
    if (oldestKey !== undefined) degradedScopes.delete(oldestKey);
  }
  degradedScopes.set(scopeKey, {
    cacheControl: Boolean(prev?.cacheControl || patch.cacheControl),
    anthropicThinking: Boolean(prev?.anthropicThinking || patch.anthropicThinking),
    expiresAt: Date.now() + CACHE_FALLBACK_TTL_MS,
  });
}

function isCacheControlRejectedError(bodyText: string, convertedSystemToArray: boolean): boolean {
  if (NON_CACHE_400_PATTERN.test(bodyText)) return false;
  if (CACHE_CONTROL_ERROR_PATTERN.test(bodyText)) return true;
  if (convertedSystemToArray && SYSTEM_ARRAY_CONTENT_ERROR_PATTERN.test(bodyText)) return true;
  return (
    GENERIC_UNSUPPORTED_PARAM_PATTERN.test(bodyText) && !UNRELATED_PARAM_HINT_PATTERN.test(bodyText)
  );
}

function isAnthropicThinkingRejectedError(bodyText: string): boolean {
  if (NON_CACHE_400_PATTERN.test(bodyText)) return false;
  if (ANTHROPIC_THINKING_ERROR_PATTERN.test(bodyText)) return true;
  if (/\boutput[_ ]?config\b/i.test(bodyText) && !/\b(?:format|json_schema)\b/i.test(bodyText)) {
    return true;
  }
  return (
    GENERIC_UNSUPPORTED_PARAM_PATTERN.test(bodyText) && !UNRELATED_PARAM_HINT_PATTERN.test(bodyText)
  );
}

function stripInjectedAnthropicThinking(payload: Record<string, unknown>): Record<string, unknown> {
  const next = { ...payload };
  delete next.thinking;
  if (
    next.output_config &&
    typeof next.output_config === 'object' &&
    !Array.isArray(next.output_config)
  ) {
    const nextOutput = { ...(next.output_config as Record<string, unknown>) };
    delete nextOutput.effort;
    if (Object.keys(nextOutput).length > 0) {
      next.output_config = nextOutput;
    } else {
      delete next.output_config;
    }
  }
  return next;
}

function createSseFrameDecoder() {
  const decoder = new TextDecoder();
  let pending = '';
  let afterCarriageReturn = false;

  return (chunk?: Uint8Array): string[] => {
    const text = decoder.decode(chunk, { stream: chunk !== undefined });
    if (chunk !== undefined && !text) return [];
    const joined = afterCarriageReturn && text.startsWith('\n') ? text.slice(1) : text;
    afterCarriageReturn = text.endsWith('\r');
    const normalized = joined.replace(/\r\n?/g, '\n');
    pending += normalized;
    if (chunk !== undefined && !normalized.includes('\n')) return [];
    const frames = pending.split('\n\n');
    pending = frames.pop() ?? '';
    if (chunk === undefined && pending) {
      frames.push(pending);
      pending = '';
    }
    return frames;
  };
}

function isCommentKeepAlive(event: string): boolean {
  const lines = event
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.length > 0 && lines.every((line) => line.startsWith(':'));
}

function parseSseJsonFrame(event: string): Record<string, unknown> | undefined {
  const dataLines = event
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart());
  if (dataLines.length === 0) return undefined;
  const raw = dataLines.join('\n').trim();
  if (!raw || raw === '[DONE]') return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function isAnthropicKeepAliveFrame(frame: Record<string, unknown>): boolean {
  return frame.type === 'ping';
}

function isResponsesKeepAliveFrame(frame: Record<string, unknown>): boolean {
  return frame.type === 'response.output_text.delta' && typeof frame.item_id !== 'string';
}

function isChatKeepAliveFrame(frame: Record<string, unknown>): boolean {
  if (frame.error != null || frame.usage != null) return false;
  if (!Array.isArray(frame.choices)) return false;
  if (frame.choices.length === 0) return true;
  return frame.choices.every((choice) => {
    if (!choice || typeof choice !== 'object') return false;
    const record = choice as Record<string, unknown>;
    if (record.finish_reason != null) return false;
    const delta = record.delta;
    if (delta == null) return true;
    if (typeof delta !== 'object') return false;
    const d = delta as Record<string, unknown>;
    if (typeof d.role === 'string' && d.role.length > 0) return false;
    if (typeof d.content === 'string' && d.content.length > 0) return false;
    if (typeof d.reasoning_content === 'string' && d.reasoning_content.length > 0) return false;
    if (typeof d.reasoning === 'string' && d.reasoning.length > 0) return false;
    if (Array.isArray(d.tool_calls) && d.tool_calls.length > 0) return false;
    if (d.function_call != null || d.audio != null) return false;
    return true;
  });
}

function observeSseKeepAlives(
  wireApi: WireApi,
  transport: typeof fetch,
  onKeepAlive?: () => void,
): typeof fetch {
  return async (input, init) => {
    const response = await transport(input, init);
    if (!response.body || !response.headers.get('content-type')?.includes('event-stream')) {
      return response;
    }
    const sink = streamActivitySink.getStore();
    // OpenAI Responses keep-alive frames must be stripped even without an active sink so AI SDK
    // schema validation does not choke on item_id-less synthetic keep-alive deltas.
    if (!sink && !onKeepAlive && wireApi !== 'openai-responses') {
      return response;
    }
    const frames = createSseFrameDecoder();
    if (wireApi === 'openai-responses') {
      const encoder = new TextEncoder();
      const pass = (events: string[], controller: TransformStreamDefaultController<Uint8Array>) => {
        for (const event of events) {
          if (isCommentKeepAlive(event)) {
            onKeepAlive?.();
            sink?.emit();
            continue;
          }
          const frame = parseSseJsonFrame(event);
          if (frame && isResponsesKeepAliveFrame(frame)) {
            onKeepAlive?.();
            sink?.emit();
            continue;
          }
          controller.enqueue(encoder.encode(`${event}\n\n`));
        }
      };
      const body = response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            pass(frames(chunk), controller);
          },
          flush(controller) {
            pass(frames(), controller);
          },
        }),
      );
      return new Response(body, response);
    }

    const inspect = (events: string[]) => {
      for (const event of events) {
        if (isCommentKeepAlive(event)) {
          onKeepAlive?.();
          sink?.emit();
          continue;
        }
        const frame = parseSseJsonFrame(event);
        if (!frame) continue;
        if (
          (wireApi === 'anthropic-messages' && isAnthropicKeepAliveFrame(frame)) ||
          (wireApi === 'chat-completions' && isChatKeepAliveFrame(frame))
        ) {
          onKeepAlive?.();
          sink?.emit();
        }
      }
    };
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          inspect(frames(chunk));
          controller.enqueue(chunk);
        },
        flush() {
          inspect(frames());
        },
      }),
    );
    return new Response(body, response);
  };
}

/**
 * Wraps a `ModelPort` so SSE keep-alive heartbeats observed on Anthropic Messages, OpenAI
 * Responses, Chat Completions, or SSE comment streams surface immediately as `{ type: 'activity' }`
 * events, refreshing the kernel's first-event watchdog without counting as visible output.
 */
export function withKeepAliveActivity(port: ModelPort): ModelPort {
  const ACTIVITY = Symbol('activity');
  return {
    async *stream(req): AsyncGenerator<ModelStreamEvent> {
      let activityPending = false;
      let wakeActivity: (() => void) | undefined;
      let closed = false;
      const sink = {
        emit() {
          if (closed) return;
          activityPending = true;
          const wake = wakeActivity;
          wakeActivity = undefined;
          wake?.();
        },
      };
      const iterator = streamActivitySink.run(sink, () => port.stream(req)[Symbol.asyncIterator]());
      let nextPromise: Promise<IteratorResult<ModelStreamEvent>> | undefined;
      let finished = false;
      try {
        while (true) {
          if (activityPending) {
            activityPending = false;
            yield { type: 'activity' };
            continue;
          }
          nextPromise ??= streamActivitySink.run(sink, () => iterator.next());
          const activityPromise = new Promise<typeof ACTIVITY>((resolve) => {
            wakeActivity = () => resolve(ACTIVITY);
          });
          const winner = await Promise.race([nextPromise, activityPromise]);
          wakeActivity = undefined;
          if (winner === ACTIVITY) {
            activityPending = false;
            yield { type: 'activity' };
            continue;
          }
          nextPromise = undefined;
          if (winner.done) {
            finished = true;
            return;
          }
          activityPending = false;
          yield winner.value;
        }
      } finally {
        closed = true;
        wakeActivity = undefined;
        if (!finished) {
          void Promise.resolve(iterator.return?.()).catch(() => undefined);
        }
      }
    },
  };
}

function hasImagePart(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false;
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const content = (msg as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      const type = (part as { type?: unknown }).type;
      if (type === 'image_url' || type === 'input_image') return true;
    }
  }
  return false;
}

function isAgentInitiated(messages: unknown): boolean {
  if (!Array.isArray(messages) || messages.length === 0) return false;
  const last = messages[messages.length - 1] as { role?: unknown } | undefined;
  return last?.role !== 'user';
}

function rewriteBaseUrl(rawUrl: string, initialBase: string, freshBase: string): string {
  const from = initialBase.replace(/\/+$/, '');
  const to = freshBase.replace(/\/+$/, '');
  if (from === to) return rawUrl;
  return rawUrl.startsWith(from) ? `${to}${rawUrl.slice(from.length)}` : rawUrl;
}

/**
 * `@ai-sdk/anthropic`'s internal `getModelCapabilities(this.modelId)` is case-sensitive, so mixed-case
 * gateway aliases like `Claude-Opus-4-7-C-Max` or `Claude-Opus-5-5-C-Max` would otherwise look
 * unknown (`maxOutputTokens: 4096`, `supportsAdaptiveThinking: false`, `rejectsBudgetThinking: false`).
 * Give the SDK a lowercase id when recognized and restore the exact wire `modelId` in fetch.
 */
function resolveAnthropicSdkModelId(modelId: string): string {
  const lower = modelId.toLowerCase();
  if (lower === modelId) return modelId;
  return getModelCapabilities(lower).isKnownModel ? lower : modelId;
}

function resolveAnthropicThinkingPatch(input: {
  modelId: string;
  reasoningEffort?: ProviderReasoningEffort;
  existingAnthropic: Record<string, unknown>;
  maxOutputTokens?: number;
  cacheRetention?: 'default' | 'none';
  thinkingDegraded: boolean;
}): { thinking?: Record<string, unknown>; effort?: string } | undefined {
  if (
    input.thinkingDegraded ||
    input.existingAnthropic.thinking !== undefined ||
    input.existingAnthropic.effort !== undefined
  ) {
    return undefined;
  }
  const caps = getModelCapabilities(input.modelId.toLowerCase());
  const effort = input.reasoningEffort;

  if (effort !== undefined) {
    if (effort === 'none') {
      if (caps.supportsBetweenToolsThinking) {
        return { thinking: { type: 'between_tools' } };
      }
      if (caps.rejectsThinkingDisabled) {
        return {
          thinking: { type: 'adaptive', display: 'summarized' },
          effort: 'low',
        };
      }
      return { thinking: { type: 'disabled' } };
    }
    if (caps.supportsAdaptiveThinking) {
      const providerEffort = effort === 'xhigh' && !caps.supportsXhighEffort ? 'max' : effort;
      return {
        thinking: { type: 'adaptive', display: 'summarized' },
        effort: providerEffort,
      };
    }
    const targetBudget = ANTHROPIC_THINKING_BUDGETS[effort];
    const effectiveCap =
      input.maxOutputTokens !== undefined
        ? caps.isKnownModel
          ? Math.min(input.maxOutputTokens, caps.maxOutputTokens)
          : input.maxOutputTokens
        : caps.isKnownModel
          ? caps.maxOutputTokens
          : DEFAULT_UNKNOWN_ANTHROPIC_MAX_OUTPUT_TOKENS;
    if (effectiveCap >= MIN_ANTHROPIC_THINKING_BUDGET + MIN_ANTHROPIC_OUTPUT_RESERVE) {
      const budgetTokens = Math.max(
        MIN_ANTHROPIC_THINKING_BUDGET,
        Math.min(
          targetBudget,
          Math.floor(effectiveCap * 0.75),
          effectiveCap - MIN_ANTHROPIC_OUTPUT_RESERVE,
        ),
      );
      return { thinking: { type: 'enabled', budgetTokens } };
    }
    return undefined;
  }

  // Models that always use adaptive thinking (Opus 4.7+, Opus 5.5, Sonnet 5.5) default to
  // `display: "omitted"`, withholding thinking text until completion and risking idle timeouts
  // during long reasoning steps. Opt into `display: "summarized"` for normal interactive turns.
  if (
    input.cacheRetention !== 'none' &&
    caps.supportsAdaptiveThinking &&
    caps.rejectsBudgetThinking
  ) {
    return { thinking: { type: 'adaptive', display: 'summarized' } };
  }
  return undefined;
}

/**
 * Normalizes an Anthropic-compatible base URL: strips trailing slashes, and appends `/v1` when the
 * URL is a bare origin (`https://api.anthropic.com`, `https://gateway.example.com`) with no path,
 * matching Anthropic SDK's `ANTHROPIC_BASE_URL` convention and common gateway root URLs while
 * preserving explicit subpaths such as `/v1` or `/anthropic/v1`.
 */
export function normalizeAnthropicBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  try {
    const parsed = new URL(trimmed);
    if ((parsed.pathname === '' || parsed.pathname === '/') && !parsed.search && !parsed.hash) {
      return `${trimmed}/v1`;
    }
  } catch {
    // Fall back to trimmed input when baseUrl is not a full URL.
  }
  return trimmed;
}

/**
 * Enables Anthropic-style `cache_control: { type: 'ephemeral' }` breakpoints for Anthropic Messages
 * models and for Claude / Anthropic models routed through OpenAI-compatible Chat Completions.
 */
export function shouldEnableAnthropicCacheControl(input: AnthropicCacheControlInput = {}): boolean {
  if (input.wireApi === 'anthropic-messages') return true;
  if (input.wireApi !== undefined && input.wireApi !== 'chat-completions') return false;
  return /\bclaude\b|anthropic/i.test(`${input.providerId ?? ''} ${input.modelId ?? ''}`);
}

function attachCacheControlToMessage(message: Record<string, unknown>): {
  message: Record<string, unknown>;
  applied: boolean;
  convertedStringToArray: boolean;
} {
  const content = message.content;
  if (typeof content === 'string') {
    if (content.length === 0) {
      return { message, applied: false, convertedStringToArray: false };
    }
    return {
      message: {
        ...message,
        content: [{ type: 'text', text: content, cache_control: EPHEMERAL_CACHE_CONTROL }],
      },
      applied: true,
      convertedStringToArray: true,
    };
  }
  if (!Array.isArray(content) || content.length === 0) {
    return { message, applied: false, convertedStringToArray: false };
  }
  let targetIndex = -1;
  for (let i = content.length - 1; i >= 0; i--) {
    const part = content[i];
    if (part && typeof part === 'object' && (part as { type?: unknown }).type === 'text') {
      targetIndex = i;
      break;
    }
  }
  if (targetIndex < 0) {
    for (let i = content.length - 1; i >= 0; i--) {
      const part = content[i];
      if (part && typeof part === 'object') {
        targetIndex = i;
        break;
      }
    }
  }
  if (targetIndex < 0) {
    return { message, applied: false, convertedStringToArray: false };
  }
  const nextContent = content.slice();
  nextContent[targetIndex] = {
    ...(content[targetIndex] as Record<string, unknown>),
    cache_control: EPHEMERAL_CACHE_CONTROL,
  };
  return {
    message: { ...message, content: nextContent },
    applied: true,
    convertedStringToArray: false,
  };
}

/**
 * Attaches Anthropic-compatible `cache_control: { type: 'ephemeral' }` breakpoints to a Chat
 * Completions request body on the system message, the last user message, and the last tool
 * definition.
 */
function applyChatCacheControlBreakpoints(args: Record<string, unknown>): {
  body: Record<string, unknown>;
  applied: boolean;
  convertedSystemToArray: boolean;
} {
  let changed = false;
  let convertedSystemToArray = false;
  let nextMessages: unknown[] | undefined;
  if (Array.isArray(args.messages) && args.messages.length > 0) {
    const cloned = args.messages.slice();
    // 1. Last system message (normally index 0).
    for (let i = cloned.length - 1; i >= 0; i--) {
      const msg = cloned[i];
      if (msg && typeof msg === 'object' && (msg as { role?: unknown }).role === 'system') {
        const res = attachCacheControlToMessage(msg as Record<string, unknown>);
        if (res.applied) {
          cloned[i] = res.message;
          changed = true;
          if (res.convertedStringToArray) convertedSystemToArray = true;
        }
        break;
      }
    }
    // 2. Last user message.
    for (let i = cloned.length - 1; i >= 0; i--) {
      const msg = cloned[i];
      if (msg && typeof msg === 'object' && (msg as { role?: unknown }).role === 'user') {
        const res = attachCacheControlToMessage(msg as Record<string, unknown>);
        if (res.applied) {
          cloned[i] = res.message;
          changed = true;
        }
        break;
      }
    }
    if (changed) nextMessages = cloned;
  }

  let nextTools: unknown[] | undefined;
  if (Array.isArray(args.tools) && args.tools.length > 0) {
    const lastIdx = args.tools.length - 1;
    const lastTool = args.tools[lastIdx];
    if (lastTool && typeof lastTool === 'object') {
      nextTools = args.tools.slice();
      nextTools[lastIdx] = {
        ...(lastTool as Record<string, unknown>),
        cache_control: EPHEMERAL_CACHE_CONTROL,
      };
      changed = true;
    }
  }

  if (!changed) {
    return { body: args, applied: false, convertedSystemToArray: false };
  }
  return {
    body: {
      ...args,
      ...(nextMessages ? { messages: nextMessages } : {}),
      ...(nextTools ? { tools: nextTools } : {}),
    },
    applied: true,
    convertedSystemToArray,
  };
}

/**
 * Resolves the protocol-appropriate `ReasoningReplay` policy for an active provider/model:
 * - Explicit `override` always wins.
 * - `'openai-responses'` replays only encrypted/metadata-bearing reasoning items (`'encrypted_only'`).
 * - `'anthropic-messages'` uses `'encrypted_only'` so signed `thinking` / `redacted_thinking` blocks
 *   carrying `providerMetadata.anthropic` are preserved while unsigned plaintext reasoning (e.g. from
 *   prior Chat Completions turns or switched models) is omitted instead of triggering upstream 400s.
 * - `'google-generative-ai'` defaults to `'preserve'`.
 * - Claude / Anthropic routed over OpenAI-compatible Chat Completions uses `'encrypted_only'`
 *   because gateways stream unsigned plaintext `reasoning_content` without Anthropic signatures.
 * - DeepSeek V4 / Messages on Chat Completions uses `'preserve'` to keep cross-turn KV-cache intact.
 * - All other Chat Completions models (DeepSeek R1/V3.2, Qwen, GLM, Kimi, etc.) use `'current_turn'`
 *   to keep reasoning across intra-turn tool steps while dropping historical turns.
 */
export function resolveReasoningReplay(input: ResolveReasoningReplayInput = {}): ReasoningReplay {
  if (input.override !== undefined) return input.override;
  if (input.wireApi === 'openai-responses' || input.wireApi === 'anthropic-messages') {
    return 'encrypted_only';
  }
  if (input.wireApi === 'google-generative-ai') {
    return 'preserve';
  }
  const id = `${input.providerId ?? ''} ${input.modelId ?? ''}`;
  if (/\bclaude\b|anthropic/i.test(id)) {
    return 'encrypted_only';
  }
  if (/deepseek[-_/. ]?(?:v?4|messages)/i.test(id)) {
    return 'preserve';
  }
  return 'current_turn';
}

/**
 * Resolves how tool-result media attachments should be delivered for a given wire protocol.
 * OpenAI Chat Completions rejects non-text parts inside `role: "tool"` messages and requires hoisting
 * media into a trailing user message (`'hoist'`); Anthropic Messages, Google Generative AI, and OpenAI
 * Responses accept inline tool-result attachments (`'inline'`).
 */
export function resolveToolResultMedia(wireApi?: WireApi): ToolResultMedia {
  return wireApi === 'chat-completions' ? 'hoist' : 'inline';
}

function wrapWithStreamContext(
  basePort: ModelPort,
  buildContext: (req: Parameters<ModelPort['stream']>[0]) => {
    context: StreamCallContext;
    request: Parameters<ModelPort['stream']>[0];
  },
): ModelPort {
  return {
    stream(req) {
      const { context, request } = buildContext(req);
      return {
        async *[Symbol.asyncIterator]() {
          const iterable = streamCallStore.run(context, () => basePort.stream(request));
          const iterator = iterable[Symbol.asyncIterator]();
          try {
            while (true) {
              const next = await streamCallStore.run(context, () => iterator.next());
              if (next.done) return;
              yield next.value;
            }
          } finally {
            await streamCallStore.run(context, () =>
              Promise.resolve(iterator.return?.()).catch(() => undefined),
            );
          }
        },
      };
    },
  };
}

interface ResolvedRequestAuth {
  apiKey?: string;
  authType: 'api_key' | 'oauth';
  baseUrl: string;
  headers?: Record<string, string>;
}

interface ProtocolPortSpec {
  wireApi: WireApi;
  providerId: string;
  modelId: string;
  initialBaseUrl: string;
  initialApiKey?: string;
  initialAuthType: 'api_key' | 'oauth';
  initialHeaders?: Record<string, string>;
  cacheControl?: boolean;
  reasoningEffort?: ProviderReasoningEffort;
  reasoningSummary?: ProviderReasoningSummary;
  fetch?: typeof fetch;
  onKeepAlive?: () => void;
  resolveRequestAuth?: (signal?: AbortSignal) => Promise<ResolvedRequestAuth>;
}

function createProtocolModelPort(spec: ProtocolPortSpec): ModelPort {
  const { wireApi, providerId, modelId } = spec;
  const initialBaseUrl =
    wireApi === 'anthropic-messages'
      ? normalizeAnthropicBaseUrl(spec.initialBaseUrl)
      : spec.initialBaseUrl;
  const observedFetch = observeSseKeepAlives(wireApi, spec.fetch ?? fetch, spec.onKeepAlive);
  const enableAnthropicCache =
    spec.cacheControl ??
    shouldEnableAnthropicCacheControl({
      wireApi,
      providerId,
      modelId,
    });
  const enableChatCacheControl = wireApi === 'chat-completions' && enableAnthropicCache;

  const protocolFetch: typeof fetch = async (input, init) => {
    const resolvedAuth: ResolvedRequestAuth = spec.resolveRequestAuth
      ? await spec.resolveRequestAuth(init?.signal ?? undefined)
      : {
          ...(spec.initialApiKey !== undefined ? { apiKey: spec.initialApiKey } : {}),
          authType: spec.initialAuthType,
          baseUrl: initialBaseUrl,
          ...(spec.initialHeaders ? { headers: spec.initialHeaders } : {}),
        };

    const headers = new Headers(init?.headers);
    if (resolvedAuth.apiKey !== undefined) {
      if (wireApi === 'anthropic-messages') {
        if (resolvedAuth.authType === 'oauth') {
          headers.delete('x-api-key');
          headers.set('authorization', `Bearer ${resolvedAuth.apiKey}`);
        } else {
          headers.delete('authorization');
          headers.set('x-api-key', resolvedAuth.apiKey);
        }
      } else if (wireApi === 'google-generative-ai') {
        if (resolvedAuth.authType === 'oauth') {
          headers.delete('x-goog-api-key');
          headers.set('authorization', `Bearer ${resolvedAuth.apiKey}`);
        } else {
          headers.delete('authorization');
          headers.set('x-goog-api-key', resolvedAuth.apiKey);
        }
      } else {
        headers.set('authorization', `Bearer ${resolvedAuth.apiKey}`);
      }
    }
    for (const [k, v] of Object.entries(resolvedAuth.headers ?? {})) {
      headers.set(k, v);
    }

    const freshBase =
      wireApi === 'anthropic-messages'
        ? normalizeAnthropicBaseUrl(resolvedAuth.baseUrl)
        : resolvedAuth.baseUrl;
    const scopeKey = `${wireApi}|${freshBase.replace(/\/+$/, '')}|${modelId}`;
    const callContext = streamCallStore.getStore();
    const degraded = readDegradedScope(scopeKey);

    let parsedBody: Record<string, unknown> | undefined;
    let bodyMutated = false;
    let baseBodyBeforeChatCache: Record<string, unknown> | undefined;
    let sentAutoCacheControl = false;
    let sentAutoAnthropicThinking = false;
    let convertedSystemToArray = false;

    if (typeof init?.body === 'string') {
      try {
        const rawParsed = JSON.parse(init.body) as unknown;
        if (rawParsed && typeof rawParsed === 'object' && !Array.isArray(rawParsed)) {
          parsedBody = rawParsed as Record<string, unknown>;
        }
      } catch {
        // Non-JSON body; forward untouched.
      }
    }

    if (parsedBody) {
      if (wireApi === 'anthropic-messages' && parsedBody.model !== modelId) {
        parsedBody.model = modelId;
        bodyMutated = true;
      }

      if (providerId === 'github-copilot') {
        const wireMessages = parsedBody.messages ?? parsedBody.input;
        headers.set('Openai-Intent', 'conversation-edits');
        headers.set('X-Initiator', isAgentInitiated(wireMessages) ? 'agent' : 'user');
        if (hasImagePart(wireMessages)) {
          headers.set('Copilot-Vision-Request', 'true');
        }
      } else if (providerId === 'openai-codex' && wireApi === 'openai-responses') {
        if (parsedBody.store !== false) {
          parsedBody.store = false;
          bodyMutated = true;
        }
      }

      if (
        wireApi === 'anthropic-messages' &&
        callContext?.injectedAnthropicThinking &&
        (parsedBody.thinking !== undefined ||
          (parsedBody.output_config &&
            typeof parsedBody.output_config === 'object' &&
            !Array.isArray(parsedBody.output_config) &&
            (parsedBody.output_config as Record<string, unknown>).effort !== undefined))
      ) {
        if (degraded?.anthropicThinking) {
          parsedBody = stripInjectedAnthropicThinking(parsedBody);
          bodyMutated = true;
        } else {
          sentAutoAnthropicThinking = true;
        }
      }

      if (
        enableChatCacheControl &&
        callContext?.cacheRetention !== 'none' &&
        !degraded?.cacheControl
      ) {
        const applied = applyChatCacheControlBreakpoints(parsedBody);
        if (applied.applied) {
          baseBodyBeforeChatCache = parsedBody;
          parsedBody = applied.body;
          bodyMutated = true;
          sentAutoCacheControl = true;
          convertedSystemToArray = applied.convertedSystemToArray;
        }
      } else if (
        wireApi === 'anthropic-messages' &&
        callContext?.injectedAnthropicCacheControl &&
        parsedBody.cache_control !== undefined
      ) {
        if (degraded?.cacheControl) {
          const stripped = { ...parsedBody };
          delete stripped.cache_control;
          parsedBody = stripped;
          bodyMutated = true;
        } else {
          sentAutoCacheControl = true;
        }
      }
    }

    const targetUrl =
      typeof input === 'string'
        ? rewriteBaseUrl(input, initialBaseUrl, freshBase)
        : input instanceof URL
          ? rewriteBaseUrl(input.toString(), initialBaseUrl, freshBase)
          : input;

    let currentPayload = parsedBody;
    let currentBody: BodyInit | null | undefined =
      currentPayload && bodyMutated ? JSON.stringify(currentPayload) : init?.body;

    let response = await observedFetch(targetUrl, {
      ...init,
      headers,
      body: currentBody,
    });

    for (let attempt = 0; attempt < 2; attempt++) {
      if (
        !currentPayload ||
        (!sentAutoAnthropicThinking && !sentAutoCacheControl) ||
        (response.status !== 400 && response.status !== 422)
      ) {
        break;
      }
      const errorText = await response
        .clone()
        .text()
        .catch(() => '');

      if (sentAutoAnthropicThinking && isAnthropicThinkingRejectedError(errorText)) {
        markScopeDegraded(scopeKey, { anthropicThinking: true });
        sentAutoAnthropicThinking = false;
        currentPayload = stripInjectedAnthropicThinking(currentPayload);
        currentBody = JSON.stringify(currentPayload);
        response = await observedFetch(targetUrl, {
          ...init,
          headers,
          body: currentBody,
        });
        continue;
      }

      if (sentAutoCacheControl && isCacheControlRejectedError(errorText, convertedSystemToArray)) {
        markScopeDegraded(scopeKey, { cacheControl: true });
        sentAutoCacheControl = false;
        if (baseBodyBeforeChatCache) {
          currentPayload = baseBodyBeforeChatCache;
          baseBodyBeforeChatCache = undefined;
        } else {
          const stripped = { ...currentPayload };
          delete stripped.cache_control;
          currentPayload = stripped;
        }
        currentBody = JSON.stringify(currentPayload);
        response = await observedFetch(targetUrl, {
          ...init,
          headers,
          body: currentBody,
        });
        continue;
      }

      break;
    }

    return response;
  };

  if (wireApi === 'anthropic-messages') {
    const anthropic = createAnthropic({
      ...(spec.initialAuthType === 'oauth'
        ? { authToken: spec.initialApiKey ?? '' }
        : { apiKey: spec.initialApiKey ?? '' }),
      baseURL: initialBaseUrl,
      ...(spec.initialHeaders ? { headers: spec.initialHeaders } : {}),
      fetch: protocolFetch,
    });
    const sdkModelId = resolveAnthropicSdkModelId(modelId);
    const basePort = fromAiSdk(anthropic.messages(sdkModelId));
    const initialScopeKey = `${wireApi}|${initialBaseUrl.replace(/\/+$/, '')}|${modelId}`;
    return withKeepAliveActivity(
      wrapWithStreamContext(basePort, (req) => {
        const degraded = readDegradedScope(initialScopeKey);
        const existingAnthropic =
          (req.providerOptions?.anthropic as Record<string, unknown> | undefined) ?? {};
        const shouldInjectCacheControl =
          enableAnthropicCache &&
          req.cacheRetention !== 'none' &&
          existingAnthropic.cacheControl === undefined &&
          !degraded?.cacheControl;
        const shouldDefaultToolStreaming = existingAnthropic.toolStreaming === undefined;
        const thinkingPatch = resolveAnthropicThinkingPatch({
          modelId,
          ...(spec.reasoningEffort ? { reasoningEffort: spec.reasoningEffort } : {}),
          existingAnthropic,
          maxOutputTokens: req.maxOutputTokens,
          ...(req.cacheRetention ? { cacheRetention: req.cacheRetention } : {}),
          thinkingDegraded: Boolean(degraded?.anthropicThinking),
        });
        const context: StreamCallContext = {
          ...(req.cacheRetention ? { cacheRetention: req.cacheRetention } : {}),
          injectedAnthropicCacheControl: shouldInjectCacheControl,
          injectedAnthropicThinking: thinkingPatch !== undefined,
        };
        if (!shouldInjectCacheControl && !shouldDefaultToolStreaming && !thinkingPatch) {
          return { context, request: req };
        }
        return {
          context,
          request: {
            ...req,
            providerOptions: {
              ...req.providerOptions,
              anthropic: {
                ...existingAnthropic,
                ...(shouldDefaultToolStreaming ? { toolStreaming: false } : {}),
                ...(shouldInjectCacheControl ? { cacheControl: EPHEMERAL_CACHE_CONTROL } : {}),
                ...(thinkingPatch?.thinking ? { thinking: thinkingPatch.thinking } : {}),
                ...(thinkingPatch?.effort ? { effort: thinkingPatch.effort } : {}),
              },
            },
          },
        };
      }),
    );
  }

  if (wireApi === 'google-generative-ai') {
    const google = createGoogle({
      apiKey: spec.initialApiKey ?? '',
      baseURL: initialBaseUrl,
      ...(spec.initialHeaders ? { headers: spec.initialHeaders } : {}),
      fetch: protocolFetch,
    });
    const basePort = fromAiSdk(google.chat(modelId));
    const supportsGeminiThinking = /^gemini-(?:2\.5|3|4)/i.test(modelId);
    if (!supportsGeminiThinking) return withKeepAliveActivity(basePort);
    return withKeepAliveActivity({
      stream(req) {
        if (req.cacheRetention === 'none') return basePort.stream(req);
        const existingGoogle =
          (req.providerOptions?.google as Record<string, unknown> | undefined) ?? {};
        if (existingGoogle.thinkingConfig !== undefined) return basePort.stream(req);
        return basePort.stream({
          ...req,
          providerOptions: {
            ...req.providerOptions,
            google: {
              ...existingGoogle,
              thinkingConfig: { includeThoughts: true },
            },
          },
        });
      },
    });
  }

  if (wireApi === 'openai-responses') {
    const openai = createOpenAI({
      apiKey: spec.initialApiKey ?? '',
      baseURL: initialBaseUrl,
      ...(spec.initialHeaders ? { headers: spec.initialHeaders } : {}),
      fetch: protocolFetch,
    });
    const basePort = fromAiSdk(openai.responses(modelId));
    return withKeepAliveActivity({
      stream(req) {
        if (req.cacheRetention === 'none') return basePort.stream(req);
        const existingOpenai =
          (req.providerOptions?.openai as Record<string, unknown> | undefined) ?? {};
        const wantSummary =
          spec.reasoningSummary !== 'off' && existingOpenai.reasoningSummary === undefined;
        const wantEffort =
          spec.reasoningEffort !== undefined && existingOpenai.reasoningEffort === undefined;
        if (!wantSummary && !wantEffort) return basePort.stream(req);
        return basePort.stream({
          ...req,
          providerOptions: {
            ...req.providerOptions,
            openai: {
              ...existingOpenai,
              ...(wantSummary ? { reasoningSummary: spec.reasoningSummary ?? 'auto' } : {}),
              ...(wantEffort ? { reasoningEffort: spec.reasoningEffort } : {}),
            },
          },
        });
      },
    });
  }

  const client = createOpenAICompatible({
    name: providerId,
    apiKey: spec.initialApiKey ?? '',
    baseURL: initialBaseUrl,
    ...(spec.initialHeaders ? { headers: spec.initialHeaders } : {}),
    fetch: protocolFetch,
  });
  const basePort = fromAiSdk(client.chatModel(modelId));
  return withKeepAliveActivity(
    wrapWithStreamContext(basePort, (req) => {
      const existingCompat =
        (req.providerOptions?.openaiCompatible as Record<string, unknown> | undefined) ?? {};
      const wantEffort =
        req.cacheRetention !== 'none' &&
        spec.reasoningEffort !== undefined &&
        spec.reasoningEffort !== 'none' &&
        existingCompat.reasoningEffort === undefined;
      const context: StreamCallContext = req.cacheRetention
        ? { cacheRetention: req.cacheRetention }
        : {};
      if (!wantEffort) {
        return { context, request: req };
      }
      return {
        context,
        request: {
          ...req,
          providerOptions: {
            ...req.providerOptions,
            openaiCompatible: {
              ...existingCompat,
              reasoningEffort: spec.reasoningEffort,
            },
          },
        },
      };
    }),
  );
}

/**
 * Builds an `@wecle/ari-kernel` `ModelPort` for a direct gateway/proxy endpoint (without an Ari
 * `CredentialStore`), applying the same protocol hardening as `buildModelPort`:
 * - Mixed-case Anthropic model capability resolution while preserving exact wire `modelId`
 * - Safe `toolStreaming: false` default, adaptive thinking `display: 'summarized'` & `reasoningEffort`
 *   with 400/422 auto-degradation, and ephemeral prompt caching with 400/422 fallback
 * - Default `reasoningSummary: 'auto'` on OpenAI Responses and thought summaries on Gemini 2.5+/3/4
 * - SSE keep-alive heartbeat forwarding (`ping`, comments, empty chunks) into `{ type: 'activity' }`
 */
export function buildGatewayModelPort(options: BuildGatewayModelPortOptions): ModelPort {
  return createProtocolModelPort({
    wireApi: options.wireApi,
    providerId: options.providerId ?? 'ari-gateway',
    modelId: options.modelId,
    initialBaseUrl: options.baseUrl,
    ...(options.apiKey !== undefined ? { initialApiKey: options.apiKey } : {}),
    initialAuthType: options.authType ?? 'api_key',
    ...(options.headers ? { initialHeaders: options.headers } : {}),
    ...(options.cacheControl !== undefined ? { cacheControl: options.cacheControl } : {}),
    ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
    ...(options.reasoningSummary ? { reasoningSummary: options.reasoningSummary } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.onKeepAlive ? { onKeepAlive: options.onKeepAlive } : {}),
  });
}

/**
 * Builds an `@wecle/ari-kernel` `ModelPort` from a resolved active model with:
 * - Per-request credential resolution & locked OAuth refresh (handles long pauses mid-turn)
 * - Native protocol dispatch: `anthropic-messages`, `google-generative-ai`, `openai-responses`, `chat-completions`
 * - Protocol-accurate dynamic auth headers (`x-api-key` for Anthropic API keys, `x-goog-api-key` for Google API keys, `Bearer` for OAuth/OpenAI)
 * - Anthropic base URL `/v1` normalization, safe `toolStreaming: false` default, adaptive thinking `display: 'summarized'`, ephemeral prompt caching (for both Anthropic Messages and Claude over Chat Completions, skipped on `cacheRetention: 'none'`), and 400/422 gateway fallback
 * - SSE keep-alive heartbeat forwarding into `{ type: 'activity' }` events
 * - Default `reasoningSummary: 'auto'` on `openai-responses` and streaming thought summaries on Gemini 2.5+/3/4 models
 * - Dynamic GitHub Copilot headers (`Openai-Intent`, `X-Initiator`, `Copilot-Vision-Request`) and OpenAI Codex `store: false`
 */
export function buildModelPort(
  active: ResolvedActiveModel,
  credentialStore: CredentialStore,
  authContext: AuthContext,
  options: BuildModelPortOptions = {},
): ModelPort {
  const wireApi = active.auth.auth.wireApi ?? active.provider.wireApi ?? 'chat-completions';
  const rawInitialBaseUrl = active.auth.auth.baseUrl ?? active.provider.baseURL;
  return createProtocolModelPort({
    wireApi,
    providerId: active.provider.id,
    modelId: active.modelId,
    initialBaseUrl: rawInitialBaseUrl,
    initialApiKey: active.auth.auth.apiKey,
    initialAuthType: active.auth.type,
    ...(active.auth.auth.headers ? { initialHeaders: active.auth.auth.headers } : {}),
    ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
    ...(options.reasoningSummary ? { reasoningSummary: options.reasoningSummary } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.onKeepAlive ? { onKeepAlive: options.onKeepAlive } : {}),
    resolveRequestAuth: async (signal) => {
      const fresh = await resolveProviderAuth(active.provider, credentialStore, authContext, {
        ...(signal ? { signal } : {}),
      });
      const currentAuth = fresh?.auth ?? active.auth.auth;
      const authType = fresh?.type ?? active.auth.type;
      const baseUrl = currentAuth.baseUrl ?? active.auth.auth.baseUrl ?? active.provider.baseURL;
      return {
        apiKey: currentAuth.apiKey,
        authType,
        baseUrl,
        ...(currentAuth.headers ? { headers: currentAuth.headers } : {}),
      };
    },
  });
}

export const createProviderModelPort = buildModelPort;

export interface ResolveSummaryModelPortInput {
  summaryModel?: string;
  config: AriConfig;
  configStore: ConfigStore;
  credentialStore: CredentialStore;
  authContext: AuthContext;
  extraProviders?: readonly ProviderDefinition[];
  options?: BuildModelPortOptions;
}

/**
 * Resolves an optional `config.compaction.summaryModel` specification (such as
 * `"deepseek/deepseek-chat"`, `"google/gemini-2.5-flash"`, `"openrouter/anthropic/claude-haiku-4.5"`,
 * or a bare model ID on the default provider) into a ready-to-use `ModelPort`, or `undefined` when
 * unset or when credentials for the target summary provider are unavailable.
 */
export async function resolveSummaryModelPort(
  input: ResolveSummaryModelPortInput,
): Promise<ModelPort | undefined> {
  const spec = input.summaryModel?.trim();
  if (!spec) return undefined;

  const slash = spec.indexOf('/');
  let providerId: string | undefined;
  let modelId: string;
  if (slash > 0) {
    const head = spec.slice(0, slash);
    const tail = spec.slice(slash + 1);
    if (getEffectiveProvider(head, input.config, input.extraProviders)) {
      providerId = head;
      modelId = tail;
    } else {
      modelId = spec;
    }
  } else {
    modelId = spec;
  }

  const active = await resolveActiveModel(
    input.configStore,
    input.credentialStore,
    input.authContext,
    {
      ...(providerId ? { providerId } : {}),
      modelId,
      ...(input.extraProviders ? { extraProviders: input.extraProviders } : {}),
    },
  ).catch(() => null);
  if (!active) return undefined;

  return buildModelPort(active, input.credentialStore, input.authContext, input.options);
}
