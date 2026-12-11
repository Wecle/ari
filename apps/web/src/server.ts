import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import {
  type AgentEvent,
  type AgentProfile,
  buildSystemPrompt,
  fromAiSdk,
  type ModelPort,
  runTurn,
  type SkillProvider,
  skillCatalogPipe,
  type ToolDef,
  toolCatalogPipe,
  toUiMessageStream,
} from '@wecle/ari-kernel';
import {
  createBroadcastChannel,
  createConsoleLogger,
  createMemorySessionStore,
  createModelLimiter,
  createRunRegistry,
  getBroadcastMetricsSnapshot,
  type HostLogger,
  PrefixDriftTracker,
  type SessionStore,
  summarizeToolDefs,
} from '@wecle/ari-runtime';
import {
  type AuthContext,
  type ConfigStore,
  type CredentialStore,
  createNodeAuthContext,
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
} from '@wecle/ari-runtime/auth';
import type { UIMessage } from 'ai';
import { z } from 'zod';
import { WEB_HTML } from './html';

export interface WebAgentContext {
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
  tools?: ToolDef<WebAgentContext>[];
  skills?: SkillProvider<WebAgentContext>;
  store?: SessionStore;
  configStore?: ConfigStore;
  credentialStore?: CredentialStore;
  authContext?: AuthContext;
  extraProviders?: readonly ProviderDefinition[];
  logger?: HostLogger;
  maxConcurrentModelCalls?: number;
}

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
  value: z.string().min(1),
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

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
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

export function createAriWebServer(options: CreateWebServerOptions = {}): {
  server: Server;
  store: SessionStore;
  configStore: ConfigStore;
  credentialStore: CredentialStore;
  loginManager: LoginManager;
  registry: ReturnType<typeof createRunRegistry<LiveWebStream>>;
  prefixDrift: PrefixDriftTracker;
} {
  const logger = options.logger ?? createConsoleLogger('ari-web');
  const ariHome = resolveAriHome();
  const store = options.store ?? createMemorySessionStore();
  const configStore = options.configStore ?? new FileConfigStore(defaultConfigFilePath(ariHome));
  const credentialStore =
    options.credentialStore ?? new FileCredentialStore(defaultAuthFilePath(ariHome));
  const authContext = options.authContext ?? createNodeAuthContext({ ariHome });
  const extraProviders = options.extraProviders ?? [];
  const loginManager = new LoginManager(credentialStore, configStore);

  const limiter = createModelLimiter(options.maxConcurrentModelCalls ?? 8);
  const registry = createRunRegistry<LiveWebStream>({ logger });
  const prefixDrift = new PrefixDriftTracker();
  const tools = options.tools ?? [timeTool];
  const toolSummaries = summarizeToolDefs(tools);

  const basePrompt: AgentProfile<WebAgentContext>['prompt'] = {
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
      ],
    },
  };

  async function resolveTurnModel(providerId?: string, modelId?: string) {
    if (options.model) {
      return {
        port: limiter.wrap(options.model),
        label: options.modelLabel ?? 'custom',
      };
    }
    const active = await resolveActiveModel(configStore, credentialStore, authContext, {
      providerId,
      modelId,
      extraProviders,
    });
    if (!active) return null;
    const client = createOpenAICompatible({
      name: active.provider.id,
      apiKey: active.auth.auth.apiKey,
      baseURL: active.auth.auth.baseUrl ?? active.provider.baseURL,
      ...(active.auth.auth.headers ? { headers: active.auth.auth.headers } : {}),
    });
    return {
      port: limiter.wrap(fromAiSdk(client.chatModel(active.modelId))),
      label: `${active.provider.id}/${active.modelId}`,
    };
  }

  async function startTurn(args: {
    sessionId: string;
    text: string;
    providerId?: string;
    modelId?: string;
    explicitSkills?: string[];
  }) {
    const resolved = await resolveTurnModel(args.providerId, args.modelId);
    if (!resolved) {
      return {
        ok: false as const,
        status: 400,
        error:
          'No provider credentials configured. Open Settings to save an API key or sign in with OAuth.',
      };
    }

    const profile: AgentProfile<WebAgentContext> = {
      name: 'ari-web',
      model: resolved.port,
      modelLabel: resolved.label,
      tools,
      ...(options.skills ? { skills: options.skills } : {}),
      prompt: basePrompt,
      limits: {
        contextWindowTokens: 128_000,
        maxOutputTokensPerStep: 8_192,
      },
      budget: {
        maxSteps: 12,
        maxToolCalls: 30,
        maxTotalTokens: 150_000,
        maxWallMs: 180_000,
      },
      generateId: () => randomUUID(),
    };

    const ctx: WebAgentContext = { sessionId: args.sessionId };
    let session = await store.get(args.sessionId);
    if (!session) {
      const system = buildSystemPrompt(profile.prompt, ctx);
      session = await store.create(args.sessionId, system);
    }

    const runId = randomUUID();
    const controller = new AbortController();
    const channel = createBroadcastChannel<AgentEvent>();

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

    const primary = channel.subscribe();
    if (!primary) {
      registry.unregister(runId);
      throw new Error('Failed to open primary broadcast subscriber.');
    }

    prefixDrift.observe({
      threadId: args.sessionId,
      runId,
      system: session.systemPrompt,
      tools: [...toolSummaries.values()],
      pinnedContexts: {},
    });

    const userMessage: UIMessage = {
      id: randomUUID(),
      role: 'user',
      parts: [{ type: 'text', text: args.text }],
    };

    void (async () => {
      const appended: UIMessage[] = [userMessage];
      let anchor = session.anchor;
      try {
        const gen = runTurn({
          profile,
          ctx,
          system: session.systemPrompt,
          history: session.messages,
          userMessage,
          ...(args.explicitSkills?.length ? { explicitSkills: args.explicitSkills } : {}),
          ...(anchor ? { initialAnchor: anchor } : {}),
          signal: controller.signal,
          runId,
        });
        let next = await gen.next();
        while (!next.done) {
          const event = next.value;
          channel.push(event);
          if (event.type === 'step_end') {
            appended.push(...event.messages);
            const assistant = [...event.messages].reverse().find((m) => m.role === 'assistant');
            if (assistant && event.usage.inputTokens > 0) {
              anchor = {
                tokens: event.usage.inputTokens + event.usage.outputTokens,
                afterMessageId: assistant.id,
              };
            }
          }
          next = await gen.next();
        }
        await store.append(args.sessionId, appended, anchor);
      } catch (error) {
        logger.error('[ari-web] turn execution failed', {
          runId,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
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
      if (method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(WEB_HTML);
        return;
      }

      if (method === 'GET' && url.pathname === '/api/health') {
        sendJson(res, 200, {
          status: 'ok',
          activeRuns: registry.size(),
          broadcastMetrics: getBroadcastMetricsSnapshot(),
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
        // Give the loopback server a tick to bind and emit its initial auth_url notice.
        await new Promise((resolve) => setTimeout(resolve, 40));
        sendJson(res, 200, loginManager.get(attempt.attemptId) ?? attempt);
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
            messageCount: s.messages.length,
            updatedAt: s.updatedAt,
          })),
        );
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
      sendJson(res, 500, { error: error instanceof Error ? error.message : 'Internal error' });
    }
  });

  return { server, store, configStore, credentialStore, loginManager, registry, prefixDrift };
}
