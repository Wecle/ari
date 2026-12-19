import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { stderr, stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { runAcpStdioServer } from '@wecle/ari-acp';
import {
  type AgentEvent,
  type AgentProfile,
  type BeforeToolCallResult,
  type Budget,
  buildSystemPrompt,
  type CompactHistoryResult,
  type CompactionConfig,
  type ContextUsageSnapshot,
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
  type TurnResult,
  toolCatalogPipe,
} from '@wecle/ari-kernel';
import { loadMcpConfig, McpManager } from '@wecle/ari-mcp';
import {
  buildModelPort,
  resolveReasoningReplay,
  resolveSummaryModelPort,
  resolveToolResultMedia,
} from '@wecle/ari-providers';
import {
  type AriBudgetConfig,
  type AriCompactionConfig,
  type CustomAgentDefinition,
  composeHooks,
  createDelegateAgentTool,
  createExploreSubagentTool,
  createJsonlSessionStore,
  createSettingsHooksAdapter,
  evaluatePermissionPolicy,
  type FlushingTelemetrySink,
  getDefaultPrefixDriftTracker,
  getDefaultPrefixWarmthTracker,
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
  resolveHostTelemetrySink,
  resolveVisibleStepTools,
  type SessionStore,
  saveLocalPermissionRule,
  summarizeToolDefs,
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
  isMutatingLocalTool,
} from '@wecle/ari-tools-local';
import { createWebTools, type SearchProviderId } from '@wecle/ari-tools-web';
import { startAriWebDaemon } from '@wecle/ari-web';
import type { UIMessage } from 'ai';
import { printAuthStatus, runInteractiveLogin } from './auth-flow';
import { formatCliHelp, parseCliArgs, parseModelOverride } from './cli-args';
import { runPrintMode } from './print-mode';
import { builtinTuiTools, type TuiContext } from './tools';
import { formatCacheHudSection, runFullscreenTui, type TuiCacheHudMetrics } from './ui/app';

export const ARI_TUI_VERSION = '0.2.0';
export const TUI_CONTEXT_WINDOW_TOKENS = DEFAULT_CONTEXT_WINDOW_TOKENS;

export interface CreateTuiProfileOptions {
  model: ModelPort;
  modelLabel?: string;
  providerId?: string;
  modelId?: string;
  reasoningReplay?: ReasoningReplay;
  budget?: AriBudgetConfig;
  compactionConfig?: AriCompactionConfig;
  summaryModel?: ModelPort;
  isSharedPrefixWarm?: () => boolean;
  telemetry?: TelemetrySink;
  extraTools?: ToolDef<TuiContext>[];
  skills?: SkillProvider<TuiContext>;
  projectRules?: ProjectRulesBundle;
  limits?: { contextWindowTokens: number; maxOutputTokensPerStep: number };
  wireApi?: WireApi;
  readOnly?: boolean;
  includeWebTools?: boolean;
  includeSubagent?: boolean;
  subagentModel?:
    | ModelPort
    | ((ctx: TuiContext) => Promise<ResolvedSubagentModel> | ResolvedSubagentModel);
  customAgents?: readonly CustomAgentDefinition[];
  customAgentModel?:
    | ModelPort
    | ((
        ctx: TuiContext,
        modelOverride?: string,
      ) => Promise<ResolvedSubagentModel> | ResolvedSubagentModel);
  interactivePermissions?: boolean;
  settings?:
    | Pick<LoadedAriSettings, 'hooks'>
    | (() => Pick<LoadedAriSettings, 'hooks'> | undefined);
  externalHooks?: Hooks<TuiContext>;
  cwd?: string;
  sessionId?: string;
  preferredSearchProvider?: SearchProviderId;
  evaluateToolPermission?: (
    toolName: string,
    input: unknown,
    ctx: TuiContext,
    options?: { headless?: boolean },
  ) => Promise<BeforeToolCallResult>;
  confirmTool?: (toolName: string, input: unknown) => Promise<boolean>;
  denyReason?: string;
}

function pickPositiveInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback;
}

