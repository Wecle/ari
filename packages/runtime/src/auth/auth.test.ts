import { chmod, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveCompaction } from '@wecle/ari-kernel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_PROVIDERS,
  createNodeAuthContext,
  createOAuthDeviceProvider,
  createOAuthPkceProvider,
  describeProviderAuth,
  FileConfigStore,
  FileCredentialStore,
  generatePKCE,
  getGitHubCopilotBaseUrl,
  githubCopilotOAuthProvider,
  LoginManager,
  MemoryConfigStore,
  MemoryCredentialStore,
  maskSecret,
  openaiCodexOAuthProvider,
  parseDotEnv,
  pollOAuthDeviceCodeFlow,
  resolveActiveModel,
  resolveModelMetadata,
  resolveProviderAuth,
  startOAuthCallbackServer,
  supportsDefaultSummaryCompaction,
  waitForCallbackOrManualInput,
} from './index';
import type { AuthInteraction, OAuthProvider, ProviderDefinition } from './types';

const dirs: string[] = [];
async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ari-auth-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('FileCredentialStore', () => {
  it('writes atomically with 0600 permissions, redacts in list(), and resolves $ENV_VAR references', async () => {
    const dir = await makeTempDir();
    const file = join(dir, 'auth.json');
    const store = new FileCredentialStore(file, {
      envLookup: (name) => (name === 'MY_SECRET_KEY' ? 'sk-from-env-ref-9999' : undefined),
    });

    await store.modify('deepseek', async () => ({
      type: 'api_key',
      key: 'sk-deepseek-super-secret-1234',
    }));
    await store.modify('openai', async () => ({
      type: 'api_key',
      key: '$MY_SECRET_KEY',
    }));

    if (process.platform !== 'win32') {
      const info = await stat(file);
      expect(info.mode & 0o777).toBe(0o600);
    }

    const listed = await store.list();
    expect(listed).toHaveLength(2);
    expect(JSON.stringify(listed)).not.toContain('super-secret');
    expect(listed.find((x) => x.providerId === 'deepseek')?.masked).toBe('sk-d••••1234');
    expect(listed.find((x) => x.providerId === 'openai')?.masked).toBe('$MY_SECRET_KEY');

    expect((await store.read('openai'))?.type).toBe('api_key');
    const openaiCred = await store.read('openai');
    expect(openaiCred?.type === 'api_key' && openaiCred.key).toBe('sk-from-env-ref-9999');

    await store.delete('deepseek');
    expect(await store.read('deepseek')).toBeUndefined();
  });

  it('refuses to read a credential file with overly open POSIX permissions', async () => {
    if (process.platform === 'win32') return;
    const dir = await makeTempDir();
    const file = join(dir, 'auth.json');
    await writeFile(file, JSON.stringify({ deepseek: { type: 'api_key', key: 'sk-1234567890' } }));
    await chmod(file, 0o644);

    const store = new FileCredentialStore(file);
    await expect(store.read('deepseek')).rejects.toThrow(/chmod 600/);
  });
});

describe('createNodeAuthContext & precedence', () => {
  it('layers process.env > project .env > home .env without mutating process.env', async () => {
    const projectDir = await makeTempDir();
    const ariHome = await makeTempDir();
    await writeFile(join(projectDir, '.env'), 'DEEPSEEK_API_KEY=from-project\nONLY_PROJ=1\n');
    await writeFile(join(ariHome, '.env'), 'DEEPSEEK_API_KEY=from-home\nONLY_HOME=2\n');

    const ctx = createNodeAuthContext({
      env: { OPENAI_API_KEY: 'from-env' },
      cwd: projectDir,
      ariHome,
    });

    expect(await ctx.env('OPENAI_API_KEY')).toEqual({
      value: 'from-env',
      source: 'OPENAI_API_KEY',
    });
    expect(await ctx.env('DEEPSEEK_API_KEY')).toEqual({
      value: 'from-project',
      source: '.env (DEEPSEEK_API_KEY)',
    });
    expect(await ctx.env('ONLY_HOME')).toEqual({
      value: '2',
      source: '~/.ari/.env (ONLY_HOME)',
    });
    expect(parseDotEnv('export FOO="bar" # comment\n# skip')).toEqual({ FOO: 'bar' });
  });

  it('prefers stored auth.json credential over ambient env vars', async () => {
    const deepseek = BUILTIN_PROVIDERS.find((p) => p.id === 'deepseek') as ProviderDefinition;
    const creds = new MemoryCredentialStore({
      deepseek: { type: 'api_key', key: 'sk-stored-wins-9999' },
    });
    const ctx = createNodeAuthContext({ env: { DEEPSEEK_API_KEY: 'sk-env-fallback' } });

    const resolved = await resolveProviderAuth(deepseek, creds, ctx);
    expect(resolved?.auth.apiKey).toBe('sk-stored-wins-9999');
    expect(resolved?.source).toBe('~/.ari/auth.json');

    await creds.delete('deepseek');
    const fallback = await resolveProviderAuth(deepseek, creds, ctx);
    expect(fallback?.auth.apiKey).toBe('sk-env-fallback');
    expect(fallback?.source).toBe('DEEPSEEK_API_KEY');
  });
});

