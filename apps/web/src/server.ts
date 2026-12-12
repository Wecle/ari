import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import {
  type AgentEvent,
  type AgentProfile,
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
  createBroadcastChannel,
  createConsoleLogger,
  createJsonlSessionStore,
  createModelLimiter,
  createRunRegistry,
  evaluatePermissionPolicy,
  type FlushingTelemetrySink,
  getBroadcastMetricsSnapshot,
  type HostLogger,
  loadAriSettings,
  loadProjectRules,
  PrefixDriftTracker,
  PrefixWarmthTracker,
  projectRulesPipe,
  resolveHostTelemetrySink,
  resolveVisibleStepTools,
  type SessionStore,
  summarizeToolDefs,
  type ThreadCacheSummary,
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
import { createLocalTools, type LocalToolsContext } from '@wecle/ari-tools-local';
import { createWebTools, type SearchProviderId, type WebToolsContext } from '@wecle/ari-tools-web';
import type { UIMessage } from 'ai';
import { z } from 'zod';
import { renderWebHtml } from './html';

export interface WebAgentContext extends LocalToolsContext, WebToolsContext {
  sessionId: string;
}

export interface LiveWebStream {
  runId: string;
  sessionId: string;
  events: AsyncIterable<AgentEvent>;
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
  /** Optional workspace directory enabling read-only local workspace tools (`list_dir`, `read_file`, `glob_files`, `grep_search`). */
  workspaceCwd?: string;
  /** Optional override for Ari home directory (`~/.ari`). */
  ariHome?: string;
  /** Optional connected MCP manager (status is reported on `/api/mcp/status`). */
  mcp?: McpManager;
  /** Allow mounting connected MCP tools into chat turns without interactive approval. Default `false`. */
  allowMcpTools?: boolean;
  /** Opt-in mounting of `@wecle/ari-tools-web` (`web_fetch`, `web_search`). Default `false`. */
  enableWebTools?: boolean;
  /** Optional preferred web search provider (`tavily`, `brave`, `exa`). */
  preferredSearchProvider?: SearchProviderId;
  /** Enforce layered `.ari/settings.json` permission rules before tool execution. Default `true`. */
  enablePermissionPolicy?: boolean;
  /** Optional kernel hooks (e.g. `beforeToolCall` approval policy). */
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

class HttpRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true;
  try {
    const parsed = new URL(`http://${hostHeader}`);
    return (
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '[::1]'
    );
  } catch {
    return false;
  }
}

function isLoopbackOrigin(originHeader: string): boolean {
  try {
    const parsed = new URL(originHeader);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === '127.0.0.1' ||
        parsed.hostname === 'localhost' ||
        parsed.hostname === '[::1]')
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
  configStore: ConfigStore;
  credentialStore: CredentialStore;
  loginManager: LoginManager;
  registry: ReturnType<typeof createRunRegistry<LiveWebStream>>;
  prefixDrift: PrefixDriftTracker;
  prefixWarmth: PrefixWarmthTracker;
  csrfToken: string;
} {
  const logger = options.logger ?? createConsoleLogger('ari-web');
  const ariHome = options.ariHome ?? resolveAriHome();
  const store = options.store ?? createJsonlSessionStore({ dir: join(ariHome, 'sessions') });
  const configStore = options.configStore ?? new FileConfigStore(defaultConfigFilePath(ariHome));
  const credentialStore =
    options.credentialStore ?? new FileCredentialStore(defaultAuthFilePath(ariHome));
  const authContext = options.authContext ?? createNodeAuthContext({ ariHome });
  const extraProviders = options.extraProviders ?? [];
  const loginManager = new LoginManager(credentialStore, configStore);
  const csrfToken = randomBytes(24).toString('hex');
  const renderedHtml = renderWebHtml(csrfToken);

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
  const workspaceCwd = options.workspaceCwd ?? process.cwd();

  const buildTools = (preferredSearchProvider?: SearchProviderId): ToolDef<WebAgentContext>[] => {
    const base: ToolDef<WebAgentContext>[] = options.tools
      ? [...options.tools]
      : [
          timeTool,
          ...(options.workspaceCwd
            ? (createLocalTools({
                includeWrite: false,
                includeBash: false,
              }) as unknown as ToolDef<WebAgentContext>[])
            : []),
        ];
    const webTools: ToolDef<WebAgentContext>[] = options.enableWebTools
      ? (createWebTools({
          ...(preferredSearchProvider ? { preferredSearchProvider } : {}),
        }) as unknown as ToolDef<WebAgentContext>[])
      : [];
    const mcpTools =
      options.allowMcpTools && options.mcp
        ? options.mcp.toKernelTools<WebAgentContext>({ exposure: 'deferred' })
        : [];
    return [...base, ...webTools, ...mcpTools];
  };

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

    const [config, projectRules, settings] = await Promise.all([
      configStore.read(),
      loadProjectRules({ cwd: workspaceCwd, ariHome }),
      loadAriSettings({ cwd: workspaceCwd, ariHome }),
    ]);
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
    const tools = buildTools(options.preferredSearchProvider ?? settings.webSearchProvider);
    const toolSummaries = summarizeToolDefs(tools);
    const reasoningReplay = resolveReasoningReplay({
      providerId: resolved.providerId,
      wireApi: resolved.wireApi,
      modelId: resolved.modelId,
      override: options.reasoningReplay,
    });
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
      maxSteps: pickPositiveInt(config.budget?.maxSteps, 12),
      maxToolCalls: pickPositiveInt(config.budget?.maxToolCalls, 30),
      maxTotalTokens: pickPositiveInt(config.budget?.maxTotalTokens, defaultMaxTotalTokens),
      maxWallMs: pickPositiveInt(config.budget?.maxWallMs, 180_000),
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
            render: () => 'You are Ari, a helpful web assistant running on @wecle/ari-kernel.',
          },
        ],
        session: [
          toolCatalogPipe(tools),
          ...(options.skills ? [skillCatalogPipe(options.skills)] : []),
          projectRulesPipe(projectRules),
        ],
      },
    };

    const effectiveHooks: Hooks<WebAgentContext> | undefined =
      options.enablePermissionPolicy === false
        ? options.hooks
        : {
            ...options.hooks,
            async beforeToolCall(call) {
              const evalRes = evaluatePermissionPolicy(settings.entries, {
                toolName: call.toolName,
                input: call.input,
                cwd: call.ctx.cwd,
                readOnly: false,
                autoApprove: false,
              });
              if (evalRes.decision === 'deny') {
                return { type: 'deny', reason: evalRes.reason };
              }
              if (options.hooks?.beforeToolCall) {
                return options.hooks.beforeToolCall(call);
              }
              if (evalRes.decision === 'ask') {
                return {
                  type: 'deny',
                  reason: `${evalRes.reason} (Headless Web server requires an explicit allow rule in ~/.ari/settings.json).`,
                };
              }
              return { type: 'allow' };
            },
          };

    const profile: AgentProfile<WebAgentContext> = {
      name: 'ari-web',
      model: resolved.port,
      modelLabel: resolved.label,
      tools,
      ...(options.skills ? { skills: options.skills } : {}),
      ...(effectiveHooks ? { hooks: effectiveHooks } : {}),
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
    let runId: string;
    let controller: AbortController;
    let channel: ReturnType<typeof createBroadcastChannel<AgentEvent>>;
    let primary: AsyncIterable<AgentEvent> | null;
    const ctx: WebAgentContext = {
      sessionId: args.sessionId,
      cwd: workspaceCwd,
      resolveEnv: async (name) => (await authContext.env(name))?.value,
      checkUrlPermission: async (targetUrl) => {
        if (options.enablePermissionPolicy === false) return { allowed: true };
        const evalRes = evaluatePermissionPolicy(settings.entries, {
          toolName: 'web_fetch',
          input: { url: targetUrl.toString() },
          cwd: workspaceCwd,
          readOnly: false,
          autoApprove: false,
        });
        return { allowed: evalRes.decision === 'allow', reason: evalRes.reason };
      },
    };
    try {
      session = await store.get(args.sessionId);
      if (!session) {
        const system = buildSystemPrompt(profile.prompt, ctx);
        session = await store.create(args.sessionId, system);
      }

      runId = randomUUID();
      controller = new AbortController();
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
    } catch (error) {
      activeSessions.delete(args.sessionId);
      throw error;
    }

    const userMessage: UIMessage = {
      id: randomUUID(),
      role: 'user',
      parts: [{ type: 'text', text: args.text }],
    };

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
      if (!isLoopbackHostHeader(req.headers.host)) {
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
        if (typeof origin === 'string' && !isLoopbackOrigin(origin)) {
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
            updatedAt: s.updatedAt,
          })),
        );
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
          sharedPrefixWarm,
          ...(meta ? { reasoningReplay: meta.reasoningReplay } : {}),
        });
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
        sendJson(res, 200, {
          id: session.id,
          title: session.title,
          ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
          ...(session.forkedFromMessageId
            ? { forkedFromMessageId: session.forkedFromMessageId }
            : {}),
          messages: session.messages,
          contextUsage,
          updatedAt: session.updatedAt,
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

      const deleteSessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(url.pathname);
      if (method === 'DELETE' && deleteSessionMatch?.[1]) {
        await store.clear(decodeURIComponent(deleteSessionMatch[1]));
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
        const runId = decodeURIComponent(stopMatch[1]);
        const aborted = registry.abort(runId, new Error('Stopped by user'));
        sendJson(res, aborted ? 200 : 404, { aborted });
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
    configStore,
    credentialStore,
    loginManager,
    registry,
    prefixDrift,
    prefixWarmth,
    csrfToken,
  };
}
