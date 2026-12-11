import type { AriConfig, ModelLimitsConfig } from './types';

export const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;
export const DEFAULT_MAX_OUTPUT_TOKENS_PER_STEP = 8_192;

const COMPACTION_MARGIN_TOKENS = 4_000;
const MIN_DEFAULT_CLEAR_RATIO = 0.6;

export interface ResolvedModelMetadata {
  contextWindowTokens: number;
  maxOutputTokensPerStep: number;
  supportsReasoning: boolean;
  source: 'user_config' | 'catalog_exact' | 'catalog_prefix' | 'provider_default' | 'fallback';
}

interface CatalogSpec {
  contextWindowTokens: number;
  maxOutputTokensPerStep: number;
  supportsReasoning: boolean;
}

interface PrefixRule {
  prefix: string;
  spec: CatalogSpec;
}

const PROVIDER_EXACT_CATALOG: Record<string, Record<string, CatalogSpec>> = {
  'github-copilot': {
    'gpt-4.1': {
      contextWindowTokens: 128_000,
      maxOutputTokensPerStep: 16_384,
      supportsReasoning: false,
    },
    'gpt-4.1-mini': {
      contextWindowTokens: 128_000,
      maxOutputTokensPerStep: 16_384,
      supportsReasoning: false,
    },
    'claude-sonnet-4': {
      contextWindowTokens: 200_000,
      maxOutputTokensPerStep: 16_384,
      supportsReasoning: true,
    },
    'o4-mini': {
      contextWindowTokens: 200_000,
      maxOutputTokensPerStep: 16_384,
      supportsReasoning: true,
    },
  },
  'openai-codex': {
    'gpt-5.1-codex': {
      contextWindowTokens: 400_000,
      maxOutputTokensPerStep: 32_768,
      supportsReasoning: true,
    },
    'gpt-5.1-codex-mini': {
      contextWindowTokens: 400_000,
      maxOutputTokensPerStep: 32_768,
      supportsReasoning: true,
    },
  },
};

const FAMILY_EXACT_CATALOG: Record<string, CatalogSpec> = {
  // DeepSeek
  'deepseek-chat': {
    contextWindowTokens: 128_000,
    maxOutputTokensPerStep: 8_192,
    supportsReasoning: false,
  },
  'deepseek-reasoner': {
    contextWindowTokens: 128_000,
    maxOutputTokensPerStep: 16_384,
    supportsReasoning: true,
  },
  // Moonshot
  'kimi-k2-0711-preview': {
    contextWindowTokens: 128_000,
    maxOutputTokensPerStep: 16_384,
    supportsReasoning: false,
  },
  'moonshot-v1-8k': {
    contextWindowTokens: 8_192,
    maxOutputTokensPerStep: 2_048,
    supportsReasoning: false,
  },
  'moonshot-v1-32k': {
    contextWindowTokens: 32_768,
    maxOutputTokensPerStep: 4_096,
    supportsReasoning: false,
  },
  'moonshot-v1-128k': {
    contextWindowTokens: 128_000,
    maxOutputTokensPerStep: 8_192,
    supportsReasoning: false,
  },
  'moonshot-v1-auto': {
    contextWindowTokens: 128_000,
    maxOutputTokensPerStep: 8_192,
    supportsReasoning: false,
  },
  // Zhipu
  'glm-4-long': {
    contextWindowTokens: 1_000_000,
    maxOutputTokensPerStep: 8_192,
    supportsReasoning: false,
  },
};

/**
 * Ordered from most specific prefix to broadest prefix.
 * Note: `maxOutputTokensPerStep` is the per-step output ceiling (kernel supports continuation
 * across steps) and is bounded to preserve compaction headroom.
 */
