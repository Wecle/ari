import type { ConfigStore } from './config-store';
import { type ResolvedModelMetadata, resolveModelMetadata } from './models';
import { openRouterOAuthProvider } from './oauth';
import {
  CODEX_HEADERS,
  COPILOT_HEADERS,
  githubCopilotOAuthProvider,
  openaiCodexOAuthProvider,
} from './oauth-providers';
import { describeProviderAuth, resolveProviderAuth } from './resolve';
import type {
  AriConfig,
  AuthContext,
  AuthResult,
  CredentialStore,
  ProviderAuthStatus,
  ProviderDefinition,
} from './types';

export const BUILTIN_PROVIDERS: readonly ProviderDefinition[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    baseURL: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    suggestedModels: ['deepseek-chat', 'deepseek-reasoner'],
    envVars: ['DEEPSEEK_API_KEY'],
    allowCustomBaseUrl: true,
  },
  {
    id: 'openai',
    name: 'OpenAI',
    baseURL: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1-mini',
    suggestedModels: ['gpt-4.1-mini', 'gpt-4.1', 'o4-mini'],
    envVars: ['OPENAI_API_KEY'],
    allowCustomBaseUrl: true,
  },
  {
    id: 'anthropic',
    name: 'Anthropic (Claude)',
    baseURL: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-6',
    suggestedModels: [
      'claude-sonnet-4-6',
      'claude-opus-4-6',
      'claude-haiku-4-5',
      'claude-sonnet-4-5',
    ],
    envVars: ['ANTHROPIC_API_KEY'],
    wireApi: 'anthropic-messages',
    allowCustomBaseUrl: true,
  },
  {
    id: 'google',
    name: 'Google (Gemini)',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.5-flash',
    suggestedModels: [
      'gemini-2.5-flash',
      'gemini-2.5-pro',
      'gemini-3.1-pro-preview',
      'gemini-2.0-flash',
    ],
    envVars: ['GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
    wireApi: 'google-generative-ai',
    allowCustomBaseUrl: true,
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    baseURL: 'https://openrouter.ai/api/v1',
    defaultModel: 'openai/gpt-4.1-mini',
    suggestedModels: [
      'openai/gpt-4.1-mini',
      'anthropic/claude-sonnet-4',
      'deepseek/deepseek-chat-v3-0324',
    ],
    envVars: ['OPENROUTER_API_KEY'],
    oauth: openRouterOAuthProvider,
    allowCustomBaseUrl: false,
  },
  {
    id: 'github-copilot',
    name: 'GitHub Copilot',
    baseURL: 'https://api.individual.githubcopilot.com',
    defaultModel: 'gpt-4.1',
    suggestedModels: ['gpt-4.1', 'claude-sonnet-4', 'o4-mini'],
    envVars: ['COPILOT_GITHUB_TOKEN', 'GITHUB_COPILOT_TOKEN'],
    oauth: githubCopilotOAuthProvider,
    defaultHeaders: COPILOT_HEADERS,
    allowCustomBaseUrl: false,
  },
  {
    id: 'openai-codex',
    name: 'OpenAI Codex (ChatGPT)',
    baseURL: 'https://chatgpt.com/backend-api/codex',
    defaultModel: 'gpt-5.1-codex',
    suggestedModels: ['gpt-5.1-codex', 'gpt-5.1-codex-mini'],
    envVars: ['OPENAI_CODEX_TOKEN'],
    oauth: openaiCodexOAuthProvider,
    wireApi: 'openai-responses',
    defaultHeaders: CODEX_HEADERS,
    allowCustomBaseUrl: false,
  },
  {
    id: 'moonshot',
    name: 'Moonshot (Kimi)',
    baseURL: 'https://api.moonshot.cn/v1',
    defaultModel: 'kimi-k2-0711-preview',
    suggestedModels: ['kimi-k2-0711-preview', 'moonshot-v1-auto'],
    envVars: ['MOONSHOT_API_KEY'],
    allowCustomBaseUrl: true,
  },
  {
    id: 'qwen',
    name: 'Qwen (DashScope)',
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    suggestedModels: ['qwen-plus', 'qwen-max', 'qwq-plus'],
    envVars: ['DASHSCOPE_API_KEY', 'QWEN_API_KEY'],
    allowCustomBaseUrl: true,
  },
  {
    id: 'zhipu',
    name: 'Zhipu (GLM)',
    baseURL: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4-plus',
    suggestedModels: ['glm-4-plus', 'glm-4.5'],
    envVars: ['ZHIPU_API_KEY'],
    allowCustomBaseUrl: true,
  },
  {
    id: 'custom',
    name: 'Custom (OpenAI-Compatible)',
    baseURL: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1-mini',
    suggestedModels: ['gpt-4.1-mini'],
    envVars: ['ARI_API_KEY'],
    allowCustomBaseUrl: true,
  },
];

/** Applies user config overrides (`~/.ari/config.json`) onto a built-in or user-declared provider. */
export function getEffectiveProvider(
  providerId: string,
  config: AriConfig,
  extraProviders: readonly ProviderDefinition[] = [],
): ProviderDefinition | undefined {
  const all = [...BUILTIN_PROVIDERS, ...extraProviders];
  const base = all.find((p) => p.id === providerId);
  const override = config.providers?.[providerId];

  if (!base && !override) return undefined;
  if (!base && override) {
    return {
      id: providerId,
      name: override.name ?? providerId,
      baseURL: override.baseURL ?? 'https://api.openai.com/v1',
      defaultModel: override.defaultModel ?? 'gpt-4.1-mini',
      envVars: override.envVar ? [override.envVar] : [],
      ...(override.wireApi ? { wireApi: override.wireApi } : {}),
      allowCustomBaseUrl: true,
    };
  }
  const resolvedBase = base as ProviderDefinition;
  return {
    ...resolvedBase,
    ...(override?.name ? { name: override.name } : {}),
    ...(override?.baseURL ? { baseURL: override.baseURL } : {}),
    ...(override?.defaultModel ? { defaultModel: override.defaultModel } : {}),
    ...(override?.wireApi ? { wireApi: override.wireApi } : {}),
    ...(override?.envVar
      ? { envVars: [override.envVar, ...resolvedBase.envVars.filter((e) => e !== override.envVar)] }
      : {}),
  };
}

