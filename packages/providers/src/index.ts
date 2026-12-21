import { AsyncLocalStorage } from 'node:async_hooks';
import { createAnthropic } from '@ai-sdk/anthropic';
import { getModelCapabilities } from '@ai-sdk/anthropic/internal';
import { createGoogle } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import {
  fromAiSdk,
  type ModelPort,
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

export interface BuildModelPortOptions {
  /** Optional custom fetch implementation (primarily for tests). */
  fetch?: typeof fetch;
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

const NON_CACHE_400_PATTERN =
  /context[_ ]?(?:length|window)|prompt is too long|input length|input is too long|request too large|payload too large|too many tokens|maximum context|token limit|exceeds? the (?:model|max)|moderation|content[_ ]?(?:policy|filter)|data_inspection_failed|inappropriate content|prohibited_content|harm_category|\bunsafe\b|safety|违规|敏感|审核|invalid_api_key|authentication|unauthorized/i;
const CACHE_CONTROL_ERROR_PATTERN = /cache[_ ]?control/i;
const SYSTEM_ARRAY_CONTENT_ERROR_PATTERN =
  /messages(?:\[0\]|\.0)\.content|(?:messages(?:\[0\]|\.0)|system)[^.\n]{0,60}(?:content[^.\n]{0,40}string|expected a string|must be a string)|(?:expected a string|must be a string)[^.\n]{0,60}(?:messages(?:\[0\]|\.0)|system)/i;
const GENERIC_UNSUPPORTED_PARAM_PATTERN =
  /(?:unknown|unrecognized|unsupported|unexpected|extra)\s+(?:parameter|field|argument|property)|extra inputs are not permitted|additional properties are not allowed|check the model parameters|invalid model parameters/i;
const UNRELATED_PARAM_HINT_PATTERN =
  /\b(?:image_url|input_image|video_url|audio|reasoning|reasoning_effort|response_format|json_schema|strict|max_tokens|max_output_tokens|tool_choice|temperature|top_p|seed)\b/i;

interface StreamCallContext {
  cacheRetention?: 'default' | 'none';
  injectedAnthropicCacheControl?: boolean;
}

const streamCallStore = new AsyncLocalStorage<StreamCallContext>();
const degradedCacheControlScopes = new Map<string, number>();

/** Clears the in-process 400/422 `cache_control` gateway degradation cache (intended for tests). */
export function resetProviderCompatibilityCache(): void {
  degradedCacheControlScopes.clear();
}

function isCacheControlDegraded(scopeKey: string): boolean {
  const expiresAt = degradedCacheControlScopes.get(scopeKey);
  if (expiresAt === undefined) return false;
  if (Date.now() >= expiresAt) {
    degradedCacheControlScopes.delete(scopeKey);
    return false;
  }
  return true;
}

function markCacheControlDegraded(scopeKey: string): void {
  if (degradedCacheControlScopes.size >= CACHE_FALLBACK_MAX_ENTRIES) {
    const oldestKey = degradedCacheControlScopes.keys().next().value;
    if (oldestKey !== undefined) degradedCacheControlScopes.delete(oldestKey);
  }
  degradedCacheControlScopes.set(scopeKey, Date.now() + CACHE_FALLBACK_TTL_MS);
}

function isCacheControlRejectedError(bodyText: string, convertedSystemToArray: boolean): boolean {
  if (NON_CACHE_400_PATTERN.test(bodyText)) return false;
  if (CACHE_CONTROL_ERROR_PATTERN.test(bodyText)) return true;
  if (convertedSystemToArray && SYSTEM_ARRAY_CONTENT_ERROR_PATTERN.test(bodyText)) return true;
  return (
    GENERIC_UNSUPPORTED_PARAM_PATTERN.test(bodyText) && !UNRELATED_PARAM_HINT_PATTERN.test(bodyText)
  );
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
 * gateway aliases like `Claude-Opus-4-7-C-Max` would otherwise look unknown (`maxOutputTokens: 4096`,
 * `supportsAdaptiveThinking: false`, `rejectsBudgetThinking: false`). Give the SDK a lowercase id when
 * recognized and restore the exact wire `modelId` in `dynamicFetch`.
 */
function resolveAnthropicSdkModelId(modelId: string): string {
  const lower = modelId.toLowerCase();
  if (lower === modelId) return modelId;
  return getModelCapabilities(lower).isKnownModel ? lower : modelId;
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

/**
 * Builds an `@wecle/ari-kernel` `ModelPort` from a resolved active model with:
 * - Per-request credential resolution & locked OAuth refresh (handles long pauses mid-turn)
 * - Native protocol dispatch: `anthropic-messages`, `google-generative-ai`, `openai-responses`, `chat-completions`
 * - Protocol-accurate dynamic auth headers (`x-api-key` for Anthropic API keys, `x-goog-api-key` for Google API keys, `Bearer` for OAuth/OpenAI)
 * - Anthropic base URL `/v1` normalization, safe `toolStreaming: false` default, ephemeral prompt caching (for both Anthropic Messages and Claude over Chat Completions, skipped on `cacheRetention: 'none'`), and 400/422 gateway fallback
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
  const initialBaseUrl =
    wireApi === 'anthropic-messages'
      ? normalizeAnthropicBaseUrl(rawInitialBaseUrl)
      : rawInitialBaseUrl;
  const baseFetch = options.fetch ?? fetch;
  const enableChatCacheControl =
    wireApi === 'chat-completions' &&
    shouldEnableAnthropicCacheControl({
      wireApi,
      providerId: active.provider.id,
      modelId: active.modelId,
    });

  const dynamicFetch: typeof fetch = async (input, init) => {
    const fresh = await resolveProviderAuth(active.provider, credentialStore, authContext, {
      signal: init?.signal ?? undefined,
    });
    const currentAuth = fresh?.auth ?? active.auth.auth;
    const authType = fresh?.type ?? active.auth.type;
    const headers = new Headers(init?.headers);

    if (wireApi === 'anthropic-messages') {
      if (authType === 'oauth') {
        headers.delete('x-api-key');
        headers.set('authorization', `Bearer ${currentAuth.apiKey}`);
      } else {
        headers.delete('authorization');
        headers.set('x-api-key', currentAuth.apiKey);
      }
    } else if (wireApi === 'google-generative-ai') {
      if (authType === 'oauth') {
        headers.delete('x-goog-api-key');
        headers.set('authorization', `Bearer ${currentAuth.apiKey}`);
      } else {
        headers.delete('authorization');
        headers.set('x-goog-api-key', currentAuth.apiKey);
      }
    } else {
      headers.set('authorization', `Bearer ${currentAuth.apiKey}`);
    }

    for (const [k, v] of Object.entries(currentAuth.headers ?? {})) {
      headers.set(k, v);
    }

    const rawFreshBase = currentAuth.baseUrl ?? active.auth.auth.baseUrl ?? active.provider.baseURL;
    const freshBase =
      wireApi === 'anthropic-messages' ? normalizeAnthropicBaseUrl(rawFreshBase) : rawFreshBase;
    const scopeKey = `${wireApi}|${freshBase.replace(/\/+$/, '')}|${active.modelId}`;
    const callContext = streamCallStore.getStore();

    let nextBody = init?.body;
    let fallbackBodyWithoutCache: string | undefined;
    let sentAutoCacheControl = false;
    let convertedSystemToArray = false;

    if (typeof init?.body === 'string') {
      try {
        const parsed = JSON.parse(init.body) as Record<string, unknown>;
        if (wireApi === 'anthropic-messages' && parsed.model !== active.modelId) {
          parsed.model = active.modelId;
          nextBody = JSON.stringify(parsed);
        }

        if (active.provider.id === 'github-copilot') {
          const wireMessages = parsed.messages ?? parsed.input;
          headers.set('Openai-Intent', 'conversation-edits');
          headers.set('X-Initiator', isAgentInitiated(wireMessages) ? 'agent' : 'user');
          if (hasImagePart(wireMessages)) {
            headers.set('Copilot-Vision-Request', 'true');
          }
        } else if (active.provider.id === 'openai-codex' && wireApi === 'openai-responses') {
          if (parsed.store !== false) {
            parsed.store = false;
            nextBody = JSON.stringify(parsed);
          }
        }

        if (
          enableChatCacheControl &&
          callContext?.cacheRetention !== 'none' &&
          !isCacheControlDegraded(scopeKey)
        ) {
          const applied = applyChatCacheControlBreakpoints(parsed);
          if (applied.applied) {
            fallbackBodyWithoutCache = typeof nextBody === 'string' ? nextBody : init.body;
            nextBody = JSON.stringify(applied.body);
            sentAutoCacheControl = true;
            convertedSystemToArray = applied.convertedSystemToArray;
          }
        } else if (
          wireApi === 'anthropic-messages' &&
          callContext?.injectedAnthropicCacheControl &&
          parsed.cache_control !== undefined
        ) {
          const stripped = { ...parsed };
          delete stripped.cache_control;
          fallbackBodyWithoutCache = JSON.stringify(stripped);
          sentAutoCacheControl = true;
        }
      } catch {
        // Non-JSON body; forward untouched.
      }
    }

    const targetUrl =
      typeof input === 'string'
        ? rewriteBaseUrl(input, initialBaseUrl, freshBase)
        : input instanceof URL
          ? rewriteBaseUrl(input.toString(), initialBaseUrl, freshBase)
          : input;

    const response = await baseFetch(targetUrl, {
      ...init,
      headers,
      body: nextBody,
    });

    if (
      sentAutoCacheControl &&
      fallbackBodyWithoutCache !== undefined &&
      (response.status === 400 || response.status === 422)
    ) {
      const errorText = await response
        .clone()
        .text()
        .catch(() => '');
      if (isCacheControlRejectedError(errorText, convertedSystemToArray)) {
        markCacheControlDegraded(scopeKey);
        return baseFetch(targetUrl, {
          ...init,
          headers,
          body: fallbackBodyWithoutCache,
        });
      }
    }

    return response;
  };

  if (wireApi === 'anthropic-messages') {
    const anthropic = createAnthropic({
      ...(active.auth.type === 'oauth'
        ? { authToken: active.auth.auth.apiKey }
        : { apiKey: active.auth.auth.apiKey }),
      baseURL: initialBaseUrl,
      ...(active.auth.auth.headers ? { headers: active.auth.auth.headers } : {}),
      fetch: dynamicFetch,
    });
    const sdkModelId = resolveAnthropicSdkModelId(active.modelId);
    const basePort = fromAiSdk(anthropic.messages(sdkModelId));
    const initialScopeKey = `${wireApi}|${initialBaseUrl.replace(/\/+$/, '')}|${active.modelId}`;
    return wrapWithStreamContext(basePort, (req) => {
      const existingAnthropic =
        (req.providerOptions?.anthropic as Record<string, unknown> | undefined) ?? {};
      const shouldInjectCacheControl =
        req.cacheRetention !== 'none' &&
        existingAnthropic.cacheControl === undefined &&
        !isCacheControlDegraded(initialScopeKey);
      const shouldDefaultToolStreaming = existingAnthropic.toolStreaming === undefined;
      const context: StreamCallContext = {
        ...(req.cacheRetention ? { cacheRetention: req.cacheRetention } : {}),
        injectedAnthropicCacheControl: shouldInjectCacheControl,
      };
      if (!shouldInjectCacheControl && !shouldDefaultToolStreaming) {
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
            },
          },
        },
      };
    });
  }

  if (wireApi === 'google-generative-ai') {
    const google = createGoogle({
      apiKey: active.auth.auth.apiKey,
      baseURL: initialBaseUrl,
      ...(active.auth.auth.headers ? { headers: active.auth.auth.headers } : {}),
      fetch: dynamicFetch,
    });
    const basePort = fromAiSdk(google.chat(active.modelId));
    const supportsGeminiThinking = /^gemini-(?:2\.5|3|4)/i.test(active.modelId);
    if (!supportsGeminiThinking) return basePort;
    return {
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
    };
  }

  if (wireApi === 'openai-responses') {
    const openai = createOpenAI({
      apiKey: active.auth.auth.apiKey,
      baseURL: initialBaseUrl,
      ...(active.auth.auth.headers ? { headers: active.auth.auth.headers } : {}),
      fetch: dynamicFetch,
    });
    const basePort = fromAiSdk(openai.responses(active.modelId));
    return {
      stream(req) {
        if (req.cacheRetention === 'none') return basePort.stream(req);
        const existingOpenai =
          (req.providerOptions?.openai as Record<string, unknown> | undefined) ?? {};
        if (existingOpenai.reasoningSummary !== undefined) return basePort.stream(req);
        return basePort.stream({
          ...req,
          providerOptions: {
            ...req.providerOptions,
            openai: {
              ...existingOpenai,
              reasoningSummary: 'auto',
            },
          },
        });
      },
    };
  }

  const client = createOpenAICompatible({
    name: active.provider.id,
    apiKey: active.auth.auth.apiKey,
    baseURL: initialBaseUrl,
    ...(active.auth.auth.headers ? { headers: active.auth.auth.headers } : {}),
    fetch: dynamicFetch,
  });
  const basePort = fromAiSdk(client.chatModel(active.modelId));
  if (!enableChatCacheControl) return basePort;
  return wrapWithStreamContext(basePort, (req) => ({
    context: req.cacheRetention ? { cacheRetention: req.cacheRetention } : {},
    request: req,
  }));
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