describe('OAuth refresh locking & primitives', () => {
  it('refreshes an expiring OAuth token only once across concurrent callers and never falls back to env on error', async () => {
    const refresh = vi.fn(async (cred) => {
      await new Promise((r) => setTimeout(r, 20));
      return {
        ...cred,
        access: 'fresh-access-token',
        refresh: 'rotated-refresh-token',
        expires: Date.now() + 3_600_000,
      };
    });
    const provider: ProviderDefinition = {
      id: 'acme',
      name: 'Acme',
      baseURL: 'https://api.acme.test/v1',
      defaultModel: 'acme-1',
      envVars: ['ACME_API_KEY'],
      oauth: {
        id: 'acme',
        label: 'Acme OAuth',
        login: async () => {
          throw new Error('unused');
        },
        refresh,
      },
    };
    const creds = new MemoryCredentialStore({
      acme: {
        type: 'oauth',
        access: 'stale-access',
        refresh: 'initial-refresh',
        expires: Date.now() + 1_000, // inside 5m margin
      },
    });
    const ctx = createNodeAuthContext({ env: { ACME_API_KEY: 'sk-should-not-mask-failure' } });

    const [a, b] = await Promise.all([
      resolveProviderAuth(provider, creds, ctx),
      resolveProviderAuth(provider, creds, ctx),
    ]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(a?.auth.apiKey).toBe('fresh-access-token');
    expect(b?.auth.apiKey).toBe('fresh-access-token');

    // Failing refresh must reject rather than silently falling back to ACME_API_KEY
    const brokenProvider: ProviderDefinition = {
      ...provider,
      oauth: {
        ...(provider.oauth as OAuthProvider),
        refresh: async () => {
          throw new Error('invalid_grant');
        },
      },
    };
    await creds.modify('acme', async () => ({
      type: 'oauth',
      access: 'expired',
      refresh: 'bad-refresh',
      expires: Date.now() - 10_000,
    }));
    await expect(resolveProviderAuth(brokenProvider, creds, ctx)).rejects.toThrow(/invalid_grant/);
  });

  it('generates valid PKCE pairs and resolves loopback callback raced against manual prompt', async () => {
    const pkce = await generatePKCE();
    expect(pkce.verifier.length).toBeGreaterThanOrEqual(40);
    expect(pkce.challenge.length).toBeGreaterThanOrEqual(40);
    expect(pkce.verifier).not.toBe(pkce.challenge);

    const callback = await startOAuthCallbackServer<string>({
      callbackPath: '/callback',
      handle(url) {
        const code = url.searchParams.get('code');
        return code ? { ok: true, value: code } : { ok: false, error: 'missing code' };
      },
    });

    const interaction: AuthInteraction = {
      notify() {},
      prompt: (p) =>
        new Promise<string>((_resolve, reject) => {
          p.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
    };

    const waiting = waitForCallbackOrManualInput(interaction, callback, { message: 'paste' });
    const res = await fetch(`${callback.url}?code=abc123`);
    expect(res.status).toBe(200);
    expect(await waiting).toEqual({ type: 'callback', value: 'abc123' });
  });

  it('polls device code flow through pending and slow_down to complete', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const promise = pollOAuthDeviceCodeFlow<string>({
        intervalSeconds: 1,
        poll: async () => {
          calls += 1;
          if (calls === 1) return { status: 'pending' };
          if (calls === 2) return { status: 'slow_down', intervalSeconds: 2 };
          return { status: 'complete', value: 'tok-ok' };
        },
        signal: new AbortController().signal,
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await promise).toBe('tok-ok');
      expect(calls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('LoginManager & resolveActiveModel', () => {
  it('completes interactive OAuth via LoginManager and resolves active model with zero env vars', async () => {
    const creds = new MemoryCredentialStore();
    const config = new MemoryConfigStore();
    const manager = new LoginManager(creds, config);

    const mockOAuth: OAuthProvider = {
      id: 'openrouter',
      label: 'OpenRouter',
      async login(interaction) {
        interaction.notify({ type: 'auth_url', url: 'https://openrouter.ai/auth?demo=1' });
        const pasted = await interaction.prompt({
          type: 'manual_code',
          message: 'Paste code',
        });
        return {
          type: 'oauth',
          access: `or-key-${pasted}`,
          refresh: '',
          expires: Number.MAX_SAFE_INTEGER,
        };
      },
    };

    const started = manager.startOAuth(mockOAuth, { setAsDefault: true });
    // Allow microtask to emit notice and prompt
    await new Promise((r) => setTimeout(r, 10));
    const mid = manager.get(started.attemptId);
    expect(mid?.notices).toHaveLength(1);
    expect(mid?.prompt).not.toBeNull();

    expect(manager.answer(started.attemptId, mid?.prompt?.id ?? '', 'code-42')).toBe(true);
    await new Promise((r) => setTimeout(r, 10));

    expect(manager.get(started.attemptId)?.status).toBe('succeeded');

    const emptyEnvCtx = createNodeAuthContext({ env: {} });
    const active = await resolveActiveModel(config, creds, emptyEnvCtx);
    expect(active?.provider.id).toBe('openrouter');
    expect(active?.auth.auth.apiKey).toBe('or-key-code-42');
    expect(active?.auth.type).toBe('oauth');

    const status = await describeProviderAuth(
      BUILTIN_PROVIDERS.find((p) => p.id === 'openrouter') as ProviderDefinition,
      creds,
      emptyEnvCtx,
    );
    expect(status.configured).toBe(true);
    expect(status.authType).toBe('oauth');
    expect(status.masked).toBe(maskSecret('or-key-code-42'));
  });

  it('persists config.json via FileConfigStore cleanly', async () => {
    const dir = await makeTempDir();
    const store = new FileConfigStore(join(dir, 'config.json'));
    await store.update((c) => ({
      ...c,
      defaultProvider: 'deepseek',
      defaultModel: 'deepseek-reasoner',
    }));
    expect(await store.read()).toEqual({
      version: 1,
      defaultProvider: 'deepseek',
      defaultModel: 'deepseek-reasoner',
    });
  });

  it('validates and persists budget, compaction, and telemetry sections backwards-compatibly', async () => {
    const dir = await makeTempDir();
    const configPath = join(dir, 'config.json');
    const store = new FileConfigStore(configPath);

    await store.update((c) => ({
      ...c,
      defaultProvider: 'anthropic',
      budget: {
        maxSteps: 40,
        maxToolCalls: 80,
        maxTotalTokens: 500_000,
        maxWallMs: 600_000,
      },
      compaction: {
        sharedPrefix: true,
        summaryModel: ' google/gemini-2.5-flash ',
        warmTtlMs: 300_000,
      },
      telemetry: {
        enabled: true,
        jsonlPath: ' ~/.ari/telemetry.jsonl ',
        otlpEndpoint: ' https://otel.example.test/v1/traces ',
        otlpHeaders: { Authorization: ' Bearer secret-tok ' },
        serviceName: ' ari-cli ',
      },
    }));

    expect(await store.read()).toEqual({
      version: 1,
      defaultProvider: 'anthropic',
      budget: {
        maxSteps: 40,
        maxToolCalls: 80,
        maxTotalTokens: 500_000,
        maxWallMs: 600_000,
      },
      compaction: {
        sharedPrefix: true,
        summaryModel: 'google/gemini-2.5-flash',
        warmTtlMs: 300_000,
      },
      telemetry: {
        enabled: true,
        jsonlPath: '~/.ari/telemetry.jsonl',
        otlpEndpoint: 'https://otel.example.test/v1/traces',
        otlpHeaders: { Authorization: 'Bearer secret-tok' },
        serviceName: 'ari-cli',
      },
    });

    // Malformed / non-positive / wrong-typed fields are stripped cleanly on read
    await writeFile(
      configPath,
      JSON.stringify({
        version: 1,
        defaultProvider: 'deepseek',
        budget: {
          maxSteps: -5,
          maxToolCalls: 0,
          maxTotalTokens: 12.5,
          maxWallMs: 120_000,
        },
        compaction: {
          sharedPrefix: false,
          summaryModel: '   ',
          warmTtlMs: -1,
        },
        telemetry: {
          enabled: 'yes',
          jsonlPath: '',
          otlpHeaders: { '': 'ignored', Valid: 'ok', NonString: 123 },
        },
      }),
    );

    expect(await store.read()).toEqual({
      version: 1,
      defaultProvider: 'deepseek',
      budget: {
        maxWallMs: 120_000,
      },
      compaction: {
        sharedPrefix: false,
      },
      telemetry: {
        otlpHeaders: { Valid: 'ok' },
      },
    });
  });

  it('derives GitHub Copilot and OpenAI Codex ModelAuth endpoints and headers cleanly', () => {
    expect(
      getGitHubCopilotBaseUrl('tid=1;exp=999;proxy-ep=proxy.business.githubcopilot.com;sku=pro'),
    ).toBe('https://api.business.githubcopilot.com');

    const copilotAuth = githubCopilotOAuthProvider.toModelAuth?.({
      type: 'oauth',
      access: 'tid=1;proxy-ep=proxy.individual.githubcopilot.com',
      refresh: 'ghu_xxx',
      expires: Date.now() + 60_000,
    });
    expect(copilotAuth?.baseUrl).toBe('https://api.individual.githubcopilot.com');
    expect(copilotAuth?.headers?.['Copilot-Integration-Id']).toBe('vscode-chat');

    const codexAuth = openaiCodexOAuthProvider.toModelAuth?.({
      type: 'oauth',
      access: 'eyJ.payload.sig',
      refresh: 'rft_123',
      expires: Date.now() + 60_000,
      accountId: 'acct_42',
    });
    expect(codexAuth?.baseUrl).toBe('https://chatgpt.com/backend-api/codex');
    expect(codexAuth?.wireApi).toBe('openai-responses');
    expect(codexAuth?.headers?.['ChatGPT-Account-ID']).toBe('acct_42');
    expect(codexAuth?.headers?.originator).toBe('codex_cli_rs');
    expect(codexAuth?.headers?.['OpenAI-Beta']).toBe('responses=experimental');
  });

  it('handles RFC 8628 HTTP 400 authorization_pending responses in createOAuthDeviceProvider', async () => {
    vi.useFakeTimers();
    const origFetch = globalThis.fetch;
    let pollCalls = 0;
    globalThis.fetch = vi.fn(async (url) => {
      const s = String(url);
      if (s.endsWith('/device')) {
        return new Response(
          JSON.stringify({
            device_code: 'dc-1',
            user_code: 'ABCD-1234',
            verification_uri: 'https://auth.example.test/device',
            expires_in: 60,
            interval: 1,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      pollCalls += 1;
      if (pollCalls === 1) {
        return new Response(JSON.stringify({ error: 'authorization_pending' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({ access_token: 'tok-rfc8628', refresh_token: 'ref-1', expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    try {
      const provider = createOAuthDeviceProvider({
        id: 'idp',
        label: 'Test IdP',
        deviceCodeUrl: 'https://auth.example.test/device',
        tokenUrl: 'https://auth.example.test/token',
        clientId: 'client-1',
      });
      const notices: unknown[] = [];
      const loginPromise = provider.login(
        {
          notify: (n) => notices.push(n),
          prompt: async () => '',
        },
        new AbortController().signal,
      );
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(1_000);
      const cred = await loginPromise;
      expect(cred.access).toBe('tok-rfc8628');
      expect(pollCalls).toBe(2);
      expect(notices).toHaveLength(1);
    } finally {
      globalThis.fetch = origFetch;
      vi.useRealTimers();
    }
  });

  it('rejects missing state on PKCE loopback callback and aborts manual wait immediately on OAuth callback error', async () => {
    const provider = createOAuthPkceProvider({
      id: 'corp',
      label: 'Corp OAuth',
      authorizeUrl: 'https://corp.example.test/authorize',
      tokenUrl: 'https://corp.example.test/token',
      clientId: 'cid',
    });

    let redirectUri = '';
    const interaction: AuthInteraction = {
      notify(n) {
        if (n.type === 'auth_url') {
          const u = new URL(n.url);
          redirectUri = u.searchParams.get('redirect_uri') ?? '';
        }
      },
      prompt: (p) =>
        new Promise<string>((_resolve, reject) => {
          p.signal?.addEventListener('abort', () => reject(new Error('prompt aborted')), {
            once: true,
          });
        }),
    };

    const loginPromise = provider.login(interaction, new AbortController().signal);
    const rejected = expect(loginPromise).rejects.toThrow(/OAuth state mismatch/i);
    // Wait a tick for callback server to start and emit auth_url
    await new Promise((r) => setTimeout(r, 20));
    expect(redirectUri).toContain('http://127.0.0.1:');

    // Omit `state` — must be rejected with 400 and abort the login immediately (no hang!)
    const res = await fetch(`${redirectUri}?code=attacker_code`);
    expect(res.status).toBe(400);
    await rejected;
  });

  it('resolves $ENV_VAR refs from .env via AuthContext and applies defaultHeaders on Copilot env fallback', async () => {
    const projectDir = await makeTempDir();
    await writeFile(join(projectDir, '.env'), 'FROM_DOTENV_KEY=sk-dotenv-9999\n');
    const ctx = createNodeAuthContext({
      env: { COPILOT_GITHUB_TOKEN: 'ghu_copilot_env' },
      cwd: projectDir,
      ariHome: projectDir,
    });

    const deepseek = BUILTIN_PROVIDERS.find((p) => p.id === 'deepseek') as ProviderDefinition;
    const creds = new MemoryCredentialStore({
      deepseek: { type: 'api_key', key: '$FROM_DOTENV_KEY' },
    });
    const resolved = await resolveProviderAuth(deepseek, creds, ctx);
    expect(resolved?.auth.apiKey).toBe('sk-dotenv-9999');

    // Unset $ENV_VAR returns undefined cleanly rather than throwing
    await creds.modify('deepseek', async () => ({ type: 'api_key', key: '$MISSING_VAR' }));
    expect(await resolveProviderAuth(deepseek, creds, ctx)).toBeUndefined();

    // GitHub Copilot env fallback includes required Copilot headers
    const copilot = BUILTIN_PROVIDERS.find((p) => p.id === 'github-copilot') as ProviderDefinition;
    const copilotResolved = await resolveProviderAuth(copilot, creds, ctx);
    expect(copilotResolved?.auth.apiKey).toBe('ghu_copilot_env');
    expect(copilotResolved?.auth.headers?.['Copilot-Integration-Id']).toBe('vscode-chat');
  });

  it('registers native anthropic and google providers with dedicated wireApi values', async () => {
    const anthropic = BUILTIN_PROVIDERS.find((p) => p.id === 'anthropic');
    const google = BUILTIN_PROVIDERS.find((p) => p.id === 'google');
    expect(anthropic?.wireApi).toBe('anthropic-messages');
    expect(anthropic?.envVars).toContain('ANTHROPIC_API_KEY');
    expect(google?.wireApi).toBe('google-generative-ai');
    expect(google?.envVars).toEqual(['GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY']);

    const config = new MemoryConfigStore({ defaultProvider: 'anthropic' });
    const creds = new MemoryCredentialStore({
      anthropic: { type: 'api_key', key: 'sk-ant-test' },
    });
    const ctx = createNodeAuthContext({ env: {}, cwd: tmpdir(), ariHome: tmpdir() });
    const active = await resolveActiveModel(config, creds, ctx);
    expect(active?.provider.id).toBe('anthropic');
    expect(active?.auth.auth.wireApi).toBe('anthropic-messages');
    expect(active?.limits.contextWindowTokens).toBe(200_000);
    expect(active?.limits.maxOutputTokensPerStep).toBe(16_384);
  });

  it('resolves model context windows across all 11 built-in providers, OpenRouter suffixes, and config overrides', () => {
    expect(
      resolveModelMetadata({ providerId: 'anthropic', modelId: 'claude-sonnet-4-6' }),
    ).toMatchObject({ contextWindowTokens: 200_000, maxOutputTokensPerStep: 16_384 });
    expect(resolveModelMetadata({ providerId: 'google', modelId: 'gemini-2.5-pro' })).toMatchObject(
      { contextWindowTokens: 1_048_576, maxOutputTokensPerStep: 32_768 },
    );
    expect(
      resolveModelMetadata({
        providerId: 'openrouter',
        modelId: 'anthropic/claude-sonnet-4:thinking',
      }),
    ).toMatchObject({ contextWindowTokens: 200_000, maxOutputTokensPerStep: 16_384 });
    expect(
      resolveModelMetadata({ providerId: 'github-copilot', modelId: 'gpt-4.1' }),
    ).toMatchObject({ contextWindowTokens: 128_000, maxOutputTokensPerStep: 16_384 });
    expect(resolveModelMetadata({ providerId: 'openai', modelId: 'gpt-4.1' })).toMatchObject({
      contextWindowTokens: 1_047_576,
      maxOutputTokensPerStep: 16_384,
    });
    expect(
      resolveModelMetadata({ providerId: 'deepseek', modelId: 'deepseek-reasoner' }),
    ).toMatchObject({ contextWindowTokens: 128_000, maxOutputTokensPerStep: 16_384 });
    expect(resolveModelMetadata({ providerId: 'qwen', modelId: 'qwen3-coder-plus' })).toMatchObject(
      { contextWindowTokens: 1_000_000, maxOutputTokensPerStep: 16_384 },
    );
    expect(resolveModelMetadata({ providerId: 'zhipu', modelId: 'glm-4-long' })).toMatchObject({
      contextWindowTokens: 1_000_000,
      maxOutputTokensPerStep: 8_192,
    });

    const customConfig = {
      version: 1 as const,
      providers: {
        custom: {
          contextWindowTokens: 64_000,
          maxOutputTokensPerStep: 4_096,
          models: {
            'local-llama': { contextWindowTokens: 16_384, maxOutputTokensPerStep: 2_048 },
          },
        },
      },
      models: {
        'custom/huge-model': { contextWindowTokens: 512_000, maxOutputTokensPerStep: 32_768 },
      },
    };
    expect(
      resolveModelMetadata({ providerId: 'custom', modelId: 'other', config: customConfig }),
    ).toMatchObject({
      contextWindowTokens: 64_000,
      maxOutputTokensPerStep: 4_096,
      source: 'user_config',
    });
    expect(
      resolveModelMetadata({ providerId: 'custom', modelId: 'local-llama', config: customConfig }),
    ).toMatchObject({
      contextWindowTokens: 16_384,
      maxOutputTokensPerStep: 2_048,
      source: 'user_config',
    });
    expect(
      supportsDefaultSummaryCompaction({
        contextWindowTokens: 16_384,
        maxOutputTokensPerStep: 2_048,
      }),
    ).toBe(false);
    expect(
      resolveModelMetadata({ providerId: 'custom', modelId: 'huge-model', config: customConfig }),
    ).toMatchObject({
      contextWindowTokens: 512_000,
      maxOutputTokensPerStep: 32_768,
      source: 'user_config',
    });

    // Invariant: EVERY built-in provider's defaultModel & suggestedModels passes resolveCompaction!
    const dummyModel = {
      async *stream() {},
    };
    for (const provider of BUILTIN_PROVIDERS) {
      const models = new Set([provider.defaultModel, ...(provider.suggestedModels ?? [])]);
      for (const modelId of models) {
        const meta = resolveModelMetadata({ providerId: provider.id, modelId });
        expect(supportsDefaultSummaryCompaction(meta)).toBe(true);
        expect(() =>
          resolveCompaction({
            limits: {
              contextWindowTokens: meta.contextWindowTokens,
              maxOutputTokensPerStep: meta.maxOutputTokensPerStep,
            },
            model: dummyModel,
          }),
        ).not.toThrow();
      }
    }
  });
});
