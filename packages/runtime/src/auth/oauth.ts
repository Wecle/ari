import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AuthInteraction, OAuthCredential, OAuthProvider } from './types';

function base64urlEncode(bytes: Uint8Array): string {
  return Buffer.from(bytes)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
}

/** Generates an RFC 7636 PKCE verifier and S256 challenge using Web Crypto. */
export async function generatePKCE(): Promise<{ verifier: string; challenge: string }> {
  const verifierBytes = new Uint8Array(32);
  crypto.getRandomValues(verifierBytes);
  const verifier = base64urlEncode(verifierBytes);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const challenge = base64urlEncode(new Uint8Array(digest));
  return { verifier, challenge };
}

export type OAuthCallbackResult<T> =
  | { status: 'ok'; value: T }
  | { status: 'error'; error: string }
  | { status: 'cancelled' };

export interface OAuthCallbackServer<T> {
  readonly port: number;
  readonly url: string;
  wait(): Promise<OAuthCallbackResult<T>>;
  cancel(): void;
  close(): void;
}

export interface StartOAuthCallbackServerOptions<T> {
  host?: string;
  /** `0` picks an ephemeral localhost port. */
  port?: number;
  callbackPath?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Parses callback URL query params; return `{ ok: true, value }` to resolve or `{ ok: false, error }` to show an error page. */
  handle(url: URL): { ok: true; value: T } | { ok: false; error: string };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function callbackHtml(title: string, detail: string, ok: boolean): string {
  const color = ok ? '#22c55e' : '#ef4444';
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;background:#0c0e12;color:#f2f4f8;display:grid;place-items:center;height:100vh;margin:0}
.card{background:#151922;border:1px solid #272d3a;border-radius:12px;padding:28px 32px;max-width:460px;text-align:center}
h1{font-size:18px;margin:0 0 10px;color:${color}}p{font-size:14px;color:#9aa4b6;margin:0;line-height:1.5}</style></head>
<body><div class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p></div></body></html>`;
}

/**
 * Starts a one-shot localhost loopback HTTP server to receive OAuth redirects.
 * When `host` is `'localhost'`, binds IPv4 (`127.0.0.1`) and best-effort IPv6 (`::1`) on the same port
 * so dual-stack browsers resolving `localhost` to either address succeed reliably.
 */
export async function startOAuthCallbackServer<T>(
  options: StartOAuthCallbackServerOptions<T>,
): Promise<OAuthCallbackServer<T>> {
  const host = options.host ?? '127.0.0.1';
  const callbackPath = options.callbackPath ?? '/callback';
  const timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;

  let settled = false;
  let resolveWait!: (result: OAuthCallbackResult<T>) => void;
  const waitPromise = new Promise<OAuthCallbackResult<T>>((resolve) => {
    resolveWait = resolve;
  });

  const servers: Server[] = [];

  const finish = (result: OAuthCallbackResult<T>) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
    resolveWait(result);
    for (const s of servers) {
      s.close();
      s.closeAllConnections?.();
    }
  };

  const handleRequest = (req: IncomingMessage, res: ServerResponse) => {
    const reqUrl = new URL(req.url ?? '/', `http://${host}`);
    if (reqUrl.pathname !== callbackPath) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Not found');
      return;
    }
    const result = options.handle(reqUrl);
    if (result.ok) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        callbackHtml('Authorization complete', 'You can close this tab and return to Ari.', true),
      );
      finish({ status: 'ok', value: result.value });
    } else {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end(callbackHtml('Authorization failed', result.error, false));
      finish({ status: 'error', error: result.error });
    }
  };

  const listenOn = async (bindHost: string, bindPort: number): Promise<Server> => {
    const srv = createServer(handleRequest);
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(bindPort, bindHost, () => {
        srv.off('error', reject);
        resolve();
      });
    });
    return srv;
  };

  const primaryHost = host === 'localhost' ? '127.0.0.1' : host;
  const primary = await listenOn(primaryHost, options.port ?? 0);
  servers.push(primary);
  const port = (primary.address() as AddressInfo).port;

  if (host === 'localhost') {
    const ipv6 = await listenOn('::1', port).catch(() => null);
    if (ipv6) servers.push(ipv6);
  }

  const onAbort = () => finish({ status: 'cancelled' });
  options.signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => finish({ status: 'cancelled' }), timeoutMs);
  timer.unref?.();

  const url = `http://${host}:${port}${callbackPath}`;

  return {
    port,
    url,
    wait: () => waitPromise,
    cancel: () => finish({ status: 'cancelled' }),
    close: () => finish({ status: 'cancelled' }),
  };
}