const FAMILY_PREFIX_RULES: readonly PrefixRule[] = [
  // Anthropic Claude 4 / 5
  {
    prefix: 'claude-opus-5',
    spec: { contextWindowTokens: 200_000, maxOutputTokensPerStep: 16_384, supportsReasoning: true },
  },
  {
    prefix: 'claude-sonnet-5',
    spec: { contextWindowTokens: 200_000, maxOutputTokensPerStep: 16_384, supportsReasoning: true },
  },
  {
    prefix: 'claude-haiku-5',
    spec: { contextWindowTokens: 200_000, maxOutputTokensPerStep: 16_384, supportsReasoning: true },
  },
  {
    prefix: 'claude-opus-4',
    spec: { contextWindowTokens: 200_000, maxOutputTokensPerStep: 16_384, supportsReasoning: true },
  },
  {
    prefix: 'claude-sonnet-4',
    spec: { contextWindowTokens: 200_000, maxOutputTokensPerStep: 16_384, supportsReasoning: true },
  },
  {
    prefix: 'claude-haiku-4',
    spec: { contextWindowTokens: 200_000, maxOutputTokensPerStep: 16_384, supportsReasoning: true },
  },
  {
    prefix: 'claude-3-7',
    spec: { contextWindowTokens: 200_000, maxOutputTokensPerStep: 16_384, supportsReasoning: true },
  },
  {
    prefix: 'claude-3-5',
    spec: { contextWindowTokens: 200_000, maxOutputTokensPerStep: 8_192, supportsReasoning: false },
  },
  {
    prefix: 'claude-3',
    spec: { contextWindowTokens: 200_000, maxOutputTokensPerStep: 4_096, supportsReasoning: false },
  },
  // Google Gemini
  {
    prefix: 'gemini-4',
    spec: {
      contextWindowTokens: 1_048_576,
      maxOutputTokensPerStep: 32_768,
      supportsReasoning: true,
    },
  },
  {
    prefix: 'gemini-3',
    spec: {
      contextWindowTokens: 1_048_576,
      maxOutputTokensPerStep: 32_768,
      supportsReasoning: true,
    },
  },
  {
    prefix: 'gemini-2.5',
    spec: {
      contextWindowTokens: 1_048_576,
      maxOutputTokensPerStep: 32_768,
      supportsReasoning: true,
    },
  },
  {
    prefix: 'gemini-2.0',
    spec: {
      contextWindowTokens: 1_048_576,
      maxOutputTokensPerStep: 8_192,
      supportsReasoning: false,
    },
  },
  {
    prefix: 'gemini-1.5',
    spec: {
      contextWindowTokens: 1_048_576,
      maxOutputTokensPerStep: 8_192,
      supportsReasoning: false,
    },
  },
  // OpenAI
  {
    prefix: 'gpt-5',
    spec: { contextWindowTokens: 400_000, maxOutputTokensPerStep: 32_768, supportsReasoning: true },
  },
  {
    prefix: 'codex',
    spec: { contextWindowTokens: 200_000, maxOutputTokensPerStep: 32_768, supportsReasoning: true },
  },
  {
    prefix: 'gpt-4.1',
    spec: {
      contextWindowTokens: 1_047_576,
      maxOutputTokensPerStep: 16_384,
      supportsReasoning: false,
    },
  },
  {
    prefix: 'gpt-4o',
    spec: {
      contextWindowTokens: 128_000,
      maxOutputTokensPerStep: 16_384,
      supportsReasoning: false,
    },
  },
  {
    prefix: 'o4-mini',
    spec: { contextWindowTokens: 200_000, maxOutputTokensPerStep: 32_768, supportsReasoning: true },
  },
  {
    prefix: 'o3',
    spec: { contextWindowTokens: 200_000, maxOutputTokensPerStep: 32_768, supportsReasoning: true },
  },
  {
    prefix: 'o1',
    spec: { contextWindowTokens: 200_000, maxOutputTokensPerStep: 16_384, supportsReasoning: true },
  },
  // DeepSeek
  {
    prefix: 'deepseek-r1',
    spec: { contextWindowTokens: 128_000, maxOutputTokensPerStep: 16_384, supportsReasoning: true },
  },
  {
    prefix: 'deepseek-reasoner',
    spec: { contextWindowTokens: 128_000, maxOutputTokensPerStep: 16_384, supportsReasoning: true },
  },
  {
    prefix: 'deepseek-chat',
    spec: { contextWindowTokens: 128_000, maxOutputTokensPerStep: 8_192, supportsReasoning: false },
  },
  {
    prefix: 'deepseek-v3',
    spec: { contextWindowTokens: 128_000, maxOutputTokensPerStep: 8_192, supportsReasoning: false },
  },
  // Moonshot / Kimi
  {
    prefix: 'kimi-k2',
    spec: { contextWindowTokens: 256_000, maxOutputTokensPerStep: 16_384, supportsReasoning: true },
  },
  {
    prefix: 'moonshot-v1',
    spec: { contextWindowTokens: 128_000, maxOutputTokensPerStep: 8_192, supportsReasoning: false },
  },
  // Qwen
  {
    prefix: 'qwen3-coder',
    spec: {
      contextWindowTokens: 1_000_000,
      maxOutputTokensPerStep: 16_384,
      supportsReasoning: false,
    },
  },
  {
    prefix: 'qwen-long',
    spec: {
      contextWindowTokens: 1_000_000,
      maxOutputTokensPerStep: 16_384,
      supportsReasoning: false,
    },
  },
  {
    prefix: 'qwq',
    spec: { contextWindowTokens: 131_072, maxOutputTokensPerStep: 16_384, supportsReasoning: true },
  },
  {
    prefix: 'qwen-plus',
    spec: { contextWindowTokens: 131_072, maxOutputTokensPerStep: 16_384, supportsReasoning: true },
  },
  {
    prefix: 'qwen-max',
    spec: { contextWindowTokens: 131_072, maxOutputTokensPerStep: 8_192, supportsReasoning: false },
  },
  {
    prefix: 'qwen3',
    spec: { contextWindowTokens: 131_072, maxOutputTokensPerStep: 16_384, supportsReasoning: true },
  },
  // Zhipu GLM
  {
    prefix: 'glm-5',
    spec: { contextWindowTokens: 128_000, maxOutputTokensPerStep: 16_384, supportsReasoning: true },
  },
  {
    prefix: 'glm-4.5',
    spec: { contextWindowTokens: 128_000, maxOutputTokensPerStep: 16_384, supportsReasoning: true },
  },
  {
    prefix: 'glm-4',
    spec: { contextWindowTokens: 128_000, maxOutputTokensPerStep: 8_192, supportsReasoning: false },
  },
];