function inferProviderAndModel(input: {
  providerId?: string;
  modelId?: string;
  modelLabel?: string;
}): { providerId?: string; modelId?: string } {
  if (input.providerId || input.modelId) {
    return {
      ...(input.providerId ? { providerId: input.providerId } : {}),
      ...(input.modelId ? { modelId: input.modelId } : {}),
    };
  }
  const label = input.modelLabel?.trim();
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

export function createTuiProfile(options: CreateTuiProfileOptions): AgentProfile<TuiContext> {
  const baseTools: ToolDef<TuiContext>[] = options.readOnly
    ? (createLocalTools({
        includeWrite: false,
        includeBash: false,
      }) as unknown as ToolDef<TuiContext>[])
    : builtinTuiTools;

  const webTools: ToolDef<TuiContext>[] = options.includeWebTools
    ? (createWebTools({
        ...(options.preferredSearchProvider
          ? { preferredSearchProvider: options.preferredSearchProvider }
          : {}),
      }) as unknown as ToolDef<TuiContext>[])
    : [];

  const limits = options.limits ?? {
    contextWindowTokens: DEFAULT_CONTEXT_WINDOW_TOKENS,
    maxOutputTokensPerStep: DEFAULT_MAX_OUTPUT_TOKENS_PER_STEP,
  };
  const wireApi = options.wireApi ?? 'chat-completions';
  const inferred = inferProviderAndModel(options);
  const reasoningReplay = resolveReasoningReplay({
    providerId: inferred.providerId,
    wireApi,
    modelId: inferred.modelId,
    override: options.reasoningReplay,
  });

  const evalPermission = options.evaluateToolPermission;
  const exploreTool: ToolDef<TuiContext> | null = options.includeSubagent
    ? createExploreSubagentTool<TuiContext>({
        model: options.subagentModel ?? options.model,
        ...(options.modelLabel ? { modelLabel: options.modelLabel } : {}),
        ...(inferred.providerId ? { providerId: inferred.providerId } : {}),
        ...(inferred.modelId ? { modelId: inferred.modelId } : {}),
        wireApi,
        reasoningReplay,
        ...(options.telemetry ? { telemetry: options.telemetry } : {}),
        tools: [...baseTools, ...webTools],
        ...(options.projectRules ? { projectRules: options.projectRules } : {}),
        ...(evalPermission
          ? {
              checkToolPermission: (toolName, input, ctx) =>
                evalPermission(toolName, input, ctx, { headless: true }),
            }
          : {}),
      })
    : null;

  const extraTools = options.readOnly ? [] : (options.extraTools ?? []);
  const availableCustomAgents =
    options.includeSubagent && options.customAgents
      ? options.readOnly
        ? options.customAgents.filter((a) => a.readOnly !== false)
        : options.customAgents
      : [];
  const delegateAgentTool: ToolDef<TuiContext> | null =
    availableCustomAgents.length > 0 && !extraTools.some((t) => t.name === 'delegate_agent')
      ? createDelegateAgentTool<TuiContext>({
          agents: availableCustomAgents,
          model: options.customAgentModel ?? options.subagentModel ?? options.model,
          ...(options.modelLabel ? { modelLabel: options.modelLabel } : {}),
          ...(inferred.providerId ? { providerId: inferred.providerId } : {}),
          ...(inferred.modelId ? { modelId: inferred.modelId } : {}),
          wireApi,
          reasoningReplay,
          ...(options.telemetry ? { telemetry: options.telemetry } : {}),
          tools: [...baseTools, ...webTools, ...extraTools],
          ...(options.projectRules ? { projectRules: options.projectRules } : {}),
          ...(evalPermission
            ? {
                checkToolPermission: evalPermission,
                interactivePermissions: options.interactivePermissions ?? false,
              }
            : {}),
        })
      : null;

  const tools: ToolDef<TuiContext>[] = [
    ...baseTools,
    ...webTools,
    ...(exploreTool ? [exploreTool] : []),
    ...(delegateAgentTool ? [delegateAgentTool] : []),
    ...extraTools,
  ];

  const permissionHooks: Hooks<TuiContext> = {
    async beforeToolCall(call) {
      if (options.evaluateToolPermission) {
        return options.evaluateToolPermission(call.toolName, call.input, call.ctx, {
          headless: false,
        });
      }
      const needsApproval =
        isMutatingLocalTool(call.toolName) ||
        call.toolName.startsWith('mcp__') ||
        call.toolName === 'web_fetch' ||
        call.toolName === 'web_search';
      if (!needsApproval || !options.confirmTool) return { type: 'allow' };
      const approved = await options.confirmTool(call.toolName, call.input);
      return approved
        ? { type: 'allow' }
        : { type: 'deny', reason: options.denyReason ?? 'User rejected tool call.' };
    },
  };

  const settingsOpt = options.settings;
  const settingsHooksAdapter = settingsOpt
    ? createSettingsHooksAdapter<TuiContext>({
        settings: typeof settingsOpt === 'function' ? () => settingsOpt() : settingsOpt,
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      })
    : undefined;
  const hooks: Hooks<TuiContext> =
    settingsHooksAdapter || options.externalHooks
      ? composeHooks<TuiContext>(permissionHooks, settingsHooksAdapter, options.externalHooks)
      : permissionHooks;

  const defaultMaxTotalTokens = Math.max(250_000, limits.contextWindowTokens * 4);
  const budget: Budget = {
    maxSteps: pickPositiveInt(options.budget?.maxSteps, 20),
    maxToolCalls: pickPositiveInt(options.budget?.maxToolCalls, 60),
    maxTotalTokens: pickPositiveInt(options.budget?.maxTotalTokens, defaultMaxTotalTokens),
    maxWallMs: pickPositiveInt(options.budget?.maxWallMs, 300_000),
  };

  const sharedPrefixEnabled = options.compactionConfig?.sharedPrefix !== false;
  const compaction: CompactionConfig = supportsDefaultSummaryCompaction(limits)
    ? {
        summary: {
          ...(options.summaryModel ? { model: options.summaryModel } : {}),
          ...(sharedPrefixEnabled
            ? {
                sharedPrefix: {
                  isWarm: options.isSharedPrefixWarm ?? (() => false),
                },
              }
            : {}),
        },
      }
    : { summary: false };

  return {
    name: 'ari-tui',
    model: options.model,
    ...(options.modelLabel ? { modelLabel: options.modelLabel } : {}),
    tools,
    ...(options.skills ? { skills: options.skills } : {}),
    prompt: {
      system: {
        static: [
          {
            id: 'identity',
            render: () =>
              options.readOnly
                ? 'You are Ari, a terminal coding assistant running in read-only mode. Inspect files with read_file/glob_files/grep_search and provide clear, accurate answers.'
                : 'You are Ari, a capable terminal coding and operations assistant. Inspect files with read_file/glob_files/grep_search, make surgical edits with edit_file or write_file, run commands with bash, and load MCP tools via tool_search when needed.',
          },
        ],
        session: [
          toolCatalogPipe(tools),
          ...(options.skills ? [skillCatalogPipe(options.skills)] : []),
          ...(options.projectRules ? [projectRulesPipe(options.projectRules)] : []),
        ],
      },
    },
    limits,
    compaction,
    toolResultMedia: resolveToolResultMedia(wireApi),
    reasoningReplay,
    budget,
    hooks,
    ...(options.telemetry ? { telemetry: options.telemetry } : {}),
    generateId: () => randomUUID(),
  };
}

export interface BuildTuiCacheHudMetricsInput {
  sessionId: string;
  prefixDrift: PrefixDriftTracker;
  prefixWarmth?: PrefixWarmthTracker;
  modelKey?: string | null;
  reasoningReplay?: ReasoningReplay;
  sharedPrefixEnabled?: boolean;
  warmTtlMs?: number;
}

export function buildTuiCacheHudMetrics(
  input: BuildTuiCacheHudMetricsInput,
): TuiCacheHudMetrics | null {
  const summary = input.prefixDrift.getThreadSummary(input.sessionId);
  if (!summary) return null;
  const sharedPrefixWarm =
    input.sharedPrefixEnabled === false
      ? undefined
      : input.prefixWarmth && input.modelKey
        ? input.prefixWarmth.isWarm(input.sessionId, input.modelKey, input.warmTtlMs)
        : false;
  return {
    stepsObserved: summary.stepsObserved,
    withinTurnDrifts: summary.withinTurnDrifts,
    acrossTurnDrifts: summary.acrossTurnDrifts,
    lastDriftedComponents: summary.lastDriftedComponents,
    ...(summary.currentHashes ? { currentHashes: summary.currentHashes } : {}),
    totals: summary.totals,
    cacheHitRatio: summary.cacheHitRatio,
    ...(input.reasoningReplay ? { reasoningReplay: input.reasoningReplay } : {}),
    ...(sharedPrefixWarm !== undefined ? { sharedPrefixWarm } : {}),
  };
}

export async function runTuiTurn(args: {
  profile: AgentProfile<TuiContext>;
  store: SessionStore;
  sessionId: string;
  ctx: TuiContext;
  text: string;
  extraContextText?: string;
  checkpointStore?: FileCheckpointStore;
  explicitSkills?: string[];
  headless?: boolean;
  prefixDrift?: PrefixDriftTracker;
  prefixWarmth?: PrefixWarmthTracker;
  telemetry?: TelemetrySink;
  signal: AbortSignal;
  onEvent?: (event: AgentEvent) => void;
  onContextUsage?: (usage: ContextUsageSnapshot) => void;
}): Promise<TurnResult> {
  let session = await args.store.get(args.sessionId);
  if (!session) {
    const system = buildSystemPrompt(args.profile.prompt, args.ctx);
    session = await args.store.create(args.sessionId, system);
  }

  const parts: UIMessage['parts'] = [];
  if (args.extraContextText) {
    parts.push({
      type: 'data-context',
      data: { text: args.extraContextText },
    } as unknown as UIMessage['parts'][number]);
  }
  parts.push({ type: 'text', text: args.text });

  const userMessage: UIMessage = {
    id: randomUUID(),
    role: 'user',
    parts,
  };

  const turnCtx: TuiContext =
    args.checkpointStore && !args.ctx.checkpoint
      ? {
          ...args.ctx,
          checkpoint: args.checkpointStore.beginTurn(args.sessionId, userMessage.id, args.ctx.cwd),
        }
      : args.ctx;

  const effectiveProfile: AgentProfile<TuiContext> =
    args.telemetry && !args.profile.telemetry
      ? { ...args.profile, telemetry: args.telemetry }
      : args.profile;
  const activeTelemetry = effectiveProfile.telemetry;
  const tracker = args.prefixDrift ?? getDefaultPrefixDriftTracker();
  const warmth = args.prefixWarmth ?? getDefaultPrefixWarmthTracker();
  const toolSummaries = summarizeToolDefs(effectiveProfile.tools);
  const modelKey = effectiveProfile.modelLabel ?? effectiveProfile.name;
  const runId = randomUUID();

  let userPersisted = false;
  let lastAnchor = session.anchor;
  const allMessages: UIMessage[] = [...session.messages];

  try {
    const gen = runTurn({
      profile: effectiveProfile,
      ctx: turnCtx,
      system: session.systemPrompt,
      history: projectCompactedHistory(session.messages),
      userMessage,
      ...(args.explicitSkills?.length ? { explicitSkills: args.explicitSkills } : {}),
      ...(args.headless !== undefined ? { headless: args.headless } : {}),
      ...(lastAnchor ? { initialAnchor: lastAnchor } : {}),
      signal: args.signal,
      runId,
    });

    let next = await gen.next();
    while (!next.done) {
      const event = next.value;
      if (event.type === 'step_end') {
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
          effectiveProfile.tools,
          toolSummaries,
          stepInputView,
          Boolean(args.headless),
        );
        tracker.observe({
          threadId: args.sessionId,
          runId,
          system: session.systemPrompt,
          tools: visibleTools,
          pinnedContexts: pinnedContextsInView(stepInputView),
        });
        tracker.recordStepUsage(args.sessionId, event.usage);
        warmth.markWarm(args.sessionId, modelKey);
        args.onEvent?.(event);
        await args.store.append(args.sessionId, batch, lastAnchor);
        args.onContextUsage?.(
          estimateContextUsage({
            system: session.systemPrompt,
            messages: allMessages,
            contextWindowTokens: effectiveProfile.limits.contextWindowTokens,
            ...(lastAnchor ? { anchor: lastAnchor } : {}),
          }),
        );
      } else {
        args.onEvent?.(event);
      }
      next = await gen.next();
    }

    return next.value;
  } finally {
    if (
      activeTelemetry &&
      'flush' in activeTelemetry &&
      typeof activeTelemetry.flush === 'function'
    ) {
      await (activeTelemetry as FlushingTelemetrySink).flush().catch(() => {});
    }
  }
}