/**
 * Races the local loopback callback server against a manual code/URL paste prompt so OAuth works
 * both locally (browser redirects automatically) and over SSH / headless terminals.
 */
export async function waitForCallbackOrManualInput<T>(
  interaction: AuthInteraction,
  callback: OAuthCallbackServer<T> | undefined,
  prompt: { message: string; placeholder?: string },
): Promise<{ type: 'callback'; value: T } | { type: 'manual'; input: string }> {
  const manualAbort = new AbortController();
  let manualError: Error | undefined;
  const manual = interaction
    .prompt({ type: 'manual_code', ...prompt, signal: manualAbort.signal })
    .then((input) => {
      callback?.cancel();
      return input;
    })
    .catch((error: unknown) => {
      manualError = error instanceof Error ? error : new Error(String(error));
      callback?.cancel();
      return undefined;
    });

  try {
    const cbResult = await callback?.wait();
    if (manualError && !manualAbort.signal.aborted) throw manualError;
    if (cbResult?.status === 'ok') return { type: 'callback', value: cbResult.value };
    if (cbResult?.status === 'error') throw new Error(cbResult.error);
    const input = await manual;
    if (manualError) throw manualError;
    return { type: 'manual', input: input ?? '' };
  } finally {
    manualAbort.abort();
  }
}

export type OAuthDeviceCodePollResult<T> =
  | { status: 'pending' }
  | { status: 'slow_down'; intervalSeconds?: number }
  | { status: 'failed'; message: string }
  | { status: 'complete'; value: T };

export interface OAuthDeviceCodePollOptions<T> {
  intervalSeconds?: number;
  expiresInSeconds?: number;
  waitBeforeFirstPoll?: boolean;
  poll: () => Promise<OAuthDeviceCodePollResult<T>>;
  signal: AbortSignal;
}

const MINIMUM_POLL_INTERVAL_MS = 1_000;
const DEFAULT_POLL_INTERVAL_SECONDS = 5;
const SLOW_DOWN_INCREMENT_MS = 5_000;

