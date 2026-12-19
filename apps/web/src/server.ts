import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import {
  type AgentEvent,
  type AgentProfile,
  type BeforeToolCallResult,
  type Budget,
  buildSystemPrompt,
  type CompactionConfig,
  compactHistory,
  estimateContextUsage,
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
  toUiMessageStream,
} from '@wecle/ari-kernel';
import type { McpManager } from '@wecle/ari-mcp';
import {
  buildModelPort,
  resolveReasoningReplay,
  resolveSummaryModelPort,
  resolveToolResultMedia,
} from '@wecle/ari-providers';
import {
  composeHooks,
  createBroadcastChannel,
  createConsoleLogger,
  createDelegateAgentTool,
  createExploreSubagentTool,
  createJsonlSessionStore,
  createModelLimiter,
  createRunRegistry,
  createSettingsHooksAdapter,
  evaluatePermissionPolicy,
  type FlushingTelemetrySink,
  getBroadcastMetricsSnapshot,
  type HostLogger,
  type LoadedAriSettings,
  loadAriSettings,
  loadCustomAgents,
  loadProjectRules,
  type PermissionAction,
  PrefixDriftTracker,
  PrefixWarmthTracker,
  type ProjectRulesBundle,
  projectRulesPipe,
  type ResolvedSubagentModel,
  type RunCancelBus,
  resolveHostTelemetrySink,
  resolveVisibleStepTools,
  type SessionStore,
  saveLocalPermissionRule,
  summarizeToolDefs,
  type ThreadCacheSummary,
  trustWorkspaceForLocalSettings,
} from '@wecle/ari-runtime';
import {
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
  LoginManager,
  listProviderStatuses,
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
  type LocalToolsContext,
  previewToolFileDiff,
} from '@wecle/ari-tools-local';
import { createWebTools, type SearchProviderId, type WebToolsContext } from '@wecle/ari-tools-web';
import type { UIMessage } from 'ai';
import { z } from 'zod';
import {
  createWebApprovalQueue,
  type PendingWebApproval,
  type WebApprovalDecision,
  type WebApprovalQueue,
} from './approval-queue';
import { renderWebHtml } from './html';

export type { PendingWebApproval, WebApprovalDecision };

export interface WebAgentContext extends LocalToolsContext, WebToolsContext {
  sessionId: string;
}

export interface LiveWebStream {
  runId: string;
  sessionId: string;
  events: AsyncIterable<AgentEvent>;
}

export interface WebTurnFactoryContext {
  sessionId: string;
  runId: string;
  workspaceCwd: string;
  ariHome: string;
  readOnly: boolean;
  interactiveApprovals: boolean;
  model: ModelPort;
  modelLabel: string;
  providerId?: string;
  modelId?: string;
  wireApi: WireApi;
  reasoningReplay: ReasoningReplay;
  telemetry?: TelemetrySink;
  baseTools: readonly ToolDef<WebAgentContext>[];
  webTools: readonly ToolDef<WebAgentContext>[];
  projectRules: ProjectRulesBundle;
  getSettings: () => LoadedAriSettings;
  evaluateToolPermission: (
    toolName: string,
    input: unknown,
    ctx: WebAgentContext,
    options?: { headless?: boolean },
  ) => Promise<BeforeToolCallResult>;
}

export interface CreateWebServerOptions {
  /** Optional fixed ModelPort (useful for tests or custom model wrappers). If omitted, resolves dynamically via `@wecle/ari-runtime/auth`. */
  model?: ModelPort;
  modelLabel?: string;
  providerId?: string;
  modelId?: string;
  wireApi?: WireApi;
  reasoningReplay?: ReasoningReplay;
  telemetry?: TelemetrySink;
  tools?: ToolDef<WebAgentContext>[];
  /** Optional workspace directory enabling local workspace tools (`list_dir`, `read_file`, `glob_files`, `grep_search`, and mutating tools when `enableMutatingTools && !readOnly`). */
  workspaceCwd?: string;
  /** Mount mutating local workspace tools (`write_file`, `edit_file`, `bash`) when `!readOnly`. Default `false` for read-only backwards-compatibility in unit tests; `true` in `ari serve` / `apps/web` CLI. */
  enableMutatingTools?: boolean;
  /** Hard read-only mode: disables mutating tools and blocks all non-read-only tool calls in permission policy. Default `false`. */
  readOnly?: boolean;
  /** Auto-approve `'ask'` permission decisions (never overrides explicit `'deny'` rules). Default `false`. */
  autoApprove?: boolean;
  /** Suspend `'ask'` tool calls in a turn-scoped FIFO approval queue exposed on `/api/runs/:runId/approvals` instead of immediately denying. Default `false` (can also be enabled per-turn via `chatRequest.interactiveApprovals`). */
  interactiveApprovals?: boolean;
  /** Mount `delegate_explore` read-only codebase exploration subagent tool. Default `false`. */
  includeSubagent?: boolean;
  /** Discover hierarchical `SKILL.md` skills (`~/.ari/skills`, `<repo>/skills`, `<repo>/.ari/skills`). */
  discoverSkills?: boolean;
  /** Discover declarative `.ari/agents/*.md` & `~/.ari/agents/*.md` custom subagents (`delegate_agent`). */
  includeCustomAgents?: boolean;
  /** Optional dynamic tool factory seam (e.g. for custom `.ari/agents/*.md` subagent delegation tools). */
  extraToolsFactory?: (
    ctx: WebTurnFactoryContext,
  ) => Promise<ToolDef<WebAgentContext>[]> | ToolDef<WebAgentContext>[];
  /** Optional per-turn hooks factory seam (e.g. for trust-gated external `.ari/settings.json` hooks), composed after permission policy. */
  hooksFactory?: (
    ctx: WebTurnFactoryContext,
  ) => Promise<Hooks<WebAgentContext> | undefined> | Hooks<WebAgentContext> | undefined;
  /** Optional file checkpoint store backing transactional `POST /api/sessions/:id/rewind`. Defaults to `~/.ari/checkpoints`. */
  checkpointStore?: FileCheckpointStore;
  /** Optional distributed `RunCancelBus` (e.g. `PgRunCancelBus`) for cross-instance `/stop` signaling and ACKs. */
  cancelBus?: RunCancelBus;
  /** Optional extra allowed `Host` / `Origin` hostnames beyond loopback (`127.0.0.1`, `localhost`, `[::1]`). */
  allowedHosts?: readonly string[];
  /** Optional override for Ari home directory (`~/.ari`). */
  ariHome?: string;
  /** Optional connected MCP manager (status is reported on `/api/mcp/status`). */
  mcp?: McpManager;
  /** Allow mounting connected MCP tools into chat turns. Default `false`. */
  allowMcpTools?: boolean;
  /** Opt-in mounting of `@wecle/ari-tools-web` (`web_fetch`, `web_search`). Default `false`. */
  enableWebTools?: boolean;
  /** Optional preferred web search provider (`tavily`, `brave`, `exa`). */
  preferredSearchProvider?: SearchProviderId;
  /** Enforce layered `.ari/settings.json` permission rules before tool execution. Default `true`. */
  enablePermissionPolicy?: boolean;
  /** Optional kernel hooks (composed after permission policy when `enablePermissionPolicy !== false`). */
  hooks?: Hooks<WebAgentContext>;
  skills?: SkillProvider<WebAgentContext>;
  store?: SessionStore;
  configStore?: ConfigStore;
  credentialStore?: CredentialStore;
  authContext?: AuthContext;
  extraProviders?: readonly ProviderDefinition[];
  logger?: HostLogger;
  maxConcurrentModelCalls?: number;
}

