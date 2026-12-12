import { createAnthropic } from '@ai-sdk/anthropic';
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
 * Resolves the protocol-appropriate `ReasoningReplay` policy for an active provider/model:
 * - Explicit `override` always wins.
 * - `'openai-responses'` replays only encrypted/metadata-bearing reasoning items (`'encrypted_only'`).
 * - DeepSeek Chat Completions (`providerId === 'deepseek'` or model IDs matching `/deepseek/i` on
 *   OpenAI-compatible transports) uses `'current_turn'` to match DeepSeek V3.2/V4's Thinking-in-Tool-Use
 *   contract (keep intra-turn `reasoning_content` across tool steps, strip historical turns).
 * - Native Anthropic Messages, Google Generative AI, and other providers default to `'preserve'`.
 */
export function resolveReasoningReplay(input: ResolveReasoningReplayInput = {}): ReasoningReplay {
  if (input.override !== undefined) return input.override;
  if (input.wireApi === 'openai-responses') return 'encrypted_only';
  if (
    input.wireApi !== 'anthropic-messages' &&
    input.wireApi !== 'google-generative-ai' &&
    (input.providerId === 'deepseek' || /deepseek/i.test(input.modelId ?? ''))
  ) {
    return 'current_turn';
  }
  return 'preserve';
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

/**
 * Builds an `@wecle/ari-kernel` `ModelPort` from a resolved active model with:
 * - Per-request credential resolution & locked OAuth refresh (handles long pauses mid-turn)
 * - Native protocol dispatch: `anthropic-messages`, `google-generative-ai`, `openai-responses`, `chat-completions`
 * - Protocol-accurate dynamic auth headers (`x-api-key` for Anthropic API keys, `x-goog-api-key` for Google API keys, `Bearer` for OAuth/OpenAI)
 * - Automatic Anthropic ephemeral prompt caching (skipped on `cacheRetention: 'none'`)
 * - Streaming thought summaries on Gemini 2.5+/3/4 models
 * - Dynamic GitHub Copilot headers (`Openai-Intent`, `X-Initiator`, `Copilot-Vision-Request`) and OpenAI Codex `store: false`
 */
export function buildModelPort(
  active: ResolvedActiveModel,
  credentialStore: CredentialStore,
  authContext: AuthContext,
  options: BuildModelPortOptions = {},
): ModelPort {
  const initialBaseUrl = active.auth.auth.baseUrl ?? active.provider.baseURL;
  const wireApi = active.auth.auth.wireApi ?? active.provider.wireApi ?? 'chat-completions';
  const baseFetch = options.fetch ?? fetch;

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

    let nextBody = init?.body;
    if (typeof init?.body === 'string') {
      try {
        const parsed = JSON.parse(init.body) as Record<string, unknown>;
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
      } catch {
        // Non-JSON body; forward untouched.
      }
    }

    const freshBase = currentAuth.baseUrl ?? active.provider.baseURL;
    const targetUrl =
      typeof input === 'string'
        ? rewriteBaseUrl(input, initialBaseUrl, freshBase)
        : input instanceof URL
          ? rewriteBaseUrl(input.toString(), initialBaseUrl, freshBase)
          : input;

    return baseFetch(targetUrl, {
      ...init,
      headers,
      body: nextBody,
    });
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
    const basePort = fromAiSdk(anthropic.messages(active.modelId));
    return {
      stream(req) {
        if (req.cacheRetention === 'none') return basePort.stream(req);
        const existingAnthropic =
          (req.providerOptions?.anthropic as Record<string, unknown> | undefined) ?? {};
        if (existingAnthropic.cacheControl !== undefined) return basePort.stream(req);
        return basePort.stream({
          ...req,
          providerOptions: {
            ...req.providerOptions,
            anthropic: {
              ...existingAnthropic,
              cacheControl: { type: 'ephemeral' },
            },
          },
        });
      },
    };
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
    return fromAiSdk(openai.responses(active.modelId));
  }

  const client = createOpenAICompatible({
    name: active.provider.id,
    apiKey: active.auth.auth.apiKey,
    baseURL: initialBaseUrl,
    ...(active.auth.auth.headers ? { headers: active.auth.auth.headers } : {}),
    fetch: dynamicFetch,
  });
  return fromAiSdk(client.chatModel(active.modelId));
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
