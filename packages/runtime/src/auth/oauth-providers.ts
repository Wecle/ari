import { randomBytes } from 'node:crypto';
import {
  generatePKCE,
  pollOAuthDeviceCodeFlow,
  startOAuthCallbackServer,
  waitForCallbackOrManualInput,
} from './oauth';
import type { ModelAuth, OAuthCredential, OAuthProvider } from './types';

function trustedHttpUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch {
    return null;
  }
}

function normalizeDomain(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  try {
    const url = trimmed.includes('://') ? new URL(trimmed) : new URL(`https://${trimmed}`);
    return url.hostname;
  } catch {
    return null;
  }
}

async function fetchJsonOrThrow(url: string, init: RequestInit): Promise<Record<string, unknown>> {
  const response = await fetch(url, init);
  const text = await response.text().catch(() => '');
  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText}: ${text || 'request failed'}`);
  }
  const parsed: unknown = text ? JSON.parse(text) : {};
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object from ${url}`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * Parses an OAuth token/device polling response per RFC 8628 §3.5:
 * standard OAuth servers return HTTP 400 Bad Request with a JSON `{ error: "authorization_pending" | "slow_down" | ... }`
 * payload during device flow polling, so both 2xx and 400 JSON bodies are parsed before checking errors.
 */
async function fetchOAuthTokenResponse(
  url: string,
  init: RequestInit,
): Promise<Record<string, unknown>> {
  const response = await fetch(url, init);
  const text = await response.text().catch(() => '');
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`${response.status} ${response.statusText}: ${text || 'non-JSON response'}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object from ${url}`);
  }
  const obj = parsed as Record<string, unknown>;
  if (!response.ok && response.status !== 400) {
    const detail =
      typeof obj.error_description === 'string'
        ? obj.error_description
        : typeof obj.error === 'string'
          ? obj.error
          : text || 'request failed';
    throw new Error(`${response.status} ${response.statusText}: ${detail}`);
  }
  return obj;
}

// ---------------------------------------------------------------------------
// Generic RFC 8628 Device Code OAuth Provider Factory
// ---------------------------------------------------------------------------

export interface GenericOAuthDeviceConfig {
  id: string;
  label: string;
  deviceCodeUrl: string;
  tokenUrl: string;
  clientId: string;
  scope?: string;
  headers?: Record<string, string>;
}

/**
 * Generic RFC 8628 Device Authorization Grant provider factory with automatic refresh support.
 * Ideal for SSH / headless CLIs and enterprise IdPs that support device code sign-in.
 */
export function createOAuthDeviceProvider(config: GenericOAuthDeviceConfig): OAuthProvider {
  const commonHeaders = {
    Accept: 'application/json',
    'Content-Type': 'application/x-www-form-urlencoded',
    ...config.headers,
  };

  return {
    id: config.id,
    label: config.label,
    async login(interaction, signal) {
      const body = new URLSearchParams({ client_id: config.clientId });
      if (config.scope) body.set('scope', config.scope);

      const device = await fetchJsonOrThrow(config.deviceCodeUrl, {
        method: 'POST',
        headers: commonHeaders,
        body,
        signal,
      });

      const deviceCode = device.device_code;
      const userCode = device.user_code;
      const verificationUri = device.verification_uri;
      const expiresIn = typeof device.expires_in === 'number' ? device.expires_in : 900;
      const interval = typeof device.interval === 'number' ? device.interval : 5;

      if (
        typeof deviceCode !== 'string' ||
        typeof userCode !== 'string' ||
        typeof verificationUri !== 'string'
      ) {
        throw new Error(`Invalid device code response from ${config.id}`);
      }
      const safeUri = trustedHttpUrl(verificationUri);
      if (!safeUri) throw new Error('Untrusted verification_uri in device code response');

      interaction.notify({
        type: 'device_code',
        userCode,
        verificationUri: safeUri,
        message: `Open ${safeUri} and enter code ${userCode} to authorize ${config.label}.`,
      });

      const tokenBody = await pollOAuthDeviceCodeFlow<Record<string, unknown>>({
        intervalSeconds: interval,
        expiresInSeconds: expiresIn,
        waitBeforeFirstPoll: true,
        signal,
        poll: async () => {
          const raw = await fetchOAuthTokenResponse(config.tokenUrl, {
            method: 'POST',
            headers: commonHeaders,
            body: new URLSearchParams({
              client_id: config.clientId,
              device_code: deviceCode,
              grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
            }),
            signal,
          });
          if (typeof raw.access_token === 'string' && raw.access_token) {
            return { status: 'complete', value: raw };
          }
          if (raw.error === 'authorization_pending') return { status: 'pending' };
          if (raw.error === 'slow_down') {
            return {
              status: 'slow_down',
              ...(typeof raw.interval === 'number' ? { intervalSeconds: raw.interval } : {}),
            };
          }
          const detail =
            typeof raw.error_description === 'string'
              ? raw.error_description
              : typeof raw.error === 'string'
                ? raw.error
                : 'Device flow failed';
          return { status: 'failed', message: detail };
        },
      });

      const expiresSeconds =
        typeof tokenBody.expires_in === 'number' && Number.isFinite(tokenBody.expires_in)
          ? tokenBody.expires_in
          : 3600;
      return {
        type: 'oauth',
        access: tokenBody.access_token as string,
        refresh: typeof tokenBody.refresh_token === 'string' ? tokenBody.refresh_token : '',
        expires:
          typeof tokenBody.expires_in === 'number'
            ? Date.now() + expiresSeconds * 1000
            : Number.MAX_SAFE_INTEGER,
        updatedAt: Date.now(),
      };
    },

    async refresh(credential, signal) {
      if (!credential.refresh) {
        throw new Error(`OAuth credential for ${config.id} has no refresh token`);
      }
      const raw = await fetchJsonOrThrow(config.tokenUrl, {
        method: 'POST',
        headers: commonHeaders,
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: config.clientId,
          refresh_token: credential.refresh,
        }),
        signal,
      });
      if (typeof raw.access_token !== 'string' || !raw.access_token) {
        throw new Error(`Token refresh failed for ${config.id}`);
      }
      const expiresSeconds =
        typeof raw.expires_in === 'number' && Number.isFinite(raw.expires_in)
          ? raw.expires_in
          : 3600;
      return {
        ...credential,
        access: raw.access_token,
        refresh: typeof raw.refresh_token === 'string' ? raw.refresh_token : credential.refresh,
        expires: Date.now() + expiresSeconds * 1000,
        updatedAt: Date.now(),
      };
    },
  };
}