const PROVIDER_DEFAULTS: Record<string, CatalogSpec> = {
  anthropic: {
    contextWindowTokens: 200_000,
    maxOutputTokensPerStep: 16_384,
    supportsReasoning: true,
  },
  google: {
    contextWindowTokens: 1_048_576,
    maxOutputTokensPerStep: 32_768,
    supportsReasoning: true,
  },
  openai: {
    contextWindowTokens: 128_000,
    maxOutputTokensPerStep: 16_384,
    supportsReasoning: false,
  },
  'openai-codex': {
    contextWindowTokens: 400_000,
    maxOutputTokensPerStep: 32_768,
    supportsReasoning: true,
  },
  'github-copilot': {
    contextWindowTokens: 128_000,
    maxOutputTokensPerStep: 16_384,
    supportsReasoning: false,
  },
  deepseek: {
    contextWindowTokens: 128_000,
    maxOutputTokensPerStep: 8_192,
    supportsReasoning: false,
  },
  moonshot: {
    contextWindowTokens: 128_000,
    maxOutputTokensPerStep: 8_192,
    supportsReasoning: false,
  },
  qwen: {
    contextWindowTokens: 131_072,
    maxOutputTokensPerStep: 8_192,
    supportsReasoning: false,
  },
  zhipu: {
    contextWindowTokens: 128_000,
    maxOutputTokensPerStep: 8_192,
    supportsReasoning: false,
  },
  openrouter: {
    contextWindowTokens: 128_000,
    maxOutputTokensPerStep: 8_192,
    supportsReasoning: false,
  },
  custom: {
    contextWindowTokens: 128_000,
    maxOutputTokensPerStep: 8_192,
    supportsReasoning: false,
  },
};

