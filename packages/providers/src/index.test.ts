import {
  type AuthContext,
  BUILTIN_PROVIDERS,
  MemoryConfigStore,
  MemoryCredentialStore,
  type ProviderDefinition,
  type ResolvedActiveModel,
  resolveModelMetadata,
  type WireApi,
} from '@wecle/ari-runtime/auth';
import { describe, expect, it } from 'vitest';
import {
  buildModelPort,
  createProviderModelPort,
  resolveReasoningReplay,
  resolveSummaryModelPort,
  resolveToolResultMedia,
} from './index';

const emptyAuthContext: AuthContext = {
  async env() {
    return undefined;
  },
};

function getProvider(id: string): ProviderDefinition {
  const found = BUILTIN_PROVIDERS.find((p) => p.id === id);
  if (!found) throw new Error(`Missing built-in provider: ${id}`);
  return found;
}

function makeActiveModel(input: {
  provider: ProviderDefinition;
  modelId: string;
  apiKey: string;
  authType?: 'api_key' | 'oauth';
  wireApi?: WireApi;
  baseUrl?: string;
  headers?: Record<string, string>;
}): ResolvedActiveModel {
  const wireApi = input.wireApi ?? input.provider.wireApi ?? 'chat-completions';
  return {
    provider: input.provider,
    modelId: input.modelId,
    auth: {
      auth: {
        apiKey: input.apiKey,
        baseUrl: input.baseUrl ?? input.provider.baseURL,
        wireApi,
        ...(input.headers ? { headers: input.headers } : {}),
      },
      type: input.authType ?? 'api_key',
      source: 'test',
    },
    limits: resolveModelMetadata({
      providerId: input.provider.id,
      modelId: input.modelId,
    }),
  };
}

interface CapturedRequest {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

function createCapturingFetch(status = 500): {
  seen: CapturedRequest[];
  fetch: typeof fetch;
} {
  const seen: CapturedRequest[] = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    seen.push({
      url,
      headers: new Headers(init?.headers),
      body:
        typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {},
    });
    return new Response(
      JSON.stringify({
        error: {
          type: 'api_error',
          status: 'UNAVAILABLE',
          message: 'mock stop',
        },
      }),
      {
        status,
        headers: { 'content-type': 'application/json' },
      },
    );
  };
  return { seen, fetch: mockFetch };
}