// ---------------------------------------------------------------------------
// GitHub Copilot OAuth (RFC 8628 Device Flow + Copilot Token Exchange)
// ---------------------------------------------------------------------------

const GITHUB_COPILOT_CLIENT_ID = atob('SXYxLmI1MDdhMDhjODdlY2ZlOTg=');
export const COPILOT_HEADERS: Record<string, string> = {
  'User-Agent': 'GitHubCopilotChat/0.35.0',
  'Editor-Version': 'vscode/1.107.0',
  'Editor-Plugin-Version': 'copilot-chat/0.35.0',
  'Copilot-Integration-Id': 'vscode-chat',
};

export function getGitHubCopilotBaseUrl(token?: string, enterpriseDomain?: string): string {
  if (token) {
    const match = /proxy-ep=([^;]+)/.exec(token);
    if (match?.[1]) {
      return `https://${match[1].replace(/^proxy\./, 'api.')}`;
    }
  }
  if (enterpriseDomain) return `https://copilot-api.${enterpriseDomain}`;
  return 'https://api.individual.githubcopilot.com';
}

async function exchangeCopilotToken(
  githubAccessToken: string,
  enterpriseDomain: string | undefined,
  signal: AbortSignal,
): Promise<OAuthCredential> {
  const domain = enterpriseDomain || 'github.com';
  const raw = await fetchJsonOrThrow(`https://api.${domain}/copilot_internal/v2/token`, {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${githubAccessToken}`,
      ...COPILOT_HEADERS,
    },
    signal,
  });
  if (typeof raw.token !== 'string' || typeof raw.expires_at !== 'number') {
    throw new Error('Invalid GitHub Copilot token exchange response');
  }
  return {
    type: 'oauth',
    access: raw.token,
    refresh: githubAccessToken,
    expires: raw.expires_at * 1000 - 5 * 60 * 1000,
    ...(enterpriseDomain ? { extra: { enterpriseDomain } } : {}),
    updatedAt: Date.now(),
  };
}

export const githubCopilotOAuthProvider: OAuthProvider = {
  id: 'github-copilot',
  label: 'GitHub Copilot (Device Code)',
  async login(interaction, signal) {
    const domainInput = await interaction
      .prompt({
        type: 'text',
        message: 'GitHub Enterprise domain (leave empty for github.com)',
        placeholder: 'github.com',
        signal,
      })
      .catch(() => '');
    const enterpriseDomain = domainInput.trim()
      ? (normalizeDomain(domainInput) ?? undefined)
      : undefined;
    if (domainInput.trim() && !enterpriseDomain) {
      throw new Error(`Invalid GitHub domain "${domainInput}"`);
    }
    const domain = enterpriseDomain ?? 'github.com';

    const device = await fetchJsonOrThrow(`https://${domain}/login/device/code`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': 'GitHubCopilotChat/0.35.0',
      },
      body: new URLSearchParams({
        client_id: GITHUB_COPILOT_CLIENT_ID,
        scope: 'read:user',
      }),
      signal,
    });

    const deviceCode = device.device_code;
    const userCode = device.user_code;
    const verificationUri = device.verification_uri;
    const expiresIn = typeof device.expires_in === 'number' ? device.expires_in : 900;
    const interval = typeof device.interval === 'number' ? device.interval : 5;
    if (
      typeof deviceCode !== 'string' ||
      typeof userCode !== 'string' ||
      typeof verificationUri !== 'string'
    ) {
      throw new Error('Invalid GitHub device code response');
    }
    const safeUri = trustedHttpUrl(verificationUri);
    if (!safeUri) throw new Error('Untrusted GitHub verification_uri');

    interaction.notify({
      type: 'device_code',
      userCode,
      verificationUri: safeUri,
      message: `Open ${safeUri} and enter code ${userCode} to sign in to GitHub Copilot.`,
    });

    const githubToken = await pollOAuthDeviceCodeFlow<string>({
      intervalSeconds: interval,
      expiresInSeconds: expiresIn,
      waitBeforeFirstPoll: true,
      signal,
      poll: async () => {
        const raw = await fetchOAuthTokenResponse(`https://${domain}/login/oauth/access_token`, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': 'GitHubCopilotChat/0.35.0',
          },
          body: new URLSearchParams({
            client_id: GITHUB_COPILOT_CLIENT_ID,
            device_code: deviceCode,
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          }),
          signal,
        });
        if (typeof raw.access_token === 'string' && raw.access_token) {
          return { status: 'complete', value: raw.access_token };
        }
        if (raw.error === 'authorization_pending') return { status: 'pending' };
        if (raw.error === 'slow_down') {
          return {
            status: 'slow_down',
            ...(typeof raw.interval === 'number' ? { intervalSeconds: raw.interval } : {}),
          };
        }
        return {
          status: 'failed',
          message:
            typeof raw.error_description === 'string'
              ? raw.error_description
              : typeof raw.error === 'string'
                ? raw.error
                : 'GitHub Copilot device login failed',
        };
      },
    });

    interaction.notify({
      type: 'progress',
      message: 'Exchanging GitHub token for Copilot token...',
    });
    return exchangeCopilotToken(githubToken, enterpriseDomain, signal);
  },

  async refresh(credential, signal) {
    const enterpriseDomain =
      typeof credential.extra?.enterpriseDomain === 'string'
        ? credential.extra.enterpriseDomain
        : undefined;
    return exchangeCopilotToken(credential.refresh, enterpriseDomain, signal);
  },

  toModelAuth(credential): ModelAuth {
    const enterpriseDomain =
      typeof credential.extra?.enterpriseDomain === 'string'
        ? credential.extra.enterpriseDomain
        : undefined;
    return {
      apiKey: credential.access,
      baseUrl: getGitHubCopilotBaseUrl(credential.access, enterpriseDomain),
      headers: { ...COPILOT_HEADERS },
    };
  },
};

