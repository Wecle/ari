/**
 * Client-safe & runtime authentication types for Ari.
 */

export type AuthType = 'api_key' | 'oauth';

/** Wire protocol used to communicate with a model provider endpoint. */
export type WireApi =
  | 'chat-completions'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'google-generative-ai';

export interface ModelLimitsConfig {
  contextWindowTokens?: number;
  maxOutputTokensPerStep?: number;
}

export interface ApiKeyCredential {
  type: 'api_key';
  /** Literal API key or `$ENV_VAR` reference. */
  key: string;
  /** Optional provider-scoped key/value metadata (e.g., organization/account id). */
  env?: Record<string, string>;
  updatedAt?: number;
}

export interface OAuthCredential {
  type: 'oauth';
  access: string;
  /** Empty string when a provider issues a non-expiring token (e.g., OpenRouter PKCE key). */
  refresh: string;
  /** Epoch milliseconds when `access` expires (`Number.MAX_SAFE_INTEGER` for non-expiring keys). */
  expires: number;
  accountId?: string;
  email?: string;
  extra?: Record<string, unknown>;
  updatedAt?: number;
}

export type Credential = ApiKeyCredential | OAuthCredential;

/** Non-secret credential summary safe for status UIs and logs. */
export interface CredentialMetadata {
  providerId: string;
  type: AuthType;
  masked?: string;
  expiresAt?: number;
  accountId?: string;
  email?: string;
  updatedAt?: number;
}

export interface AuthOperationOptions {
  signal?: AbortSignal;
}

/**
 * Serialized credential store keyed by provider ID.
 * `modify()` is the single serialized read-modify-write path so concurrent callers or processes
 * cannot corrupt stored files or double-refresh a rotating OAuth refresh token.
 */
export interface CredentialStore {
  read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined>;
  list(options?: AuthOperationOptions): Promise<readonly CredentialMetadata[]>;
  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined>;
  delete(providerId: string, options?: AuthOperationOptions): Promise<void>;
}

export interface EnvLookupResult {
  value: string;
  /** Human-readable source label, e.g. `DEEPSEEK_API_KEY`, `.env (DEEPSEEK_API_KEY)`. */
  source: string;
}

/** Ambient environment / dotenv lookup seam (injectable for tests, never mutates process.env). */
export interface AuthContext {
  env(name: string): Promise<EnvLookupResult | undefined>;
}

export interface ModelAuth {
  apiKey: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  wireApi?: WireApi;
}

export interface AuthResult {
  auth: ModelAuth;
  type: AuthType;
  /** Human-readable source label, e.g. `~/.ari/auth.json`, `DEEPSEEK_API_KEY`, `OAuth (openrouter)`. */
  source: string;
  expiresAt?: number;
}

export type AuthNotice =
  | { type: 'auth_url'; url: string; instructions?: string }
  | { type: 'device_code'; userCode: string; verificationUri: string; message?: string }
  | { type: 'progress'; message: string };

export type AuthPrompt = { signal?: AbortSignal } & (
  | { type: 'text'; message: string; placeholder?: string }
  | { type: 'secret'; message: string; placeholder?: string }
  | { type: 'manual_code'; message: string; placeholder?: string }
  | {
      type: 'select';
      message: string;
      options: readonly { id: string; label: string; description?: string }[];
    }
);

/** Surface-agnostic interactive callback channel used by both TUI and Web login flows. */
export interface AuthInteraction {
  notify(notice: AuthNotice): void;
  prompt(prompt: AuthPrompt): Promise<string>;
}

export interface OAuthProvider {
  id: string;
  label: string;
  login(interaction: AuthInteraction, signal: AbortSignal): Promise<OAuthCredential>;
  refresh?(credential: OAuthCredential, signal: AbortSignal): Promise<OAuthCredential>;
  toModelAuth?(credential: OAuthCredential): ModelAuth;
}

export interface ProviderDefinition {
  id: string;
  name: string;
  baseURL: string;
  defaultModel: string;
  /** Ordered env var names checked as fallback when no credential is stored. */
  envVars: readonly string[];
  /** Suggested models shown in pickers. */
  suggestedModels?: readonly string[];
  /** Optional OAuth provider supporting browser/device login. */
  oauth?: OAuthProvider;
  /** Wire API dialect used by this provider (`'chat-completions'` by default). */
  wireApi?: WireApi;
  /** Default headers always included on requests to this provider (including env-var fallback). */
  defaultHeaders?: Record<string, string>;
  /** Whether users may supply a custom baseURL when configuring this provider. */
  allowCustomBaseUrl?: boolean;
}

export interface CustomProviderConfig {
  name?: string;
  baseURL?: string;
  defaultModel?: string;
  envVar?: string;
  wireApi?: WireApi;
  contextWindowTokens?: number;
  maxOutputTokensPerStep?: number;
  models?: Record<string, ModelLimitsConfig>;
}

export interface AriBudgetConfig {
  maxSteps?: number;
  maxToolCalls?: number;
  maxTotalTokens?: number;
  maxWallMs?: number;
}

export interface AriCompactionConfig {
  sharedPrefix?: boolean;
  summaryModel?: string;
  warmTtlMs?: number;
}

export interface AriTelemetryConfig {
  enabled?: boolean;
  jsonlPath?: string;
  otlpEndpoint?: string;
  otlpHeaders?: Record<string, string>;
  serviceName?: string;
}

export interface AriConfig {
  version: 1;
  defaultProvider?: string;
  defaultModel?: string;
  providers?: Record<string, CustomProviderConfig>;
  models?: Record<string, ModelLimitsConfig>;
  budget?: AriBudgetConfig;
  compaction?: AriCompactionConfig;
  telemetry?: AriTelemetryConfig;
}

export interface ProviderAuthStatus {
  id: string;
  name: string;
  baseURL: string;
  defaultModel: string;
  suggestedModels: readonly string[];
  configured: boolean;
  authType?: AuthType;
  source?: string;
  masked?: string;
  expiresAt?: number;
  supportsOAuth: boolean;
  allowCustomBaseUrl: boolean;
  wireApi?: WireApi;
  envVars: readonly string[];
}