const compactRequestSchema = z.object({
  focus: z.string().max(2_000).optional(),
  providerId: z.string().min(1).max(64).optional(),
  modelId: z.string().min(1).max(128).optional(),
});

const rewindSessionSchema = z.object({
  turns: z.number().int().min(1).max(50).default(1),
});

const approvalDecisionSchema = z.object({
  decision: z.enum(['once', 'session_rule', 'save_local', 'deny']),
});

const forkSessionSchema = z.object({
  newSessionId: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9._-]+$/, 'Invalid newSessionId')
    .optional(),
  upToMessageId: z.string().min(1).max(128).optional(),
  title: z.string().min(1).max(200).optional(),
});

const chatRequestSchema = z.object({
  sessionId: z.string().min(1).max(128).default('default'),
  text: z.string().min(1).max(32_000),
  providerId: z.string().min(1).max(64).optional(),
  modelId: z.string().min(1).max(128).optional(),
  explicitSkills: z.array(z.string().min(1)).optional(),
  interactiveApprovals: z.boolean().optional(),
});

const saveProviderSchema = z.object({
  providerId: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, 'Invalid providerId'),
  apiKey: z.string().optional(),
  baseURL: z.string().url().optional(),
  model: z.string().min(1).max(128).optional(),
  name: z.string().min(1).max(64).optional(),
  setAsDefault: z.boolean().default(true),
});

const startOAuthSchema = z.object({
  providerId: z.string().min(1).max(64),
  setAsDefault: z.boolean().default(true),
});

const answerOAuthSchema = z.object({
  promptId: z.string().min(1),
  value: z.string(),
});

const timeTool: ToolDef<WebAgentContext> = {
  name: 'current_time',
  description: 'Returns the current ISO-8601 UTC timestamp.',
  inputSchema: z.object({}),
  exposure: 'always',
  concurrency: 'parallel',
  async execute() {
    return { content: new Date().toISOString() };
  },
};

const MAX_JSON_BODY_BYTES = 256 * 1024;
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

class HttpRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function isAllowedHostname(hostname: string, extraHosts: ReadonlySet<string>): boolean {
  const lower = hostname.toLowerCase();
  return LOOPBACK_HOSTNAMES.has(lower) || extraHosts.has(lower);
}

function isAllowedHostHeader(
  hostHeader: string | undefined,
  extraHosts: ReadonlySet<string>,
): boolean {
  if (!hostHeader) return true;
  try {
    const parsed = new URL(`http://${hostHeader}`);
    return isAllowedHostname(parsed.hostname, extraHosts);
  } catch {
    return false;
  }
}

function isAllowedOrigin(originHeader: string, extraHosts: ReadonlySet<string>): boolean {
  try {
    const parsed = new URL(originHeader);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      isAllowedHostname(parsed.hostname, extraHosts)
    );
  } catch {
    return false;
  }
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const contentType = req.headers['content-type'] ?? '';
  if (!contentType.toLowerCase().startsWith('application/json')) {
    throw new HttpRequestError(415, 'Content-Type must be application/json');
  }
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    totalBytes += buf.length;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      req.destroy();
      throw new HttpRequestError(413, `Request body exceeds ${MAX_JSON_BODY_BYTES} byte limit`);
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpRequestError(400, 'Malformed JSON request body');
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function streamAgentEventsAsSse(
  req: IncomingMessage,
  res: ServerResponse,
  runId: string,
  events: AsyncIterable<AgentEvent>,
): Promise<void> {
  const clientAbort = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) clientAbort.abort();
  });

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-store',
    connection: 'keep-alive',
    'x-vercel-ai-ui-message-stream': 'v1',
    'x-ari-run-id': runId,
  });

  const uiStream = toUiMessageStream(events, {
    messageId: runId,
    signal: clientAbort.signal,
    errorText: (end) =>
      end.reason === 'error' ? `${end.code}: ${end.message}` : `Turn ended: ${end.reason}`,
  });

  const reader = uiStream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (res.writableEnded || clientAbort.signal.aborted) break;
      res.write(`data: ${JSON.stringify(value)}\n\n`);
    }
    if (!res.writableEnded) {
      res.write('data: [DONE]\n\n');
      res.end();
    }
  } finally {
    reader.releaseLock();
    req.resume();
  }
}

function pickPositiveInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback;
}

