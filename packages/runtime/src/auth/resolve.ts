import { extractEnvVarReference } from './credential-store';
import { maskSecret } from './mask';
import type {
  AuthContext,
  AuthResult,
  Credential,
  CredentialStore,
  OAuthCredential,
  OAuthProvider,
  ProviderAuthStatus,
  ProviderDefinition,
} from './types';

export const DEFAULT_OAUTH_MIN_VALIDITY_MS = 5 * 60 * 1000;
const DEFAULT_OAUTH_REFRESH_TIMEOUT_MS = 15_000;

export interface ResolveProviderAuthOptions {
  /** Per-request explicit API key override (highest precedence). */
  apiKey?: string;
  /** Minimum remaining OAuth validity before triggering a locked refresh. Default 5 minutes. */
  minOAuthValidityMs?: number;
  signal?: AbortSignal;
}

/**
 * Refreshes a stored OAuth credential inside `credentials.modify()` with double-checked expiry
 * so concurrent requests and processes never double-refresh a rotating refresh token.
 *
 * Once refresh starts, caller cancellation only stops waiting for the lock — the refresh HTTP call
 * and its persistence ignore caller `signal` (bounded by timeout) so a freshly rotated refresh token
 * is never discarded before being saved.
 */
export async function refreshStoredOAuthCredential(
  credentials: CredentialStore,
  providerId: string,
  oauth: OAuthProvider,
  needsRefresh: (credential: OAuthCredential) => boolean,
  signal?: AbortSignal,
): Promise<OAuthCredential | undefined> {
  if (!oauth.refresh) {
    throw new Error(
      `OAuth token for "${providerId}" has expired and cannot be refreshed; please log in again.`,
    );
  }
  const lockWait = new AbortController();
  const cancelLockWait = () => lockWait.abort(signal?.reason);
  signal?.addEventListener('abort', cancelLockWait, { once: true });
  if (signal?.aborted) cancelLockWait();

  let post: Credential | undefined;
  try {
    post = await credentials.modify(
      providerId,
      async (current) => {
        signal?.removeEventListener('abort', cancelLockWait);
        signal?.throwIfAborted();
        if (current?.type !== 'oauth') return undefined;
        if (!needsRefresh(current)) return undefined;
        return await oauth.refresh?.(
          current,
          AbortSignal.timeout(DEFAULT_OAUTH_REFRESH_TIMEOUT_MS),
        );
      },
      { signal: lockWait.signal },
    );
  } finally {
    signal?.removeEventListener('abort', cancelLockWait);
  }

  return post?.type === 'oauth' ? post : undefined;
}

/**
 * Resolves request-level auth for a provider in strict precedence order:
 * 1. Explicit per-request `overrides.apiKey`
 * 2. Stored credential in `CredentialStore` (`~/.ari/auth.json`) — wins over ambient env so user
 *    edits/logins always take effect; NEVER silently falls back to env if OAuth refresh fails.
 * 3. Ambient environment / `.env` fallback via `AuthContext` (`provider.envVars` in order)
 */
