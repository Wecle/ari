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
import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildGatewayModelPort,
  buildModelPort,
  createProviderModelPort,
  normalizeAnthropicBaseUrl,
  resetProviderCompatibilityCache,
  resolveReasoningReplay,
  resolveSummaryModelPort,
  resolveToolResultMedia,
  shouldEnableAnthropicCacheControl,
  withKeepAliveActivity,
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
  beforeEach(() => {
    resetProviderCompatibilityCache();
  });

  it('aliases createProviderModelPort to buildModelPort', () => {
    expect(createProviderModelPort).toBe(buildModelPort);
  });

  describe('normalizeAnthropicBaseUrl', () => {
    it('appends /v1 on bare origins and preserves explicit subpaths', () => {
      expect(normalizeAnthropicBaseUrl('https://api.anthropic.com')).toBe(
        'https://api.anthropic.com/v1',
      );
      expect(normalizeAnthropicBaseUrl('https://gateway.example.com/')).toBe(
        'https://gateway.example.com/v1',
      );
      expect(normalizeAnthropicBaseUrl('https://api.anthropic.com/v1')).toBe(
        'https://api.anthropic.com/v1',
      );
      expect(normalizeAnthropicBaseUrl('https://gateway.example.com/anthropic/v1/')).toBe(
        'https://gateway.example.com/anthropic/v1',
      );
      expect(normalizeAnthropicBaseUrl('https://gateway.example.com?region=us')).toBe(
        'https://gateway.example.com?region=us',
      );
      expect(normalizeAnthropicBaseUrl('not-a-url///')).toBe('not-a-url');
    });
  });

  describe('shouldEnableAnthropicCacheControl', () => {
    it('enables cache_control for anthropic-messages and Claude/Anthropic models on chat-completions', () => {
      expect(
        shouldEnableAnthropicCacheControl({
          wireApi: 'anthropic-messages',
          providerId: 'custom',
          modelId: 'my-alias',
        }),
      ).toBe(true);
      expect(
        shouldEnableAnthropicCacheControl({
          wireApi: 'chat-completions',
          providerId: 'openrouter',
          modelId: 'anthropic/claude-sonnet-4',
        }),
      ).toBe(true);
      expect(
        shouldEnableAnthropicCacheControl({
          wireApi: 'chat-completions',
          providerId: 'github-copilot',
          modelId: 'claude-sonnet-4',
        }),
      ).toBe(true);
      expect(
        shouldEnableAnthropicCacheControl({
          wireApi: 'chat-completions',
          providerId: 'openai',
          modelId: 'gpt-4.1',
        }),
      ).toBe(false);
      expect(
        shouldEnableAnthropicCacheControl({
          wireApi: 'openai-responses',
          providerId: 'openai',
          modelId: 'claude-alias',
        }),
      ).toBe(false);
      expect(
        shouldEnableAnthropicCacheControl({
          wireApi: 'google-generative-ai',
          providerId: 'google',
          modelId: 'gemini-2.5-pro',
        }),
      ).toBe(false);
    });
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

    it('returns encrypted_only for openai-responses, anthropic-messages, and Claude/Anthropic on chat-completions', () => {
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
      expect(
        resolveReasoningReplay({
          providerId: 'anthropic',
          wireApi: 'anthropic-messages',
          modelId: 'claude-sonnet-4-6',
        }),
      ).toBe('encrypted_only');
      expect(
        resolveReasoningReplay({
          providerId: 'deepseek',
          wireApi: 'anthropic-messages',
          modelId: 'deepseek-reasoner',
        }),
      ).toBe('encrypted_only');
      expect(
        resolveReasoningReplay({
          providerId: 'openrouter',
          wireApi: 'chat-completions',
          modelId: 'anthropic/claude-sonnet-4',
        }),
      ).toBe('encrypted_only');
      expect(
        resolveReasoningReplay({
          providerId: 'github-copilot',
          wireApi: 'chat-completions',
          modelId: 'claude-sonnet-4',
        }),
      ).toBe('encrypted_only');
    });

    it('returns preserve for google-generative-ai and DeepSeek V4/Messages on chat-completions', () => {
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
          providerId: 'deepseek',
          wireApi: 'chat-completions',
          modelId: 'deepseek-v4',
        }),
      ).toBe('preserve');
      expect(
        resolveReasoningReplay({
          providerId: 'custom',
          wireApi: 'chat-completions',
          modelId: 'deepseek-messages',
        }),
      ).toBe('preserve');
    });

    it('returns current_turn for DeepSeek R1/V3.2 and other non-Claude chat-completions models', () => {
      expect(
        resolveReasoningReplay({
          providerId: 'deepseek',
          wireApi: 'chat-completions',
          modelId: 'deepseek-reasoner',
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
      expect(
        resolveReasoningReplay({
          providerId: 'qwen',
          wireApi: 'chat-completions',
          modelId: 'qwen3-235b',
        }),
      ).toBe('current_turn');
      expect(
        resolveReasoningReplay({
          providerId: 'openai',
          wireApi: 'chat-completions',
          modelId: 'gpt-4.1',
        }),
      ).toBe('current_turn');
      expect(resolveReasoningReplay()).toBe('current_turn');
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

    it('normalizes bare baseURL to /v1, defaults toolStreaming to false, and degrades cache_control on gateway 400', async () => {
      const anthropicProvider = getProvider('anthropic');
      const creds = new MemoryCredentialStore({
        anthropic: { type: 'api_key', key: 'sk-ant-proxy' },
      });
      const seen: CapturedRequest[] = [];
      let callCount = 0;
      const proxyFetch: typeof fetch = async (input, init) => {
        callCount += 1;
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const body =
          typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        seen.push({ url, headers: new Headers(init?.headers), body });
        if (callCount === 1) {
          return new Response(
            JSON.stringify({
              error: {
                type: 'invalid_request_error',
                message: 'Unsupported parameter: cache_control',
              },
            }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            error: { type: 'api_error', message: 'stop after capture' },
          }),
          { status: 500, headers: { 'content-type': 'application/json' } },
        );
      };

      const port = buildModelPort(
        makeActiveModel({
          provider: { ...anthropicProvider, baseURL: 'https://gateway.example.com' },
          modelId: 'claude-sonnet-4-6',
          apiKey: 'sk-ant-proxy',
          wireApi: 'anthropic-messages',
        }),
        creds,
        emptyAuthContext,
        { fetch: proxyFetch },
      );

      for await (const _ev of port.stream({
        system: 'system prompt',
        messages: [{ role: 'user', content: 'hello' }],
        tools: [
          {
            name: 'read_file',
            description: 'Read a file',
            inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
          },
        ],
        maxOutputTokens: 512,
        signal: new AbortController().signal,
      })) {
        // drain
      }

      // Subsequent call should skip cache_control immediately because the scope is degraded.
      for await (const _ev of port.stream({
        system: 'system prompt',
        messages: [{ role: 'user', content: 'second call' }],
        tools: [],
        maxOutputTokens: 512,
        signal: new AbortController().signal,
      })) {
        // drain
      }

      expect(seen).toHaveLength(3);
      expect(seen[0]?.url).toBe('https://gateway.example.com/v1/messages');
      expect(seen[0]?.body.cache_control).toEqual({ type: 'ephemeral' });
      const tools0 = seen[0]?.body.tools as Array<Record<string, unknown>> | undefined;
      expect(tools0?.[0]?.eager_input_streaming).toBeUndefined();

      // Immediate fallback retry stripped cache_control.
      expect(seen[1]?.url).toBe('https://gateway.example.com/v1/messages');
      expect(seen[1]?.body.cache_control).toBeUndefined();

      // Next call remembered degradation and omitted cache_control on the first attempt.
      expect(seen[2]?.body.cache_control).toBeUndefined();
    });

    it('resolves mixed-case Claude capabilities case-insensitively while preserving wire modelId and degrading on generic gateway parameter 400', async () => {
      const anthropicProvider = getProvider('anthropic');
      const creds = new MemoryCredentialStore({
        anthropic: { type: 'api_key', key: 'sk-ant-mixed' },
      });
      const seen: CapturedRequest[] = [];
      let callCount = 0;
      const proxyFetch: typeof fetch = async (input, init) => {
        callCount += 1;
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const body =
          typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        seen.push({ url, headers: new Headers(init?.headers), body });
        if (callCount === 1) {
          return new Response(
            JSON.stringify({
              type: 'error',
              error: {
                type: 'invalid_request_error',
                message:
                  'Upstream rejected the request; check the model parameters (request id: r1)',
              },
            }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            error: { type: 'api_error', message: 'stop after capture' },
          }),
          { status: 500, headers: { 'content-type': 'application/json' } },
        );
      };

      const port = buildModelPort(
        makeActiveModel({
          provider: { ...anthropicProvider, baseURL: 'https://gateway.example.com' },
          modelId: 'Claude-Opus-4-7-C-Max',
          apiKey: 'sk-ant-mixed',
          wireApi: 'anthropic-messages',
        }),
        creds,
        emptyAuthContext,
        { fetch: proxyFetch },
      );

      for await (const _ev of port.stream({
        system: 'system prompt',
        messages: [{ role: 'user', content: 'hello' }],
        tools: [],
        maxOutputTokens: 16_384,
        providerOptions: {
          anthropic: { thinking: { type: 'enabled', budgetTokens: 8_192 } },
        },
        signal: new AbortController().signal,
      })) {
        // drain
      }

      expect(seen).toHaveLength(2);
      // Attempt 1 resolved Opus 4.7 capabilities case-insensitively (adaptive thinking instead of rejected budget_tokens)
      // while preserving exact wire modelId.
      expect(seen[0]?.body.model).toBe('Claude-Opus-4-7-C-Max');
      expect(seen[0]?.body.thinking).toEqual({ type: 'adaptive' });
      expect(seen[0]?.body.max_tokens).toBe(16_384);
      expect(seen[0]?.body.cache_control).toEqual({ type: 'ephemeral' });

      // Attempt 2 degraded cache_control on generic gateway parameter 400 while preserving wire modelId.
      expect(seen[1]?.body.model).toBe('Claude-Opus-4-7-C-Max');
      expect(seen[1]?.body.thinking).toEqual({ type: 'adaptive' });
      expect(seen[1]?.body.cache_control).toBeUndefined();
    });
  });

  describe('buildModelPort — Chat Completions Claude cache_control & 400 fallback', () => {
    it('attaches ephemeral cache_control breakpoints for Claude over chat-completions and auto-degrades on 400', async () => {
      const openrouterProvider = getProvider('openrouter');
      const creds = new MemoryCredentialStore({
        openrouter: { type: 'api_key', key: 'sk-or-test' },
      });
      const seen: CapturedRequest[] = [];
      let rejectCache = false;
      const mockFetch: typeof fetch = async (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const body =
          typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        seen.push({ url, headers: new Headers(init?.headers), body });
        if (rejectCache) {
          rejectCache = false;
          return new Response(
            JSON.stringify({
              error: { message: 'Extra inputs are not permitted: cache_control' },
            }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ error: { message: 'mock stop' } }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      };

      const port = buildModelPort(
        makeActiveModel({
          provider: openrouterProvider,
          modelId: 'anthropic/claude-sonnet-4',
          apiKey: 'sk-or-test',
          wireApi: 'chat-completions',
        }),
        creds,
        emptyAuthContext,
        { fetch: mockFetch },
      );

      // 1. Default call injects cache_control on system, last user message, and last tool.
      for await (const _ev of port.stream({
        system: 'sys',
        messages: [{ role: 'user', content: 'hello' }],
        tools: [
          {
            name: 'read_file',
            description: 'Read a file',
            inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
          },
        ],
        maxOutputTokens: 256,
        signal: new AbortController().signal,
      })) {
        // drain
      }

      // 2. Cold call (cacheRetention: 'none') skips cache_control breakpoints.
      for await (const _ev of port.stream({
        system: 'sys',
        messages: [{ role: 'user', content: 'summarize' }],
        tools: [],
        maxOutputTokens: 256,
        cacheRetention: 'none',
        signal: new AbortController().signal,
      })) {
        // drain
      }

      // 3. Gateway rejects cache_control with 400 -> auto-retries without cache_control and remembers degradation.
      rejectCache = true;
      for await (const _ev of port.stream({
        system: 'sys',
        messages: [{ role: 'user', content: 'retry test' }],
        tools: [],
        maxOutputTokens: 256,
        signal: new AbortController().signal,
      })) {
        // drain
      }

      expect(seen).toHaveLength(4);
      const msgs0 = seen[0]?.body.messages as Array<{ role: string; content: unknown }>;
      expect(msgs0[0]?.content).toEqual([
        { type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } },
      ]);
      expect(msgs0[1]?.content).toEqual([
        { type: 'text', text: 'hello', cache_control: { type: 'ephemeral' } },
      ]);
      const tools0 = seen[0]?.body.tools as Array<Record<string, unknown>>;
      expect(tools0[0]?.cache_control).toEqual({ type: 'ephemeral' });

      // Cold call left system message as plain string without cache_control.
      const msgs1 = seen[1]?.body.messages as Array<{ role: string; content: unknown }>;
      expect(msgs1[0]?.content).toBe('sys');
      expect(msgs1[1]?.content).toBe('summarize');

      // Call 3 first attempt had cache_control, retry stripped it cleanly back to string content.
      const msgs3 = seen[3]?.body.messages as Array<{ role: string; content: unknown }>;
      expect(msgs3[0]?.content).toBe('sys');
      expect(msgs3[1]?.content).toBe('retry test');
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
      expect(seen[0]?.body.reasoning).toEqual({ summary: 'auto' });
    });

    it('defaults reasoningSummary to auto on openai-responses reasoning models and skips on cacheRetention: none or non-reasoning models', async () => {
      const openaiProvider = getProvider('openai');
      const creds = new MemoryCredentialStore({
        openai: { type: 'api_key', key: 'sk-oai-test' },
      });
      const { seen, fetch: mockFetch } = createCapturingFetch();

      const reasoningPort = buildModelPort(
        makeActiveModel({
          provider: openaiProvider,
          modelId: 'o4-mini',
          apiKey: 'sk-oai-test',
          wireApi: 'openai-responses',
        }),
        creds,
        emptyAuthContext,
        { fetch: mockFetch },
      );

      for await (const _ev of reasoningPort.stream({
        system: 'sys',
        messages: [{ role: 'user', content: 'solve puzzle' }],
        tools: [],
        maxOutputTokens: 512,
        signal: new AbortController().signal,
      })) {
        // drain
      }

      for await (const _ev of reasoningPort.stream({
        system: 'sys',
        messages: [{ role: 'user', content: 'cold summary' }],
        tools: [],
        maxOutputTokens: 512,
        cacheRetention: 'none',
        signal: new AbortController().signal,
      })) {
        // drain
      }

      const nonReasoningPort = buildModelPort(
        makeActiveModel({
          provider: openaiProvider,
          modelId: 'gpt-4.1',
          apiKey: 'sk-oai-test',
          wireApi: 'openai-responses',
        }),
        creds,
        emptyAuthContext,
        { fetch: mockFetch },
      );

      for await (const _ev of nonReasoningPort.stream({
        system: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        maxOutputTokens: 512,
        signal: new AbortController().signal,
      })) {
        // drain
      }

      expect(seen).toHaveLength(3);
      expect(seen[0]?.body.reasoning).toEqual({ summary: 'auto' });
      expect(seen[1]?.body.reasoning).toBeUndefined();
      expect(seen[2]?.body.reasoning).toBeUndefined();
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

  describe('buildGatewayModelPort — Anthropic summarized adaptive thinking, effort, and SSE keep-alive activity', () => {
    it('auto-enables display: summarized + effort on mixed-case Claude Opus 5.5, forwards Bearer auth & custom headers, and degrades rejected thinking on 400', async () => {
      const seen: CapturedRequest[] = [];
      let rejectThinking = false;
      const mockFetch: typeof fetch = async (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const body =
          typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        seen.push({ url, headers: new Headers(init?.headers), body });
        if (rejectThinking) {
          rejectThinking = false;
          return new Response(
            JSON.stringify({
              type: 'error',
              error: {
                type: 'invalid_request_error',
                message: 'Unsupported parameter: thinking.display',
              },
            }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({ error: { type: 'api_error', message: 'mock stop' } }),
          { status: 500, headers: { 'content-type': 'application/json' } },
        );
      };

      const port = buildGatewayModelPort({
        wireApi: 'anthropic-messages',
        baseUrl: 'https://host.example/api/extensions/regie/runs/r1/llm/v1',
        modelId: 'Claude-Opus-5-5-C-Max',
        apiKey: 'host-jwt-token',
        authType: 'oauth',
        headers: { 'x-regie-purpose': 'main' },
        reasoningEffort: 'medium',
        fetch: mockFetch,
      });

      // 1. Normal call -> Bearer auth, exact wire modelId, adaptive + summarized display + medium effort, ephemeral cache
      for await (const _ev of port.stream({
        system: 'sys',
        messages: [{ role: 'user', content: 'build scene' }],
        tools: [
          {
            name: 'run_code',
            description: 'run',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
        maxOutputTokens: 16_384,
        signal: new AbortController().signal,
      })) {
        // drain
      }

      // 2. Gateway rejects thinking.display -> strips thinking & output_config.effort while keeping cache_control
      rejectThinking = true;
      for await (const _ev of port.stream({
        system: 'sys',
        messages: [{ role: 'user', content: 'retry scene' }],
        tools: [],
        maxOutputTokens: 16_384,
        signal: new AbortController().signal,
      })) {
        // drain
      }

      expect(seen).toHaveLength(3);
      expect(seen[0]?.url).toBe(
        'https://host.example/api/extensions/regie/runs/r1/llm/v1/messages',
      );
      expect(seen[0]?.headers.get('authorization')).toBe('Bearer host-jwt-token');
      expect(seen[0]?.headers.get('x-api-key')).toBeNull();
      expect(seen[0]?.headers.get('x-regie-purpose')).toBe('main');
      expect(seen[0]?.body.model).toBe('Claude-Opus-5-5-C-Max');
      expect(seen[0]?.body.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
      expect(seen[0]?.body.output_config).toEqual({ effort: 'medium' });
      expect(seen[0]?.body.cache_control).toEqual({ type: 'ephemeral' });
      const tools0 = seen[0]?.body.tools as Array<Record<string, unknown>> | undefined;
      expect(tools0?.[0]?.eager_input_streaming).toBeUndefined();

      // Retry after 400 stripped thinking/effort without dropping cache_control.
      expect(seen[2]?.body.thinking).toBeUndefined();
      expect(seen[2]?.body.output_config).toBeUndefined();
      expect(seen[2]?.body.cache_control).toEqual({ type: 'ephemeral' });
    });

    it('emits activity events immediately when Anthropic SSE ping keep-alives arrive', async () => {
      const encoder = new TextEncoder();
      let keepAlives = 0;
      const sseFetch: typeof fetch = async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const frames = [
              `event: message_start\ndata: ${JSON.stringify({
                type: 'message_start',
                message: {
                  id: 'msg_ping_1',
                  type: 'message',
                  role: 'assistant',
                  content: [],
                  model: 'Claude-Opus-5-5-C-Max',
                  stop_reason: null,
                  stop_sequence: null,
                  usage: { input_tokens: 10, output_tokens: 0 },
                },
              })}\n\n`,
              `event: ping\ndata: ${JSON.stringify({ type: 'ping' })}\n\n`,
              `: keep-alive\n\n`,
              `event: content_block_start\ndata: ${JSON.stringify({
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'text', text: '' },
              })}\n\n`,
              `event: content_block_delta\ndata: ${JSON.stringify({
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: 'alive' },
              })}\n\n`,
              `event: content_block_stop\ndata: ${JSON.stringify({
                type: 'content_block_stop',
                index: 0,
              })}\n\n`,
              `event: message_delta\ndata: ${JSON.stringify({
                type: 'message_delta',
                delta: { stop_reason: 'end_turn', stop_sequence: null },
                usage: { output_tokens: 3 },
              })}\n\n`,
              `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
            ];
            for (const f of frames) controller.enqueue(encoder.encode(f));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        });
      };

      const port = buildGatewayModelPort({
        wireApi: 'anthropic-messages',
        baseUrl: 'https://host.example/v1',
        modelId: 'Claude-Opus-5-5-C-Max',
        apiKey: 'tok',
        authType: 'oauth',
        fetch: sseFetch,
        onKeepAlive: () => {
          keepAlives += 1;
        },
      });

      const eventTypes: string[] = [];
      for await (const ev of port.stream({
        system: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        maxOutputTokens: 256,
        signal: new AbortController().signal,
      })) {
        eventTypes.push(ev.type);
      }

      expect(typeof withKeepAliveActivity).toBe('function');
      expect(keepAlives).toBe(2);
      expect(eventTypes).toContain('activity');
      expect(eventTypes).toContain('text-delta');
      expect(eventTypes).toContain('finish');
    });
  });
});
