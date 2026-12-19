import { randomUUID } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import {
  stderr as defaultStderr,
  stdin as defaultStdin,
  stdout as defaultStdout,
} from 'node:process';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { format as formatUtil } from 'node:util';
import {
  type AgentEvent,
  type AgentProfile,
  type BeforeToolCallResult,
  type Budget,
  buildSystemPrompt,
  type CompactionConfig,
  type Hooks,
  type ModelPort,
  pinnedContextsInView,
  projectCompactedHistory,
  type ReasoningReplay,
  runTurn,
  type SkillProvider,
  skillCatalogPipe,
  type TelemetrySink,
  type ToolDef,
  toolCatalogPipe,
  unwrapToolOutput,
} from '@wecle/ari-kernel';
import { loadMcpConfig, McpManager, type McpServerConfig } from '@wecle/ari-mcp';
import {
  buildModelPort,
  resolveReasoningReplay,
  resolveSummaryModelPort,
  resolveToolResultMedia,
} from '@wecle/ari-providers';
import {
  composeHooks,
  createDelegateAgentTool,
  createExploreSubagentTool,
  createJsonlSessionStore,
  createModelLimiter,
  createSettingsHooksAdapter,
  evaluatePermissionPolicy,
  type FlushingTelemetrySink,
  isUserTurnMessage,
  type LoadedAriSettings,
  loadAriSettings,
  loadCustomAgents,
  loadProjectRules,
  type ModelLimiter,
  type PermissionAction,
  PrefixDriftTracker,
  PrefixWarmthTracker,
  type ProjectRulesBundle,
  projectRulesPipe,
  type ResolvedSubagentModel,
  resolveHostTelemetrySink,
  resolveVisibleStepTools,
  type SessionStore,
  summarizeToolDefs,
} from '@wecle/ari-runtime';
import {
  type AriConfig,
  type AuthContext,
  type ConfigStore,
  type CredentialStore,
  createNodeAuthContext,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  DEFAULT_MAX_OUTPUT_TOKENS_PER_STEP,
  defaultAuthFilePath,
  defaultConfigFilePath,
  FileConfigStore,
  FileCredentialStore,
  getEffectiveProvider,
  type ProviderDefinition,
  resolveActiveModel,
  resolveAriHome,
  supportsDefaultSummaryCompaction,
  type WireApi,
} from '@wecle/ari-runtime/auth';
import { createSkillProvider } from '@wecle/ari-skills';
import { discoverSkillRegistry } from '@wecle/ari-skills/fs';
import {
  createFileCheckpointStore,
  createLocalTools,
  type FileCheckpointStore,
  type FileDiffDetails,
  isFileDiffDetails,
  type LocalToolsContext,
  resolveRealInsideWorkspace,
} from '@wecle/ari-tools-local';
import { createWebTools, type SearchProviderId, type WebToolsContext } from '@wecle/ari-tools-web';
import type { UIMessage } from 'ai';
import { createAcpApprovalQueue } from './approval-queue';
import {
  type AcpConnection,
  createAcpConnection,
  JSONRPC_INTERNAL_ERROR,
  JSONRPC_INVALID_PARAMS,
  JSONRPC_INVALID_REQUEST,
  JSONRPC_METHOD_NOT_FOUND,
  JSONRPC_RESOURCE_NOT_FOUND,
  JsonRpcError,
} from './jsonrpc';
import {
  ACP_PROTOCOL_VERSION,
  type AcpAuthenticateResult,
  type AcpContentBlock,
  type AcpInitializeResult,
  type AcpLoadSessionResult,
  type AcpNewSessionResult,
  type AcpPermissionMode,
  type AcpPromptResult,
  type AcpRequestPermissionParams,
  type AcpRequestPermissionResult,
  type AcpSessionMode,
  type AcpSessionModeState,
  type AcpSessionUpdate,
  type AcpSetModeResult,
  type AcpStopReason,
  type AcpToolCallContent,
  type AcpToolCallLocation,
  type AcpToolKind,
  ARI_ACP_VERSION,
} from './types';

export interface AcpToolContext extends LocalToolsContext, WebToolsContext {
  sessionId: string;
}

export const AVAILABLE_ACP_MODES: readonly AcpSessionMode[] = [
  {
    id: 'default',
    name: 'Default (Ask)',
    description: 'Request permission before executing mutating or external actions',
  },
  {
    id: 'auto',
    name: 'Auto-Approve',
    description: 'Automatically approve non-denied tool actions',
  },
  {
    id: 'read-only',
    name: 'Read-Only',
    description: 'Allow read and search operations only',
  },
];

export interface AcpSessionFactoryContext {
  sessionId: string;
  cwd: string;
  ariHome: string;
  mode: AcpPermissionMode;
  readOnly: boolean;
  autoApprove: boolean;
  projectRules: ProjectRulesBundle;
  settings: LoadedAriSettings;
  model: ModelPort;
  modelLabel: string;
  providerId?: string;
  modelId?: string;
  wireApi: WireApi;
  reasoningReplay: ReasoningReplay;
  limits: { contextWindowTokens: number; maxOutputTokensPerStep: number };
  telemetry?: TelemetrySink;
  baseTools: ToolDef<AcpToolContext>[];
  webTools: ToolDef<AcpToolContext>[];
  evaluateToolPermission: (
    toolName: string,
    input: unknown,
    ctx: AcpToolContext,
    options?: { headless?: boolean },
  ) => Promise<BeforeToolCallResult>;
}

export interface CreateAcpServerOptions {
  /** Optional pre-attached JSON-RPC connection. Can also attach later via `server.attach(conn)`. */
  connection?: AcpConnection;
  /** Optional default working directory fallback for `session/load` when `params.cwd` is omitted. */
  defaultCwd?: string;
  /** Optional override for Ari home directory (`~/.ari`). */
  ariHome?: string;
  /** Optional fixed `ModelPort` (primarily for tests or custom model wrappers). */
  model?: ModelPort;
  /** Optional model override string (`"provider/model"` or `"model"`) or `{ providerId, modelId }`. */
  modelOverride?: string | { providerId?: string; modelId?: string };
  modelLabel?: string;
  providerId?: string;
  modelId?: string;
  wireApi?: WireApi;
  reasoningReplay?: ReasoningReplay;
  /** Initial permission mode for new sessions (`'default' | 'auto' | 'read-only'`). */
  defaultMode?: AcpPermissionMode;
  /** Convenience flag forcing initial mode to `'read-only'`. */
  readOnly?: boolean;
  /** Convenience flag setting initial mode to `'auto'` (unless `readOnly` is true). */
  autoApprove?: boolean;
  /** Include SSRF-safe web tools (`web_fetch`, `web_search`). Default `true`. */
  includeWebTools?: boolean;
  /** Include read-only explore subagent (`delegate_explore`). Default `true`. */
  includeSubagent?: boolean;
  /** Connect `.ari/mcp.json` and per-session `mcpServers`. Default `true`. */
  enableMcp?: boolean;
  preferredSearchProvider?: SearchProviderId;
  maxConcurrentModelCalls?: number;
  store?: SessionStore;
  checkpointStore?: FileCheckpointStore;
  configStore?: ConfigStore;
  credentialStore?: CredentialStore;
  authContext?: AuthContext;
  extraProviders?: readonly ProviderDefinition[];
  telemetry?: TelemetrySink;
  prefixDrift?: PrefixDriftTracker;
  prefixWarmth?: PrefixWarmthTracker;
  limiter?: ModelLimiter;
  /** Extension factory for custom or hierarchical `SkillProvider` per session/turn. */
  skillsProviderFactory?: (
    ctx: AcpSessionFactoryContext,
  ) =>
    | Promise<SkillProvider<AcpToolContext> | undefined>
    | SkillProvider<AcpToolContext>
    | undefined;
  /** Extension factory for custom tools (e.g. `.ari/agents/*.md` `delegate_agent` tool) per session/turn. */
  extraToolsFactory?: (
    ctx: AcpSessionFactoryContext,
  ) => Promise<ToolDef<AcpToolContext>[]> | ToolDef<AcpToolContext>[];
  /** Extension factory for custom kernel hooks (e.g. external `.ari/settings.json` `PreToolUse`/`PostToolUse` hooks). */
  hooksFactory?: (
    ctx: AcpSessionFactoryContext,
  ) => Promise<Hooks<AcpToolContext> | undefined> | Hooks<AcpToolContext> | undefined;
  /** Diagnostic error sink (never writes to stdout). */
  onError?: (error: unknown) => void;
}