function inferProviderAndModelFromLabel(input: {
  providerId?: string;
  modelId?: string;
  label?: string;
}): { providerId?: string; modelId?: string } {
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

export function createAriWebServer(options: CreateWebServerOptions = {}): {
  server: Server;
  store: SessionStore;
  checkpointStore: FileCheckpointStore;
  configStore: ConfigStore;
  credentialStore: CredentialStore;
  loginManager: LoginManager;
  registry: ReturnType<typeof createRunRegistry<LiveWebStream>>;
  prefixDrift: PrefixDriftTracker;
  prefixWarmth: PrefixWarmthTracker;
  csrfToken: string;
  close: () => Promise<void>;
} {
  const logger = options.logger ?? createConsoleLogger('ari-web');
  const ariHome = options.ariHome ?? resolveAriHome();
  const store = options.store ?? createJsonlSessionStore({ dir: join(ariHome, 'sessions') });
  const checkpointStore =
    options.checkpointStore ?? createFileCheckpointStore({ dir: join(ariHome, 'checkpoints') });
  const configStore = options.configStore ?? new FileConfigStore(defaultConfigFilePath(ariHome));
  const credentialStore =
    options.credentialStore ?? new FileCredentialStore(defaultAuthFilePath(ariHome));
  const authContext = options.authContext ?? createNodeAuthContext({ ariHome });
  const extraProviders = options.extraProviders ?? [];
  const loginManager = new LoginManager(credentialStore, configStore);
  const csrfToken = randomBytes(24).toString('hex');
  const renderedHtml = renderWebHtml(csrfToken);
  const extraAllowedHosts = new Set(
    (options.allowedHosts ?? [])
      .map((h) => h.trim().toLowerCase())
      .filter((h) => h.length > 0 && h !== '0.0.0.0' && h !== '::'),
  );

  const limiter = createModelLimiter(options.maxConcurrentModelCalls ?? 8);
  const registry = createRunRegistry<LiveWebStream>({ logger });
  const prefixDrift = new PrefixDriftTracker();
  const prefixWarmth = new PrefixWarmthTracker();
  const sessionProtocolMeta = new Map<
    string,
    {
      modelLabel: string;
      reasoningReplay: ReasoningReplay;
      sharedPrefixEnabled: boolean;
      warmTtlMs?: number;
    }
  >();
  const activeSessions = new Set<string>();
  const activeRunBySession = new Map<string, string>();
  const activeUserMessageBySession = new Map<string, UIMessage>();
  const approvalQueuesByRun = new Map<string, WebApprovalQueue<WebAgentContext>>();
  const activeTurnSettingsReloaders = new Map<string, () => Promise<void>>();
  const sessionRulesBySession = new Map<string, { action: PermissionAction; raw: string }[]>();
  const workspaceCwd = options.workspaceCwd ?? process.cwd();
  const readOnlyMode = Boolean(options.readOnly);
  const includeMutatingTools = Boolean(options.enableMutatingTools && !readOnlyMode);

  const unsubscribeCancelBus = options.cancelBus?.subscribe((msg) =>
    registry.abort(msg.runId, new Error(`Remote cancel (${msg.cause})`)),
  );

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    unsubscribeCancelBus?.();
    for (const runId of activeRunBySession.values()) {
      registry.abort(runId, new Error('Server shutting down'));
    }
    if (server.listening) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
    await Promise.allSettled([loginManager.close(), options.cancelBus?.close()]);
  };

  function getSessionRules(sessionId: string): { action: PermissionAction; raw: string }[] {
    return sessionRulesBySession.get(sessionId) ?? [];
  }

  function addSessionRule(sessionId: string, action: PermissionAction, raw: string): void {
    const rule = raw.trim();
    if (!rule) return;
    let list = sessionRulesBySession.get(sessionId);
    if (!list) {
      list = [];
      sessionRulesBySession.set(sessionId, list);
    }
    if (!list.some((r) => r.action === action && r.raw === rule)) {
      list.push({ action, raw: rule });
    }
  }

  function buildBaseAndWebTools(preferredSearchProvider?: SearchProviderId): {
    baseTools: ToolDef<WebAgentContext>[];
    webTools: ToolDef<WebAgentContext>[];
    mcpTools: ToolDef<WebAgentContext>[];
  } {
    const baseTools: ToolDef<WebAgentContext>[] = options.tools
      ? [...options.tools]
      : [
          timeTool,
          ...(options.workspaceCwd || includeMutatingTools
            ? (createLocalTools({
                includeWrite: includeMutatingTools,
                includeBash: includeMutatingTools,
              }) as unknown as ToolDef<WebAgentContext>[])
            : []),
        ];
    const webTools: ToolDef<WebAgentContext>[] = options.enableWebTools
      ? (createWebTools({
          ...(preferredSearchProvider ? { preferredSearchProvider } : {}),
        }) as unknown as ToolDef<WebAgentContext>[])
      : [];
    const mcpTools =
      options.allowMcpTools && !readOnlyMode && options.mcp
        ? options.mcp.toKernelTools<WebAgentContext>({ exposure: 'deferred' })
        : [];
    return { baseTools, webTools, mcpTools };
  }

  async function resolveTurnModel(providerId?: string, modelId?: string) {
    if (options.model) {
      const label = options.modelLabel ?? 'custom';
      const inferred = inferProviderAndModelFromLabel({
        providerId: providerId ?? options.providerId,
        modelId: modelId ?? options.modelId,
        label,
      });
      return {
        port: limiter.wrap(options.model),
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
    const active = await resolveActiveModel(configStore, credentialStore, authContext, {
      providerId,
      modelId,
      extraProviders,
    });
    if (!active) return null;
    return {
      port: limiter.wrap(buildModelPort(active, credentialStore, authContext)),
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
  }

  async function resolveContextWindowTokens(
    providerId?: string,
    modelId?: string,
  ): Promise<number> {
    if (options.model) return DEFAULT_CONTEXT_WINDOW_TOKENS;
    const active = await resolveActiveModel(configStore, credentialStore, authContext, {
      providerId,
      modelId,
      extraProviders,
    });
    return active?.limits.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
  }

  async function startTurn(args: {
    sessionId: string;
    text: string;
    providerId?: string;
    modelId?: string;
    explicitSkills?: string[];
    interactiveApprovals?: boolean;
  }) {
    if (activeSessions.has(args.sessionId)) {
      return {
        ok: false as const,
        status: 409,
        error: `Session "${args.sessionId}" already has an active run.`,
      };
    }

    const resolved = await resolveTurnModel(args.providerId, args.modelId);
    if (!resolved) {
      return {
        ok: false as const,
        status: 400,
        error:
          'No provider credentials configured. Open Settings to save an API key or sign in with OAuth.',
      };
    }

    const [config, projectRules, initialSettings] = await Promise.all([
      configStore.read(),
      loadProjectRules({ cwd: workspaceCwd, ariHome }),
      loadAriSettings({
        cwd: workspaceCwd,
        ariHome,
        sessionRules: getSessionRules(args.sessionId),
      }),
    ]);
    let currentSettings = initialSettings;
    const reloadTurnSettings = async () => {
      currentSettings = await loadAriSettings({
        cwd: workspaceCwd,
        ariHome,
        sessionRules: getSessionRules(args.sessionId),
      });
    };

    const [rawSummaryModel, resolvedTelemetry] = await Promise.all([
      supportsDefaultSummaryCompaction(resolved.limits)
        ? resolveSummaryModelPort({
            summaryModel: config.compaction?.summaryModel,
            config,
            configStore,
            credentialStore,
            authContext,
            extraProviders,
          })
        : Promise.resolve(undefined),
      options.telemetry
        ? Promise.resolve(options.telemetry)
        : resolveHostTelemetrySink({
            telemetry: config.telemetry,
            authContext,
            defaultServiceName: 'ari-web',
          }),
    ]);
    const summaryModel = rawSummaryModel ? limiter.wrap(rawSummaryModel) : undefined;
    const reasoningReplay = resolveReasoningReplay({
      providerId: resolved.providerId,
      wireApi: resolved.wireApi,
      modelId: resolved.modelId,
      override: options.reasoningReplay,
    });

    const runId = randomUUID();
    const controller = new AbortController();
    const userMessage: UIMessage = {
      id: randomUUID(),
      role: 'user',
      parts: [{ type: 'text', text: args.text }],
    };

    const interactiveTurn = Boolean(options.interactiveApprovals || args.interactiveApprovals);
    const approvalQueue = createWebApprovalQueue<WebAgentContext>({
      runId,
      sessionId: args.sessionId,
      signal: controller.signal,
      evaluatePolicy: (toolName, input, callCtx) =>
        evaluatePermissionPolicy(currentSettings.entries, {
          toolName,
          input,
          cwd: callCtx.cwd,
          readOnly: readOnlyMode,
          autoApprove: Boolean(options.autoApprove),
        }),
      loadDiff: (toolName, input, callCtx) => previewToolFileDiff(callCtx.cwd, toolName, input),
      onSessionRule: async (rule) => {
        addSessionRule(args.sessionId, 'allow', rule);
        await reloadTurnSettings();
      },
      onSaveLocalRule: async (rule) => {
        await saveLocalPermissionRule({
          cwd: workspaceCwd,
          ariHome,
          action: 'allow',
          rule,
        });
        await reloadTurnSettings();
      },
    });

    const evaluateTurnPermission = async (
      toolName: string,
      input: unknown,
      callCtx: WebAgentContext,
      evalOpts?: { headless?: boolean },
    ): Promise<BeforeToolCallResult> => {
      if (options.enablePermissionPolicy === false) {
        return { type: 'allow' };
      }
      if (evalOpts?.headless || !interactiveTurn) {
        const evalRes = evaluatePermissionPolicy(currentSettings.entries, {
          toolName,
          input,
          cwd: callCtx.cwd,
          readOnly: readOnlyMode,
          autoApprove: Boolean(options.autoApprove),
        });
        if (evalRes.decision === 'allow') return { type: 'allow' };
        if (evalRes.decision === 'deny') return { type: 'deny', reason: evalRes.reason };
        return {
          type: 'deny',
          reason: evalOpts?.headless
            ? evalRes.reason
            : `${evalRes.reason} (Headless Web server requires an explicit allow rule in ~/.ari/settings.json).`,
        };
      }
      return approvalQueue.evaluateToolPermission(toolName, input, callCtx);
    };

    const { baseTools, webTools, mcpTools } = buildBaseAndWebTools(
      options.preferredSearchProvider ?? currentSettings.webSearchProvider,
    );

    const resolveSubagentModel = async (modelOverride?: string): Promise<ResolvedSubagentModel> => {
      const configuredSub = modelOverride ?? currentSettings.subagentModel;
      if (configuredSub && !options.model) {
        const parsedSub = inferProviderAndModelFromLabel({ label: configuredSub });
        const subResolved = await resolveTurnModel(
          parsedSub.providerId ?? resolved.providerId,
          parsedSub.modelId,
        );
        if (subResolved) {
          return {
            port: subResolved.port,
            label: subResolved.label,
            ...(subResolved.providerId ? { providerId: subResolved.providerId } : {}),
            ...(subResolved.modelId ? { modelId: subResolved.modelId } : {}),
            wireApi: subResolved.wireApi,
            limits: subResolved.limits,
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

    const exploreTool: ToolDef<WebAgentContext> | null = options.includeSubagent
      ? createExploreSubagentTool<WebAgentContext>({
          model: () => resolveSubagentModel(),
          modelLabel: resolved.label,
          ...(resolved.providerId ? { providerId: resolved.providerId } : {}),
          ...(resolved.modelId ? { modelId: resolved.modelId } : {}),
          wireApi: resolved.wireApi,
          reasoningReplay,
          ...(resolvedTelemetry ? { telemetry: resolvedTelemetry } : {}),
          tools: [...baseTools, ...webTools],
          projectRules,
          checkToolPermission: (toolName, input, subCtx) =>
            evaluateTurnPermission(toolName, input, subCtx, { headless: true }),
        })
      : null;

    const turnFactoryCtx: WebTurnFactoryContext = {
      sessionId: args.sessionId,
      runId,
      workspaceCwd,
      ariHome,
      readOnly: readOnlyMode,
      interactiveApprovals: interactiveTurn,
      model: resolved.port,
      modelLabel: resolved.label,
      ...(resolved.providerId ? { providerId: resolved.providerId } : {}),
      ...(resolved.modelId ? { modelId: resolved.modelId } : {}),
      wireApi: resolved.wireApi,
      reasoningReplay,
      ...(resolvedTelemetry ? { telemetry: resolvedTelemetry } : {}),
      baseTools,
      webTools,
      projectRules,
      getSettings: () => currentSettings,
      evaluateToolPermission: evaluateTurnPermission,
    };

    const shouldDiscoverSkills =
      options.discoverSkills ??
      (!options.skills &&
        Boolean(
          options.workspaceCwd ||
            options.ariHome ||
            options.enableMutatingTools ||
            options.includeSubagent,
        ));
    const shouldLoadCustomAgents =
      options.includeCustomAgents ??
      (!options.tools &&
        Boolean(
          options.workspaceCwd ||
            options.ariHome ||
            options.enableMutatingTools ||
            options.includeSubagent,
        ));

    const [extraTools, dynamicHooks, discoveredSkills, loadedCustomAgents] = await Promise.all([
      options.extraToolsFactory ? options.extraToolsFactory(turnFactoryCtx) : Promise.resolve([]),
      options.hooksFactory ? options.hooksFactory(turnFactoryCtx) : Promise.resolve(undefined),
      shouldDiscoverSkills && !options.skills
        ? discoverSkillRegistry({
            cwd: workspaceCwd,
            ariHome,
            ...(process.env.ARI_SKILLS_DIR
              ? { extraDirs: [resolve(workspaceCwd, process.env.ARI_SKILLS_DIR)] }
              : {}),
          })
            .then((reg) =>
              reg.all().length > 0
                ? (createSkillProvider(reg) as SkillProvider<WebAgentContext>)
                : undefined,
            )
            .catch(() => undefined)
        : Promise.resolve(undefined),
      shouldLoadCustomAgents
        ? loadCustomAgents({
            cwd: workspaceCwd,
            ariHome,
            workspaceTrusted: currentSettings.workspaceTrusted,
          }).catch(() => null)
        : Promise.resolve(null),
    ]);

    const effectiveSkills = options.skills ?? discoveredSkills;
    const availableCustomAgents =
      loadedCustomAgents === null
        ? []
        : readOnlyMode
          ? loadedCustomAgents.agents.filter((a) => a.readOnly !== false)
          : loadedCustomAgents.agents;
    const delegateAgentTool: ToolDef<WebAgentContext> | null =
      availableCustomAgents.length > 0 && !extraTools.some((t) => t.name === 'delegate_agent')
        ? createDelegateAgentTool<WebAgentContext>({
            agents: availableCustomAgents,
            model: (_subCtx, modelOverride) => resolveSubagentModel(modelOverride),
            modelLabel: resolved.label,
            ...(resolved.providerId ? { providerId: resolved.providerId } : {}),
            ...(resolved.modelId ? { modelId: resolved.modelId } : {}),
            wireApi: resolved.wireApi,
            reasoningReplay,
            ...(resolvedTelemetry ? { telemetry: resolvedTelemetry } : {}),
            tools: [...baseTools, ...webTools, ...mcpTools],
            projectRules,
            checkToolPermission: evaluateTurnPermission,
            interactivePermissions: interactiveTurn,
          })
        : null;

    const tools: ToolDef<WebAgentContext>[] = [
      ...baseTools,
      ...webTools,
      ...(exploreTool ? [exploreTool] : []),
      ...(delegateAgentTool ? [delegateAgentTool] : []),
      ...extraTools,
      ...mcpTools,
    ];
    const toolSummaries = summarizeToolDefs(tools);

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
                        args.sessionId,
                        resolved.label,
                        config.compaction?.warmTtlMs,
                      ),
                  },
                }
              : {}),
          },
        }
      : { summary: false };

    const defaultMaxTotalTokens = Math.max(150_000, resolved.limits.contextWindowTokens * 3);
    const budget: Budget = {
      maxSteps: pickPositiveInt(config.budget?.maxSteps, includeMutatingTools ? 20 : 12),
      maxToolCalls: pickPositiveInt(config.budget?.maxToolCalls, includeMutatingTools ? 60 : 30),
      maxTotalTokens: pickPositiveInt(config.budget?.maxTotalTokens, defaultMaxTotalTokens),
      maxWallMs: pickPositiveInt(
        config.budget?.maxWallMs,
        includeMutatingTools ? 300_000 : 180_000,
      ),
    };

    sessionProtocolMeta.set(args.sessionId, {
      modelLabel: resolved.label,
      reasoningReplay,
      sharedPrefixEnabled,
      ...(config.compaction?.warmTtlMs !== undefined
        ? { warmTtlMs: config.compaction.warmTtlMs }
        : {}),
    });

    const prompt: AgentProfile<WebAgentContext>['prompt'] = {
      system: {
        static: [
          {
            id: 'identity',
            render: () =>
              includeMutatingTools
                ? 'You are Ari, a capable coding and workspace assistant running on @wecle/ari-kernel. Inspect files with read_file/glob_files/grep_search, make surgical edits with edit_file or write_file, run commands with bash, and load deferred tools via tool_search when needed.'
                : 'You are Ari, a helpful web assistant running on @wecle/ari-kernel.',
          },
        ],
        session: [
          toolCatalogPipe(tools),
          ...(effectiveSkills ? [skillCatalogPipe(effectiveSkills)] : []),
          projectRulesPipe(projectRules),
        ],
      },
    };

    const settingsHooks = createSettingsHooksAdapter<WebAgentContext>({
      settings: () => currentSettings,
      cwd: workspaceCwd,
      sessionId: args.sessionId,
    });
    const mergedBaseHooks: Hooks<WebAgentContext> = composeHooks<WebAgentContext>(
      options.hooks,
      dynamicHooks,
      settingsHooks,
    );

    const effectiveHooks: Hooks<WebAgentContext> =
      options.enablePermissionPolicy === false
        ? mergedBaseHooks
        : {
            ...mergedBaseHooks,
            async beforeToolCall(call) {
              const permRes = await evaluateTurnPermission(call.toolName, call.input, call.ctx);
              if (permRes.type !== 'allow') {
                return permRes;
              }
              if (mergedBaseHooks.beforeToolCall) {
                return mergedBaseHooks.beforeToolCall(call);
              }
              return { type: 'allow' };
            },
          };

    const profile: AgentProfile<WebAgentContext> = {
      name: 'ari-web',
      model: resolved.port,
      modelLabel: resolved.label,
      tools,
      ...(effectiveSkills ? { skills: effectiveSkills } : {}),
      hooks: effectiveHooks,
      prompt,
      limits: resolved.limits,
      compaction,
      toolResultMedia: resolveToolResultMedia(resolved.wireApi),
      reasoningReplay,
      budget,
      telemetry: resolvedTelemetry,
      generateId: () => randomUUID(),
    };

    activeSessions.add(args.sessionId);
    let session: Awaited<ReturnType<SessionStore['get']>>;
    let channel: ReturnType<typeof createBroadcastChannel<AgentEvent>>;
    let primary: AsyncIterable<AgentEvent> | null;
    const ctx: WebAgentContext = {
      sessionId: args.sessionId,
      cwd: workspaceCwd,
      checkpoint: checkpointStore.beginTurn(args.sessionId, userMessage.id, workspaceCwd),
      resolveEnv: async (name) => (await authContext.env(name))?.value,
      checkUrlPermission: async (targetUrl) => {
        if (options.enablePermissionPolicy === false) return { allowed: true };
        const res = await evaluateTurnPermission('web_fetch', { url: targetUrl.toString() }, ctx, {
          headless: !interactiveTurn,
        });
        return res.type === 'allow'
          ? { allowed: true }
          : {
              allowed: false,
              ...(res.type === 'deny' && res.reason ? { reason: res.reason } : {}),
            };
      },
    };
    try {
      session = await store.get(args.sessionId);
      if (!session) {
        const system = buildSystemPrompt(profile.prompt, ctx);
        session = await store.create(args.sessionId, system);
      }

      channel = createBroadcastChannel<AgentEvent>();
      registry.register(runId, controller, {
        subscribe() {
          const sub = channel.subscribe();
          return sub ? { runId, sessionId: args.sessionId, events: sub } : null;
        },
        metrics: () => ({
          bufferedChars: channel.bufferedChars(),
          peakBufferedChars: channel.peakBufferedChars(),
          replayable: channel.isReplayable(),
        }),
      });

      primary = channel.subscribe();
      if (!primary) {
        registry.unregister(runId);
        throw new Error('Failed to open primary broadcast subscriber.');
      }
      activeRunBySession.set(args.sessionId, runId);
      activeUserMessageBySession.set(args.sessionId, userMessage);
      approvalQueuesByRun.set(runId, approvalQueue);
      activeTurnSettingsReloaders.set(runId, reloadTurnSettings);
    } catch (error) {
      activeRunBySession.delete(args.sessionId);
      activeUserMessageBySession.delete(args.sessionId);
      approvalQueuesByRun.delete(runId);
      activeTurnSettingsReloaders.delete(runId);
      activeSessions.delete(args.sessionId);
      throw error;
    }

    const flushTelemetry = async () => {
      if (
        resolvedTelemetry &&
        'flush' in resolvedTelemetry &&
        typeof resolvedTelemetry.flush === 'function'
      ) {
        await (resolvedTelemetry as FlushingTelemetrySink).flush().catch(() => {});
      }
    };

    void (async () => {
      let userPersisted = false;
      let anchor = session.anchor;
      const allMessages: UIMessage[] = [...session.messages];
      try {
        const gen = runTurn({
          profile,
          ctx,
          system: session.systemPrompt,
          history: projectCompactedHistory(session.messages),
          userMessage,
          ...(args.explicitSkills?.length ? { explicitSkills: args.explicitSkills } : {}),
          ...(anchor ? { initialAnchor: anchor } : {}),
          signal: controller.signal,
          runId,
        });
        let next = await gen.next();
        while (!next.done) {
          const event = next.value;
          if (event.type === 'step_end') {
            const assistant = [...event.messages].reverse().find((m) => m.role === 'assistant');
            if (assistant && event.usage.inputTokens > 0) {
              anchor = {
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
            const visibleTools = resolveVisibleStepTools(tools, toolSummaries, stepInputView, true);
            prefixDrift.observe({
              threadId: args.sessionId,
              runId,
              system: session.systemPrompt,
              tools: visibleTools,
              pinnedContexts: pinnedContextsInView(stepInputView),
            });
            prefixDrift.recordStepUsage(args.sessionId, event.usage);
            prefixWarmth.markWarm(args.sessionId, resolved.label);
            await store.append(args.sessionId, batch, anchor);
          } else if (event.type === 'run_end') {
            await flushTelemetry();
          }
          channel.push(event);
          next = await gen.next();
        }
      } catch (error) {
        logger.error('[ari-web] turn execution failed', {
          runId,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        await flushTelemetry();
        approvalQueuesByRun.delete(runId);
        activeTurnSettingsReloaders.delete(runId);
        if (activeRunBySession.get(args.sessionId) === runId) {
          activeRunBySession.delete(args.sessionId);
        }
        if (activeUserMessageBySession.get(args.sessionId)?.id === userMessage.id) {
          activeUserMessageBySession.delete(args.sessionId);
        }
        activeSessions.delete(args.sessionId);
        channel.close();
        registry.unregister(runId);
      }
    })();

    return { ok: true as const, runId, events: primary };
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';

    try {
      if (!isAllowedHostHeader(req.headers.host, extraAllowedHosts)) {
        sendJson(res, 403, { error: 'Forbidden host header' });
        return;
      }

      if (method === 'GET' && url.pathname === '/') {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'x-content-type-options': 'nosniff',
        });
        res.end(renderedHtml);
        return;
      }

      if (url.pathname.startsWith('/api/') && method !== 'GET' && method !== 'HEAD') {
        const secFetchSite = req.headers['sec-fetch-site'];
        if (
          typeof secFetchSite === 'string' &&
          secFetchSite !== 'same-origin' &&
          secFetchSite !== 'none'
        ) {
          sendJson(res, 403, { error: 'Cross-site request blocked' });
          return;
        }
        const origin = req.headers.origin;
        if (typeof origin === 'string' && !isAllowedOrigin(origin, extraAllowedHosts)) {
          sendJson(res, 403, { error: 'Cross-origin request blocked' });
          return;
        }
        if (req.headers['x-ari-token'] !== csrfToken) {
          sendJson(res, 403, { error: 'Missing or invalid CSRF token (x-ari-token)' });
          return;
        }
      }

      if (method === 'GET' && url.pathname === '/api/health') {
        sendJson(res, 200, {
          status: 'ok',
          activeRuns: registry.size(),
          activeSessions: activeSessions.size,
          broadcastMetrics: getBroadcastMetricsSnapshot(),
          prefixDrift: prefixDrift.getAggregateSummary(),
        });
        return;
      }

      if (method === 'GET' && url.pathname === '/api/mcp/status') {
        sendJson(res, 200, { servers: options.mcp?.status() ?? [] });
        return;
      }

      if (method === 'GET' && url.pathname === '/api/rules') {
        const bundle = await loadProjectRules({ cwd: workspaceCwd, ariHome });
        sendJson(res, 200, {
          count: bundle.files.length,
          totalChars: bundle.totalChars,
          truncated: bundle.truncated,
          files: bundle.files.map((f) => ({
            scope: f.scope,
            displayPath: f.displayPath,
            chars: f.chars,
            truncated: f.truncated,
          })),
        });
        return;
      }

      if (method === 'GET' && url.pathname === '/api/permissions') {
        const sessionId = url.searchParams.get('sessionId') ?? undefined;
        const sessionRules = sessionId ? [...getSessionRules(sessionId)] : [];
        const loaded = await loadAriSettings({
          cwd: workspaceCwd,
          ariHome,
          sessionRules,
        });
        sendJson(res, 200, {
          cwd: loaded.cwd,
          realCwd: loaded.realCwd,
          repoRoot: loaded.repoRoot,
          workspaceTrusted: loaded.workspaceTrusted,
          readOnly: readOnlyMode,
          autoApprove: Boolean(options.autoApprove),
          interactiveApprovals: Boolean(options.interactiveApprovals),
          clampedRules: loaded.clampedRules,
          clampedHooks: loaded.clampedHooks,
          sessionRules,
          entries: loaded.entries.map((e) => ({
            action: e.action,
            raw: e.rule.raw,
            source: e.source,
            ...(e.clampedFromAllow ? { clampedFromAllow: true } : {}),
          })),
          files: loaded.files,
        });
        return;
      }

      if (method === 'POST' && url.pathname === '/api/workspace/trust') {
        req.resume();
        await trustWorkspaceForLocalSettings({ cwd: workspaceCwd, ariHome });
        await Promise.all(
          [...activeTurnSettingsReloaders.values()].map((reload) => reload().catch(() => {})),
        );
        const loaded = await loadAriSettings({ cwd: workspaceCwd, ariHome });
        sendJson(res, 200, {
          ok: true,
          workspaceTrusted: loaded.workspaceTrusted,
          clampedRules: loaded.clampedRules,
        });
        return;
      }

      if (method === 'GET' && url.pathname === '/api/auth/status') {
        const statuses = await listProviderStatuses(
          configStore,
          credentialStore,
          authContext,
          extraProviders,
        );
        const active = options.model
          ? { providerId: 'custom', modelId: options.modelLabel ?? 'custom', source: 'injected' }
          : await resolveActiveModel(configStore, credentialStore, authContext, {
              extraProviders,
            }).then((r) =>
              r ? { providerId: r.provider.id, modelId: r.modelId, source: r.auth.source } : null,
            );
        sendJson(res, 200, { active, ...statuses });
        return;
      }

      if (method === 'PUT' && url.pathname === '/api/auth/provider') {
        const parsed = saveProviderSchema.safeParse(await readJsonBody(req));
        if (!parsed.success) {
          sendJson(res, 400, { error: parsed.error.issues[0]?.message ?? 'Invalid payload' });
          return;
        }
        const { providerId, apiKey, baseURL, model, name, setAsDefault } = parsed.data;
        if (baseURL !== undefined && !(apiKey !== undefined && apiKey.trim() !== '')) {
          const existingConfig = await configStore.read();
          const currentProvider = getEffectiveProvider(providerId, existingConfig, extraProviders);
          const stored = await credentialStore.read(providerId);
          if (currentProvider && baseURL !== currentProvider.baseURL && stored) {
            sendJson(res, 400, {
              error:
                'Changing baseURL on a provider with stored credentials requires re-entering the API key or logging out first.',
            });
            return;
          }
        }
        if (apiKey !== undefined && apiKey.trim() !== '') {
          await credentialStore.modify(providerId, async () => ({
            type: 'api_key',
            key: apiKey.trim(),
          }));
        }
        await configStore.update((current) => ({
          ...current,
          ...(setAsDefault ? { defaultProvider: providerId } : {}),
          ...(setAsDefault && model ? { defaultModel: model } : {}),
          providers: {
            ...current.providers,
            [providerId]: {
              ...current.providers?.[providerId],
              ...(name ? { name } : {}),
              ...(baseURL ? { baseURL } : {}),
              ...(model ? { defaultModel: model } : {}),
            },
          },
        }));
        const statuses = await listProviderStatuses(
          configStore,
          credentialStore,
          authContext,
          extraProviders,
        );
        sendJson(res, 200, { ok: true, ...statuses });
        return;
      }

      const deleteProviderMatch = /^\/api\/auth\/provider\/([^/]+)$/.exec(url.pathname);
      if (method === 'DELETE' && deleteProviderMatch?.[1]) {
        const providerId = decodeURIComponent(deleteProviderMatch[1]);
        await credentialStore.delete(providerId);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'POST' && url.pathname === '/api/auth/oauth/start') {
        const parsed = startOAuthSchema.safeParse(await readJsonBody(req));
        if (!parsed.success) {
          sendJson(res, 400, { error: parsed.error.issues[0]?.message ?? 'Invalid payload' });
          return;
        }
        const config = await configStore.read();
        const provider = getEffectiveProvider(parsed.data.providerId, config, extraProviders);
        if (!provider?.oauth) {
          sendJson(res, 400, {
            error: `Provider "${parsed.data.providerId}" does not support OAuth.`,
          });
          return;
        }
        const attempt = loginManager.startOAuth(provider.oauth, {
          setAsDefault: parsed.data.setAsDefault,
        });
        const initial = await loginManager.waitForInitialState(attempt.attemptId, 1_500);
        sendJson(res, 200, initial ?? attempt);
        return;
      }

      const oauthStatusMatch = /^\/api\/auth\/oauth\/([^/]+)$/.exec(url.pathname);
      if (method === 'GET' && oauthStatusMatch?.[1]) {
        const snapshot = loginManager.get(decodeURIComponent(oauthStatusMatch[1]));
        if (!snapshot) {
          sendJson(res, 404, { error: 'Login attempt not found' });
          return;
        }
        sendJson(res, 200, snapshot);
        return;
      }

      const oauthAnswerMatch = /^\/api\/auth\/oauth\/([^/]+)\/answer$/.exec(url.pathname);
      if (method === 'POST' && oauthAnswerMatch?.[1]) {
        const parsed = answerOAuthSchema.safeParse(await readJsonBody(req));
        if (!parsed.success) {
          sendJson(res, 400, { error: parsed.error.issues[0]?.message ?? 'Invalid payload' });
          return;
        }
        const ok = loginManager.answer(
          decodeURIComponent(oauthAnswerMatch[1]),
          parsed.data.promptId,
          parsed.data.value,
        );
        sendJson(res, ok ? 200 : 404, { ok });
        return;
      }

      const oauthCancelMatch = /^\/api\/auth\/oauth\/([^/]+)\/cancel$/.exec(url.pathname);
      if (method === 'POST' && oauthCancelMatch?.[1]) {
        const cancelled = await loginManager.cancel(decodeURIComponent(oauthCancelMatch[1]));
        sendJson(res, cancelled ? 200 : 404, { cancelled });
        return;
      }

      if (method === 'GET' && url.pathname === '/api/sessions') {
        const sessions = await store.list();
        sendJson(
          res,
          200,
          sessions.map((s) => ({
            id: s.id,
            title: s.title,
            ...(s.parentSessionId ? { parentSessionId: s.parentSessionId } : {}),
            ...(s.forkedFromMessageId ? { forkedFromMessageId: s.forkedFromMessageId } : {}),
            messageCount: s.messages.length,
            activeRunId: activeRunBySession.get(s.id) ?? null,
            updatedAt: s.updatedAt,
          })),
        );
        return;
      }

      const sessionApprovalsMatch = /^\/api\/sessions\/([^/]+)\/approvals$/.exec(url.pathname);
      if (method === 'GET' && sessionApprovalsMatch?.[1]) {
        const targetSessionId = decodeURIComponent(sessionApprovalsMatch[1]);
        const runId = activeRunBySession.get(targetSessionId);
        const queue = runId ? approvalQueuesByRun.get(runId) : undefined;
        sendJson(res, 200, { approvals: queue ? queue.getPendingApprovals() : [] });
        return;
      }

      const sessionMetricsMatch = /^\/api\/sessions\/([^/]+)\/metrics$/.exec(url.pathname);
      if (method === 'GET' && sessionMetricsMatch?.[1]) {
        const targetSessionId = decodeURIComponent(sessionMetricsMatch[1]);
        const session = await store.get(targetSessionId);
        const trackedSummary = prefixDrift.getThreadSummary(targetSessionId);
        if (!session && !trackedSummary) {
          sendJson(res, 404, { error: 'Session not found' });
          return;
        }
        const cacheSummary: ThreadCacheSummary = trackedSummary ?? {
          threadId: targetSessionId,
          stepsObserved: 0,
          withinTurnDrifts: 0,
          acrossTurnDrifts: 0,
          lastDriftedComponents: [],
          totals: {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
          cacheHitRatio: null,
          lastUpdatedAtMs: session?.updatedAt ?? Date.now(),
        };
        const contextUsage = session
          ? estimateContextUsage({
              system: session.systemPrompt,
              messages: session.messages,
              contextWindowTokens: await resolveContextWindowTokens(
                url.searchParams.get('providerId') ?? undefined,
                url.searchParams.get('modelId') ?? undefined,
              ),
              ...(session.anchor ? { anchor: session.anchor } : {}),
            })
          : null;
        const meta = sessionProtocolMeta.get(targetSessionId);
        const sharedPrefixWarm = meta?.sharedPrefixEnabled
          ? prefixWarmth.isWarm(targetSessionId, meta.modelLabel, meta.warmTtlMs)
          : false;
        sendJson(res, 200, {
          sessionId: targetSessionId,
          ...cacheSummary,
          contextUsage,
          activeRun: activeSessions.has(targetSessionId),
          activeRunId: activeRunBySession.get(targetSessionId) ?? null,
          sharedPrefixWarm,
          ...(meta ? { reasoningReplay: meta.reasoningReplay } : {}),
        });
        return;
      }

      const forkSessionMatch = /^\/api\/sessions\/([^/]+)\/fork$/.exec(url.pathname);
      if (method === 'POST' && forkSessionMatch?.[1]) {
        const sourceSessionId = decodeURIComponent(forkSessionMatch[1]);
        if (!store.fork) {
          sendJson(res, 501, { error: 'Configured session store does not support forking.' });
          return;
        }
        const parsed = forkSessionSchema.safeParse(await readJsonBody(req));
        if (!parsed.success) {
          sendJson(res, 400, { error: parsed.error.issues[0]?.message ?? 'Invalid payload' });
          return;
        }
        const source = await store.get(sourceSessionId);
        if (!source) {
          sendJson(res, 404, { error: 'Session not found' });
          return;
        }
        const targetId = parsed.data.newSessionId ?? `web-${randomUUID().slice(0, 8)}`;
        const existingTarget = await store.get(targetId);
        if (existingTarget) {
          sendJson(res, 409, { error: `Session "${targetId}" already exists.` });
          return;
        }
        try {
          const forked = await store.fork(sourceSessionId, targetId, {
            ...(parsed.data.upToMessageId ? { upToMessageId: parsed.data.upToMessageId } : {}),
            ...(parsed.data.title ? { title: parsed.data.title } : {}),
          });
          sendJson(res, 201, {
            id: forked.id,
            title: forked.title,
            ...(forked.parentSessionId ? { parentSessionId: forked.parentSessionId } : {}),
            ...(forked.forkedFromMessageId
              ? { forkedFromMessageId: forked.forkedFromMessageId }
              : {}),
            messageCount: forked.messages.length,
            updatedAt: forked.updatedAt,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const status = message.includes('already exists') ? 409 : 400;
          sendJson(res, status, { error: message });
        }
        return;
      }

      const rewindSessionMatch = /^\/api\/sessions\/([^/]+)\/rewind$/.exec(url.pathname);
      if (method === 'POST' && rewindSessionMatch?.[1]) {
        const targetSessionId = decodeURIComponent(rewindSessionMatch[1]);
        if (activeSessions.has(targetSessionId)) {
          sendJson(res, 409, { error: `Session "${targetSessionId}" has an active run.` });
          return;
        }
        if (!store.rewind) {
          sendJson(res, 501, { error: 'Configured session store does not support rewind.' });
          return;
        }
        const parsed = rewindSessionSchema.safeParse(await readJsonBody(req));
        if (!parsed.success) {
          sendJson(res, 400, { error: parsed.error.issues[0]?.message ?? 'Invalid payload' });
          return;
        }
        const session = await store.get(targetSessionId);
        if (!session) {
          sendJson(res, 404, { error: 'Session not found' });
          return;
        }
        activeSessions.add(targetSessionId);
        try {
          const rewound = await store.rewind(targetSessionId, parsed.data.turns);
          const restored =
            rewound.removedUserMessageIds.length > 0
              ? await checkpointStore.restoreTurns(
                  targetSessionId,
                  rewound.removedUserMessageIds,
                  workspaceCwd,
                )
              : { restoredFiles: [], deletedFiles: [], skippedFiles: [] };
          sendJson(res, 200, {
            sessionId: targetSessionId,
            rewoundTurns: rewound.rewoundTurns,
            messageCount: rewound.remainingMessages,
            restoredFiles: restored.restoredFiles,
            deletedFiles: restored.deletedFiles,
            ...(restored.skippedFiles.length > 0 ? { skippedFiles: restored.skippedFiles } : {}),
          });
        } finally {
          activeSessions.delete(targetSessionId);
        }
        return;
      }

      const compactSessionMatch = /^\/api\/sessions\/([^/]+)\/compact$/.exec(url.pathname);
      if (method === 'POST' && compactSessionMatch?.[1]) {
        const targetSessionId = decodeURIComponent(compactSessionMatch[1]);
        if (activeSessions.has(targetSessionId)) {
          sendJson(res, 409, { error: `Session "${targetSessionId}" has an active run.` });
          return;
        }
        const parsed = compactRequestSchema.safeParse(await readJsonBody(req));
        if (!parsed.success) {
          sendJson(res, 400, { error: parsed.error.issues[0]?.message ?? 'Invalid payload' });
          return;
        }
        const session = await store.get(targetSessionId);
        if (!session) {
          sendJson(res, 404, { error: 'Session not found' });
          return;
        }
        const resolved = await resolveTurnModel(parsed.data.providerId, parsed.data.modelId);
        if (!resolved) {
          sendJson(res, 400, {
            error: 'No provider credentials configured. Open Settings to configure a model.',
          });
          return;
        }
        activeSessions.add(targetSessionId);
        try {
          const cfg = await configStore.read();
          const rawSummaryModel = await resolveSummaryModelPort({
            summaryModel: cfg.compaction?.summaryModel,
            config: cfg,
            configStore,
            credentialStore,
            authContext,
            extraProviders,
          });
          const compactModel = rawSummaryModel ? limiter.wrap(rawSummaryModel) : resolved.port;
          const result = await compactHistory({
            model: compactModel,
            system: session.systemPrompt,
            messages: session.messages,
            contextWindowTokens: resolved.limits.contextWindowTokens,
            ...(parsed.data.focus ? { focusInstruction: parsed.data.focus } : {}),
            ...(session.anchor ? { anchor: session.anchor } : {}),
            signal: AbortSignal.timeout(90_000),
            generateId: () => randomUUID(),
          });
          if (result.kind === 'applied') {
            await store.append(targetSessionId, [result.marker]);
            sendJson(res, 200, {
              kind: 'applied',
              before: result.before,
              after: result.after,
              savedTokens: result.savedTokens,
              compactedMessages: result.compactedMessages,
              summary: result.summary,
            });
          } else if (result.kind === 'skipped') {
            sendJson(res, 200, result);
          } else {
            sendJson(res, 502, {
              error: result.kind === 'failed' ? result.reason : 'Compaction aborted',
            });
          }
        } finally {
          activeSessions.delete(targetSessionId);
        }
        return;
      }

      const getSessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(url.pathname);
      if (method === 'GET' && getSessionMatch?.[1]) {
        const session = await store.get(decodeURIComponent(getSessionMatch[1]));
        if (!session) {
          sendJson(res, 404, { error: 'Session not found' });
          return;
        }
        const windowTokens = await resolveContextWindowTokens(
          url.searchParams.get('providerId') ?? undefined,
          url.searchParams.get('modelId') ?? undefined,
        );
        const contextUsage = estimateContextUsage({
          system: session.systemPrompt,
          messages: session.messages,
          contextWindowTokens: windowTokens,
          ...(session.anchor ? { anchor: session.anchor } : {}),
        });
        const activeRunId = activeRunBySession.get(session.id) ?? null;
        const pendingUser = activeUserMessageBySession.get(session.id);
        const hasPersistedPendingUser =
          pendingUser !== undefined && session.messages.some((m) => m.id === pendingUser.id);
        sendJson(res, 200, {
          id: session.id,
          title: session.title,
          ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
          ...(session.forkedFromMessageId
            ? { forkedFromMessageId: session.forkedFromMessageId }
            : {}),
          messages: session.messages,
          contextUsage,
          activeRunId,
          ...(activeRunId && pendingUser && !hasPersistedPendingUser
            ? { pendingUserMessage: pendingUser }
            : {}),
          updatedAt: session.updatedAt,
        });
        return;
      }

      const deleteSessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(url.pathname);
      if (method === 'DELETE' && deleteSessionMatch?.[1]) {
        const targetSessionId = decodeURIComponent(deleteSessionMatch[1]);
        if (activeSessions.has(targetSessionId)) {
          sendJson(res, 409, { error: `Session "${targetSessionId}" has an active run.` });
          return;
        }
        sessionRulesBySession.delete(targetSessionId);
        await Promise.all([
          store.clear(targetSessionId),
          checkpointStore.clearSession(targetSessionId).catch(() => {}),
        ]);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'POST' && url.pathname === '/api/chat') {
        const parsed = chatRequestSchema.safeParse(await readJsonBody(req));
        if (!parsed.success) {
          sendJson(res, 400, { error: parsed.error.issues[0]?.message ?? 'Invalid request' });
          return;
        }
        const started = await startTurn(parsed.data);
        if (!started.ok) {
          sendJson(res, started.status, { error: started.error });
          return;
        }
        await streamAgentEventsAsSse(req, res, started.runId, started.events);
        return;
      }

      const runApprovalsMatch = /^\/api\/runs\/([^/]+)\/approvals$/.exec(url.pathname);
      if (method === 'GET' && runApprovalsMatch?.[1]) {
        const runId = decodeURIComponent(runApprovalsMatch[1]);
        const queue = approvalQueuesByRun.get(runId);
        sendJson(res, 200, { approvals: queue ? queue.getPendingApprovals() : [] });
        return;
      }

      const resolveApprovalMatch = /^\/api\/runs\/([^/]+)\/approvals\/([^/]+)$/.exec(url.pathname);
      if (method === 'POST' && resolveApprovalMatch?.[1] && resolveApprovalMatch[2]) {
        const runId = decodeURIComponent(resolveApprovalMatch[1]);
        const approvalId = decodeURIComponent(resolveApprovalMatch[2]);
        const parsed = approvalDecisionSchema.safeParse(await readJsonBody(req));
        if (!parsed.success) {
          sendJson(res, 400, { error: parsed.error.issues[0]?.message ?? 'Invalid payload' });
          return;
        }
        const queue = approvalQueuesByRun.get(runId);
        if (!queue) {
          sendJson(res, 404, { error: 'Pending approval not found' });
          return;
        }
        const outcome = await queue.resolveApproval(approvalId, parsed.data.decision);
        if (!outcome.found) {
          sendJson(res, 404, { error: 'Pending approval not found' });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          runId,
          approvalId,
          decision: outcome.decision,
          ...(outcome.rule ? { rule: outcome.rule } : {}),
        });
        return;
      }

      const streamMatch = /^\/api\/runs\/([^/]+)\/stream$/.exec(url.pathname);
      if (method === 'GET' && streamMatch?.[1]) {
        const runId = decodeURIComponent(streamMatch[1]);
        const attached = registry.attachResult?.(runId);
        if (!attached || attached.status === 'not_found') {
          sendJson(res, 404, { code: 'NOT_FOUND' });
          return;
        }
        if (attached.status === 'degraded') {
          sendJson(res, 409, { code: 'BROADCAST_ATTACH_DEGRADED' });
          return;
        }
        await streamAgentEventsAsSse(req, res, runId, attached.stream.events);
        return;
      }

      const stopMatch = /^\/api\/runs\/([^/]+)\/stop$/.exec(url.pathname);
      if (method === 'POST' && stopMatch?.[1]) {
        req.resume();
        const runId = decodeURIComponent(stopMatch[1]);
        const aborted = registry.abort(runId, new Error('Stopped by user'));
        if (aborted) {
          sendJson(res, 200, { aborted: true, stopped: true, remote: false });
          return;
        }
        if (options.cancelBus) {
          const remoteAcked = await options.cancelBus.requestStop(runId);
          sendJson(res, remoteAcked ? 200 : 404, {
            aborted: remoteAcked,
            stopped: remoteAcked,
            remote: true,
          });
          return;
        }
        sendJson(res, 404, { aborted: false, stopped: false, remote: false });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (error) {
      if (error instanceof HttpRequestError) {
        sendJson(res, error.status, { error: error.message });
        return;
      }
      sendJson(res, 500, { error: error instanceof Error ? error.message : 'Internal error' });
    }
  });

  return {
    server,
    store,
    checkpointStore,
    configStore,
    credentialStore,
    loginManager,
    registry,
    prefixDrift,
    prefixWarmth,
    csrfToken,
    close,
  };
}
