import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type {
  AriBudgetConfig,
  AriCompactionConfig,
  AriConfig,
  AriTelemetryConfig,
  AuthContext,
  CustomProviderConfig,
  EnvLookupResult,
  ModelLimitsConfig,
  WireApi,
} from './types';

/** Resolves Ari's user home directory (`$ARI_HOME` or `~/.ari`). */
export function resolveAriHome(env: Record<string, string | undefined> = process.env): string {
  const custom = env.ARI_HOME?.trim();
  if (custom) return resolve(custom);
  return join(homedir(), '.ari');
}

export function defaultAuthFilePath(ariHome = resolveAriHome()): string {
  return join(ariHome, 'auth.json');
}

export function defaultConfigFilePath(ariHome = resolveAriHome()): string {
  return join(ariHome, 'config.json');
}

/**
 * Minimal, pure `.env` parser supporting `KEY=VALUE`, quoted values, and comments.
 * Used only as read-only fallback lookup — never mutates `process.env`.
 */
export function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = cleaned.indexOf('=');
    if (eq <= 0) continue;
    const key = cleaned.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = cleaned.slice(eq + 1).trim();
    if (value.startsWith('"') || value.startsWith("'")) {
      const quote = value[0] as string;
      const closing = value.indexOf(quote, 1);
      value = closing > 0 ? value.slice(1, closing) : value.slice(1);
    } else {
      const commentAt = value.indexOf(' #');
      if (commentAt >= 0) value = value.slice(0, commentAt).trim();
    }
    if (value) result[key] = value;
  }
  return result;
}

async function readDotEnvFile(filePath: string): Promise<Record<string, string>> {
  const content = await readFile(filePath, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  return content === null ? {} : parseDotEnv(content);
}

export interface NodeAuthContextOptions {
  /** Launching environment snapshot. Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** Current working directory for project `.env` fallback. Defaults to `process.cwd()`. */
  cwd?: string;
  /** Ari home directory for `$ARI_HOME/.env` fallback. Defaults to `resolveAriHome(env)`. */
  ariHome?: string;
}

/**
 * Creates a layered read-only `AuthContext` with precedence:
 * 1. Launching environment (`process.env`)
 * 2. Project `.env` (`<cwd>/.env`)
 * 3. User `.env` (`$ARI_HOME/.env`)
 *
 * Stored credentials in `~/.ari/auth.json` are evaluated BEFORE this context by `resolveProviderAuth`.
 */
export function createNodeAuthContext(options: NodeAuthContextOptions = {}): AuthContext {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const ariHome = options.ariHome ?? resolveAriHome(env);
  const projectEnvPath = join(cwd, '.env');
  const homeEnvPath = join(ariHome, '.env');

  return {
    async env(name: string): Promise<EnvLookupResult | undefined> {
      const direct = env[name]?.trim();
      if (direct) return { value: direct, source: name };

      const projectVars = await readDotEnvFile(projectEnvPath);
      const fromProject = projectVars[name]?.trim();
      if (fromProject) return { value: fromProject, source: `.env (${name})` };

      if (resolve(homeEnvPath) !== resolve(projectEnvPath)) {
        const homeVars = await readDotEnvFile(homeEnvPath);
        const fromHome = homeVars[name]?.trim();
        if (fromHome) return { value: fromHome, source: `~/.ari/.env (${name})` };
      }

      return undefined;
    },
  };
}

export interface ConfigStore {
  read(): Promise<AriConfig>;
  update(fn: (current: AriConfig) => AriConfig): Promise<AriConfig>;
}

const VALID_WIRE_APIS: ReadonlySet<string> = new Set<WireApi>([
  'chat-completions',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
]);

function normalizePositiveInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const int = Math.floor(value);
  return int > 0 && int === value ? int : undefined;
}