/** Proactively summarizes a TUI session's active history and appends the compaction marker. */
export async function runTuiCompaction(args: {
  model: ModelPort;
  store: SessionStore;
  sessionId: string;
  contextWindowTokens?: number;
  focusInstruction?: string;
  signal: AbortSignal;
}): Promise<CompactHistoryResult> {
  const windowTokens = args.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
  const session = await args.store.get(args.sessionId);
  if (!session || session.messages.length === 0) {
    const emptyUsage = estimateContextUsage({
      system: session?.systemPrompt ?? '',
      messages: [],
      contextWindowTokens: windowTokens,
    });
    return {
      kind: 'skipped',
      reason: '当前会话没有可压缩的新对话内容。',
      before: emptyUsage,
      after: emptyUsage,
    };
  }

  const result = await compactHistory({
    model: args.model,
    system: session.systemPrompt,
    messages: session.messages,
    contextWindowTokens: windowTokens,
    ...(args.focusInstruction ? { focusInstruction: args.focusInstruction } : {}),
    ...(session.anchor ? { anchor: session.anchor } : {}),
    signal: args.signal,
    generateId: () => randomUUID(),
  });

  if (result.kind === 'applied') {
    await args.store.append(args.sessionId, [result.marker]);
  }
  return result;
}

async function resolveModelPort(
  configStore: ConfigStore,
  credentialStore: CredentialStore,
  authContext: AuthContext,
  override?: { providerId?: string; modelId?: string },
): Promise<{
  port: ModelPort;
  label: string;
  source: string;
  providerId: string;
  modelId: string;
  limits: { contextWindowTokens: number; maxOutputTokensPerStep: number };
  wireApi: WireApi;
} | null> {
  const active = await resolveActiveModel(configStore, credentialStore, authContext, override);
  if (!active) return null;
  return {
    port: buildModelPort(active, credentialStore, authContext),
    label: `${active.provider.id}/${active.modelId}`,
    source: active.auth.source,
    providerId: active.provider.id,
    modelId: active.modelId,
    limits: {
      contextWindowTokens: active.limits.contextWindowTokens,
      maxOutputTokensPerStep: active.limits.maxOutputTokensPerStep,
    },
    wireApi: active.auth.auth.wireApi ?? active.provider.wireApi ?? 'chat-completions',
  };
}