export async function resolveProviderAuth(
  provider: ProviderDefinition,
  credentials: CredentialStore,
  authContext: AuthContext,
  overrides: ResolveProviderAuthOptions = {},
): Promise<AuthResult | undefined> {
  overrides.signal?.throwIfAborted();
  const baseHeaders = provider.defaultHeaders ? { ...provider.defaultHeaders } : undefined;
  const wireApi = provider.wireApi ?? 'chat-completions';

  if (overrides.apiKey !== undefined && overrides.apiKey.trim() !== '') {
    return {
      auth: {
        apiKey: overrides.apiKey.trim(),
        baseUrl: provider.baseURL,
        ...(baseHeaders ? { headers: baseHeaders } : {}),
        wireApi,
      },
      type: 'api_key',
      source: 'override',
    };
  }

  const stored = await credentials.read(provider.id, { signal: overrides.signal });
  if (stored) {
    if (stored.type === 'api_key') {
      const envRef = extractEnvVarReference(stored.key);
      let apiKey: string | undefined = stored.key;
      let source = '~/.ari/auth.json';
      if (envRef) {
        const lookedUp = await authContext.env(envRef);
        if (!lookedUp) return undefined;
        apiKey = lookedUp.value;
        source = `~/.ari/auth.json (${lookedUp.source})`;
      }
      return {
        auth: {
          apiKey,
          baseUrl: provider.baseURL,
          ...(baseHeaders ? { headers: baseHeaders } : {}),
          wireApi,
        },
        type: 'api_key',
        source,
      };
    }

    if (stored.type === 'oauth') {
      const minValidity = overrides.minOAuthValidityMs ?? DEFAULT_OAUTH_MIN_VALIDITY_MS;
      const needsRefresh = (cred: OAuthCredential) =>
        cred.expires !== Number.MAX_SAFE_INTEGER && cred.expires - Date.now() <= minValidity;

      let active = stored;
      if (needsRefresh(active)) {
        if (!provider.oauth) {
          throw new Error(
            `Stored OAuth token for "${provider.id}" expired and no OAuth handler is registered.`,
          );
        }
        const refreshed = await refreshStoredOAuthCredential(
          credentials,
          provider.id,
          provider.oauth,
          needsRefresh,
          overrides.signal,
        );
        if (!refreshed) return undefined;
        active = refreshed;
      }

      const auth = provider.oauth?.toModelAuth
        ? provider.oauth.toModelAuth(active)
        : { apiKey: active.access, baseUrl: provider.baseURL };
      const mergedHeaders =
        baseHeaders || auth.headers ? { ...baseHeaders, ...auth.headers } : undefined;
      return {
        auth: {
          baseUrl: provider.baseURL,
          wireApi,
          ...auth,
          ...(mergedHeaders ? { headers: mergedHeaders } : {}),
        },
        type: 'oauth',
        source: `OAuth (${provider.id})`,
        ...(active.expires < Number.MAX_SAFE_INTEGER ? { expiresAt: active.expires } : {}),
      };
    }
  }

  // Ambient env + .env fallback
  for (const envName of provider.envVars) {
    const found = await authContext.env(envName);
    if (found) {
      return {
        auth: {
          apiKey: found.value,
          baseUrl: provider.baseURL,
          ...(baseHeaders ? { headers: baseHeaders } : {}),
          wireApi,
        },
        type: 'api_key',
        source: found.source,
      };
    }
  }

  return undefined;
}

/**
 * Returns non-secret status metadata + redacted preview for UI/CLI display.
 * Never triggers OAuth refresh or returns raw secrets.
 */
export async function describeProviderAuth(
  provider: ProviderDefinition,
  credentials: CredentialStore,
  authContext: AuthContext,
): Promise<ProviderAuthStatus> {
  const base = {
    id: provider.id,
    name: provider.name,
    baseURL: provider.baseURL,
    defaultModel: provider.defaultModel,
    suggestedModels: provider.suggestedModels ?? [provider.defaultModel],
    supportsOAuth: Boolean(provider.oauth),
    allowCustomBaseUrl: Boolean(provider.allowCustomBaseUrl),
    ...(provider.wireApi ? { wireApi: provider.wireApi } : {}),
    envVars: provider.envVars,
  };

  const listed = await credentials.list();
  const stored = listed.find((item) => item.providerId === provider.id);
  if (stored) {
    return {
      ...base,
      configured: true,
      authType: stored.type,
      source: stored.type === 'oauth' ? `OAuth (${provider.id})` : '~/.ari/auth.json',
      ...(stored.masked ? { masked: stored.masked } : {}),
      ...(stored.expiresAt !== undefined ? { expiresAt: stored.expiresAt } : {}),
    };
  }

  for (const envName of provider.envVars) {
    const found = await authContext.env(envName);
    if (found) {
      return {
        ...base,
        configured: true,
        authType: 'api_key',
        source: found.source,
        masked: maskSecret(found.value),
      };
    }
  }

  return { ...base, configured: false };
}