async function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new Error('Login cancelled');
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Login cancelled'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** RFC 8628 device authorization polling loop (respects `slow_down` interval increases and abort signals). */
export async function pollOAuthDeviceCodeFlow<T>(
  options: OAuthDeviceCodePollOptions<T>,
): Promise<T> {
  const deadline =
    typeof options.expiresInSeconds === 'number'
      ? Date.now() + options.expiresInSeconds * 1000
      : Number.POSITIVE_INFINITY;
  let intervalMs = Math.max(
    MINIMUM_POLL_INTERVAL_MS,
    Math.floor((options.intervalSeconds ?? DEFAULT_POLL_INTERVAL_SECONDS) * 1000),
  );

  if (options.waitBeforeFirstPoll) {
    const remaining = deadline - Date.now();
    if (remaining > 0) await abortableSleep(Math.min(intervalMs, remaining), options.signal);
  }

  while (Date.now() < deadline) {
    if (options.signal.aborted) throw new Error('Login cancelled');
    const result = await options.poll();
    if (result.status === 'complete') return result.value;
    if (result.status === 'failed') throw new Error(result.message);
    if (result.status === 'slow_down') {
      intervalMs =
        typeof result.intervalSeconds === 'number' &&
        Number.isFinite(result.intervalSeconds) &&
        result.intervalSeconds > 0
          ? Math.max(MINIMUM_POLL_INTERVAL_MS, Math.floor(result.intervalSeconds * 1000))
          : Math.max(MINIMUM_POLL_INTERVAL_MS, intervalMs + SLOW_DOWN_INCREMENT_MS);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await abortableSleep(Math.min(intervalMs, remaining), options.signal);
  }

  throw new Error('Device flow timed out');
}

function parseAuthorizationCode(input: string): {
  code?: string;
  state?: string;
  isCallbackUrl: boolean;
} {
  const trimmed = input.trim();
  if (!trimmed) return { isCallbackUrl: false };
  try {
    const parsed = new URL(trimmed);
    return {
      code: parsed.searchParams.get('code') ?? undefined,
      state: parsed.searchParams.get('state') ?? undefined,
      isCallbackUrl: true,
    };
  } catch {
    // not a full URL
  }
  if (trimmed.includes('code=')) {
    const params = new URLSearchParams(trimmed.replace(/^\?/, ''));
    return {
      code: params.get('code') ?? undefined,
      state: params.get('state') ?? undefined,
      isCallbackUrl: true,
    };
  }
  return { code: trimmed, isCallbackUrl: false };
}

/**
 * Official OpenRouter OAuth PKCE flow (`https://openrouter.ai/auth`).
 * Exchanges a one-time PKCE authorization code for a user-controlled OpenRouter API key.
 */
export const openRouterOAuthProvider: OAuthProvider = {
  id: 'openrouter',
  label: 'OpenRouter OAuth (Browser)',
  async login(interaction, signal) {
    const { verifier, challenge } = await generatePKCE();
    const callback = await startOAuthCallbackServer<string>({
      callbackPath: '/callback',
      signal,
      handle(url) {
        const error = url.searchParams.get('error');
        if (error) return { ok: false, error };
        const code = url.searchParams.get('code');
        if (!code) return { ok: false, error: 'Missing authorization code' };
        return { ok: true, value: code };
      },
    }).catch(() => undefined);

    try {
      const callbackUrl = callback?.url ?? 'http://127.0.0.1:3000/callback';
      const authUrl = new URL('https://openrouter.ai/auth');
      authUrl.searchParams.set('callback_url', callbackUrl);
      authUrl.searchParams.set('code_challenge', challenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');

      interaction.notify({
        type: 'auth_url',
        url: authUrl.toString(),
        instructions: callback
          ? 'Open the URL in your browser to authorize OpenRouter, or paste the callback URL / code below.'
          : 'Open the URL in your browser and paste the final callback URL or code below.',
      });

      const received = await waitForCallbackOrManualInput(interaction, callback, {
        message: 'Paste OpenRouter redirect URL or authorization code (or complete in browser)',
        placeholder: 'http://127.0.0.1:.../callback?code=... or <code>',
      });

      const code =
        received.type === 'callback' ? received.value : parseAuthorizationCode(received.input).code;
      if (!code) throw new Error('No authorization code received');

      interaction.notify({
        type: 'progress',
        message: 'Exchanging OpenRouter authorization code...',
      });

      const response = await fetch('https://openrouter.ai/api/v1/auth/keys', {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({
          code,
          code_verifier: verifier,
          code_challenge_method: 'S256',
        }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      });

      const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      if (!response.ok || typeof body.key !== 'string' || !body.key.trim()) {
        const reason =
          typeof body.message === 'string'
            ? body.message
            : typeof body.error === 'string'
              ? body.error
              : `HTTP ${response.status}`;
        throw new Error(`OpenRouter OAuth failed: ${reason}`);
      }

      return {
        type: 'oauth',
        access: body.key.trim(),
        refresh: '',
        expires: Number.MAX_SAFE_INTEGER,
        updatedAt: Date.now(),
      };
    } finally {
      callback?.close();
    }
  },
};

export interface GenericOAuthPkceConfig {
  id: string;
  label: string;
  authorizeUrl: string;
  tokenUrl: string;
  clientId: string;
  scopes?: string;
  callbackPort?: number;
  callbackPath?: string;
  extraAuthorizeParams?: Record<string, string>;
}

/**
 * Generic RFC 6749 + PKCE OAuth provider factory with automatic refresh-token rotation support.
 * Use this to wire enterprise OAuth gateways or custom OAuth2 LLM providers into `@wecle/ari-runtime/auth`.
 */
export function createOAuthPkceProvider(config: GenericOAuthPkceConfig): OAuthProvider {
  const parseTokenResponse = async (
    response: Response,
    fallbackRefresh = '',
  ): Promise<OAuthCredential> => {
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok || typeof body.access_token !== 'string' || !body.access_token.trim()) {
      const detail =
        typeof body.error_description === 'string'
          ? body.error_description
          : typeof body.error === 'string'
            ? body.error
            : `HTTP ${response.status}`;
      throw new Error(`OAuth token request failed for ${config.id}: ${detail}`);
    }
    const expiresIn =
      typeof body.expires_in === 'number' && Number.isFinite(body.expires_in)
        ? body.expires_in
        : 3600;
    return {
      type: 'oauth',
      access: body.access_token,
      refresh: typeof body.refresh_token === 'string' ? body.refresh_token : fallbackRefresh,
      expires: Date.now() + expiresIn * 1000,
      updatedAt: Date.now(),
    };
  };

  return {
    id: config.id,
    label: config.label,
    async login(interaction, signal) {
      const { verifier, challenge } = await generatePKCE();
      const expectedState = randomBytes(16).toString('hex');
      const callback = await startOAuthCallbackServer<{ code: string; state?: string }>({
        port: config.callbackPort ?? 0,
        callbackPath: config.callbackPath ?? '/callback',
        signal,
        handle(url) {
          const error = url.searchParams.get('error');
          if (error)
            return { ok: false, error: url.searchParams.get('error_description') ?? error };
          const code = url.searchParams.get('code');
          if (!code) return { ok: false, error: 'Missing authorization code' };
          const state = url.searchParams.get('state') ?? undefined;
          if (!state || state !== expectedState) {
            return { ok: false, error: 'OAuth state mismatch' };
          }
          return { ok: true, value: { code, state } };
        },
      }).catch(() => undefined);

      try {
        const redirectUri =
          callback?.url ??
          `http://127.0.0.1:${config.callbackPort ?? 8765}${config.callbackPath ?? '/callback'}`;
        const authUrl = new URL(config.authorizeUrl);
        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('client_id', config.clientId);
        authUrl.searchParams.set('redirect_uri', redirectUri);
        authUrl.searchParams.set('code_challenge', challenge);
        authUrl.searchParams.set('code_challenge_method', 'S256');
        authUrl.searchParams.set('state', expectedState);
        if (config.scopes) authUrl.searchParams.set('scope', config.scopes);
        for (const [k, v] of Object.entries(config.extraAuthorizeParams ?? {})) {
          authUrl.searchParams.set(k, v);
        }

        interaction.notify({
          type: 'auth_url',
          url: authUrl.toString(),
          instructions: 'Complete sign-in in your browser, or paste the callback URL / code below.',
        });

        const received = await waitForCallbackOrManualInput(interaction, callback, {
          message: `Paste redirect URL or authorization code for ${config.label}`,
          placeholder: 'http://127.0.0.1:.../callback?code=...',
        });

        const parsed =
          received.type === 'callback'
            ? { ...received.value, isCallbackUrl: true }
            : parseAuthorizationCode(received.input);
        if (!parsed.code) throw new Error('No authorization code received');
        if (
          parsed.isCallbackUrl
            ? parsed.state !== expectedState
            : Boolean(parsed.state && parsed.state !== expectedState)
        ) {
          throw new Error('OAuth state mismatch');
        }

        interaction.notify({
          type: 'progress',
          message: `Exchanging token for ${config.label}...`,
        });

        const form = new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: config.clientId,
          code: parsed.code,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        });
        const response = await fetch(config.tokenUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
          },
          body: form.toString(),
          signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        });
        return parseTokenResponse(response);
      } finally {
        callback?.close();
      }
    },

    async refresh(credential, signal) {
      if (!credential.refresh) {
        throw new Error(`OAuth credential for ${config.id} has no refresh token`);
      }
      const form = new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: config.clientId,
        refresh_token: credential.refresh,
      });
      const response = await fetch(config.tokenUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: form.toString(),
        signal,
      });
      return parseTokenResponse(response, credential.refresh);
    },
  };
}
