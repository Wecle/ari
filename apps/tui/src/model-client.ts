import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { fromAiSdk, type ModelPort } from '@wecle/ari-kernel';
import {
  type AuthContext,
  type CredentialStore,
  type ResolvedActiveModel,
  resolveProviderAuth,
} from '@wecle/ari-runtime/auth';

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
 * Builds an `@wecle/ari-kernel` `ModelPort` from a resolved active model with:
 * - Per-request credential resolution & locked OAuth refresh (handles long pauses mid-turn)
 * - `openai-responses` wire API dispatch for `openai-codex` (enforcing `store: false`)
 * - Dynamic GitHub Copilot headers (`Openai-Intent`, `X-Initiator`, `Copilot-Vision-Request`)
 */
export function buildModelPort(
  active: ResolvedActiveModel,
  credentialStore: CredentialStore,
  authContext: AuthContext,
): ModelPort {
  const initialBaseUrl = active.auth.auth.baseUrl ?? active.provider.baseURL;
  const wireApi = active.auth.auth.wireApi ?? active.provider.wireApi ?? 'chat-completions';

  const dynamicFetch: typeof fetch = async (input, init) => {
    const fresh = await resolveProviderAuth(active.provider, credentialStore, authContext, {
      signal: init?.signal ?? undefined,
    });
    const currentAuth = fresh?.auth ?? active.auth.auth;
    const headers = new Headers(init?.headers);
    headers.set('authorization', `Bearer ${currentAuth.apiKey}`);
    for (const [k, v] of Object.entries(currentAuth.headers ?? {})) {
      headers.set(k, v);
    }

    let nextBody = init?.body;
    if (typeof init?.body === 'string') {
      try {
        const parsed = JSON.parse(init.body) as Record<string, unknown>;
        if (active.provider.id === 'github-copilot') {
          headers.set('Openai-Intent', 'conversation-edits');
          headers.set('X-Initiator', isAgentInitiated(parsed.messages) ? 'agent' : 'user');
          if (hasImagePart(parsed.messages)) {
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

    return fetch(targetUrl, {
      ...init,
      headers,
      body: nextBody,
    });
  };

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