describe('@wecle/ari-providers', () => {
  it('aliases createProviderModelPort to buildModelPort', () => {
    expect(createProviderModelPort).toBe(buildModelPort);
  });

  describe('resolveToolResultMedia', () => {
    it('returns hoist for chat-completions and inline for native multimodal tool protocols', () => {
      expect(resolveToolResultMedia('chat-completions')).toBe('hoist');
      expect(resolveToolResultMedia('anthropic-messages')).toBe('inline');
      expect(resolveToolResultMedia('google-generative-ai')).toBe('inline');
      expect(resolveToolResultMedia('openai-responses')).toBe('inline');
      expect(resolveToolResultMedia(undefined)).toBe('inline');
    });
  });

  describe('resolveReasoningReplay', () => {
    it('honors explicit override regardless of provider or wire protocol', () => {
      expect(
        resolveReasoningReplay({
          providerId: 'openai-codex',
          wireApi: 'openai-responses',
          modelId: 'gpt-5.1-codex',
          override: 'preserve',
        }),
      ).toBe('preserve');
      expect(
        resolveReasoningReplay({
          providerId: 'anthropic',
          wireApi: 'anthropic-messages',
          modelId: 'claude-sonnet-4-6',
          override: 'current_turn',
        }),
      ).toBe('current_turn');
      expect(
        resolveReasoningReplay({
          providerId: 'deepseek',
          wireApi: 'chat-completions',
          modelId: 'deepseek-reasoner',
          override: 'encrypted_only',
        }),
      ).toBe('encrypted_only');
    });

    it('returns encrypted_only for openai-responses', () => {
      expect(
        resolveReasoningReplay({
          providerId: 'openai-codex',
          wireApi: 'openai-responses',
          modelId: 'gpt-5.1-codex',
        }),
      ).toBe('encrypted_only');
      expect(
        resolveReasoningReplay({
          providerId: 'custom',
          wireApi: 'openai-responses',
          modelId: 'deepseek-r1',
        }),
      ).toBe('encrypted_only');
    });

    it('returns current_turn for DeepSeek provider or DeepSeek models on chat-completions', () => {
      expect(
        resolveReasoningReplay({
          providerId: 'deepseek',
          wireApi: 'chat-completions',
          modelId: 'deepseek-reasoner',
        }),
      ).toBe('current_turn');
      expect(
        resolveReasoningReplay({
          providerId: 'deepseek',
          modelId: 'custom-v4-alias',
        }),
      ).toBe('current_turn');
      expect(
        resolveReasoningReplay({
          providerId: 'openrouter',
          wireApi: 'chat-completions',
          modelId: 'deepseek/deepseek-chat-v3-0324',
        }),
      ).toBe('current_turn');
      expect(
        resolveReasoningReplay({
          providerId: 'custom',
          modelId: 'DeepSeek-V3.2-Speciale',
        }),
      ).toBe('current_turn');
    });

    it('returns preserve for anthropic-messages, google-generative-ai, and non-DeepSeek chat models', () => {
      expect(
        resolveReasoningReplay({
          providerId: 'anthropic',
          wireApi: 'anthropic-messages',
          modelId: 'claude-sonnet-4-6',
        }),
      ).toBe('preserve');
      expect(
        resolveReasoningReplay({
          providerId: 'deepseek',
          wireApi: 'anthropic-messages',
          modelId: 'deepseek-reasoner',
        }),
      ).toBe('preserve');
      expect(
        resolveReasoningReplay({
          providerId: 'google',
          wireApi: 'google-generative-ai',
          modelId: 'gemini-2.5-pro',
        }),
      ).toBe('preserve');
      expect(
        resolveReasoningReplay({
          providerId: 'google',
          wireApi: 'google-generative-ai',
          modelId: 'deepseek-distill',
        }),
      ).toBe('preserve');
      expect(
        resolveReasoningReplay({
          providerId: 'openai',
          wireApi: 'chat-completions',
          modelId: 'gpt-4.1',
        }),
      ).toBe('preserve');
      expect(resolveReasoningReplay()).toBe('preserve');
    });
  });

  describe('buildModelPort — Anthropic Messages', () => {
    it('switches dynamically between x-api-key and OAuth Bearer and manages ephemeral cacheControl', async () => {
      const anthropicProvider = getProvider('anthropic');
      const creds = new MemoryCredentialStore({
        anthropic: { type: 'api_key', key: 'sk-ant-api-key-1' },
      });
      const { seen, fetch: mockFetch } = createCapturingFetch();

      const port = buildModelPort(
        makeActiveModel({
          provider: anthropicProvider,
          modelId: 'claude-sonnet-4-6',
          apiKey: 'sk-ant-api-key-1',
          authType: 'api_key',
          wireApi: 'anthropic-messages',
        }),
        creds,
        emptyAuthContext,
        { fetch: mockFetch },
      );

      // 1. Default call with API key -> x-api-key set, authorization stripped, ephemeral cache_control injected
      for await (const _ev of port.stream({
        system: 'system prompt',
        messages: [{ role: 'user', content: 'hello' }],
        tools: [],
        maxOutputTokens: 512,
        signal: new AbortController().signal,
      })) {
        // drain
      }

      // 2. Cold call with cacheRetention: 'none' -> omits top-level cache_control
      for await (const _ev of port.stream({
        system: 'system prompt',
        messages: [{ role: 'user', content: 'summarize' }],
        tools: [],
        maxOutputTokens: 512,
        cacheRetention: 'none',
        signal: new AbortController().signal,
      })) {
        // drain
      }

      // 3. Rotate stored credential to OAuth mid-session -> Bearer token set, x-api-key stripped
      await creds.modify('anthropic', async () => ({
        type: 'oauth',
        access: 'ant-oauth-access-token',
        refresh: '',
        expires: Number.MAX_SAFE_INTEGER,
      }));

      for await (const _ev of port.stream({
        system: 'system prompt',
        messages: [{ role: 'user', content: 'after oauth switch' }],
        tools: [],
        maxOutputTokens: 512,
        signal: new AbortController().signal,
      })) {
        // drain
      }

      expect(seen).toHaveLength(3);

      expect(seen[0]?.headers.get('x-api-key')).toBe('sk-ant-api-key-1');
      expect(seen[0]?.headers.get('authorization')).toBeNull();
      expect(seen[0]?.body.cache_control).toEqual({ type: 'ephemeral' });

      expect(seen[1]?.headers.get('x-api-key')).toBe('sk-ant-api-key-1');
      expect(seen[1]?.body.cache_control).toBeUndefined();

      expect(seen[2]?.headers.get('x-api-key')).toBeNull();
      expect(seen[2]?.headers.get('authorization')).toBe('Bearer ant-oauth-access-token');
      expect(seen[2]?.body.cache_control).toEqual({ type: 'ephemeral' });
    });
  });

  describe('buildModelPort — Google Generative AI', () => {
    it('switches between x-goog-api-key and OAuth Bearer and configures Gemini 2.5+/3/4 thinking', async () => {
      const googleProvider = getProvider('google');
      const creds = new MemoryCredentialStore({
        google: { type: 'api_key', key: 'AIza-google-key' },
      });
      const { seen, fetch: mockFetch } = createCapturingFetch(503);

      const gemini25Port = buildModelPort(
        makeActiveModel({
          provider: googleProvider,
          modelId: 'gemini-2.5-pro',
          apiKey: 'AIza-google-key',
          authType: 'api_key',
          wireApi: 'google-generative-ai',
        }),
        creds,
        emptyAuthContext,
        { fetch: mockFetch },
      );

      // 1. Gemini 2.5 Pro normal request -> x-goog-api-key + thinkingConfig.includeThoughts = true
      for await (const _ev of gemini25Port.stream({
        system: 'sys',
        messages: [{ role: 'user', content: 'think carefully' }],
        tools: [],
        maxOutputTokens: 512,
        signal: new AbortController().signal,
      })) {
        // drain
      }

      // 2. Gemini 2.5 Pro with cacheRetention: 'none' -> skips thinkingConfig injection
      for await (const _ev of gemini25Port.stream({
        system: 'sys',
        messages: [{ role: 'user', content: 'cold summary' }],
        tools: [],
        maxOutputTokens: 512,
        cacheRetention: 'none',
        signal: new AbortController().signal,
      })) {
        // drain
      }

      // 3. Rotate credential to OAuth & call Gemini 2.0 Flash -> Bearer auth, no x-goog-api-key, no thinkingConfig
      await creds.modify('google', async () => ({
        type: 'oauth',
        access: 'ya29.google-oauth-token',
        refresh: '',
        expires: Number.MAX_SAFE_INTEGER,
      }));

      const gemini20Port = buildModelPort(
        makeActiveModel({
          provider: googleProvider,
          modelId: 'gemini-2.0-flash',
          apiKey: 'ya29.google-oauth-token',
          authType: 'oauth',
          wireApi: 'google-generative-ai',
        }),
        creds,
        emptyAuthContext,
        { fetch: mockFetch },
      );

      for await (const _ev of gemini20Port.stream({
        system: 'sys',
        messages: [{ role: 'user', content: 'fast reply' }],
        tools: [],
        maxOutputTokens: 512,
        signal: new AbortController().signal,
      })) {
        // drain
      }

      expect(seen).toHaveLength(3);

      expect(seen[0]?.headers.get('x-goog-api-key')).toBe('AIza-google-key');
      expect(seen[0]?.headers.get('authorization')).toBeNull();
      const genCfg0 = seen[0]?.body.generationConfig as
        | { thinkingConfig?: { includeThoughts?: boolean } }
        | undefined;
      expect(genCfg0?.thinkingConfig?.includeThoughts).toBe(true);

      const genCfg1 = seen[1]?.body.generationConfig as
        | { thinkingConfig?: { includeThoughts?: boolean } }
        | undefined;
      expect(genCfg1?.thinkingConfig).toBeUndefined();

      expect(seen[2]?.headers.get('x-goog-api-key')).toBeNull();
      expect(seen[2]?.headers.get('authorization')).toBe('Bearer ya29.google-oauth-token');
      const genCfg2 = seen[2]?.body.generationConfig as
        | { thinkingConfig?: { includeThoughts?: boolean } }
        | undefined;
      expect(genCfg2?.thinkingConfig).toBeUndefined();
    });
  });

  describe('buildModelPort — GitHub Copilot & OpenAI Codex protocol headers/body', () => {
    it('sets dynamic X-Initiator, Copilot-Vision-Request, and rewrites dynamic Copilot baseUrl', async () => {
      const copilotProvider = getProvider('github-copilot');
      const creds = new MemoryCredentialStore({
        'github-copilot': {
          type: 'oauth',
          access: 'ghu_copilot_session_1',
          refresh: 'gho_refresh_1',
          expires: Number.MAX_SAFE_INTEGER,
          extra: {
            proxyEndpoint: 'https://api.individual.githubcopilot.com',
          },
        },
      });
      const { seen, fetch: mockFetch } = createCapturingFetch();

      const port = buildModelPort(
        makeActiveModel({
          provider: copilotProvider,
          modelId: 'gpt-4.1',
          apiKey: 'ghu_copilot_session_1',
          authType: 'oauth',
          wireApi: 'chat-completions',
          headers: copilotProvider.defaultHeaders,
        }),
        creds,
        emptyAuthContext,
        { fetch: mockFetch },
      );

      // 1. User text turn -> X-Initiator: user, no Copilot-Vision-Request
      for await (const _ev of port.stream({
        system: 'sys',
        messages: [{ role: 'user', content: 'explain main.ts' }],
        tools: [],
        maxOutputTokens: 256,
        signal: new AbortController().signal,
      })) {
        // drain
      }

      // 2. Agent tool-result follow-up + enterprise domain switch -> X-Initiator: agent + rewritten URL
      await creds.modify('github-copilot', async () => ({
        type: 'oauth',
        access: 'ghu_copilot_session_2',
        refresh: 'gho_refresh_1',
        expires: Number.MAX_SAFE_INTEGER,
        extra: {
          enterpriseDomain: 'ghe.acme.com',
        },
      }));

      for await (const _ev of port.stream({
        system: 'sys',
        messages: [
          { role: 'user', content: 'read file' },
          {
            role: 'assistant',
            content: [
              {
                type: 'tool-call',
                toolCallId: 'call_1',
                toolName: 'read_file',
                input: { path: 'main.ts' },
              },
            ],
          },
          {
            role: 'tool',
            content: [
              {
                type: 'tool-result',
                toolCallId: 'call_1',
                toolName: 'read_file',
                output: { type: 'text', value: 'export const x = 1;' },
              },
            ],
          },
        ],
        tools: [],
        maxOutputTokens: 256,
        signal: new AbortController().signal,
      })) {
        // drain
      }

      // 3. Multimodal vision user message -> Copilot-Vision-Request: true, X-Initiator: user
      for await (const _ev of port.stream({
        system: 'sys',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'inspect screenshot' },
              {
                type: 'file',
                data: new Uint8Array([137, 80, 78, 71]),
                mediaType: 'image/png',
              },
            ],
          },
        ],
        tools: [],
        maxOutputTokens: 256,
        signal: new AbortController().signal,
      })) {
        // drain
      }

      expect(seen).toHaveLength(3);

      expect(seen[0]?.headers.get('authorization')).toBe('Bearer ghu_copilot_session_1');
      expect(seen[0]?.headers.get('openai-intent')).toBe('conversation-edits');
      expect(seen[0]?.headers.get('x-initiator')).toBe('user');
      expect(seen[0]?.headers.get('copilot-vision-request')).toBeNull();
      expect(seen[0]?.url).toContain('https://api.individual.githubcopilot.com/');

      expect(seen[1]?.headers.get('authorization')).toBe('Bearer ghu_copilot_session_2');
      expect(seen[1]?.headers.get('x-initiator')).toBe('agent');
      expect(seen[1]?.headers.get('copilot-vision-request')).toBeNull();
      expect(seen[1]?.url).toContain('https://copilot-api.ghe.acme.com/');

      expect(seen[2]?.headers.get('x-initiator')).toBe('user');
      expect(seen[2]?.headers.get('copilot-vision-request')).toBe('true');
    });

    it('enforces store: false on OpenAI Codex openai-responses requests', async () => {
      const codexProvider = getProvider('openai-codex');
      const creds = new MemoryCredentialStore({
        'openai-codex': {
          type: 'oauth',
          access: 'codex-jwt-token',
          refresh: 'codex-refresh-token',
          expires: Number.MAX_SAFE_INTEGER,
          accountId: 'acct_123',
        },
      });
      const { seen, fetch: mockFetch } = createCapturingFetch();

      const port = buildModelPort(
        makeActiveModel({
          provider: codexProvider,
          modelId: 'gpt-5.1-codex',
          apiKey: 'codex-jwt-token',
          authType: 'oauth',
          wireApi: 'openai-responses',
          headers: codexProvider.defaultHeaders,
        }),
        creds,
        emptyAuthContext,
        { fetch: mockFetch },
      );

      for await (const _ev of port.stream({
        system: 'codex instructions',
        messages: [{ role: 'user', content: 'write tests' }],
        tools: [],
        maxOutputTokens: 512,
        signal: new AbortController().signal,
      })) {
        // drain
      }

      expect(seen).toHaveLength(1);
      expect(seen[0]?.headers.get('authorization')).toBe('Bearer codex-jwt-token');
      expect(seen[0]?.headers.get('chatgpt-account-id')).toBe('acct_123');
      expect(seen[0]?.body.store).toBe(false);
    });
  });

  describe('resolveSummaryModelPort', () => {
    it('resolves provider/model summaryModel specs and falls back to undefined when unconfigured', async () => {
      const configStore = new MemoryConfigStore({
        version: 1,
        defaultProvider: 'anthropic',
        defaultModel: 'claude-sonnet-4-6',
      });
      const credentialStore = new MemoryCredentialStore({
        deepseek: { type: 'api_key', key: 'sk-ds-summary' },
      });
      const config = await configStore.read();

      const resolved = await resolveSummaryModelPort({
        summaryModel: 'deepseek/deepseek-chat',
        config,
        configStore,
        credentialStore,
        authContext: emptyAuthContext,
      });
      expect(resolved).toBeDefined();

      const missingCreds = await resolveSummaryModelPort({
        summaryModel: 'google/gemini-2.5-flash',
        config,
        configStore,
        credentialStore,
        authContext: emptyAuthContext,
      });
      expect(missingCreds).toBeUndefined();

      const blank = await resolveSummaryModelPort({
        summaryModel: '   ',
        config,
        configStore,
        credentialStore,
        authContext: emptyAuthContext,
      });
      expect(blank).toBeUndefined();
    });
  });
});