export interface AcpServer {
  /** Attaches this ACP server to a JSON-RPC connection. */
  attach(connection: AcpConnection): AcpConnection;
  /** Dispatches a single ACP JSON-RPC request directly. */
  handleRequest(method: string, params: unknown): Promise<unknown>;
  /** Dispatches a single ACP JSON-RPC notification directly. */
  handleNotification(method: string, params: unknown): Promise<void>;
  /** Aborts all active turns and closes all per-session MCP connections. */
  close(): Promise<void>;
  readonly store: SessionStore;
  readonly checkpointStore: FileCheckpointStore;
  readonly prefixDrift: PrefixDriftTracker;
  readonly prefixWarmth: PrefixWarmthTracker;
  readonly limiter: ModelLimiter;
}

export interface RunAcpStdioServerOptions extends CreateAcpServerOptions {
  /** Input stream (defaults to `process.stdin`). */
  input?: Readable;
  /** Output stream (defaults to `process.stdout` — kept 100% pure JSON-RPC). */
  output?: Writable;
  /** Diagnostic error stream (defaults to `process.stderr`). */
  stderr?: Writable;
  /** Optional abort signal to shut down the stdio server cleanly. */
  signal?: AbortSignal;
  /** Redirect `console.log`/`info`/`debug`/`warn` to `stderr` while bound to `process.stdout`. Default `true`. */
  redirectConsoleToStderr?: boolean;
}

const MAX_DIFF_SNAPSHOT_BYTES = 2 * 1024 * 1024;
const MAX_RESOURCE_LINK_INLINE_BYTES = 128 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBinaryBuffer(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function pickPositiveInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback;
}

function isValidPermissionMode(value: unknown): value is AcpPermissionMode {
  return value === 'default' || value === 'auto' || value === 'read-only';
}

function buildModesState(currentModeId: AcpPermissionMode): AcpSessionModeState {
  return {
    currentModeId,
    availableModes: AVAILABLE_ACP_MODES.map((m) => ({ ...m })),
  };
}

/**
 * Maps Ari tool names to official ACP v1 `ToolKind` categories.
 */
export function mapToolNameToAcpKind(toolName: string): AcpToolKind {
  switch (toolName) {
    case 'read_file':
    case 'glob_files':
    case 'grep_search':
    case 'list_dir':
      return 'read';
    case 'edit_file':
    case 'write_file':
      return 'edit';
    case 'bash':
      return 'execute';
    case 'web_fetch':
      return 'fetch';
    case 'web_search':
      return 'search';
    default:
      return 'other';
  }
}

function toRawObject(input: unknown): Record<string, unknown> {
  if (isRecord(input)) return input;
  if (input === undefined) return {};
  return { value: input };
}

function formatToolCallTitle(toolName: string, input: unknown): string {
  const rec = isRecord(input) ? input : null;
  switch (toolName) {
    case 'read_file':
      return typeof rec?.path === 'string' ? `Read ${rec.path}` : 'Read file';
    case 'list_dir':
      return typeof rec?.path === 'string' ? `List ${rec.path}` : 'List directory';
    case 'glob_files':
      return typeof rec?.pattern === 'string' ? `Find files matching ${rec.pattern}` : 'Find files';
    case 'grep_search':
      return typeof rec?.query === 'string' ? `Search "${rec.query.slice(0, 60)}"` : 'Search files';
    case 'write_file':
      return typeof rec?.path === 'string' ? `Write ${rec.path}` : 'Write file';
    case 'edit_file':
      return typeof rec?.path === 'string' ? `Edit ${rec.path}` : 'Edit file';
    case 'bash':
      return typeof rec?.command === 'string'
        ? `Run \`${rec.command.slice(0, 80)}\``
        : 'Run command';
    case 'web_fetch':
      return typeof rec?.url === 'string' ? `Fetch ${rec.url}` : 'Fetch URL';
    case 'web_search':
      return typeof rec?.query === 'string'
        ? `Web search "${rec.query.slice(0, 60)}"`
        : 'Web search';
    default:
      return toolName;
  }
}

function extractToolLocations(
  cwd: string,
  toolName: string,
  input: unknown,
): AcpToolCallLocation[] {
  if (!isRecord(input)) return [];
  const rawPath =
    typeof input.path === 'string'
      ? input.path
      : typeof input.dir === 'string' && (toolName === 'glob_files' || toolName === 'grep_search')
        ? input.dir
        : undefined;
  if (!rawPath?.trim()) return [];
  const absPath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(cwd, rawPath);
  const rel = relative(resolve(cwd), absPath);
  if (rel.startsWith('..') || isAbsolute(rel)) return [];
  const line =
    typeof input.startLine === 'number' && Number.isInteger(input.startLine) && input.startLine > 0
      ? input.startLine
      : undefined;
  return [{ path: absPath, ...(line !== undefined ? { line } : {}) }];
}