function normalizeFamilyModelId(modelId: string): string {
  const trimmed = modelId.trim().toLowerCase();
  // Strip OpenRouter/gateway routing suffixes such as `:thinking`, `:free`, `:beta`, `:exacto`
  const withoutColon = trimmed.split(':')[0] ?? trimmed;
  // Strip `vendor/` prefix (e.g. `anthropic/claude-sonnet-4` -> `claude-sonnet-4`)
  const slashIdx = withoutColon.lastIndexOf('/');
  return slashIdx >= 0 ? withoutColon.slice(slashIdx + 1) : withoutColon;
}

/**
 * Checks whether the given `(contextWindowTokens, maxOutputTokensPerStep)` satisfies
 * `@wecle/ari-kernel`'s default summary compaction inequalities.
 */
export function supportsDefaultSummaryCompaction(limits: {
  contextWindowTokens: number;
  maxOutputTokensPerStep: number;
}): boolean {
  const window = limits.contextWindowTokens;
  const maxOutput = limits.maxOutputTokensPerStep;
  if (!Number.isInteger(window) || !Number.isInteger(maxOutput) || window <= maxOutput) {
    return false;
  }
  const reserve = Math.min(16_000, Math.floor(window * 0.15));
  const keepRecent = Math.min(20_000, Math.floor(window * 0.3));
  const threshold = window - maxOutput - reserve;
  if (threshold <= keepRecent + COMPACTION_MARGIN_TOKENS) return false;
  const maxAllowedClear = threshold - COMPACTION_MARGIN_TOKENS - 1;
  if (maxAllowedClear < Math.floor(window * MIN_DEFAULT_CLEAR_RATIO)) return false;
  // Default summary maxOutputTokens is 1_500 -> inputWindowTokens must exceed 1_500 + 4_000
  if (window <= 1_500 + COMPACTION_MARGIN_TOKENS) return false;
  return true;
}

/**
 * Clamps `maxOutputTokensPerStep` so compaction inequalities never fail unexpectedly.
 */
export function clampSafeAgentLimits(
  contextWindowTokens: number,
  maxOutputTokensPerStep: number,
): { contextWindowTokens: number; maxOutputTokensPerStep: number } {
  const window = Math.max(2_048, Math.floor(contextWindowTokens));
  let maxOut = Math.max(256, Math.floor(maxOutputTokensPerStep));

  // Hard ceiling: never exceed 20% of the context window for a single step
  const ratioCap = Math.max(512, Math.floor(window * 0.2));
  maxOut = Math.min(maxOut, ratioCap);

  // If the window is large enough for default summary compaction, ensure maxOut keeps it valid.
  const reserve = Math.min(16_000, Math.floor(window * 0.15));
  const compactionSafeCap =
    window - reserve - COMPACTION_MARGIN_TOKENS - 1 - Math.floor(window * MIN_DEFAULT_CLEAR_RATIO);
  if (compactionSafeCap >= 1_024) {
    maxOut = Math.min(maxOut, compactionSafeCap);
  }

  return {
    contextWindowTokens: window,
    maxOutputTokensPerStep: Math.max(256, maxOut),
  };
}

function lookupUserLimits(
  providerId: string | undefined,
  modelId: string | undefined,
  config: AriConfig | undefined,
): ModelLimitsConfig | undefined {
  if (!config) return undefined;
  const providerCfg = providerId ? config.providers?.[providerId] : undefined;

  const merged: ModelLimitsConfig = {};
  // Broadest user override: provider-level limits
  if (providerCfg?.contextWindowTokens !== undefined) {
    merged.contextWindowTokens = providerCfg.contextWindowTokens;
  }
  if (providerCfg?.maxOutputTokensPerStep !== undefined) {
    merged.maxOutputTokensPerStep = providerCfg.maxOutputTokensPerStep;
  }

  // Global `config.models` override (matches `provider/model` or bare `model`)
  if (modelId && config.models) {
    const bare = config.models[modelId];
    const qualified = providerId ? config.models[`${providerId}/${modelId}`] : undefined;
    for (const entry of [bare, qualified]) {
      if (!entry) continue;
      if (entry.contextWindowTokens !== undefined) {
        merged.contextWindowTokens = entry.contextWindowTokens;
      }
      if (entry.maxOutputTokensPerStep !== undefined) {
        merged.maxOutputTokensPerStep = entry.maxOutputTokensPerStep;
      }
    }
  }

  // Narrowest user override: provider-scoped `providers[id].models[modelId]`
  if (modelId && providerCfg?.models?.[modelId]) {
    const entry = providerCfg.models[modelId];
    if (entry.contextWindowTokens !== undefined) {
      merged.contextWindowTokens = entry.contextWindowTokens;
    }
    if (entry.maxOutputTokensPerStep !== undefined) {
      merged.maxOutputTokensPerStep = entry.maxOutputTokensPerStep;
    }
  }

  if (merged.contextWindowTokens === undefined && merged.maxOutputTokensPerStep === undefined) {
    return undefined;
  }
  return merged;
}