function normalizeModelLimitsMap(raw: unknown): Record<string, ModelLimitsConfig> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const out: Record<string, ModelLimitsConfig> = {};
  for (const [modelId, entry] of Object.entries(raw as Record<string, unknown>)) {
    const key = modelId.trim();
    if (!key || typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const contextWindowTokens = normalizePositiveInt(rec.contextWindowTokens);
    const maxOutputTokensPerStep = normalizePositiveInt(rec.maxOutputTokensPerStep);
    if (contextWindowTokens !== undefined || maxOutputTokensPerStep !== undefined) {
      out[key] = {
        ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
        ...(maxOutputTokensPerStep !== undefined ? { maxOutputTokensPerStep } : {}),
      };
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeBudgetConfig(raw: unknown): AriBudgetConfig | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const maxSteps = normalizePositiveInt(rec.maxSteps);
  const maxToolCalls = normalizePositiveInt(rec.maxToolCalls);
  const maxTotalTokens = normalizePositiveInt(rec.maxTotalTokens);
  const maxWallMs = normalizePositiveInt(rec.maxWallMs);
  const out: AriBudgetConfig = {
    ...(maxSteps !== undefined ? { maxSteps } : {}),
    ...(maxToolCalls !== undefined ? { maxToolCalls } : {}),
    ...(maxTotalTokens !== undefined ? { maxTotalTokens } : {}),
    ...(maxWallMs !== undefined ? { maxWallMs } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeCompactionConfig(raw: unknown): AriCompactionConfig | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const sharedPrefix = typeof rec.sharedPrefix === 'boolean' ? rec.sharedPrefix : undefined;
  const summaryModel =
    typeof rec.summaryModel === 'string' && rec.summaryModel.trim()
      ? rec.summaryModel.trim()
      : undefined;
  const warmTtlMs = normalizePositiveInt(rec.warmTtlMs);
  const out: AriCompactionConfig = {
    ...(sharedPrefix !== undefined ? { sharedPrefix } : {}),
    ...(summaryModel !== undefined ? { summaryModel } : {}),
    ...(warmTtlMs !== undefined ? { warmTtlMs } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeTelemetryConfig(raw: unknown): AriTelemetryConfig | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const enabled = typeof rec.enabled === 'boolean' ? rec.enabled : undefined;
  const jsonlPath =
    typeof rec.jsonlPath === 'string' && rec.jsonlPath.trim() ? rec.jsonlPath.trim() : undefined;
  const otlpEndpoint =
    typeof rec.otlpEndpoint === 'string' && rec.otlpEndpoint.trim()
      ? rec.otlpEndpoint.trim()
      : undefined;
  const serviceName =
    typeof rec.serviceName === 'string' && rec.serviceName.trim()
      ? rec.serviceName.trim()
      : undefined;
  let otlpHeaders: Record<string, string> | undefined;
  if (
    typeof rec.otlpHeaders === 'object' &&
    rec.otlpHeaders !== null &&
    !Array.isArray(rec.otlpHeaders)
  ) {
    const headers: Record<string, string> = {};
    for (const [rawKey, rawVal] of Object.entries(rec.otlpHeaders as Record<string, unknown>)) {
      const key = rawKey.trim();
      if (key && typeof rawVal === 'string') {
        headers[key] = rawVal.trim();
      }
    }
    if (Object.keys(headers).length > 0) {
      otlpHeaders = headers;
    }
  }
  const out: AriTelemetryConfig = {
    ...(enabled !== undefined ? { enabled } : {}),
    ...(jsonlPath !== undefined ? { jsonlPath } : {}),
    ...(otlpEndpoint !== undefined ? { otlpEndpoint } : {}),
    ...(otlpHeaders !== undefined ? { otlpHeaders } : {}),
    ...(serviceName !== undefined ? { serviceName } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeConfig(raw: unknown): AriConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { version: 1 };
  }
  const obj = raw as Record<string, unknown>;
  const providers: Record<string, CustomProviderConfig> = {};
  if (
    typeof obj.providers === 'object' &&
    obj.providers !== null &&
    !Array.isArray(obj.providers)
  ) {
    for (const [id, entry] of Object.entries(obj.providers as Record<string, unknown>)) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
      const record = entry as Record<string, unknown>;
      const wireApi =
        typeof record.wireApi === 'string' && VALID_WIRE_APIS.has(record.wireApi)
          ? (record.wireApi as WireApi)
          : undefined;
      const contextWindowTokens = normalizePositiveInt(record.contextWindowTokens);
      const maxOutputTokensPerStep = normalizePositiveInt(record.maxOutputTokensPerStep);
      const providerModels = normalizeModelLimitsMap(record.models);
      providers[id] = {
        ...(typeof record.name === 'string' && record.name.trim()
          ? { name: record.name.trim() }
          : {}),
        ...(typeof record.baseURL === 'string' && record.baseURL.trim()
          ? { baseURL: record.baseURL.trim() }
          : {}),
        ...(typeof record.defaultModel === 'string' && record.defaultModel.trim()
          ? { defaultModel: record.defaultModel.trim() }
          : {}),
        ...(typeof record.envVar === 'string' && record.envVar.trim()
          ? { envVar: record.envVar.trim() }
          : {}),
        ...(wireApi ? { wireApi } : {}),
        ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
        ...(maxOutputTokensPerStep !== undefined ? { maxOutputTokensPerStep } : {}),
        ...(providerModels ? { models: providerModels } : {}),
      };
    }
  }
  const models = normalizeModelLimitsMap(obj.models);
  const budget = normalizeBudgetConfig(obj.budget);
  const compaction = normalizeCompactionConfig(obj.compaction);
  const telemetry = normalizeTelemetryConfig(obj.telemetry);
  return {
    version: 1,
    ...(typeof obj.defaultProvider === 'string' && obj.defaultProvider.trim()
      ? { defaultProvider: obj.defaultProvider.trim() }
      : {}),
    ...(typeof obj.defaultModel === 'string' && obj.defaultModel.trim()
      ? { defaultModel: obj.defaultModel.trim() }
      : {}),
    ...(Object.keys(providers).length > 0 ? { providers } : {}),
    ...(models ? { models } : {}),
    ...(budget ? { budget } : {}),
    ...(compaction ? { compaction } : {}),
    ...(telemetry ? { telemetry } : {}),
  };
}

/** Non-secret configuration store persisted at `~/.ari/config.json`. */
export class FileConfigStore implements ConfigStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(readonly filePath: string = defaultConfigFilePath()) {}

  async read(): Promise<AriConfig> {
    const raw = await readFile(this.filePath, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (raw === null || raw.trim() === '') return { version: 1 };
    return normalizeConfig(JSON.parse(raw));
  }

  async update(fn: (current: AriConfig) => AriConfig): Promise<AriConfig> {
    const run = async (): Promise<AriConfig> => {
      const current = await this.read();
      const next = normalizeConfig(fn(structuredClone(current)));
      const dir = dirname(this.filePath);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const tmp = join(dir, `.config.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
      await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32') {
        await chmod(tmp, 0o600).catch(() => {});
      }
      await rename(tmp, this.filePath);
      return next;
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }
}

/** In-memory `ConfigStore` for tests. */
export class MemoryConfigStore implements ConfigStore {
  private config: AriConfig;
  constructor(initial: Partial<AriConfig> = {}) {
    this.config = normalizeConfig({ version: 1, ...initial });
  }
  async read(): Promise<AriConfig> {
    return structuredClone(this.config);
  }
  async update(fn: (current: AriConfig) => AriConfig): Promise<AriConfig> {
    this.config = normalizeConfig(fn(structuredClone(this.config)));
    return structuredClone(this.config);
  }
}