// ---------------------------------------------------------------------------
// OpenAI Codex (ChatGPT OAuth — Browser PKCE + Refresh)
// ---------------------------------------------------------------------------

const OPENAI_CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const OPENAI_AUTH_BASE = 'https://auth.openai.com';
const OPENAI_CODEX_REDIRECT_URI = 'http://localhost:1455/auth/callback';
const OPENAI_JWT_CLAIM_PATH = 'https://api.openai.com/auth';
const OPENAI_CODEX_ORIGINATOR = 'codex_cli_rs';

export const CODEX_HEADERS: Record<string, string> = {
  originator: OPENAI_CODEX_ORIGINATOR,
  'User-Agent': `${OPENAI_CODEX_ORIGINATOR}/0.1.0`,
  'OpenAI-Beta': 'responses=experimental',
};

function extractOpenAIAccountId(jwt: string): string | undefined {
  try {
    const payloadPart = jwt.split('.')[1];
    if (!payloadPart) return undefined;
    const json = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    const authClaim = json[OPENAI_JWT_CLAIM_PATH] as Record<string, unknown> | undefined;
    return typeof authClaim?.chatgpt_account_id === 'string'
      ? authClaim.chatgpt_account_id
      : undefined;
  } catch {
    return undefined;
  }
}

async function exchangeOpenAICodexToken(
  params: URLSearchParams,
  signal: AbortSignal,
): Promise<OAuthCredential> {
  const raw = await fetchJsonOrThrow(`${OPENAI_AUTH_BASE}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params,
    signal,
  });
  if (
    typeof raw.access_token !== 'string' ||
    typeof raw.refresh_token !== 'string' ||
    typeof raw.expires_in !== 'number'
  ) {
    throw new Error('OpenAI Codex token response missing required fields');
  }
  const accountId = extractOpenAIAccountId(raw.access_token);
  return {
    type: 'oauth',
    access: raw.access_token,
    refresh: raw.refresh_token,
    expires: Date.now() + raw.expires_in * 1000,
    ...(accountId ? { accountId } : {}),
    updatedAt: Date.now(),
  };
}

function parseCodeAndState(input: string): {
  code?: string;
  state?: string;
  isCallbackUrl: boolean;
} {
  const value = input.trim();
  if (!value) return { isCallbackUrl: false };
  try {
    const parsed = new URL(value);
    return {
      code: parsed.searchParams.get('code') ?? undefined,
      state: parsed.searchParams.get('state') ?? undefined,
      isCallbackUrl: true,
    };
  } catch {
    // not a URL
  }
  if (value.includes('#')) {
    const [code, state] = value.split('#', 2);
    return { code, state, isCallbackUrl: true };
  }
  if (value.includes('code=')) {
    const p = new URLSearchParams(value.replace(/^\?/, ''));
    return {
      code: p.get('code') ?? undefined,
      state: p.get('state') ?? undefined,
      isCallbackUrl: true,
    };
  }
  return { code: value, isCallbackUrl: false };
}

export const openaiCodexOAuthProvider: OAuthProvider = {
  id: 'openai-codex',
  label: 'OpenAI Codex (ChatGPT OAuth)',
  async login(interaction, signal) {
    const { verifier, challenge } = await generatePKCE();
    const expectedState = randomBytes(16).toString('hex');

    const callback = await startOAuthCallbackServer<{ code: string; state?: string }>({
      host: 'localhost',
      port: 1455,
      callbackPath: '/auth/callback',
      signal,
      handle(url) {
        const error = url.searchParams.get('error');
        if (error) return { ok: false, error: url.searchParams.get('error_description') ?? error };
        const code = url.searchParams.get('code');
        if (!code) return { ok: false, error: 'Missing authorization code' };
        const state = url.searchParams.get('state') ?? undefined;
        if (!state || state !== expectedState) return { ok: false, error: 'OAuth state mismatch' };
        return { ok: true, value: { code, state } };
      },
    }).catch(() => undefined);

    try {
      const authUrl = new URL(`${OPENAI_AUTH_BASE}/oauth/authorize`);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('client_id', OPENAI_CODEX_CLIENT_ID);
      authUrl.searchParams.set('redirect_uri', OPENAI_CODEX_REDIRECT_URI);
      authUrl.searchParams.set('scope', 'openid profile email offline_access');
      authUrl.searchParams.set('code_challenge', challenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      authUrl.searchParams.set('state', expectedState);
      authUrl.searchParams.set('id_token_add_organizations', 'true');
      authUrl.searchParams.set('codex_cli_simplified_flow', 'true');
      authUrl.searchParams.set('originator', OPENAI_CODEX_ORIGINATOR);

      interaction.notify({
        type: 'auth_url',
        url: authUrl.toString(),
        instructions:
          'Complete OpenAI sign-in in your browser, or paste the final localhost redirect URL below.',
      });

      const received = await waitForCallbackOrManualInput(interaction, callback, {
        message: 'Paste redirect URL or authorization code (or complete in browser)',
        placeholder: `${OPENAI_CODEX_REDIRECT_URI}?code=...`,
      });

      const parsed =
        received.type === 'callback'
          ? { ...received.value, isCallbackUrl: true }
          : parseCodeAndState(received.input);
      if (!parsed.code) throw new Error('No authorization code received');
      if (
        parsed.isCallbackUrl
          ? parsed.state !== expectedState
          : Boolean(parsed.state && parsed.state !== expectedState)
      ) {
        throw new Error('OAuth state mismatch');
      }

      interaction.notify({ type: 'progress', message: 'Exchanging OpenAI Codex token...' });
      return exchangeOpenAICodexToken(
        new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: OPENAI_CODEX_CLIENT_ID,
          code: parsed.code,
          code_verifier: verifier,
          redirect_uri: OPENAI_CODEX_REDIRECT_URI,
        }),
        AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      );
    } finally {
      callback?.close();
    }
  },

  async refresh(credential, signal) {
    return exchangeOpenAICodexToken(
      new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: credential.refresh,
        client_id: OPENAI_CODEX_CLIENT_ID,
      }),
      signal,
    );
  },

  toModelAuth(credential): ModelAuth {
    return {
      apiKey: credential.access,
      baseUrl: 'https://chatgpt.com/backend-api/codex',
      wireApi: 'openai-responses',
      headers: {
        ...CODEX_HEADERS,
        ...(credential.accountId ? { 'ChatGPT-Account-ID': credential.accountId } : {}),
      },
    };
  },
};