function pairsOrRecordToMap(raw: unknown): Record<string, string> | undefined {
  if (Array.isArray(raw)) {
    const out: Record<string, string> = {};
    for (const entry of raw) {
      if (isRecord(entry) && typeof entry.name === 'string' && typeof entry.value === 'string') {
        out[entry.name] = entry.value;
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  if (isRecord(raw)) {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (v !== undefined && v !== null) {
        out[k] = String(v);
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  return undefined;
}

function parseAcpMcpServers(raw: unknown): Record<string, McpServerConfig> {
  if (!raw) return {};
  const out: Record<string, McpServerConfig> = {};

  const addEntry = (name: string, obj: Record<string, unknown>) => {
    const trimmedName = name.trim();
    if (!trimmedName) return;
    const type =
      typeof obj.type === 'string'
        ? obj.type
        : typeof obj.transport === 'string'
          ? obj.transport
          : undefined;

    if (
      (type === 'http' ||
        type === 'sse' ||
        type === 'streamable-http' ||
        (!obj.command && typeof obj.url === 'string')) &&
      typeof obj.url === 'string' &&
      obj.url.trim()
    ) {
      const headers = pairsOrRecordToMap(obj.headers);
      out[trimmedName] = {
        url: obj.url.trim(),
        transport: type === 'sse' ? 'sse' : 'streamable-http',
        ...(headers ? { headers } : {}),
        ...(typeof obj.timeoutMs === 'number' ? { timeoutMs: obj.timeoutMs } : {}),
      };
      return;
    }

    if (typeof obj.command === 'string' && obj.command.trim()) {
      const env = pairsOrRecordToMap(obj.env);
      out[trimmedName] = {
        command: obj.command.trim(),
        ...(Array.isArray(obj.args) ? { args: obj.args.map(String) } : {}),
        ...(env ? { env } : {}),
        ...(typeof obj.cwd === 'string' && obj.cwd.trim() ? { cwd: obj.cwd.trim() } : {}),
        ...(typeof obj.timeoutMs === 'number' ? { timeoutMs: obj.timeoutMs } : {}),
      };
    }
  };

  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (isRecord(item) && typeof item.name === 'string') {
        addEntry(item.name, item);
      }
    }
    return out;
  }

  if (isRecord(raw)) {
    for (const [name, item] of Object.entries(raw)) {
      if (isRecord(item)) {
        addEntry(name, item);
      }
    }
  }

  return out;
}

async function readUtf8SnapshotIfSmall(absPath: string): Promise<string | null> {
  try {
    const info = await stat(absPath);
    if (!info.isFile() || info.size > MAX_DIFF_SNAPSHOT_BYTES) return null;
    const buf = await readFile(absPath);
    if (isBinaryBuffer(buf)) return null;
    return buf.toString('utf8');
  } catch {
    return null;
  }
}

async function resolveSafeWorkspacePaths(
  cwd: string,
  relPath: string,
): Promise<{ realPath: string; displayPath: string } | null> {
  try {
    const [realPath, realCwd] = await Promise.all([
      resolveRealInsideWorkspace(cwd, relPath),
      realpath(resolve(cwd)),
    ]);
    const relFromRoot = relative(realCwd, realPath);
    return {
      realPath,
      displayPath: resolve(cwd, relFromRoot),
    };
  } catch {
    return null;
  }
}

async function computeProposedEditPreview(
  cwd: string,
  toolName: string,
  input: unknown,
): Promise<{ path: string; oldText: string; newText: string } | null> {
  if ((toolName !== 'write_file' && toolName !== 'edit_file') || !isRecord(input)) return null;
  const relPath = typeof input.path === 'string' ? input.path : '';
  if (!relPath) return null;

  const resolvedPaths = await resolveSafeWorkspacePaths(cwd, relPath);
  if (!resolvedPaths) return null;

  const existing = await readUtf8SnapshotIfSmall(resolvedPaths.realPath);

  if (toolName === 'write_file') {
    if (typeof input.content !== 'string') return null;
    return {
      path: resolvedPaths.displayPath,
      oldText: existing ?? '',
      newText: input.content,
    };
  }

  if (existing === null) return null;
  const oldSearch = typeof input.oldText === 'string' ? input.oldText : '';
  const newReplace = typeof input.newText === 'string' ? input.newText : '';
  const replaceAll = Boolean(input.replaceAll);
  if (!oldSearch) return null;

  const usesCrlf = existing.includes('\r\n') && !oldSearch.includes('\r');
  const working = usesCrlf ? existing.replace(/\r\n/g, '\n') : existing;
  const normOld = usesCrlf ? oldSearch.replace(/\r\n/g, '\n') : oldSearch;
  const normNew = usesCrlf ? newReplace.replace(/\r\n/g, '\n') : newReplace;

  const count = working.split(normOld).length - 1;
  if (count === 0 || (count > 1 && !replaceAll)) return null;

  const updatedWorking = replaceAll
    ? working.split(normOld).join(normNew)
    : working.replace(normOld, () => normNew);

  return {
    path: resolvedPaths.displayPath,
    oldText: working,
    newText: updatedWorking,
  };
}

function reconstructDiffFromDetails(
  cwd: string,
  details: FileDiffDetails,
): { path: string; oldText: string; newText: string } {
  const oldLines: string[] = [];
  const newLines: string[] = [];
  for (const hunk of details.hunks) {
    for (const line of hunk.lines) {
      if (line.kind === 'context') {
        oldLines.push(line.text);
        newLines.push(line.text);
      } else if (line.kind === 'del') {
        oldLines.push(line.text);
      } else if (line.kind === 'add') {
        newLines.push(line.text);
      }
    }
  }
  return {
    path: resolve(cwd, details.path),
    oldText: oldLines.join('\n'),
    newText: newLines.join('\n'),
  };
}

function parseModelOverrideSpec(
  override: string | { providerId?: string; modelId?: string } | undefined,
  config: AriConfig,
  extraProviders: readonly ProviderDefinition[],
): { providerId?: string; modelId?: string } | undefined {
  if (!override) return undefined;
  if (typeof override === 'object') {
    return {
      ...(override.providerId ? { providerId: override.providerId } : {}),
      ...(override.modelId ? { modelId: override.modelId } : {}),
    };
  }
  const trimmed = override.trim();
  if (!trimmed) return undefined;
  const slash = trimmed.indexOf('/');
  if (slash > 0) {
    const head = trimmed.slice(0, slash);
    const tail = trimmed.slice(slash + 1);
    if (getEffectiveProvider(head, config, extraProviders)) {
      return { providerId: head, modelId: tail };
    }
  }
  return { modelId: trimmed };
}

function inferProviderAndModel(input: { providerId?: string; modelId?: string; label?: string }): {
  providerId?: string;
  modelId?: string;
} {
  if (input.providerId || input.modelId) {
    return {
      ...(input.providerId ? { providerId: input.providerId } : {}),
      ...(input.modelId ? { modelId: input.modelId } : {}),
    };
  }
  const label = input.label?.trim();
  if (!label) return {};
  const slash = label.indexOf('/');
  if (slash > 0) {
    return {
      providerId: label.slice(0, slash),
      modelId: label.slice(slash + 1),
    };
  }
  return { modelId: label };
}

async function validateAbsoluteDirectory(rawCwd: unknown, fieldName = 'cwd'): Promise<string> {
  if (typeof rawCwd !== 'string' || rawCwd.trim() === '') {
    throw new JsonRpcError(JSONRPC_INVALID_PARAMS, `"${fieldName}" must be a non-empty string.`);
  }
  if (!isAbsolute(rawCwd)) {
    throw new JsonRpcError(
      JSONRPC_INVALID_PARAMS,
      `"${fieldName}" must be an absolute directory path (got "${rawCwd}").`,
    );
  }
  const normalized = resolve(rawCwd);
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(normalized);
  } catch {
    throw new JsonRpcError(
      JSONRPC_INVALID_PARAMS,
      `Workspace directory does not exist: "${normalized}".`,
    );
  }
  if (!info.isDirectory()) {
    throw new JsonRpcError(
      JSONRPC_INVALID_PARAMS,
      `Workspace path is not a directory: "${normalized}".`,
    );
  }
  return normalized;
}

interface AcpSessionEntry {
  sessionId: string;
  cwd: string;
  mode: AcpPermissionMode;
  mcp: McpManager;
  projectRules: ProjectRulesBundle;
  settings: LoadedAriSettings;
  sessionRules: { action: PermissionAction; raw: string }[];
  defaultSkills?: SkillProvider<AcpToolContext>;
  activeTurn: {
    runId: string;
    abortController: AbortController;
  } | null;
}

/**
 * Creates an Agent Client Protocol (ACP v1) server backed by `@wecle/ari-kernel`,
 * `@wecle/ari-runtime`, `@wecle/ari-providers`, `@wecle/ari-skills`, `@wecle/ari-tools-local`,
 * `@wecle/ari-tools-web`, and `@wecle/ari-mcp`.
 */
export function createAcpServer(options: CreateAcpServerOptions = {}): AcpServer {
  const ariHome = options.ariHome ?? resolveAriHome();
  const store = options.store ?? createJsonlSessionStore({ dir: join(ariHome, 'sessions') });
  const checkpointStore =
    options.checkpointStore ?? createFileCheckpointStore({ dir: join(ariHome, 'checkpoints') });
  const configStore = options.configStore ?? new FileConfigStore(defaultConfigFilePath(ariHome));
  const credentialStore =
    options.credentialStore ?? new FileCredentialStore(defaultAuthFilePath(ariHome));
  const extraProviders = options.extraProviders ?? [];

  const prefixDrift = options.prefixDrift ?? new PrefixDriftTracker();
  const prefixWarmth = options.prefixWarmth ?? new PrefixWarmthTracker();
  const limiter = options.limiter ?? createModelLimiter(options.maxConcurrentModelCalls ?? 8);

  const initialDefaultMode: AcpPermissionMode = options.readOnly
    ? 'read-only'
    : options.autoApprove
      ? 'auto'
      : (options.defaultMode ?? 'default');

  const sessions = new Map<string, AcpSessionEntry>();
  let currentConnection: AcpConnection | null = null;

  const getAuthContextForCwd = (cwd: string): AuthContext =>
    options.authContext ?? createNodeAuthContext({ cwd, ariHome });

  const emitSessionUpdate = (sessionId: string, update: AcpSessionUpdate) => {
    currentConnection?.sendNotification('session/update', {
      sessionId,
      update,
    });
  };

  const requestClientPermission = async (
    params: AcpRequestPermissionParams,
    signal: AbortSignal,
  ): Promise<AcpRequestPermissionResult> => {
    if (!currentConnection) {
      return { outcome: { outcome: 'cancelled' } };
    }
    return currentConnection.sendRequest<AcpRequestPermissionResult>(
      'session/request_permission',
      params,
      { signal },
    );
  };

  const loadDefaultSkillsForCwd = async (
    cwd: string,
  ): Promise<SkillProvider<AcpToolContext> | undefined> => {
    if (options.skillsProviderFactory) return undefined;
    const extraDirs = process.env.ARI_SKILLS_DIR
      ? [resolve(cwd, process.env.ARI_SKILLS_DIR)]
      : undefined;
    const registry = await discoverSkillRegistry({
      cwd,
      ariHome,
      ...(extraDirs ? { extraDirs } : {}),
    });
    return registry.all().length > 0
      ? (createSkillProvider(registry) as SkillProvider<AcpToolContext>)
      : undefined;
  };

  const createSessionEntry = async (
    sessionId: string,
    cwd: string,
    rawMcpServers: unknown,
  ): Promise<AcpSessionEntry> => {
    const mcp = new McpManager({
      clientName: 'ari-acp',
      clientVersion: ARI_ACP_VERSION,
    });
    const sessionRules: { action: PermissionAction; raw: string }[] = [];

    const [projectRules, settings, defaultSkills, diskMcpConfig] = await Promise.all([
      loadProjectRules({ cwd, ariHome }),
      loadAriSettings({ cwd, ariHome, sessionRules }),
      loadDefaultSkillsForCwd(cwd),
      options.enableMcp === false
        ? Promise.resolve({ mcpServers: {} as Record<string, McpServerConfig> })
        : loadMcpConfig({ cwd, ariHome }).catch(() => ({
            mcpServers: {} as Record<string, McpServerConfig>,
          })),
    ]);

    if (options.enableMcp !== false) {
      const paramMcpServers = parseAcpMcpServers(rawMcpServers);
      const mergedServers: Record<string, McpServerConfig> = {
        ...diskMcpConfig.mcpServers,
        ...paramMcpServers,
      };
      if (Object.keys(mergedServers).length > 0) {
        await mcp.connectAll(mergedServers);
      }
    }

    const entry: AcpSessionEntry = {
      sessionId,
      cwd,
      mode: initialDefaultMode,
      mcp,
      projectRules,
      settings,
      sessionRules,
      ...(defaultSkills ? { defaultSkills } : {}),
      activeTurn: null,
    };
    sessions.set(sessionId, entry);
    return entry;
  };

  const resolveTurnModel = async (cwd: string, config: AriConfig) => {
    const authCtx = getAuthContextForCwd(cwd);
    const parsedOverride = parseModelOverrideSpec(options.modelOverride, config, extraProviders);

    if (options.model) {
      const label = options.modelLabel ?? 'custom';
      const inferred = inferProviderAndModel({
        providerId: parsedOverride?.providerId ?? options.providerId,
        modelId: parsedOverride?.modelId ?? options.modelId,
        label,
      });
      return {
        port: limiter.wrap(options.model),
        rawPort: options.model,
        label,
        ...(inferred.providerId ? { providerId: inferred.providerId } : {}),
        ...(inferred.modelId ? { modelId: inferred.modelId } : {}),
        limits: {
          contextWindowTokens: DEFAULT_CONTEXT_WINDOW_TOKENS,
          maxOutputTokensPerStep: DEFAULT_MAX_OUTPUT_TOKENS_PER_STEP,
        },
        wireApi: options.wireApi ?? ('chat-completions' as WireApi),
      };
    }

    const active = await resolveActiveModel(configStore, credentialStore, authCtx, {
      ...(parsedOverride?.providerId || options.providerId
        ? { providerId: parsedOverride?.providerId ?? options.providerId }
        : {}),
      ...(parsedOverride?.modelId || options.modelId
        ? { modelId: parsedOverride?.modelId ?? options.modelId }
        : {}),
      ...(extraProviders.length > 0 ? { extraProviders } : {}),
    });
    if (!active) return null;

    const rawPort = buildModelPort(active, credentialStore, authCtx);
    return {
      port: limiter.wrap(rawPort),
      rawPort,
      label: `${active.provider.id}/${active.modelId}`,
      providerId: active.provider.id,
      modelId: active.modelId,
      limits: {
        contextWindowTokens: active.limits.contextWindowTokens,
        maxOutputTokensPerStep: active.limits.maxOutputTokensPerStep,
      },
      wireApi:
        active.auth.auth.wireApi ?? active.provider.wireApi ?? ('chat-completions' as WireApi),
    };
  };

  const handleInitialize = async (rawParams: unknown): Promise<AcpInitializeResult> => {
    const params = isRecord(rawParams) ? rawParams : {};
    let negotiatedVersion = ACP_PROTOCOL_VERSION;
    if (
      typeof params.protocolVersion === 'number' &&
      Number.isInteger(params.protocolVersion) &&
      params.protocolVersion >= 1
    ) {
      negotiatedVersion = Math.min(params.protocolVersion, ACP_PROTOCOL_VERSION);
    } else if (params.protocolVersion === '1') {
      negotiatedVersion = 1;
    }

    return {
      protocolVersion: negotiatedVersion,
      agentInfo: {
        name: 'ari',
        title: 'Ari',
        version: ARI_ACP_VERSION,
      },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: {
          image: true,
          embeddedContext: true,
        },
        mcpCapabilities: {
          http: true,
          sse: true,
        },
      },
      authMethods: [],
    };
  };

  const handleAuthenticate = async (): Promise<AcpAuthenticateResult> => {
    return {};
  };

  const handleSessionNew = async (rawParams: unknown): Promise<AcpNewSessionResult> => {
    if (!isRecord(rawParams)) {
      throw new JsonRpcError(JSONRPC_INVALID_PARAMS, 'session/new requires an object params.');
    }
    const cwd = await validateAbsoluteDirectory(rawParams.cwd, 'cwd');
    const sessionId = `sess_${randomUUID().replace(/-/g, '')}`;
    const entry = await createSessionEntry(sessionId, cwd, rawParams.mcpServers);
    return {
      sessionId,
      modes: buildModesState(entry.mode),
    };
  };

  const replayStoredMessages = (entry: AcpSessionEntry, messages: readonly UIMessage[]) => {
    for (const msg of messages) {
      if (msg.role === 'user') {
        if (!isUserTurnMessage(msg)) continue;
        for (const part of msg.parts) {
          if (part.type === 'text' && part.text.length > 0) {
            emitSessionUpdate(entry.sessionId, {
              sessionUpdate: 'user_message_chunk',
              messageId: msg.id,
              content: { type: 'text', text: part.text },
            });
          } else if (
            part.type === 'file' &&
            'url' in part &&
            typeof part.url === 'string' &&
            part.mediaType.startsWith('image/')
          ) {
            const match = /^data:([^;]+);base64,(.+)$/s.exec(part.url);
            if (match?.[1] && match[2]) {
              emitSessionUpdate(entry.sessionId, {
                sessionUpdate: 'user_message_chunk',
                messageId: msg.id,
                content: {
                  type: 'image',
                  mimeType: match[1],
                  data: match[2],
                },
              });
            }
          }
        }
        continue;
      }

      if (msg.role === 'assistant') {
        for (const part of msg.parts) {
          if (part.type === 'reasoning' && 'text' in part && typeof part.text === 'string') {
            if (part.text.length > 0) {
              emitSessionUpdate(entry.sessionId, {
                sessionUpdate: 'agent_thought_chunk',
                messageId: msg.id,
                content: { type: 'text', text: part.text },
              });
            }
          } else if (part.type === 'text' && 'text' in part && typeof part.text === 'string') {
            if (part.text.length > 0) {
              emitSessionUpdate(entry.sessionId, {
                sessionUpdate: 'agent_message_chunk',
                messageId: msg.id,
                content: { type: 'text', text: part.text },
              });
            }
          } else if (
            part.type === 'dynamic-tool' ||
            (typeof part.type === 'string' && part.type.startsWith('tool-'))
          ) {
            const p = part as unknown as {
              toolCallId?: string;
              toolName?: string;
              input?: unknown;
              output?: unknown;
              state?: string;
              errorText?: string;
            };
            const toolCallId = p.toolCallId ?? randomUUID();
            const toolName =
              p.toolName ?? (part.type.startsWith('tool-') ? part.type.slice(5) : part.type);
            const kind = mapToolNameToAcpKind(toolName);
            const title = formatToolCallTitle(toolName, p.input);
            const locations = extractToolLocations(entry.cwd, toolName, p.input);

            emitSessionUpdate(entry.sessionId, {
              sessionUpdate: 'tool_call',
              toolCallId,
              title,
              name: toolName,
              kind,
              status: 'in_progress',
              rawInput: toRawObject(p.input),
              ...(locations.length > 0 ? { locations } : {}),
            });

            const unwrapped = p.output !== undefined ? unwrapToolOutput(p.output) : null;
            const textOut =
              unwrapped?.content ?? (typeof p.errorText === 'string' ? p.errorText : '') ?? '';
            const contentBlocks: AcpToolCallContent[] = [];
            if (unwrapped && isFileDiffDetails(unwrapped.details)) {
              const diff = reconstructDiffFromDetails(entry.cwd, unwrapped.details);
              contentBlocks.push({
                type: 'diff',
                path: diff.path,
                oldText: diff.oldText,
                newText: diff.newText,
              });
            }
            if (textOut) {
              contentBlocks.push({
                type: 'content',
                content: { type: 'text', text: textOut },
              });
            }
            const failed = p.state === 'output-error';
            emitSessionUpdate(entry.sessionId, {
              sessionUpdate: 'tool_call_update',
              toolCallId,
              status: failed ? 'failed' : 'completed',
              rawOutput: { content: textOut, isError: failed },
              ...(contentBlocks.length > 0 ? { content: contentBlocks } : {}),
            });
          }
        }
      }
    }
  };

  const handleSessionLoad = async (rawParams: unknown): Promise<AcpLoadSessionResult> => {
    if (!isRecord(rawParams) || typeof rawParams.sessionId !== 'string' || !rawParams.sessionId) {
      throw new JsonRpcError(
        JSONRPC_INVALID_PARAMS,
        'session/load requires a non-empty "sessionId".',
      );
    }
    const sessionId = rawParams.sessionId;
    const stored = await store.get(sessionId);
    const existing = sessions.get(sessionId);

    if (!stored && !existing) {
      throw new JsonRpcError(JSONRPC_RESOURCE_NOT_FOUND, `Session "${sessionId}" not found.`);
    }

    let entry = existing;
    if (!entry) {
      const targetCwd =
        rawParams.cwd !== undefined
          ? await validateAbsoluteDirectory(rawParams.cwd, 'cwd')
          : await validateAbsoluteDirectory(options.defaultCwd ?? process.cwd(), 'cwd');
      entry = await createSessionEntry(sessionId, targetCwd, rawParams.mcpServers);
    } else if (rawParams.cwd !== undefined) {
      const validatedCwd = await validateAbsoluteDirectory(rawParams.cwd, 'cwd');
      entry.cwd = validatedCwd;
      if (rawParams.mcpServers !== undefined && options.enableMcp !== false) {
        const paramMcp = parseAcpMcpServers(rawParams.mcpServers);
        if (Object.keys(paramMcp).length > 0) {
          await entry.mcp.connectAll(paramMcp);
        }
      }
    }

    if (stored && stored.messages.length > 0) {
      replayStoredMessages(entry, stored.messages);
    }

    return {
      modes: buildModesState(entry.mode),
    };
  };

  const handleSessionSetMode = async (rawParams: unknown): Promise<AcpSetModeResult> => {
    if (!isRecord(rawParams) || typeof rawParams.sessionId !== 'string' || !rawParams.sessionId) {
      throw new JsonRpcError(
        JSONRPC_INVALID_PARAMS,
        'session/set_mode requires a non-empty "sessionId".',
      );
    }
    if (!isValidPermissionMode(rawParams.modeId)) {
      throw new JsonRpcError(
        JSONRPC_INVALID_PARAMS,
        `Invalid modeId "${String(rawParams.modeId)}". Expected one of: default, auto, read-only.`,
      );
    }

    const entry = sessions.get(rawParams.sessionId);
    if (!entry) {
      throw new JsonRpcError(
        JSONRPC_RESOURCE_NOT_FOUND,
        `Session "${rawParams.sessionId}" not found.`,
      );
    }

    entry.mode = rawParams.modeId;
    emitSessionUpdate(entry.sessionId, {
      sessionUpdate: 'current_mode_update',
      currentModeId: entry.mode,
    });
    return {};
  };

  const cancelActiveSessionTurn = (rawParams: unknown) => {
    if (!isRecord(rawParams) || typeof rawParams.sessionId !== 'string') return;
    const entry = sessions.get(rawParams.sessionId);
    if (entry?.activeTurn) {
      entry.activeTurn.abortController.abort(new Error('Cancelled via session/cancel'));
    }
  };

  const parsePromptBlocks = async (
    cwd: string,
    blocks: readonly unknown[],
  ): Promise<UIMessage['parts']> => {
    const textChunks: string[] = [];
    const contextChunks: string[] = [];
    const fileParts: UIMessage['parts'] = [];

    for (const rawBlock of blocks) {
      if (!isRecord(rawBlock) || typeof rawBlock.type !== 'string') continue;
      const block = rawBlock as unknown as AcpContentBlock;

      if (block.type === 'text' && typeof block.text === 'string') {
        if (block.text.length > 0) {
          textChunks.push(block.text);
        }
        continue;
      }

      if (
        block.type === 'image' &&
        typeof block.data === 'string' &&
        typeof block.mimeType === 'string' &&
        block.data.length > 0
      ) {
        const url = block.data.startsWith('data:')
          ? block.data
          : `data:${block.mimeType};base64,${block.data}`;
        fileParts.push({
          type: 'file',
          mediaType: block.mimeType,
          url,
        } as UIMessage['parts'][number]);
        continue;
      }

      if (block.type === 'resource' && isRecord(block.resource)) {
        const uri = typeof block.resource.uri === 'string' ? block.resource.uri : 'resource';
        const mimeType =
          typeof block.resource.mimeType === 'string' ? block.resource.mimeType : undefined;
        if (typeof block.resource.text === 'string') {
          const mimeAttr = mimeType ? ` mimeType="${mimeType}"` : '';
          contextChunks.push(
            `<resource uri="${uri}"${mimeAttr}>\n${block.resource.text}\n</resource>`,
          );
        } else if (typeof block.resource.blob === 'string') {
          if (mimeType?.startsWith('image/')) {
            fileParts.push({
              type: 'file',
              mediaType: mimeType,
              url: `data:${mimeType};base64,${block.resource.blob}`,
            } as UIMessage['parts'][number]);
          } else {
            contextChunks.push(
              `<resource uri="${uri}"${mimeType ? ` mimeType="${mimeType}"` : ''} encoding="base64" bytes="${block.resource.blob.length}" />`,
            );
          }
        }
        continue;
      }

      if (block.type === 'resource_link' && typeof block.uri === 'string' && block.uri.length > 0) {
        let inlined = false;
        if (block.uri.startsWith('file://')) {
          try {
            const candidatePath = fileURLToPath(block.uri);
            const safeAbs = await resolveRealInsideWorkspace(cwd, candidatePath);
            const info = await stat(safeAbs);
            if (info.isFile() && info.size <= MAX_RESOURCE_LINK_INLINE_BYTES) {
              const buf = await readFile(safeAbs);
              if (!isBinaryBuffer(buf)) {
                const relPath = relative(cwd, safeAbs);
                contextChunks.push(
                  `<resource_link uri="${block.uri}" path="${relPath}">\n${buf.toString('utf8')}\n</resource_link>`,
                );
                inlined = true;
              }
            }
          } catch {
            // Outside workspace or unreadable; emit non-inlined metadata tag only.
          }
        }
        if (!inlined) {
          const attrs = [
            `uri="${block.uri}"`,
            ...(typeof block.name === 'string' ? [`name="${block.name}"`] : []),
            ...(typeof block.mimeType === 'string' ? [`mimeType="${block.mimeType}"`] : []),
            ...(typeof block.description === 'string'
              ? [`description="${block.description}"`]
              : []),
          ].join(' ');
          contextChunks.push(`<resource_link ${attrs} />`);
        }
      }
    }

    const parts: UIMessage['parts'] = [];
    if (contextChunks.length > 0) {
      parts.push({
        type: 'data-context',
        data: { text: contextChunks.join('\n\n') },
      } as unknown as UIMessage['parts'][number]);
    }
    parts.push(...fileParts);
    const joinedText = textChunks.join('\n');
    if (joinedText.trim().length > 0) {
      parts.push({ type: 'text', text: joinedText });
    } else if (parts.length > 0 && fileParts.length > 0 && contextChunks.length === 0) {
      // Pure image prompt: `file` part is already model-visible.
    }

    if (parts.length === 0) {
      throw new JsonRpcError(
        JSONRPC_INVALID_PARAMS,
        'session/prompt requires at least one non-empty prompt content block.',
      );
    }
    return parts;
  };

  const handleSessionPrompt = async (rawParams: unknown): Promise<AcpPromptResult> => {
    if (!isRecord(rawParams) || typeof rawParams.sessionId !== 'string' || !rawParams.sessionId) {
      throw new JsonRpcError(
        JSONRPC_INVALID_PARAMS,
        'session/prompt requires a non-empty "sessionId".',
      );
    }
    if (!Array.isArray(rawParams.prompt)) {
      throw new JsonRpcError(
        JSONRPC_INVALID_PARAMS,
        'session/prompt requires a "prompt" array of content blocks.',
      );
    }

    const entry = sessions.get(rawParams.sessionId);
    if (!entry) {
      throw new JsonRpcError(
        JSONRPC_RESOURCE_NOT_FOUND,
        `Session "${rawParams.sessionId}" not found. Call session/new or session/load first.`,
      );
    }
    if (entry.activeTurn) {
      throw new JsonRpcError(
        JSONRPC_INVALID_REQUEST,
        `Session "${entry.sessionId}" already has an active prompt turn.`,
      );
    }

    const userParts = await parsePromptBlocks(entry.cwd, rawParams.prompt);
    const config = await configStore.read();
    const resolved = await resolveTurnModel(entry.cwd, config);
    if (!resolved) {
      throw new JsonRpcError(
        JSONRPC_INTERNAL_ERROR,
        'No Ari provider credentials configured. Run `ari login` or configure ~/.ari/auth.json / API key env vars.',
      );
    }

    // Refresh settings with current session rules before starting the turn.
    entry.settings = await loadAriSettings({
      cwd: entry.cwd,
      ariHome,
      sessionRules: entry.sessionRules,
    });

    const authCtx = getAuthContextForCwd(entry.cwd);
    const [rawSummaryModel, resolvedTelemetry] = await Promise.all([
      supportsDefaultSummaryCompaction(resolved.limits)
        ? resolveSummaryModelPort({
            summaryModel: config.compaction?.summaryModel,
            config,
            configStore,
            credentialStore,
            authContext: authCtx,
            extraProviders,
          })
        : Promise.resolve(undefined),
      options.telemetry
        ? Promise.resolve(options.telemetry)
        : resolveHostTelemetrySink({
            telemetry: config.telemetry,
            authContext: authCtx,
            defaultServiceName: 'ari-acp',
          }),
    ]);
    const summaryModel = rawSummaryModel ? limiter.wrap(rawSummaryModel) : undefined;

    const abortController = new AbortController();
    const runId = randomUUID();
    entry.activeTurn = { runId, abortController };

    const preEditSnapshots = new Map<
      string,
      { realPath: string; displayPath: string; oldText: string | null }
    >();

    const approvalQueue = createAcpApprovalQueue<AcpToolContext>({
      sessionId: entry.sessionId,
      signal: abortController.signal,
      evaluatePolicy: (toolName, input, callCtx) =>
        evaluatePermissionPolicy(entry.settings.entries, {
          toolName,
          input,
          cwd: callCtx.cwd,
          readOnly: entry.mode === 'read-only',
          autoApprove: entry.mode === 'auto',
        }),
      buildToolMeta: async (toolName, input, callCtx) => {
        const title = formatToolCallTitle(toolName, input);
        const kind = mapToolNameToAcpKind(toolName);
        const rawInput = toRawObject(input);
        const locations = extractToolLocations(callCtx.cwd, toolName, input);
        const content: AcpToolCallContent[] = [];
        const preview = await computeProposedEditPreview(callCtx.cwd, toolName, input);
        if (preview) {
          content.push({
            type: 'diff',
            path: preview.path,
            oldText: preview.oldText,
            newText: preview.newText,
          });
        }
        return { title, kind, rawInput, locations, content };
      },
      requestPermission: requestClientPermission,
      addSessionRule: async (action, rule) => {
        entry.sessionRules.push({ action, raw: rule });
        entry.settings = await loadAriSettings({
          cwd: entry.cwd,
          ariHome,
          sessionRules: entry.sessionRules,
        });
      },
    });

    const evaluateToolPermission = (
      toolName: string,
      input: unknown,
      ctx: AcpToolContext,
      evalOpts?: { headless?: boolean },
    ): Promise<BeforeToolCallResult> =>
      approvalQueue.evaluateToolPermission(
        {
          toolCallId: `perm_${randomUUID()}`,
          toolName,
          input,
          ctx,
        },
        evalOpts,
      );

    try {
      const baseTools = createLocalTools() as unknown as ToolDef<AcpToolContext>[];
      const webTools =
        options.includeWebTools === false
          ? []
          : (createWebTools({
              ...((options.preferredSearchProvider ?? entry.settings.webSearchProvider)
                ? {
                    preferredSearchProvider:
                      options.preferredSearchProvider ?? entry.settings.webSearchProvider,
                  }
                : {}),
            }) as unknown as ToolDef<AcpToolContext>[]);

      const reasoningReplay = resolveReasoningReplay({
        providerId: resolved.providerId,
        wireApi: resolved.wireApi,
        modelId: resolved.modelId,
        override: options.reasoningReplay,
      });

      const factoryCtx: AcpSessionFactoryContext = {
        sessionId: entry.sessionId,
        cwd: entry.cwd,
        ariHome,
        mode: entry.mode,
        readOnly: entry.mode === 'read-only',
        autoApprove: entry.mode === 'auto',
        projectRules: entry.projectRules,
        settings: entry.settings,
        model: resolved.port,
        modelLabel: resolved.label,
        ...(resolved.providerId ? { providerId: resolved.providerId } : {}),
        ...(resolved.modelId ? { modelId: resolved.modelId } : {}),
        wireApi: resolved.wireApi,
        reasoningReplay,
        limits: resolved.limits,
        ...(resolvedTelemetry ? { telemetry: resolvedTelemetry } : {}),
        baseTools,
        webTools,
        evaluateToolPermission,
      };

      const [customSkills, extraTools, customHooks, loadedCustomAgents] = await Promise.all([
        options.skillsProviderFactory
          ? Promise.resolve(options.skillsProviderFactory(factoryCtx))
          : Promise.resolve(entry.defaultSkills),
        options.extraToolsFactory
          ? Promise.resolve(options.extraToolsFactory(factoryCtx))
          : Promise.resolve([] as ToolDef<AcpToolContext>[]),
        options.hooksFactory
          ? Promise.resolve(options.hooksFactory(factoryCtx))
          : Promise.resolve(undefined),
        options.includeSubagent === false
          ? Promise.resolve(null)
          : loadCustomAgents({
              cwd: entry.cwd,
              ariHome,
              workspaceTrusted: entry.settings.workspaceTrusted,
            }),
      ]);

      const resolveSubagentModel = async (
        modelOverride?: string,
      ): Promise<ResolvedSubagentModel> => {
        const targetSpec = modelOverride ?? entry.settings.subagentModel;
        if (!options.model && targetSpec) {
          const subSpec = parseModelOverrideSpec(targetSpec, config, extraProviders);
          const subActive = await resolveActiveModel(configStore, credentialStore, authCtx, {
            ...(subSpec?.providerId ? { providerId: subSpec.providerId } : {}),
            ...(subSpec?.modelId ? { modelId: subSpec.modelId } : {}),
            ...(extraProviders.length > 0 ? { extraProviders } : {}),
          }).catch(() => null);
          if (subActive) {
            const subWire =
              subActive.auth.auth.wireApi ?? subActive.provider.wireApi ?? 'chat-completions';
            return {
              port: limiter.wrap(buildModelPort(subActive, credentialStore, authCtx)),
              label: `${subActive.provider.id}/${subActive.modelId}`,
              providerId: subActive.provider.id,
              modelId: subActive.modelId,
              wireApi: subWire,
              reasoningReplay: resolveReasoningReplay({
                providerId: subActive.provider.id,
                wireApi: subWire,
                modelId: subActive.modelId,
              }),
              limits: {
                contextWindowTokens: subActive.limits.contextWindowTokens,
                maxOutputTokensPerStep: subActive.limits.maxOutputTokensPerStep,
              },
            };
          }
        }
        return {
          port: resolved.port,
          label: resolved.label,
          ...(resolved.providerId ? { providerId: resolved.providerId } : {}),
          ...(resolved.modelId ? { modelId: resolved.modelId } : {}),
          wireApi: resolved.wireApi,
          reasoningReplay,
          limits: resolved.limits,
        };
      };

      const exploreTool =
        options.includeSubagent === false
          ? null
          : createExploreSubagentTool<AcpToolContext>({
              model: () => resolveSubagentModel(),
              modelLabel: resolved.label,
              ...(resolved.providerId ? { providerId: resolved.providerId } : {}),
              ...(resolved.modelId ? { modelId: resolved.modelId } : {}),
              wireApi: resolved.wireApi,
              reasoningReplay,
              ...(resolvedTelemetry ? { telemetry: resolvedTelemetry } : {}),
              tools: [...baseTools, ...webTools],
              projectRules: entry.projectRules,
              checkToolPermission: (toolName, input, ctx) =>
                evaluateToolPermission(toolName, input, ctx, { headless: true }),
            });

      const mcpTools =
        options.enableMcp === false
          ? []
          : entry.mcp.toKernelTools<AcpToolContext>({ exposure: 'deferred' });

      const availableCustomAgents =
        loadedCustomAgents === null
          ? []
          : entry.mode === 'read-only'
            ? loadedCustomAgents.agents.filter((a) => a.readOnly !== false)
            : loadedCustomAgents.agents;
      const delegateAgentTool =
        availableCustomAgents.length > 0 && !extraTools.some((t) => t.name === 'delegate_agent')
          ? createDelegateAgentTool<AcpToolContext>({
              agents: availableCustomAgents,
              model: (_ctx, modelOverride) => resolveSubagentModel(modelOverride),
              modelLabel: resolved.label,
              ...(resolved.providerId ? { providerId: resolved.providerId } : {}),
              ...(resolved.modelId ? { modelId: resolved.modelId } : {}),
              wireApi: resolved.wireApi,
              reasoningReplay,
              ...(resolvedTelemetry ? { telemetry: resolvedTelemetry } : {}),
              tools: [...baseTools, ...webTools, ...mcpTools],
              projectRules: entry.projectRules,
              checkToolPermission: evaluateToolPermission,
              interactivePermissions: entry.mode !== 'read-only',
            })
          : null;

      const allTools: ToolDef<AcpToolContext>[] = [
        ...baseTools,
        ...webTools,
        ...(exploreTool ? [exploreTool] : []),
        ...(delegateAgentTool ? [delegateAgentTool] : []),
        ...mcpTools,
        ...extraTools,
      ];
      const toolSummaries = summarizeToolDefs(allTools);

      const summarySupported = supportsDefaultSummaryCompaction(resolved.limits);
      const sharedPrefixEnabled = summarySupported && config.compaction?.sharedPrefix !== false;
      const compaction: CompactionConfig = summarySupported
        ? {
            summary: {
              ...(summaryModel ? { model: summaryModel } : {}),
              ...(sharedPrefixEnabled
                ? {
                    sharedPrefix: {
                      isWarm: () =>
                        prefixWarmth.isWarm(
                          entry.sessionId,
                          resolved.label,
                          config.compaction?.warmTtlMs,
                        ),
                    },
                  }
                : {}),
            },
          }
        : { summary: false };

      const defaultMaxTotalTokens = Math.max(250_000, resolved.limits.contextWindowTokens * 4);
      const budget: Budget = {
        maxSteps: pickPositiveInt(config.budget?.maxSteps, 25),
        maxToolCalls: pickPositiveInt(config.budget?.maxToolCalls, 75),
        maxTotalTokens: pickPositiveInt(config.budget?.maxTotalTokens, defaultMaxTotalTokens),
        maxWallMs: pickPositiveInt(config.budget?.maxWallMs, 300_000),
      };

      const settingsHooks = createSettingsHooksAdapter<AcpToolContext>({
        settings: () => entry.settings,
        cwd: entry.cwd,
        sessionId: entry.sessionId,
      });
      const composedCustomHooks = composeHooks<AcpToolContext>(settingsHooks, customHooks);

      const hooks: Hooks<AcpToolContext> = {
        ...(composedCustomHooks.beforeTurn ? { beforeTurn: composedCustomHooks.beforeTurn } : {}),
        ...(composedCustomHooks.prepareStep
          ? { prepareStep: composedCustomHooks.prepareStep }
          : {}),
        ...(composedCustomHooks.afterToolCall
          ? { afterToolCall: composedCustomHooks.afterToolCall }
          : {}),
        ...(composedCustomHooks.afterStep ? { afterStep: composedCustomHooks.afterStep } : {}),
        ...(composedCustomHooks.beforeStop ? { beforeStop: composedCustomHooks.beforeStop } : {}),
        ...(composedCustomHooks.onEvent ? { onEvent: composedCustomHooks.onEvent } : {}),
        async beforeToolCall(call) {
          const permDecision = await approvalQueue.evaluateToolPermission({
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            input: call.input,
            ctx: call.ctx,
          });
          if (permDecision.type === 'deny') {
            return permDecision;
          }

          let effectiveInput = permDecision.type === 'modify' ? permDecision.input : call.input;
          let finalDecision: BeforeToolCallResult = permDecision;

          if (composedCustomHooks.beforeToolCall) {
            const customRes = await composedCustomHooks.beforeToolCall({
              ...call,
              input: effectiveInput,
            });
            if (customRes?.type === 'deny') {
              return customRes;
            }
            if (customRes?.type === 'modify') {
              effectiveInput = customRes.input;
              finalDecision = customRes;
            }
          }

          if (
            (call.toolName === 'write_file' || call.toolName === 'edit_file') &&
            isRecord(effectiveInput) &&
            typeof effectiveInput.path === 'string'
          ) {
            const resolvedPaths = await resolveSafeWorkspacePaths(entry.cwd, effectiveInput.path);
            if (resolvedPaths) {
              const oldText = await readUtf8SnapshotIfSmall(resolvedPaths.realPath);
              preEditSnapshots.set(call.toolCallId, {
                realPath: resolvedPaths.realPath,
                displayPath: resolvedPaths.displayPath,
                oldText,
              });
            }
          }

          emitSessionUpdate(entry.sessionId, {
            sessionUpdate: 'tool_call_update',
            toolCallId: call.toolCallId,
            status: 'in_progress',
          });

          return finalDecision;
        },
      };

      const profile: AgentProfile<AcpToolContext> = {
        name: 'ari-acp',
        model: resolved.port,
        modelLabel: resolved.label,
        tools: allTools,
        ...(customSkills ? { skills: customSkills } : {}),
        hooks,
        prompt: {
          system: {
            static: [
              {
                id: 'identity',
                render: () =>
                  'You are Ari, a capable coding and operations agent connected over the Agent Client Protocol (ACP). Inspect files with read_file/glob_files/grep_search, make surgical edits with edit_file or write_file, run commands with bash, and load MCP tools via tool_search when needed.',
              },
            ],
            session: [
              toolCatalogPipe(allTools),
              ...(customSkills ? [skillCatalogPipe(customSkills)] : []),
              projectRulesPipe(entry.projectRules),
            ],
          },
        },
        limits: resolved.limits,
        compaction,
        toolResultMedia: resolveToolResultMedia(resolved.wireApi),
        reasoningReplay,
        budget,
        telemetry: resolvedTelemetry,
        generateId: () => randomUUID(),
      };

      const userMessage: UIMessage = {
        id: randomUUID(),
        role: 'user',
        parts: userParts,
      };

      const turnCtx: AcpToolContext = {
        sessionId: entry.sessionId,
        cwd: entry.cwd,
        checkpoint: checkpointStore.beginTurn(entry.sessionId, userMessage.id, entry.cwd),
        resolveEnv: async (name) => (await authCtx.env(name))?.value,
        checkUrlPermission: async (targetUrl) => {
          const res = evaluatePermissionPolicy(entry.settings.entries, {
            toolName: 'web_fetch',
            input: { url: targetUrl.toString() },
            cwd: entry.cwd,
            readOnly: entry.mode === 'read-only',
            autoApprove: entry.mode === 'auto',
          });
          return { allowed: res.decision === 'allow', reason: res.reason };
        },
      };

      let storedSession = await store.get(entry.sessionId);
      if (!storedSession) {
        const system = buildSystemPrompt(profile.prompt, turnCtx);
        storedSession = await store.create(entry.sessionId, system);
      }

      let userPersisted = false;
      let lastAnchor = storedSession.anchor;
      const allMessages: UIMessage[] = [...storedSession.messages];
      const openToolCallIds = new Set<string>();

      try {
        const gen = runTurn({
          profile,
          ctx: turnCtx,
          system: storedSession.systemPrompt,
          history: projectCompactedHistory(storedSession.messages),
          userMessage,
          ...(lastAnchor ? { initialAnchor: lastAnchor } : {}),
          signal: abortController.signal,
          runId,
        });

        let next = await gen.next();
        while (!next.done) {
          const event: AgentEvent = next.value;
          switch (event.type) {
            case 'reasoning_delta': {
              if (event.text.length > 0) {
                emitSessionUpdate(entry.sessionId, {
                  sessionUpdate: 'agent_thought_chunk',
                  content: { type: 'text', text: event.text },
                });
              }
              break;
            }
            case 'text_delta': {
              if (event.text.length > 0) {
                emitSessionUpdate(entry.sessionId, {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: event.text },
                });
              }
              break;
            }
            case 'tool_call': {
              openToolCallIds.add(event.toolCallId);
              const kind = mapToolNameToAcpKind(event.toolName);
              const title = formatToolCallTitle(event.toolName, event.input);
              const locations = extractToolLocations(entry.cwd, event.toolName, event.input);
              emitSessionUpdate(entry.sessionId, {
                sessionUpdate: 'tool_call',
                toolCallId: event.toolCallId,
                title,
                name: event.toolName,
                kind,
                status: 'pending',
                rawInput: toRawObject(event.input),
                ...(locations.length > 0 ? { locations } : {}),
              });
              break;
            }
            case 'tool_progress': {
              emitSessionUpdate(entry.sessionId, {
                sessionUpdate: 'tool_call_update',
                toolCallId: event.toolCallId,
                status: 'in_progress',
                content: [
                  {
                    type: 'content',
                    content: { type: 'text', text: event.message },
                  },
                ],
              });
              break;
            }
            case 'tool_result': {
              openToolCallIds.delete(event.toolCallId);
              const snapshot = preEditSnapshots.get(event.toolCallId);
              preEditSnapshots.delete(event.toolCallId);

              const contentBlocks: AcpToolCallContent[] = [];
              if (!event.isError && snapshot) {
                const newText = await readUtf8SnapshotIfSmall(snapshot.realPath);
                if (newText !== null) {
                  contentBlocks.push({
                    type: 'diff',
                    path: snapshot.displayPath,
                    oldText: snapshot.oldText ?? '',
                    newText,
                  });
                }
              } else if (!event.isError && isFileDiffDetails(event.details)) {
                const diff = reconstructDiffFromDetails(entry.cwd, event.details);
                contentBlocks.push({
                  type: 'diff',
                  path: diff.path,
                  oldText: diff.oldText,
                  newText: diff.newText,
                });
              }

              if (event.content.length > 0) {
                contentBlocks.push({
                  type: 'content',
                  content: { type: 'text', text: event.content },
                });
              }

              emitSessionUpdate(entry.sessionId, {
                sessionUpdate: 'tool_call_update',
                toolCallId: event.toolCallId,
                status: event.isError ? 'failed' : 'completed',
                rawOutput: {
                  content: event.content,
                  isError: event.isError,
                },
                ...(contentBlocks.length > 0 ? { content: contentBlocks } : {}),
              });
              break;
            }
            case 'step_end': {
              const assistant = [...event.messages].reverse().find((m) => m.role === 'assistant');
              if (assistant && event.usage.inputTokens > 0) {
                lastAnchor = {
                  tokens: event.usage.inputTokens + event.usage.outputTokens,
                  afterMessageId: assistant.id,
                };
              }
              const stepInputView = projectCompactedHistory(
                userPersisted ? allMessages : [...allMessages, userMessage],
              );
              const batch = userPersisted ? event.messages : [userMessage, ...event.messages];
              userPersisted = true;
              allMessages.push(...batch);
              const visibleTools = resolveVisibleStepTools(
                profile.tools,
                toolSummaries,
                stepInputView,
                false,
              );
              prefixDrift.observe({
                threadId: entry.sessionId,
                runId,
                system: storedSession.systemPrompt,
                tools: visibleTools,
                pinnedContexts: pinnedContextsInView(stepInputView),
              });
              prefixDrift.recordStepUsage(entry.sessionId, event.usage);
              prefixWarmth.markWarm(entry.sessionId, resolved.label);
              await store.append(entry.sessionId, batch, lastAnchor);
              break;
            }
            default:
              break;
          }
          next = await gen.next();
        }

        const turnResult = next.value;
        const end = turnResult.end;

        if (end.reason === 'aborted' || abortController.signal.aborted) {
          for (const openId of openToolCallIds) {
            emitSessionUpdate(entry.sessionId, {
              sessionUpdate: 'tool_call_update',
              toolCallId: openId,
              status: 'failed',
            });
          }
          openToolCallIds.clear();
          return { stopReason: 'cancelled' };
        }
        if (end.reason === 'max_steps' || end.reason === 'budget_exceeded') {
          return { stopReason: 'max_turn_requests' };
        }
        if (end.reason === 'error') {
          throw new JsonRpcError(JSONRPC_INTERNAL_ERROR, `${end.code}: ${end.message}`);
        }

        const stopReason: AcpStopReason = 'end_turn';
        return { stopReason };
      } finally {
        if (
          resolvedTelemetry &&
          'flush' in resolvedTelemetry &&
          typeof resolvedTelemetry.flush === 'function'
        ) {
          await (resolvedTelemetry as FlushingTelemetrySink).flush().catch(() => {});
        }
      }
    } finally {
      if (entry.activeTurn?.runId === runId) {
        entry.activeTurn = null;
      }
    }
  };

  const handleRequest = async (method: string, params: unknown): Promise<unknown> => {
    switch (method) {
      case 'initialize':
        return handleInitialize(params);
      case 'authenticate':
        return handleAuthenticate();
      case 'session/new':
        return handleSessionNew(params);
      case 'session/load':
        return handleSessionLoad(params);
      case 'session/set_mode':
        return handleSessionSetMode(params);
      case 'session/prompt':
        return handleSessionPrompt(params);
      case 'session/cancel':
        cancelActiveSessionTurn(params);
        return {};
      default:
        throw new JsonRpcError(JSONRPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  };

  const handleNotification = async (method: string, params: unknown): Promise<void> => {
    if (method === 'session/cancel') {
      cancelActiveSessionTurn(params);
    }
  };

  const close = async (): Promise<void> => {
    const entries = [...sessions.values()];
    sessions.clear();
    for (const entry of entries) {
      if (entry.activeTurn) {
        entry.activeTurn.abortController.abort(new Error('ACP server closed'));
      }
    }
    await Promise.all(entries.map((entry) => entry.mcp.close().catch(() => {})));
    if (currentConnection && !currentConnection.isClosed) {
      currentConnection.close();
    }
    currentConnection = null;
  };

  const attach = (connection: AcpConnection): AcpConnection => {
    currentConnection = connection;
    connection.onRequest((method, params) => handleRequest(method, params));
    connection.onNotification((method, params) => handleNotification(method, params));
    connection.onClose(() => {
      void close().catch((err) => options.onError?.(err));
    });
    return connection;
  };

  if (options.connection) {
    attach(options.connection);
  }

  return {
    attach,
    handleRequest,
    handleNotification,
    close,
    store,
    checkpointStore,
    prefixDrift,
    prefixWarmth,
    limiter,
  };
}

/**
 * Runs the Ari ACP server over stdio (`process.stdin` / `process.stdout`), routing all diagnostic
 * output strictly to `stderr` so `stdout` remains 100% pure newline-delimited JSON-RPC 2.0.
 *
 * Resolves when the input stream closes or `options.signal` aborts.
 */
export async function runAcpStdioServer(options: RunAcpStdioServerOptions = {}): Promise<void> {
  const input = options.input ?? defaultStdin;
  const output = options.output ?? defaultStdout;
  const errStream = options.stderr ?? defaultStderr;

  const writeDiagnostic = (prefix: string, args: unknown[]) => {
    if (errStream.destroyed || errStream.writableEnded) return;
    try {
      errStream.write(`[ari-acp] ${prefix}${formatUtil(...args)}\n`);
    } catch {
      // Ignore stderr write errors.
    }
  };

  const shouldRedirectConsole =
    options.redirectConsoleToStderr !== false && output === defaultStdout;
  const originalConsole = shouldRedirectConsole
    ? {
        log: console.log,
        info: console.info,
        debug: console.debug,
        warn: console.warn,
      }
    : null;

  if (originalConsole) {
    console.log = (...args: unknown[]) => writeDiagnostic('', args);
    console.info = (...args: unknown[]) => writeDiagnostic('INFO: ', args);
    console.debug = (...args: unknown[]) => writeDiagnostic('DEBUG: ', args);
    console.warn = (...args: unknown[]) => writeDiagnostic('WARN: ', args);
  }

  const connection = createAcpConnection(input, output, {
    onError: (err) => {
      options.onError?.(err);
      writeDiagnostic('ERROR: ', [err instanceof Error ? err.message : String(err)]);
    },
  });

  const server = createAcpServer({
    ...options,
    connection,
    onError: (err) => {
      options.onError?.(err);
      writeDiagnostic('ERROR: ', [err instanceof Error ? err.message : String(err)]);
    },
  });

  const onAbort = () => {
    connection.close();
  };

  if (options.signal) {
    if (options.signal.aborted) {
      connection.close();
    } else {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  if (typeof input.resume === 'function') {
    input.resume();
  }

  try {
    await connection.closed;
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    await server.close();
    if (originalConsole) {
      console.log = originalConsole.log;
      console.info = originalConsole.info;
      console.debug = originalConsole.debug;
      console.warn = originalConsole.warn;
    }
  }
}