export async function discoverWorkspaceSkills(options: {
  cwd: string;
  ariHome?: string;
  extraDirs?: readonly string[];
}) {
  const envExtra = process.env.ARI_SKILLS_DIR
    ? [resolve(options.cwd, process.env.ARI_SKILLS_DIR)]
    : [];
  const extraDirs = [...(options.extraDirs ?? []), ...envExtra];
  return discoverSkillRegistry({
    cwd: options.cwd,
    ...(options.ariHome ? { ariHome: options.ariHome } : {}),
    ...(extraDirs.length > 0 ? { extraDirs } : {}),
  });
}

function makeSessionId(): string {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
  return `tui-${stamp}-${randomUUID().slice(0, 4)}`;
}

async function main() {
  const parsedArgs = parseCliArgs(process.argv.slice(2));
  if (!parsedArgs.ok) {
    stderr.write(`${parsedArgs.error}\n`);
    process.exitCode = 2;
    return;
  }

  const cmd = parsedArgs.command;
  if (cmd.kind === 'help') {
    stdout.write(`${formatCliHelp(ARI_TUI_VERSION)}\n`);
    return;
  }
  if (cmd.kind === 'version') {
    stdout.write(`${ARI_TUI_VERSION}\n`);
    return;
  }

  const cwd = 'cwd' in cmd && cmd.cwd ? resolve(process.cwd(), cmd.cwd) : process.cwd();
  const ariHome = resolveAriHome();
  const configStore = new FileConfigStore(defaultConfigFilePath(ariHome));
  const credentialStore = new FileCredentialStore(defaultAuthFilePath(ariHome));
  const authContext = createNodeAuthContext({ cwd, ariHome });

  if (cmd.kind === 'serve') {
    const effectiveAutoApprove = cmd.autoApprove || process.env.ARI_AUTO_APPROVE === '1';
    const daemon = await startAriWebDaemon({
      ...(cmd.port !== undefined ? { port: cmd.port } : {}),
      ...(cmd.host ? { host: cmd.host } : {}),
      cwd,
      ariHome,
      readOnly: cmd.readOnly,
      autoApprove: effectiveAutoApprove,
    });
    const mcpCount = daemon.mcp.status().filter((s) => s.status === 'connected').length;
    const modeLabel = cmd.readOnly
      ? 'read-only'
      : effectiveAutoApprove
        ? 'auto-approve'
        : 'interactive-approvals';
    console.log(
      `Ari Web listening on ${daemon.url} (cwd: ${cwd}, mode: ${modeLabel}, mcp servers: ${mcpCount})`,
    );
    console.log('Sessions are saved as JSONL under ~/.ari/sessions. Press Ctrl+C to stop.');
    await new Promise<void>((resolveStop) => {
      daemon.server.once('close', () => resolveStop());
    });
    return;
  }

  if (cmd.kind === 'acp') {
    await runAcpStdioServer({
      defaultCwd: cwd,
      ariHome,
      ...(cmd.model ? { modelOverride: cmd.model } : {}),
      readOnly: cmd.readOnly,
      autoApprove: cmd.autoApprove || process.env.ARI_AUTO_APPROVE === '1',
    });
    return;
  }

  if (cmd.kind === 'auth' || cmd.kind === 'login' || cmd.kind === 'logout') {
    const cliRl = createInterface({ input: stdin, output: stdout });
    try {
      if (cmd.kind === 'auth') {
        await printAuthStatus(configStore, credentialStore, authContext);
        return;
      }
      if (cmd.kind === 'login') {
        await runInteractiveLogin({
          rl: cliRl,
          configStore,
          credentialStore,
          providerId: cmd.providerId,
        });
        return;
      }
      const target = cmd.providerId ?? (await configStore.read()).defaultProvider;
      if (!target) {
        console.log('Specify a provider to log out, e.g. `ari logout deepseek`.');
        return;
      }
      await credentialStore.delete(target);
      console.log(`Removed stored credential for "${target}".`);
      return;
    } finally {
      cliRl.close();
    }
  }

  const mcp = new McpManager();
  let rl: ReturnType<typeof createInterface> | undefined;

  try {
    const [registry, projectRules, initialSettings] = await Promise.all([
      discoverWorkspaceSkills({ cwd, ariHome }),
      loadProjectRules({ cwd, ariHome }),
      loadAriSettings({ cwd, ariHome }),
    ]);
    const skills = registry.all().length > 0 ? createSkillProvider(registry) : undefined;
    const skillList = registry.all().map((s) => ({ name: s.name, description: s.description }));

    if (!cmd.readOnly) {
      const mcpConfig = await loadMcpConfig({ cwd, ariHome }).catch(() => ({ mcpServers: {} }));
      if (Object.keys(mcpConfig.mcpServers).length > 0) {
        await mcp.connectAll(mcpConfig.mcpServers);
      }
    }

    const store = createJsonlSessionStore({ dir: join(ariHome, 'sessions') });
    const checkpointStore = createFileCheckpointStore({ dir: join(ariHome, 'checkpoints') });
    const prefixDrift = new PrefixDriftTracker();
    const prefixWarmth = new PrefixWarmthTracker();

    // Non-interactive print / pipe mode (`ari -p "..."`)
    if (cmd.kind === 'print') {
      const controller = new AbortController();
      const onSigint = () => controller.abort(new Error('SIGINT'));
      process.once('SIGINT', onSigint);
      try {
        const exitCode = await runPrintMode({
          ...(cmd.prompt !== undefined ? { prompt: cmd.prompt } : {}),
          outputFormat: cmd.outputFormat,
          ...(cmd.model ? { modelOverride: cmd.model } : {}),
          sessionId: cmd.sessionId ?? makeSessionId(),
          autoApprove: cmd.autoApprove || process.env.ARI_AUTO_APPROVE === '1',
          readOnly: cmd.readOnly,
          cwd,
          ariHome,
          projectRules,
          settings: initialSettings,
          checkpointStore,
          includeWebTools: true,
          includeSubagent: true,
          store,
          configStore,
          credentialStore,
          authContext,
          prefixDrift,
          prefixWarmth,
          ...(cmd.readOnly ? {} : { mcp }),
          ...(skills ? { skills } : {}),
          stdin,
          stdout,
          stderr,
          signal: controller.signal,
          createProfile: createTuiProfile,
          runTurnFn: runTuiTurn,
        });
        process.exitCode = exitCode;
      } finally {
        process.off('SIGINT', onSigint);
      }
      return;
    }

    // Apply optional `--model` flag for interactive session startup
    let modelOverride: { providerId?: string; modelId?: string } | undefined;
    if (cmd.model) {
      const cfg = await configStore.read();
      modelOverride = parseModelOverride(cmd.model, cfg);
    }

    let sessionId = makeSessionId();
    let resumedExisting = false;
    if (cmd.resumeSessionId) {
      const existing = await store.get(cmd.resumeSessionId).catch(() => null);
      if (existing) {
        sessionId = existing.id;
        resumedExisting = true;
      } else {
        sessionId = cmd.resumeSessionId;
      }
    }

    const initialActive = await resolveModelPort(
      configStore,
      credentialStore,
      authContext,
      modelOverride,
    );

    if (stdin.isTTY && stdout.isTTY && process.env.ARI_PLAIN_CLI !== '1') {
      await runFullscreenTui({
        version: ARI_TUI_VERSION,
        cwd,
        ariHome,
        initialRules: projectRules,
        initialSettings,
        checkpointStore,
        readOnly: cmd.readOnly,
        store,
        configStore,
        credentialStore,
        authContext,
        prefixDrift,
        prefixWarmth,
        mcp,
        ...(skills ? { skills } : {}),
        skillList,
        initialSessionId: sessionId,
        initialAutoApprove: cmd.autoApprove || process.env.ARI_AUTO_APPROVE === '1',
        contextWindowTokens:
          initialActive?.limits.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS,
        createProfile: (profileOpts) =>
          createTuiProfile({
            ...profileOpts,
            ...(cmd.readOnly ? { readOnly: true } : {}),
          }),
        runTurnFn: runTuiTurn,
        runCompactFn: runTuiCompaction,
        makeSessionId,
      });
      return;
    }

    const plainRl = createInterface({ input: stdin, output: stdout });
    rl = plainRl;
    const approveAllForSession = cmd.autoApprove || process.env.ARI_AUTO_APPROVE === '1';
    let currentRules = projectRules;
    let currentSettings = initialSettings;
    const sessionRules: { action: PermissionAction; raw: string }[] = [];
    const reloadPlainSettings = async () => {
      currentSettings = await loadAriSettings({ cwd, ariHome, sessionRules });
    };

    let current = initialActive;
    if (!current) {
      console.log('No API key or OAuth login found yet. Starting first-time setup...');
      const configured = await runInteractiveLogin({ rl, configStore, credentialStore });
      if (!configured) {
        console.log('No provider configured. Run `/login` anytime to configure.');
        return;
      }
      current = await resolveModelPort(configStore, credentialStore, authContext);
    }

    if (cmd.resumeSessionId) {
      if (resumedExisting) {
        console.log(`Resumed session "${sessionId}".`);
      } else {
        console.log(
          `Session "${cmd.resumeSessionId}" not found; starting a new session "${sessionId}".`,
        );
      }
    }
    const mcpStatuses = mcp.status();
    const mcpToolCount = mcpStatuses.reduce((sum, s) => sum + s.toolCount, 0);

    console.log(
      `Ari TUI ready (${current ? `${current.label} via ${current.source}` : 'unconfigured'}, session: ${sessionId}, cwd: ${cwd}, rules: ${currentRules.files.length}, skills: ${registry.all().length}, mcp: ${mcpStatuses.filter((s) => s.status === 'connected').length} servers / ${mcpToolCount} tools)`,
    );
    console.log(
      'Commands: /login, /logout, /model, /auth, /rules, /permissions, /fork, /rewind, /context, /compact, /sessions, /resume <id>, /new, /mcp, /skills, /clear, /exit\n',
    );

    for (;;) {
      const line = (await rl.question('you> ')).trim();
      if (!line) continue;
      if (line === '/exit' || line === '/quit') break;
      if (line === '/help') {
        console.log(
          [
            'Commands:',
            '  /login [provider]         Configure API key or OAuth',
            '  /logout [provider]        Remove stored credential',
            '  /model [provider/model]   View or switch active provider/model',
            '  /auth                     Show configured providers & masked credentials',
            '  /rules [reload]           Show or reload loaded AGENTS.md / ARI.md files',
            '  /permissions [trust|allow|deny] Inspect or manage permission policy rules',
            '  /fork [title]             Fork the current session into a new branch',
            '  /rewind [n]               Undo the last N turns & restore file checkpoints',
            '  /sessions                 List persisted JSONL sessions (~/.ari/sessions)',
            '  /resume <id>              Resume a persisted JSONL session',
            '  /compact [focus]          Compact conversation context into a summary',
            '  /context                  Show context window token usage',
            '  /new                      Start a fresh session',
            '  /mcp                      Show connected MCP servers and tools',
            '  /skills                   List loaded skills',
            '  /clear                    Delete current session history',
            '  /exit                     Quit',
          ].join('\n'),
        );
        continue;
      }
      if (line === '/permissions' || line.startsWith('/permissions ')) {
        const arg = line.slice('/permissions'.length).trim();
        if (arg === 'trust') {
          await trustWorkspaceForLocalSettings({ cwd, ariHome });
          await reloadPlainSettings();
          console.log('Trusted project/local allow rules for this workspace.');
          continue;
        }
        if (arg.startsWith('allow ') || arg.startsWith('deny ')) {
          const action: PermissionAction = arg.startsWith('allow ') ? 'allow' : 'deny';
          const rule = arg.slice(action.length).trim();
          if (!rule) {
            console.log(`Usage: /permissions ${action} <rule>`);
            continue;
          }
          await saveLocalPermissionRule({ cwd, ariHome, action, rule });
          await reloadPlainSettings();
          console.log(`Saved local ${action} rule: ${rule}`);
          continue;
        }
        await reloadPlainSettings();
        console.log(
          `Trust: ${currentSettings.workspaceTrusted ? 'trusted' : 'untrusted (project/local allow clamped to ask)'} | Rules: ${currentSettings.entries.length}`,
        );
        for (const e of currentSettings.entries.slice(0, 30)) {
          console.log(
            `  [${e.source}] ${e.action.toUpperCase()} ${e.rule.raw}${e.clampedFromAllow ? ' (clamped)' : ''}`,
          );
        }
        continue;
      }
      if (line === '/fork' || line.startsWith('/fork ')) {
        const title = line.slice('/fork'.length).trim() || undefined;
        const newId = makeSessionId();
        try {
          const forked = await store.fork(sessionId, newId, title ? { title } : undefined);
          sessionId = forked.id;
          console.log(`Forked into session ${forked.id} (${forked.messages.length} messages).`);
        } catch (err) {
          console.log(`Fork failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        continue;
      }
      if (line === '/rewind' || line.startsWith('/rewind ')) {
        const rawN = line.slice('/rewind'.length).trim();
        const turns = rawN ? Number.parseInt(rawN, 10) : 1;
        if (!Number.isInteger(turns) || turns <= 0) {
          console.log('Usage: /rewind [n] (positive integer)');
          continue;
        }
        const rewound = await store.rewind(sessionId, turns);
        if (rewound.removedUserMessageIds.length === 0) {
          console.log('Nothing to rewind in the current session.');
          continue;
        }
        const restored = await checkpointStore.restoreTurns(
          sessionId,
          rewound.removedUserMessageIds,
          cwd,
        );
        console.log(
          `Rewound ${rewound.rewoundTurns} turn(s) (${rewound.remainingMessages} msgs left); restored ${restored.restoredFiles.length}, removed ${restored.deletedFiles.length} file(s).`,
        );
        continue;
      }
      if (line === '/rules' || line === '/rules reload') {
        if (line === '/rules reload') {
          currentRules = await loadProjectRules({ cwd, ariHome });
        }
        if (currentRules.files.length === 0) {
          console.log('No AGENTS.md or ARI.md rule files loaded.');
        } else {
          for (const f of currentRules.files) {
            console.log(
              `  [${f.scope}] ${f.displayPath} (${f.chars} chars)${f.truncated ? ' [truncated]' : ''}`,
            );
          }
        }
        continue;
      }
      if (line === '/auth') {
        await printAuthStatus(configStore, credentialStore, authContext);
        continue;
      }
      if (line === '/sessions') {
        const list = await store.list();
        if (list.length === 0) {
          console.log('No saved sessions yet.');
        } else {
          for (const s of list.slice(0, 20)) {
            const mark = s.id === sessionId ? '*' : ' ';
            console.log(
              ` ${mark} ${s.id} (${s.messages.length} msgs) — ${s.title ?? '(untitled)'}`,
            );
          }
        }
        continue;
      }
      if (line.startsWith('/resume ')) {
        const targetId = line.slice('/resume '.length).trim();
        const found = await store.get(targetId);
        if (!found) {
          console.log(`Session "${targetId}" not found.`);
        } else {
          sessionId = found.id;
          console.log(`Resumed session ${found.id} (${found.messages.length} messages).`);
        }
        continue;
      }
      if (line === '/new') {
        currentRules = await loadProjectRules({ cwd, ariHome });
        sessionId = makeSessionId();
        console.log(`Started new session: ${sessionId}`);
        continue;
      }
      if (line === '/context' || line === '/ctx' || line === '/usage') {
        const [s, cfg] = await Promise.all([store.get(sessionId), configStore.read()]);
        const windowTokens = current?.limits.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
        const u = estimateContextUsage({
          system: s?.systemPrompt ?? '',
          messages: s?.messages ?? [],
          contextWindowTokens: windowTokens,
          ...(s?.anchor ? { anchor: s.anchor } : {}),
        });
        console.log(
          `Context: ${u.usedTokens} / ${u.windowTokens} tokens (${u.percent}%, active=${u.activeMessages}/${u.totalMessages} msgs, compactions=${u.compactionCount}, rules=${currentRules.files.length}, source=${u.source})`,
        );
        const hud = buildTuiCacheHudMetrics({
          sessionId,
          prefixDrift,
          prefixWarmth,
          modelKey: current?.label ?? null,
          reasoningReplay: current
            ? resolveReasoningReplay({
                providerId: current.providerId,
                wireApi: current.wireApi,
                modelId: current.modelId,
              })
            : undefined,
          sharedPrefixEnabled:
            Boolean(current && supportsDefaultSummaryCompaction(current.limits)) &&
            cfg.compaction?.sharedPrefix !== false,
          warmTtlMs: cfg.compaction?.warmTtlMs,
        });
        if (hud) {
          console.log(formatCacheHudSection(hud));
        }
        continue;
      }
      if (line === '/compact' || line.startsWith('/compact ')) {
        const focus = line.slice('/compact'.length).trim() || undefined;
        current = await resolveModelPort(configStore, credentialStore, authContext);
        if (!current) {
          console.log('No active credentials. Run /login first.');
          continue;
        }
        const cfg = await configStore.read();
        const summaryModel = await resolveSummaryModelPort({
          summaryModel: cfg.compaction?.summaryModel,
          config: cfg,
          configStore,
          credentialStore,
          authContext,
        });
        const compactController = new AbortController();
        const res = await runTuiCompaction({
          model: summaryModel ?? current.port,
          store,
          sessionId,
          contextWindowTokens: current.limits.contextWindowTokens,
          ...(focus ? { focusInstruction: focus } : {}),
          signal: compactController.signal,
        });
        if (res.kind === 'applied') {
          console.log(
            `Compacted ${res.compactedMessages} messages: ${res.before.usedTokens} (${res.before.percent}%) -> ${res.after.usedTokens} (${res.after.percent}%), saved ${res.savedTokens} tokens.`,
          );
        } else if (res.kind === 'skipped') {
          console.log(res.reason);
        } else if (res.kind === 'failed') {
          console.log(`Compaction failed: ${res.reason}`);
        }
        continue;
      }
      if (line === '/mcp') {
        const statuses = mcp.status();
        if (statuses.length === 0) {
          console.log('No MCP servers configured. Add ~/.ari/mcp.json or .ari/mcp.json.');
        } else {
          for (const s of statuses) {
            console.log(
              `  ${s.name} [${s.transport}] — ${s.status}${s.status === 'connected' ? ` (${s.toolCount} tools)` : s.error ? `: ${s.error}` : ''}`,
            );
          }
        }
        continue;
      }
      if (line === '/login' || line.startsWith('/login ')) {
        const providerId = line.slice('/login'.length).trim() || undefined;
        await runInteractiveLogin({ rl, configStore, credentialStore, providerId });
        current = await resolveModelPort(configStore, credentialStore, authContext);
        continue;
      }
      if (line === '/logout' || line.startsWith('/logout ')) {
        const target =
          line.slice('/logout'.length).trim() || (await configStore.read()).defaultProvider;
        if (!target) {
          console.log('Usage: /logout <provider>');
          continue;
        }
        await credentialStore.delete(target);
        console.log(`Logged out "${target}".`);
        current = await resolveModelPort(configStore, credentialStore, authContext);
        continue;
      }
      if (line === '/model' || line.startsWith('/model ')) {
        const arg = line.slice('/model'.length).trim();
        if (!arg) {
          console.log(
            current
              ? `Active: ${current.label} (${current.source}, ${current.limits.contextWindowTokens} ctx)`
              : 'No active model configured.',
          );
          continue;
        }
        const config = await configStore.read();
        const parsedModel = parseModelOverride(arg, config);
        const nextProvider =
          parsedModel.providerId ?? config.defaultProvider ?? current?.providerId;
        const nextModel = parsedModel.modelId;
        if (!nextProvider || !getEffectiveProvider(nextProvider, config)) {
          console.log(
            `Unknown provider "${nextProvider ?? ''}". Try /model anthropic/claude-sonnet-4-6`,
          );
          continue;
        }
        await configStore.update((c) => ({
          ...c,
          defaultProvider: nextProvider,
          defaultModel: nextModel,
        }));
        current = await resolveModelPort(configStore, credentialStore, authContext);
        console.log(
          current
            ? `Switched to ${current.label} (${current.source}).`
            : `Saved ${nextProvider}/${nextModel}, but no credential found — run /login ${nextProvider}.`,
        );
        continue;
      }
      if (line === '/skills') {
        const list = registry.all();
        console.log(
          list.length === 0
            ? 'No skills loaded. Set ARI_SKILLS_DIR or place SKILL.md files under ./skills.'
            : list.map((s) => `  /${s.name} — ${s.description}`).join('\n'),
        );
        continue;
      }
      if (line === '/clear') {
        await store.clear(sessionId);
        console.log(`Cleared session ${sessionId}.`);
        continue;
      }

      current = await resolveModelPort(configStore, credentialStore, authContext);
      if (!current) {
        console.log('No active credentials. Run /login to configure a provider.\n');
        continue;
      }

      const controller = new AbortController();
      const onSigint = () => controller.abort();
      process.once('SIGINT', onSigint);

      await reloadPlainSettings();
      const [plainConfig, plainCustomAgents] = await Promise.all([
        configStore.read(),
        loadCustomAgents({
          cwd,
          ariHome,
          workspaceTrusted: currentSettings.workspaceTrusted,
        }),
      ]);
      const [plainSummaryModel, plainTelemetry] = await Promise.all([
        supportsDefaultSummaryCompaction(current.limits)
          ? resolveSummaryModelPort({
              summaryModel: plainConfig.compaction?.summaryModel,
              config: plainConfig,
              configStore,
              credentialStore,
              authContext,
            })
          : Promise.resolve(undefined),
        resolveHostTelemetrySink({
          telemetry: plainConfig.telemetry,
          authContext,
          defaultServiceName: 'ari-tui',
        }),
      ]);
      const activePlainCurrent = current;
      const activePlainLabel = current.label;
      const profile = createTuiProfile({
        model: current.port,
        modelLabel: current.label,
        providerId: current.providerId,
        modelId: current.modelId,
        ...(plainConfig.budget ? { budget: plainConfig.budget } : {}),
        ...(plainConfig.compaction ? { compactionConfig: plainConfig.compaction } : {}),
        ...(plainSummaryModel ? { summaryModel: plainSummaryModel } : {}),
        isSharedPrefixWarm: () =>
          prefixWarmth.isWarm(sessionId, activePlainLabel, plainConfig.compaction?.warmTtlMs),
        telemetry: plainTelemetry,
        extraTools: mcp.toKernelTools<TuiContext>({ exposure: 'deferred' }),
        ...(skills ? { skills } : {}),
        projectRules: currentRules,
        limits: current.limits,
        wireApi: current.wireApi,
        readOnly: cmd.readOnly,
        includeWebTools: true,
        includeSubagent: true,
        customAgents: plainCustomAgents.agents,
        customAgentModel: async (_ctx, modelOverride) => {
          const spec = modelOverride ?? currentSettings.subagentModel;
          if (spec) {
            const parsed = parseModelOverride(spec, plainConfig);
            const resolvedSub = await resolveModelPort(configStore, credentialStore, authContext, {
              ...(parsed.providerId ? { providerId: parsed.providerId } : {}),
              modelId: parsed.modelId,
            });
            if (resolvedSub) {
              return {
                port: resolvedSub.port,
                label: resolvedSub.label,
                providerId: resolvedSub.providerId,
                modelId: resolvedSub.modelId,
                wireApi: resolvedSub.wireApi,
                limits: resolvedSub.limits,
              };
            }
          }
          return {
            port: activePlainCurrent.port,
            label: activePlainCurrent.label,
            providerId: activePlainCurrent.providerId,
            modelId: activePlainCurrent.modelId,
            wireApi: activePlainCurrent.wireApi,
            limits: activePlainCurrent.limits,
          };
        },
        interactivePermissions: !cmd.readOnly,
        settings: () => currentSettings,
        cwd,
        sessionId,
        ...(currentSettings.webSearchProvider
          ? { preferredSearchProvider: currentSettings.webSearchProvider }
          : {}),
        evaluateToolPermission: async (toolName, input, callCtx, evalOpts) => {
          const evalRes = evaluatePermissionPolicy(currentSettings.entries, {
            toolName,
            input,
            cwd: callCtx.cwd,
            readOnly: cmd.readOnly,
            autoApprove: approveAllForSession,
          });
          if (evalRes.decision === 'allow') return { type: 'allow' };
          if (evalRes.decision === 'deny' || evalOpts?.headless) {
            return { type: 'deny', reason: evalRes.reason };
          }
          const suggested = evalRes.suggestedRule ?? toolName;
          const answer = (
            await plainRl
              .question(
                `\n[approve] Allow ${toolName}(${JSON.stringify(input).slice(0, 240)})?\n  [y] once / [a] session (${suggested}) / [s] save local / [N] deny: `,
                { signal: controller.signal },
              )
              .catch(() => 'n')
          )
            .trim()
            .toLowerCase();
          if (answer === 'y' || answer === 'yes') return { type: 'allow' };
          if (answer === 'a' || answer === 'always') {
            sessionRules.push({ action: 'allow', raw: suggested });
            await reloadPlainSettings();
            return { type: 'allow' };
          }
          if (answer === 's' || answer === 'save') {
            await saveLocalPermissionRule({
              cwd,
              ariHome,
              action: 'allow',
              rule: suggested,
            }).catch(() => {});
            await reloadPlainSettings();
            return { type: 'allow' };
          }
          return { type: 'deny', reason: 'User rejected tool call.' };
        },
      });

      let wroteReasoning = false;
      let wroteText = false;

      try {
        const result = await runTuiTurn({
          profile,
          store,
          sessionId,
          ctx: {
            cwd,
            resolveEnv: async (name) => (await authContext.env(name))?.value,
            checkUrlPermission: async (targetUrl) => {
              const evalRes = evaluatePermissionPolicy(currentSettings.entries, {
                toolName: 'web_fetch',
                input: { url: targetUrl.toString() },
                cwd,
                readOnly: cmd.readOnly,
                autoApprove: approveAllForSession,
              });
              return { allowed: evalRes.decision === 'allow', reason: evalRes.reason };
            },
          },
          checkpointStore,
          prefixDrift,
          prefixWarmth,
          telemetry: plainTelemetry,
          text: line,
          signal: controller.signal,
          onEvent(event) {
            switch (event.type) {
              case 'reasoning_delta':
                if (!wroteReasoning) {
                  stdout.write('\x1b[2m[thinking] ');
                  wroteReasoning = true;
                }
                stdout.write(event.text);
                break;
              case 'text_delta':
                if (wroteReasoning && !wroteText) {
                  stdout.write('\x1b[0m\n');
                }
                wroteText = true;
                stdout.write(event.text);
                break;
              case 'tool_call':
                stdout.write(
                  `\n\x1b[36m[tool] ${event.toolName}(${JSON.stringify(event.input)})\x1b[0m\n`,
                );
                break;
              case 'tool_progress':
                stdout.write(`\x1b[2m[progress] ${event.message}\x1b[0m\n`);
                break;
              case 'tool_result':
                stdout.write(
                  `\x1b[2m[result:${event.toolName}] ${event.isError ? 'ERROR: ' : ''}${event.content.slice(0, 160)}\x1b[0m\n`,
                );
                break;
              case 'compaction_start':
                stdout.write('\n\x1b[33m[compacting conversation...]\x1b[0m\n');
                break;
            }
          },
        });
        if (wroteReasoning && !wroteText) stdout.write('\x1b[0m');
        stdout.write(
          `\n\x1b[2m(${result.end.reason} | steps=${result.steps} in=${result.usage.inputTokens} out=${result.usage.outputTokens})\x1b[0m\n\n`,
        );
      } finally {
        process.off('SIGINT', onSigint);
      }
    }
  } finally {
    await mcp.close();
    rl?.close();
  }
}

function isDirectEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return fileURLToPath(import.meta.url) === resolve(process.argv[1]);
  }
}

if (isDirectEntrypoint()) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