/**
 * Resolves accurate `(contextWindowTokens, maxOutputTokensPerStep, supportsReasoning)` metadata
 * for any provider/model combination, honoring user overrides in `~/.ari/config.json`.
 */
export function resolveModelMetadata(options: {
  providerId?: string;
  modelId?: string;
  config?: AriConfig;
}): ResolvedModelMetadata {
  const providerId = options.providerId?.trim().toLowerCase() || undefined;
  const rawModelId = options.modelId?.trim() || undefined;
  const normalizedModel = rawModelId ? normalizeFamilyModelId(rawModelId) : undefined;
  const rawLower = rawModelId?.toLowerCase();

  let base: CatalogSpec = {
    contextWindowTokens: DEFAULT_CONTEXT_WINDOW_TOKENS,
    maxOutputTokensPerStep: DEFAULT_MAX_OUTPUT_TOKENS_PER_STEP,
    supportsReasoning: false,
  };
  let source: ResolvedModelMetadata['source'] = 'fallback';

  // 1. Provider-specific exact match (e.g., GitHub Copilot gateway window vs native OpenAI)
  const providerExact =
    providerId && rawLower ? PROVIDER_EXACT_CATALOG[providerId]?.[rawLower] : undefined;
  if (providerExact) {
    base = providerExact;
    source = 'catalog_exact';
  } else if (normalizedModel && FAMILY_EXACT_CATALOG[normalizedModel]) {
    // 2. Family exact match
    base = FAMILY_EXACT_CATALOG[normalizedModel];
    source = 'catalog_exact';
  } else if (normalizedModel) {
    // 3. Family prefix match
    const prefixHit = FAMILY_PREFIX_RULES.find((rule) => normalizedModel.startsWith(rule.prefix));
    if (prefixHit) {
      base = prefixHit.spec;
      source = 'catalog_prefix';
    } else if (providerId && PROVIDER_DEFAULTS[providerId]) {
      base = PROVIDER_DEFAULTS[providerId];
      source = 'provider_default';
    }
  } else if (providerId && PROVIDER_DEFAULTS[providerId]) {
    base = PROVIDER_DEFAULTS[providerId];
    source = 'provider_default';
  }

  const userOverride = lookupUserLimits(providerId, rawModelId, options.config);
  if (userOverride) {
    const window = userOverride.contextWindowTokens ?? base.contextWindowTokens;
    const requestedMaxOut = userOverride.maxOutputTokensPerStep ?? base.maxOutputTokensPerStep;
    const clamped = clampSafeAgentLimits(window, requestedMaxOut);
    return {
      contextWindowTokens: clamped.contextWindowTokens,
      maxOutputTokensPerStep: clamped.maxOutputTokensPerStep,
      supportsReasoning: base.supportsReasoning,
      source: 'user_config',
    };
  }

  const clamped = clampSafeAgentLimits(base.contextWindowTokens, base.maxOutputTokensPerStep);
  return {
    contextWindowTokens: clamped.contextWindowTokens,
    maxOutputTokensPerStep: clamped.maxOutputTokensPerStep,
    supportsReasoning: base.supportsReasoning,
    source,
  };
}