/** Lists all built-in + custom user-declared providers with config overrides applied. */
export function listEffectiveProviders(
  config: AriConfig,
  extraProviders: readonly ProviderDefinition[] = [],
): ProviderDefinition[] {
  const ids = new Set<string>([
    ...BUILTIN_PROVIDERS.map((p) => p.id),
    ...extraProviders.map((p) => p.id),
    ...Object.keys(config.providers ?? {}),
  ]);
  const out: ProviderDefinition[] = [];
  for (const id of ids) {
    const provider = getEffectiveProvider(id, config, extraProviders);
    if (provider) out.push(provider);
  }
  return out;
}

export interface ResolvedActiveModel {
  provider: ProviderDefinition;
  modelId: string;
  auth: AuthResult;
  limits: ResolvedModelMetadata;
}

export interface ResolveActiveModelOptions {
  /** Optional explicit provider override for this Turn. */
  providerId?: string;
  /** Optional explicit model override for this Turn. */
  modelId?: string;
  /** Optional extra provider definitions registered by the host. */
  extraProviders?: readonly ProviderDefinition[];
  /** Optional abort signal. */
  signal?: AbortSignal;
}

/**
 * Resolves the active `(provider, modelId, auth)` tuple dynamically at Turn time so TUI and Web
 * work with zero environment variables once logged in, and also respect `ARI_*` / provider env vars.
 */
export async function resolveActiveModel(
  configStore: ConfigStore,
  credentialStore: CredentialStore,
  authContext: AuthContext,
  options: ResolveActiveModelOptions = {},
): Promise<ResolvedActiveModel | null> {
  const config = await configStore.read();
  const providers = listEffectiveProviders(config, options.extraProviders);

  const envModel = (await authContext.env('ARI_MODEL'))?.value;
  const envBaseUrl =
    (await authContext.env('ARI_BASE_URL'))?.value ??
    (await authContext.env('OPENAI_BASE_URL'))?.value;

  const tryResolve = async (
    provider: ProviderDefinition,
    useConfigDefaultModel: boolean,
  ): Promise<ResolvedActiveModel | null> => {
    const effective: ProviderDefinition =
      provider.id === 'custom' && envBaseUrl && !config.providers?.custom?.baseURL
        ? { ...provider, baseURL: envBaseUrl }
        : provider;
    const auth = await resolveProviderAuth(effective, credentialStore, authContext, {
      signal: options.signal,
    });
    if (!auth) return null;
    const modelId =
      options.modelId ??
      (useConfigDefaultModel ? config.defaultModel : undefined) ??
      envModel ??
      effective.defaultModel;
    const limits = resolveModelMetadata({
      providerId: effective.id,
      modelId,
      config,
    });
    return { provider: effective, modelId, auth, limits };
  };

  // 1. Explicit provider requested by caller
  if (options.providerId) {
    const provider = getEffectiveProvider(options.providerId, config, options.extraProviders);
    if (!provider) return null;
    return tryResolve(provider, options.providerId === config.defaultProvider);
  }

  // 2. Saved default provider in `~/.ari/config.json`
  if (config.defaultProvider) {
    const preferred = getEffectiveProvider(config.defaultProvider, config, options.extraProviders);
    if (preferred) {
      const resolved = await tryResolve(preferred, true);
      if (resolved) return resolved;
    }
  }

  // 3. Explicit `ARI_API_KEY` env shortcut (backwards-compatible with quick env launches)
  const ariKey = await authContext.env('ARI_API_KEY');
  if (ariKey) {
    const custom = getEffectiveProvider('custom', config, options.extraProviders);
    if (custom) {
      const resolved = await tryResolve(custom, false);
      if (resolved) return resolved;
    }
  }

  // 4. First provider with a stored credential in `~/.ari/auth.json`
  const storedList = await credentialStore.list({ signal: options.signal });
  for (const meta of storedList) {
    const provider = getEffectiveProvider(meta.providerId, config, options.extraProviders);
    if (!provider) continue;
    const resolved = await tryResolve(provider, false);
    if (resolved) return resolved;
  }

  // 5. First provider with an ambient env / `.env` key
  for (const provider of providers) {
    const resolved = await tryResolve(provider, false);
    if (resolved) return resolved;
  }

  return null;
}

/** Lists every provider's non-secret auth status along with the currently active selection. */
export async function listProviderStatuses(
  configStore: ConfigStore,
  credentialStore: CredentialStore,
  authContext: AuthContext,
  extraProviders: readonly ProviderDefinition[] = [],
): Promise<{
  defaultProvider?: string;
  defaultModel?: string;
  providers: ProviderAuthStatus[];
}> {
  const config = await configStore.read();
  const providers = listEffectiveProviders(config, extraProviders);
  const statuses = await Promise.all(
    providers.map((provider) => describeProviderAuth(provider, credentialStore, authContext)),
  );
  return {
    ...(config.defaultProvider ? { defaultProvider: config.defaultProvider } : {}),
    ...(config.defaultModel ? { defaultModel: config.defaultModel } : {}),
    providers: statuses,
  };
}
