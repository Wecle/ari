import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { stdin, stdout } from 'node:process';
import {
  type AgentEvent,
  type AgentProfile,
  type BeforeToolCallResult,
  type CompactHistoryResult,
  type ContextUsageSnapshot,
  estimateContextUsage,
  type Hooks,
  type ModelPort,
  type ReasoningReplay,
  type SkillProvider,
  type TelemetrySink,
  type ToolDef,
  type TurnResult,
} from '@wecle/ari-kernel';
import type { McpManager } from '@wecle/ari-mcp';
import {
  buildModelPort,
  resolveReasoningReplay,
  resolveSummaryModelPort,
} from '@wecle/ari-providers';
import {
  type AriBudgetConfig,
  type AriCompactionConfig,
  type CustomAgentDefinition,
  evaluatePermissionPolicy,
  type JsonlSessionStore,
  type LoadedAriSettings,
  loadAriSettings,
  loadCustomAgents,
  loadProjectRules,
  type PermissionAction,
  PrefixDriftTracker,
  PrefixWarmthTracker,
  type ProjectRulesBundle,
  type ResolvedSubagentModel,
  resolveHostTelemetrySink,
  saveLocalPermissionRule,
  trustWorkspaceForLocalSettings,
} from '@wecle/ari-runtime';
import {
  type AuthContext,
  type AuthInteraction,
  type ConfigStore,
  type CredentialStore,
  DEFAULT_MAX_OUTPUT_TOKENS_PER_STEP,
  getEffectiveProvider,
  listEffectiveProviders,
  listProviderStatuses,
  type ProviderDefinition,
  resolveActiveModel,
  resolveModelMetadata,
  supportsDefaultSummaryCompaction,
  type WireApi,
} from '@wecle/ari-runtime/auth';
import { createSkillProvider } from '@wecle/ari-skills';
import { discoverSkillRegistry } from '@wecle/ari-skills/fs';
import {
  type FileCheckpointStore,
  isFileDiffDetails,
  previewToolFileDiff,
} from '@wecle/ari-tools-local';
import { openBrowserBestEffort } from '../auth-flow';
import { parseModelOverride } from '../cli-args';
import type { TuiContext } from '../tools';
import {
  type ApprovalQueue,
  type ApprovalQueueOutcome,
  type CreateApprovalQueueOptions,
  createApprovalQueue,
  formatApprovalDrawerTitle,
  formatApprovalStatusMessage,
} from './approval-queue';
import {
  formatCacheHitPercent,
  formatCacheHudSection,
  formatCacheStatusBadgePlain,
  formatContextUsageReport,
  type TuiCacheHudMetrics,
  type TuiPrefixDriftComponent,
} from './cache-hud';
import { filterSlashCommands, type SkillMeta } from './commands';
import {
  detectActiveMention,
  filterWorkspaceFiles,
  resolveMentionedFilesContext,
  WorkspaceFileIndex,
} from './file-mentions';
import { type KeyEvent, KeyParser } from './input-parser';
import { type RenderedFrameLayout, renderFrame } from './render';
import {
  type ApprovalDecision,
  type ChatItem,
  filterModelPickerEntries,
  MAX_TOOL_FULL_OUTPUT_CHARS,
  type ModelPickerEntry,
  type SessionSummary,
  type TuiState,
  uiMessagesToChatItems,
} from './state';
import { formatTokens } from './width';

export {
  type ApprovalDecision,
  type ApprovalQueue,
  type ApprovalQueueOutcome,
  type CreateApprovalQueueOptions,
  createApprovalQueue,
  formatApprovalDrawerTitle,
  formatApprovalStatusMessage,
  formatCacheHitPercent,
  formatCacheHudSection,
  formatCacheStatusBadgePlain,
  formatContextUsageReport,
  type TuiCacheHudMetrics,
  type TuiPrefixDriftComponent,
};

export interface RunFullscreenTuiOptions {
  version: string;
  cwd: string;
  ariHome: string;
  initialRules: ProjectRulesBundle;
  initialSettings: LoadedAriSettings;
  checkpointStore: FileCheckpointStore;
  readOnly?: boolean;
  store: JsonlSessionStore;
  configStore: ConfigStore;
  credentialStore: CredentialStore;
  authContext: AuthContext;
  prefixDrift?: PrefixDriftTracker;
  prefixWarmth?: PrefixWarmthTracker;
  mcp: McpManager;
  skills?: SkillProvider<TuiContext>;
  skillList: SkillMeta[];
  initialSessionId: string;
  initialAutoApprove: boolean;
  contextWindowTokens: number;
  createProfile: (opts: {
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
    includeWebTools?: boolean;
    includeSubagent?: boolean;
    subagentModel?: (ctx: TuiContext) => Promise<ResolvedSubagentModel> | ResolvedSubagentModel;
    customAgents?: readonly CustomAgentDefinition[];
    customAgentModel?: (
      ctx: TuiContext,
      modelOverride?: string,
    ) => Promise<ResolvedSubagentModel> | ResolvedSubagentModel;
    interactivePermissions?: boolean;
    settings?:
      | Pick<LoadedAriSettings, 'hooks'>
      | (() => Pick<LoadedAriSettings, 'hooks'> | undefined);
    externalHooks?: Hooks<TuiContext>;
    cwd?: string;
    sessionId?: string;
    preferredSearchProvider?: 'tavily' | 'brave' | 'exa';
    evaluateToolPermission?: (
      toolName: string,
      input: unknown,
      ctx: TuiContext,
      options?: { headless?: boolean },
    ) => Promise<BeforeToolCallResult>;
    confirmTool?: (toolName: string, input: unknown) => Promise<boolean>;
  }) => AgentProfile<TuiContext>;
  runTurnFn: (args: {
    profile: AgentProfile<TuiContext>;
    store: JsonlSessionStore;
    sessionId: string;
    ctx: TuiContext;
    text: string;
    extraContextText?: string;
    checkpointStore?: FileCheckpointStore;
    explicitSkills?: string[];
    prefixDrift?: PrefixDriftTracker;
    prefixWarmth?: PrefixWarmthTracker;
    telemetry?: TelemetrySink;
    signal: AbortSignal;
    onEvent?: (event: AgentEvent) => void;
    onContextUsage?: (usage: ContextUsageSnapshot) => void;
  }) => Promise<TurnResult>;
  runCompactFn: (args: {
    model: ModelPort;
    store: JsonlSessionStore;
    sessionId: string;
    contextWindowTokens: number;
    focusInstruction?: string;
    signal: AbortSignal;
  }) => Promise<CompactHistoryResult>;
  makeSessionId: () => string;
  /** Optional per-session KV-cache & prefix-drift telemetry provider rendered by `/context` & HUD. */
  getCacheMetrics?: (
    sessionId: string,
  ) => TuiCacheHudMetrics | null | undefined | Promise<TuiCacheHudMetrics | null | undefined>;
}

const ENTER_ALT_SCREEN = '\x1b[?1049h\x1b[?2004h\x1b[2J\x1b[H';
const ENTER_MOUSE = '\x1b[?1000h\x1b[?1006h';
const EXIT_MOUSE = '\x1b[?1006l\x1b[?1000l';
const EXIT_TERMINAL_SAFE = '\x1b[?1006l\x1b[?1000l\x1b[?2004l\x1b[?25h\x1b[?1049l\x1b[?2026l';
const SYNC_START = '\x1b[?2026h';
const SYNC_END = '\x1b[?2026l';

export async function runFullscreenTui(opts: RunFullscreenTuiOptions): Promise<void> {
  const mcpStatuses = opts.mcp.status();
  const mcpServerCount = mcpStatuses.filter((s) => s.status === 'connected').length;
  const mcpToolCount = mcpStatuses.reduce((sum, s) => sum + s.toolCount, 0);

  let activeLimits = {
    contextWindowTokens: opts.contextWindowTokens,
    maxOutputTokensPerStep: DEFAULT_MAX_OUTPUT_TOKENS_PER_STEP,
  };
  let activeWireApi: WireApi = 'chat-completions';

  const state: TuiState = {
    version: opts.version,
    cwd: opts.cwd,
    modelLabel: null,
    authSource: null,
    mcpServerCount,
    mcpToolCount,
    skills: opts.skillList,
    rules: opts.initialRules,
    contextUsage: {
      usedTokens: 0,
      windowTokens: opts.contextWindowTokens,
      ratio: 0,
      percent: 0,
      activeMessages: 0,
      totalMessages: 0,
      compactionCount: 0,
      source: 'estimate',
    },
    cacheMetrics: null,

    focus: 'input',
    sidebarOpen: true,
    sessions: [],
    activeSessionId: opts.initialSessionId,
    selectedSessionIndex: 0,

    items: [],
    scrollOffset: 0,
    maxScrollOffset: 0,
    detailsExpanded: false,
    mouseEnabled: process.env.ARI_NO_MOUSE !== '1',

    busy: false,
    spinnerFrame: 0,
    statusMessage: null,
    autoApprove: opts.initialAutoApprove,
    pendingApproval: null,
    pendingApprovalQueueCount: 0,

    input: '',
    cursor: 0,
    inputHistory: [],
    historyIndex: -1,
    slashIndex: 0,

    workspaceFiles: [],
    mentionIndex: 0,
    mentionDismissedAt: null,

    modal: null,
    ctrlCPressedAt: 0,
  };

  let activeProviderId: string | null = null;
  let activeModelId: string | null = null;
  let activeTurnController: AbortController | null = null;
  let activeModalController: AbortController | null = null;
  const prefixDrift = opts.prefixDrift ?? new PrefixDriftTracker();
  const prefixWarmth = opts.prefixWarmth ?? new PrefixWarmthTracker();
  let activeSkillsProvider: SkillProvider<TuiContext> | undefined = opts.skills;
  const sessionRules: { action: PermissionAction; raw: string }[] = [];
  let loadedSettings: LoadedAriSettings = opts.initialSettings;

  async function refreshSkillsFromDisk(): Promise<void> {
    const reg = await discoverSkillRegistry({
      cwd: opts.cwd,
      ariHome: opts.ariHome,
      ...(process.env.ARI_SKILLS_DIR
        ? { extraDirs: [resolve(opts.cwd, process.env.ARI_SKILLS_DIR)] }
        : {}),
    }).catch(() => null);
    if (!reg) return;
    const all = reg.all();
    state.skills = all.map((s) => ({ name: s.name, description: s.description }));
    activeSkillsProvider =
      all.length > 0 ? (createSkillProvider(reg) as SkillProvider<TuiContext>) : undefined;
  }

  async function resolveCacheMetrics(
    sessionId: string,
  ): Promise<TuiCacheHudMetrics | null | undefined> {
    if (opts.getCacheMetrics) {
      return opts.getCacheMetrics(sessionId);
    }
    const summary = prefixDrift.getThreadSummary(sessionId);
    if (!summary) return null;
    const cfg = await opts.configStore.read().catch(() => undefined);
    const sharedPrefixEnabled =
      supportsDefaultSummaryCompaction(activeLimits) && cfg?.compaction?.sharedPrefix !== false;
    const sharedPrefixWarm = sharedPrefixEnabled
      ? Boolean(
          state.modelLabel &&
            prefixWarmth.isWarm(sessionId, state.modelLabel, cfg?.compaction?.warmTtlMs),
        )
      : undefined;
    const reasoningReplay = resolveReasoningReplay({
      ...(activeProviderId ? { providerId: activeProviderId } : {}),
      wireApi: activeWireApi,
      ...(activeModelId ? { modelId: activeModelId } : {}),
    });
    return {
      stepsObserved: summary.stepsObserved,
      withinTurnDrifts: summary.withinTurnDrifts,
      acrossTurnDrifts: summary.acrossTurnDrifts,
      lastDriftedComponents: summary.lastDriftedComponents,
      ...(summary.currentHashes ? { currentHashes: summary.currentHashes } : {}),
      totals: summary.totals,
      cacheHitRatio: summary.cacheHitRatio,
      reasoningReplay,
      ...(sharedPrefixWarm !== undefined ? { sharedPrefixWarm } : {}),
    };
  }

  async function reloadSettings(): Promise<LoadedAriSettings> {
    loadedSettings = await loadAriSettings({
      cwd: opts.cwd,
      ariHome: opts.ariHome,
      sessionRules,
    });
    return loadedSettings;
  }
  let renderScheduled = false;
  let spinnerTimer: ReturnType<typeof setInterval> | null = null;
  let cleanedUp = false;
  let terminalRestored = false;
  let lastLayout: RenderedFrameLayout = {
    sidebarWidth: 0,
    sidebarWindowStart: 0,
    sidebarItemsPerSession: 3,
    sidebarBodyStartRow: 0,
    sidebarBodyEndRow: 0,
  };
  let resolveExit!: () => void;
  const exitPromise = new Promise<void>((r) => {
    resolveExit = r;
  });

  const fileIndex = new WorkspaceFileIndex(opts.cwd);

  const pushSystem = (tone: 'info' | 'ok' | 'warn' | 'error', text: string, title?: string) => {
    state.items.push({
      kind: 'system',
      id: randomUUID(),
      tone,
      ...(title ? { title } : {}),
      text,
    });
    state.scrollOffset = 0;
    scheduleRender();
  };

  async function refreshActiveModelInfo(): Promise<{
    port: ModelPort;
    label: string;
    source: string;
    providerId: string;
    modelId: string;
    limits: { contextWindowTokens: number; maxOutputTokensPerStep: number };
    wireApi: WireApi;
  } | null> {
    const active = await resolveActiveModel(
      opts.configStore,
      opts.credentialStore,
      opts.authContext,
    );
    if (!active) {
      state.modelLabel = null;
      state.authSource = null;
      activeProviderId = null;
      activeModelId = null;
      return null;
    }
    state.modelLabel = `${active.provider.id}/${active.modelId}`;
    state.authSource = active.auth.source;
    activeProviderId = active.provider.id;
    activeModelId = active.modelId;
    activeLimits = {
      contextWindowTokens: active.limits.contextWindowTokens,
      maxOutputTokensPerStep: active.limits.maxOutputTokensPerStep,
    };
    activeWireApi = active.auth.auth.wireApi ?? active.provider.wireApi ?? 'chat-completions';
    return {
      port: buildModelPort(active, opts.credentialStore, opts.authContext),
      label: state.modelLabel,
      source: active.auth.source,
      providerId: active.provider.id,
      modelId: active.modelId,
      limits: activeLimits,
      wireApi: activeWireApi,
    };
  }

  async function refreshSessions(): Promise<void> {
    const stored = await opts.store.list().catch(() => []);
    const summaries: SessionSummary[] = stored.map((s) => ({
      id: s.id,
      ...(s.title ? { title: s.title } : {}),
      messageCount: s.messages.length,
      updatedAt: s.updatedAt,
    }));
    if (!summaries.some((s) => s.id === state.activeSessionId)) {
      summaries.unshift({
        id: state.activeSessionId,
        title: 'New session',
        messageCount: 0,
        updatedAt: Date.now(),
      });
    }
    state.sessions = summaries;
    const activeIdx = summaries.findIndex((s) => s.id === state.activeSessionId);
    if (activeIdx >= 0 && state.focus !== 'sessions') {
      state.selectedSessionIndex = activeIdx;
    } else {
      state.selectedSessionIndex = Math.max(
        0,
        Math.min(state.selectedSessionIndex, Math.max(0, summaries.length - 1)),
      );
    }
  }

  async function refreshContextUsage(): Promise<ContextUsageSnapshot> {
    const [found, nextCacheMetrics] = await Promise.all([
      opts.store.get(state.activeSessionId).catch(() => null),
      Promise.resolve(resolveCacheMetrics(state.activeSessionId)).catch(() => null),
    ]);
    const snapshot = found
      ? estimateContextUsage({
          system: found.systemPrompt,
          messages: found.messages,
          contextWindowTokens: activeLimits.contextWindowTokens,
          ...(found.anchor ? { anchor: found.anchor } : {}),
        })
      : {
          usedTokens: 0,
          windowTokens: activeLimits.contextWindowTokens,
          ratio: 0,
          percent: 0,
          activeMessages: 0,
          totalMessages: 0,
          compactionCount: 0,
          source: 'estimate' as const,
        };
    state.contextUsage = snapshot;
    state.cacheMetrics = nextCacheMetrics ?? null;
    return snapshot;
  }

  async function loadSessionIntoView(sessionId: string): Promise<boolean> {
    const found = await opts.store.get(sessionId).catch(() => null);
    state.activeSessionId = sessionId;
    state.items = found ? uiMessagesToChatItems(found.messages) : [];
    state.scrollOffset = 0;
    await refreshSessions();
    await refreshContextUsage();
    scheduleRender();
    return Boolean(found);
  }

  async function startNewSession(): Promise<void> {
    if (state.busy) {
      pushSystem('warn', 'Current turn is running. Press Esc to stop before switching sessions.');
      return;
    }
    state.rules = await loadProjectRules({ cwd: opts.cwd, ariHome: opts.ariHome }).catch(
      () => state.rules,
    );
    state.activeSessionId = opts.makeSessionId();
    state.items = [];
    state.scrollOffset = 0;
    state.focus = 'input';
    await refreshSessions();
    await refreshContextUsage();
    scheduleRender();
  }

  function renderNow(): void {
    renderScheduled = false;
    if (cleanedUp) return;
    const cols = stdout.columns || 100;
    const rows = stdout.rows || 30;
    const frame = renderFrame(state, cols, rows);
    state.maxScrollOffset = frame.maxScrollOffset;
    lastLayout = frame.layout;
    if (state.scrollOffset > frame.maxScrollOffset) {
      state.scrollOffset = frame.maxScrollOffset;
    }

    const body = frame.lines.map((line) => `${line}\x1b[K`).join('\r\n');
    const cursorSeq = frame.cursorVisible
      ? `\x1b[${frame.cursorRow};${frame.cursorCol}H\x1b[?25h`
      : '\x1b[?25l';
    stdout.write(`${SYNC_START}\x1b[?25l\x1b[H${body}${cursorSeq}${SYNC_END}`);
  }

  function scheduleRender(): void {
    if (cleanedUp || renderScheduled) return;
    renderScheduled = true;
    setImmediate(renderNow);
  }

  function startSpinner(): void {
    if (spinnerTimer) return;
    spinnerTimer = setInterval(() => {
      state.spinnerFrame = (state.spinnerFrame + 1) % 10;
      scheduleRender();
    }, 90);
    spinnerTimer.unref?.();
  }

  function stopSpinner(): void {
    if (!spinnerTimer) return;
    clearInterval(spinnerTimer);
    spinnerTimer = null;
  }

  function setMouseTracking(enabled: boolean): void {
    state.mouseEnabled = enabled;
    if (!cleanedUp) {
      stdout.write(enabled ? ENTER_MOUSE : EXIT_MOUSE);
    }
  }

  // ---- Interactive in-TUI Login & Model Modals ----

  async function openLoginModal(preselectProviderId?: string): Promise<void> {
    const config = await opts.configStore.read();
    const providers = listEffectiveProviders(config);
    if (preselectProviderId) {
      const target = getEffectiveProvider(preselectProviderId, config);
      if (!target) {
        pushSystem('error', `Unknown provider "${preselectProviderId}".`);
        return;
      }
      beginProviderConfigure(target);
      return;
    }
    const defaultIdx = Math.max(
      0,
      providers.findIndex((p) => p.id === (config.defaultProvider ?? activeProviderId)),
    );
    state.modal = {
      kind: 'select_provider',
      providers,
      selectedIndex: defaultIdx,
    };
    scheduleRender();
  }

  async function openModelModal(): Promise<void> {
    const [config, statusList] = await Promise.all([
      opts.configStore.read(),
      listProviderStatuses(opts.configStore, opts.credentialStore, opts.authContext),
    ]);
    const sortedProviders = [...statusList.providers].sort((a, b) => {
      if (a.configured !== b.configured) return a.configured ? -1 : 1;
      return 0;
    });

    const entries: ModelPickerEntry[] = [];
    for (const p of sortedProviders) {
      const modelSet = new Set<string>([
        ...(p.suggestedModels ?? []),
        p.defaultModel,
        ...(config.providers?.[p.id]?.defaultModel
          ? [config.providers[p.id]?.defaultModel as string]
          : []),
      ]);
      for (const modelId of modelSet) {
        const meta = resolveModelMetadata({ providerId: p.id, modelId, config });
        const fullLabel = `${p.id}/${modelId}`;
        entries.push({
          providerId: p.id,
          providerName: p.name,
          modelId,
          configured: p.configured,
          ...(p.source ? { authSource: p.source } : {}),
          contextWindowTokens: meta.contextWindowTokens,
          isActive: state.modelLabel === fullLabel,
        });
      }
      entries.push({
        providerId: p.id,
        providerName: p.name,
        modelId: '__custom__',
        isCustomEntry: true,
        configured: p.configured,
        ...(p.source ? { authSource: p.source } : {}),
        contextWindowTokens: resolveModelMetadata({ providerId: p.id, config }).contextWindowTokens,
        isActive: false,
      });
    }

    const activeIdx = Math.max(
      0,
      entries.findIndex((e) => e.isActive),
    );
    state.modal = {
      kind: 'select_model',
      entries,
      filterQuery: '',
      selectedIndex: activeIdx,
    };
    scheduleRender();
  }

  async function applyModelSelection(providerId: string, modelId: string): Promise<void> {
    await opts.configStore.update((c) => ({
      ...c,
      defaultProvider: providerId,
      defaultModel: modelId,
    }));
    const refreshed = await refreshActiveModelInfo();
    await refreshContextUsage();
    if (refreshed) {
      state.modal = null;
      pushSystem(
        'ok',
        `Switched to ${refreshed.label} (${formatTokens(refreshed.limits.contextWindowTokens)} ctx · ${refreshed.source}).`,
      );
      return;
    }
    const config = await opts.configStore.read();
    const provider = getEffectiveProvider(providerId, config);
    if (provider) {
      pushSystem(
        'warn',
        `Saved ${providerId}/${modelId}, but no credential found — configure ${provider.name} now.`,
      );
      beginProviderConfigure(provider);
    } else {
      state.modal = null;
      pushSystem('warn', `Saved ${providerId}/${modelId}, but no credential found — run /login.`);
    }
  }

  function closeModal(): void {
    activeModalController?.abort(new Error('Cancelled'));
    activeModalController = null;
    state.modal = null;
    scheduleRender();
  }

  function beginProviderConfigure(provider: ProviderDefinition): void {
    if (provider.oauth) {
      state.modal = {
        kind: 'select_method',
        provider,
        selectedIndex: 0,
      };
      scheduleRender();
    } else {
      beginApiKeyFlow(provider);
    }
  }

  async function finalizeProviderConfig(
    provider: ProviderDefinition,
    baseURL: string,
    defaultModel: string,
  ): Promise<void> {
    await opts.configStore.update((current) => ({
      ...current,
      defaultProvider: provider.id,
      defaultModel,
      providers: {
        ...current.providers,
        [provider.id]: {
          ...current.providers?.[provider.id],
          ...(baseURL !== provider.baseURL ? { baseURL } : {}),
          defaultModel,
        },
      },
    }));
    state.modal = null;
    await refreshActiveModelInfo();
    await refreshContextUsage();
    pushSystem(
      'ok',
      `Active provider set to ${provider.id}/${defaultModel} (${formatTokens(activeLimits.contextWindowTokens)} ctx).`,
      'Credentials saved',
    );
  }

  function promptModelStep(provider: ProviderDefinition, baseURL: string): void {
    state.modal = {
      kind: 'input_text',
      title: `Model for ${provider.name}`,
      subtitle: `Suggested: ${(provider.suggestedModels ?? [provider.defaultModel]).join(', ')}`,
      prompt: `Default model (leave empty for ${provider.defaultModel}):`,
      value: '',
      secret: false,
      placeholder: provider.defaultModel,
      allowEmpty: true,
      onSubmit: (val) => {
        const chosen = val.trim() || provider.defaultModel;
        void finalizeProviderConfig(provider, baseURL, chosen);
      },
    };
    scheduleRender();
  }

  function beginApiKeyFlow(provider: ProviderDefinition): void {
    const askKey = (baseURL: string) => {
      state.modal = {
        kind: 'input_text',
        title: `API Key: ${provider.name}`,
        subtitle: 'Saved to ~/.ari/auth.json (0600). Supports literal key or $ENV_VAR reference.',
        prompt: `API Key for ${provider.name}:`,
        value: '',
        secret: true,
        placeholder: `sk-... or $${provider.envVars[0] ?? 'ARI_API_KEY'}`,
        allowEmpty: false,
        onSubmit: (key) => {
          const trimmed = key.trim();
          if (!trimmed) {
            closeModal();
            return;
          }
          void (async () => {
            await opts.credentialStore.modify(provider.id, async () => ({
              type: 'api_key',
              key: trimmed,
            }));
            promptModelStep(provider, baseURL);
          })();
        },
      };
      scheduleRender();
    };

    if (provider.allowCustomBaseUrl) {
      state.modal = {
        kind: 'input_text',
        title: `Base URL: ${provider.name}`,
        prompt: `Base URL (leave empty for ${provider.baseURL}):`,
        value: '',
        secret: false,
        placeholder: provider.baseURL,
        allowEmpty: true,
        onSubmit: (entered) => {
          askKey(entered.trim() || provider.baseURL);
        },
      };
      scheduleRender();
    } else {
      askKey(provider.baseURL);
    }
  }

  function beginOAuthFlow(provider: ProviderDefinition): void {
    const oauth = provider.oauth;
    if (!oauth) {
      beginApiKeyFlow(provider);
      return;
    }
    const controller = new AbortController();
    activeModalController = controller;
    const modalState: Extract<NonNullable<TuiState['modal']>, { kind: 'oauth_progress' }> = {
      kind: 'oauth_progress',
      provider,
      status: `Starting ${oauth.label}…`,
    };
    state.modal = modalState;
    scheduleRender();

    const interaction: AuthInteraction = {
      notify(notice) {
        if (notice.type === 'auth_url') {
          modalState.authUrl = notice.url;
          modalState.status =
            notice.instructions ??
            'Complete authorization in your browser, or paste the URL below.';
          openBrowserBestEffort(notice.url);
        } else if (notice.type === 'device_code') {
          modalState.deviceCode = {
            verificationUri: notice.verificationUri,
            userCode: notice.userCode,
          };
          modalState.status = notice.message ?? 'Waiting for browser authorization…';
          openBrowserBestEffort(notice.verificationUri);
        } else {
          modalState.status = notice.message;
        }
        scheduleRender();
      },
      prompt(p) {
        return new Promise<string>((resolve, reject) => {
          const onAbort = () => {
            if (modalState.prompt?.resolve === wrappedResolve) {
              modalState.prompt = undefined;
              scheduleRender();
            }
            reject(new Error('Prompt cancelled'));
          };
          const wrappedResolve = (val: string) => {
            p.signal?.removeEventListener('abort', onAbort);
            controller.signal.removeEventListener('abort', onAbort);
            modalState.prompt = undefined;
            scheduleRender();
            resolve(val);
          };
          if (p.signal?.aborted || controller.signal.aborted) {
            reject(new Error('Prompt cancelled'));
            return;
          }
          p.signal?.addEventListener('abort', onAbort, { once: true });
          controller.signal.addEventListener('abort', onAbort, { once: true });
          modalState.prompt = {
            message: p.message,
            secret: p.type === 'secret',
            value: '',
            ...('placeholder' in p && p.placeholder ? { placeholder: p.placeholder } : {}),
            resolve: wrappedResolve,
          };
          scheduleRender();
        });
      },
    };

    void (async () => {
      try {
        const credential = await oauth.login(interaction, controller.signal);
        await opts.credentialStore.modify(provider.id, async () => credential);
        activeModalController = null;
        promptModelStep(provider, provider.baseURL);
      } catch (error) {
        activeModalController = null;
        if (controller.signal.aborted) {
          state.modal = null;
        } else {
          modalState.error = error instanceof Error ? error.message : String(error);
          modalState.status = 'OAuth sign-in failed.';
        }
        scheduleRender();
      }
    })();
  }

  // ---- Slash Command Handling ----

  async function executeSlashCommand(rawLine: string): Promise<boolean> {
    const trimmed = rawLine.trim();
    const spaceIdx = trimmed.indexOf(' ');
    const cmd = (spaceIdx > 0 ? trimmed.slice(0, spaceIdx) : trimmed).toLowerCase();
    const arg = spaceIdx > 0 ? trimmed.slice(spaceIdx + 1).trim() : '';

    if (cmd === '/exit' || cmd === '/quit') {
      cleanupAndExit();
      return true;
    }

    if (cmd === '/help') {
      pushSystem(
        'info',
        [
          'Slash commands:',
          '  /new                  Start a fresh session (reloads project rules)',
          '  /sessions             Toggle / focus the left sessions sidebar',
          '  /resume <id>          Resume a saved JSONL session',
          '  /fork [title]         Fork the current session into a new branch',
          '  /rewind [turns]       Undo recent turn(s) and restore workspace file checkpoints',
          '  /compact [focus]      Compact conversation context into a summary',
          '  /context              Show detailed context window token usage & rules',
          '  /rules [reload]       Show or reload AGENTS.md / ARI.md project rules',
          '  /permissions [...]    Inspect or manage allow/ask/deny permission rules',
          '  /model [p/model]      Open interactive model picker or switch directly',
          '  /login [provider]     Configure API key or OAuth (Anthropic/Google/OpenAI/etc.)',
          '  /logout [provider]    Remove stored credential',
          '  /auth                 Show configured providers & masked keys',
          '  /approve [on|off]     Toggle auto-approve mode',
          '  /mouse [on|off]       Toggle mouse wheel scroll & sidebar clicks',
          '  /mcp                  Show connected MCP servers & tools',
          '  /skills               List loaded workspace skills',
          '  /clear                Clear current session messages',
          '  /exit                 Quit Ari TUI',
          '',
          'Shortcuts:',
          '  @                     Fuzzy-search & attach workspace files to prompt',
          '  Ctrl+O                Toggle expanded thinking blocks & full tool outputs/diffs',
          '  Tab / Ctrl+B          Focus sidebar / toggle sidebar visibility',
          '  Shift+Tab             Cycle ask mode / auto-approve',
          '  Ctrl+N                New session',
          '  Mouse / PgUp / PgDn   Scroll chat or click sessions (Shift+drag for native select)',
          '  Shift+Enter / Ctrl+J  Insert newline in prompt',
          '  Esc / Ctrl+C          Stop active generation (Ctrl+C twice to quit)',
        ].join('\n'),
        'Ari TUI Help',
      );
      return true;
    }

    if (cmd === '/new') {
      await startNewSession();
      return true;
    }

    if (cmd === '/sessions') {
      state.sidebarOpen = true;
      state.focus = 'sessions';
      await refreshSessions();
      scheduleRender();
      return true;
    }

    if (cmd === '/resume') {
      if (!arg) {
        state.sidebarOpen = true;
        state.focus = 'sessions';
        await refreshSessions();
        scheduleRender();
        return true;
      }
      if (state.busy) {
        pushSystem('warn', 'Stop the active turn first (Esc) before switching sessions.');
        return true;
      }
      const ok = await loadSessionIntoView(arg);
      if (!ok) {
        pushSystem('warn', `Session "${arg}" not found; opened as new session.`);
      }
      return true;
    }

    if (cmd === '/fork') {
      if (state.busy) {
        pushSystem('warn', 'Stop the active turn first (Esc) before forking.');
        return true;
      }
      const existing = await opts.store.get(state.activeSessionId);
      if (!existing) {
        pushSystem('warn', 'Current session has no saved history yet.');
        return true;
      }
      const newId = opts.makeSessionId();
      const forked = await opts.store.fork(state.activeSessionId, newId, {
        ...(arg ? { title: arg } : {}),
      });
      await loadSessionIntoView(forked.id);
      pushSystem(
        'ok',
        `Forked "${state.activeSessionId}" from "${existing.id}" (${forked.messages.length} messages preserved).`,
        'Session forked',
      );
      return true;
    }

    if (cmd === '/rewind') {
      if (state.busy) {
        pushSystem('warn', 'Stop the active turn first (Esc) before rewinding.');
        return true;
      }
      const turns = arg ? Number.parseInt(arg, 10) : 1;
      if (!Number.isInteger(turns) || turns <= 0) {
        pushSystem('warn', 'Usage: /rewind [turns] (positive integer, default 1).');
        return true;
      }
      const existing = await opts.store.get(state.activeSessionId);
      if (!existing || existing.messages.length === 0) {
        pushSystem('info', 'Current session has no turns to rewind.');
        return true;
      }
      const rw = await opts.store.rewind(state.activeSessionId, turns);
      if (rw.rewoundTurns === 0) {
        pushSystem('info', 'No user turns available to rewind.');
        return true;
      }
      const restored = await opts.checkpointStore.restoreTurns(
        state.activeSessionId,
        rw.removedUserMessageIds,
        opts.cwd,
      );
      await loadSessionIntoView(state.activeSessionId);
      fileIndex.refreshIfStale((files) => {
        state.workspaceFiles = files;
        scheduleRender();
      });
      const details: string[] = [
        `Rewound ${rw.rewoundTurns} turn(s) (${rw.remainingMessages} message(s) remaining).`,
      ];
      if (restored.restoredFiles.length > 0) {
        details.push(`Restored files: ${restored.restoredFiles.join(', ')}`);
      }
      if (restored.deletedFiles.length > 0) {
        details.push(`Deleted newly created files: ${restored.deletedFiles.join(', ')}`);
      }
      if (restored.skippedFiles.length > 0) {
        details.push(
          `Skipped: ${restored.skippedFiles.map((f) => `${f.relPath} (${f.reason})`).join(', ')}`,
        );
      }
      details.push('Note: external bash side effects are not covered by file checkpoints.');
      pushSystem('ok', details.join('\n'), 'Session rewound');
      return true;
    }

    if (cmd === '/permissions') {
      const subParts = arg ? arg.split(/\s+/) : [];
      const sub = (subParts[0] ?? '').toLowerCase();
      const rest = subParts.slice(1).join(' ').trim();

      if (sub === 'reload') {
        await reloadSettings();
      } else if (sub === 'trust') {
        await trustWorkspaceForLocalSettings({ cwd: opts.cwd, ariHome: opts.ariHome });
        await reloadSettings();
        pushSystem(
          'ok',
          `Trusted workspace "${opts.cwd}" in ~/.ari/trust.json. Local .ari/settings.local.json allow rules are now active.`,
          'Workspace trusted',
        );
        return true;
      } else if ((sub === 'allow' || sub === 'deny' || sub === 'ask') && rest) {
        try {
          await saveLocalPermissionRule({
            cwd: opts.cwd,
            ariHome: opts.ariHome,
            action: sub,
            rule: rest,
          });
          await reloadSettings();
          pushSystem(
            'ok',
            `Saved "${rest}" to .ari/settings.local.json (${sub}).`,
            'Permission rule saved',
          );
        } catch (error) {
          pushSystem('error', error instanceof Error ? error.message : String(error));
        }
        return true;
      }

      await reloadSettings();
      const lines: string[] = [
        `Workspace trust (settings.local.json): ${loadedSettings.workspaceTrusted ? 'trusted' : 'untrusted (run /permissions trust to activate local allow rules)'}`,
        'Loaded files:',
        ...loadedSettings.files.map(
          (f) => `  [${f.scope}] ${f.path} (${f.loaded ? 'loaded' : 'not found'})`,
        ),
      ];
      if (loadedSettings.entries.length > 0) {
        lines.push('', `Active rules (${loadedSettings.entries.length}):`);
        for (const e of loadedSettings.entries) {
          const clampTag = e.clampedFromAllow ? ' [clamped allow→ask]' : '';
          lines.push(
            `  ${e.action.toUpperCase().padEnd(5)} ${e.rule.raw} (${e.source})${clampTag}`,
          );
        }
      } else {
        lines.push('', 'No custom permission rules configured (using safe defaults).');
      }
      if (loadedSettings.clampedRules.length > 0) {
        lines.push(
          '',
          `Warning: ${loadedSettings.clampedRules.length} untrusted allow rule(s) were clamped to ask.`,
        );
      }
      if (loadedSettings.clampedHooks.length > 0) {
        lines.push(
          '',
          `Warning: ${loadedSettings.clampedHooks.length} untrusted external hook(s) were quarantined until /permissions trust.`,
        );
      }
      lines.push(
        '',
        'Commands: /permissions reload | /permissions trust | /permissions allow <rule> | /permissions deny <rule>',
      );
      pushSystem(
        loadedSettings.clampedRules.length > 0 || loadedSettings.clampedHooks.length > 0
          ? 'warn'
          : 'info',
        lines.join('\n'),
        'Permissions',
      );
      return true;
    }

    if (cmd === '/rules') {
      if (arg.toLowerCase() === 'reload') {
        state.rules = await loadProjectRules({ cwd: opts.cwd, ariHome: opts.ariHome });
      }
      const lines: string[] = [];
      if (state.rules.files.length === 0) {
        lines.push('No AGENTS.md or ARI.md instruction files found.');
        lines.push('Search locations: ~/.ari/AGENTS.md, ~/.ari/ARI.md, and git root → cwd.');
      } else {
        for (const f of state.rules.files) {
          const badge = f.truncated ? ' [truncated]' : '';
          lines.push(`  [${f.scope}] ${f.displayPath} (${f.chars} chars)${badge}`);
        }
        lines.push(
          '',
          `Total: ${state.rules.files.length} file(s), ${state.rules.totalChars} chars.`,
        );
      }
      if (state.rules.skipped.length > 0) {
        lines.push('', 'Skipped:');
        for (const s of state.rules.skipped) {
          lines.push(`  - ${s.displayPath} (${s.reason})`);
        }
      }
      if (arg.toLowerCase() === 'reload') {
        lines.push(
          '',
          'Reloaded from disk. Start a `/new` session to freeze updated rules into its prompt.',
        );
      }
      pushSystem(state.rules.truncated ? 'warn' : 'info', lines.join('\n'), 'Project Rules');
      return true;
    }

    if (cmd === '/mouse') {
      if (arg === 'on' || arg === 'true') setMouseTracking(true);
      else if (arg === 'off' || arg === 'false') setMouseTracking(false);
      else setMouseTracking(!state.mouseEnabled);
      pushSystem(
        'info',
        state.mouseEnabled
          ? 'Mouse tracking enabled (scroll wheel & sidebar clicks). Hold Shift (or Option on Terminal.app) while dragging to select text natively.'
          : 'Mouse tracking disabled (native terminal text selection active). Run `/mouse on` to re-enable.',
      );
      return true;
    }

    if (cmd === '/context' || cmd === '/ctx' || cmd === '/usage') {
      const u = await refreshContextUsage();
      const report = formatContextUsageReport({
        usage: u,
        rules: state.rules,
        cacheMetrics: state.cacheMetrics,
      });
      pushSystem(report.tone, report.text, report.title);
      return true;
    }

    if (cmd === '/compact') {
      if (state.busy) {
        pushSystem('warn', 'Current turn is still running. Press Esc to stop before compacting.');
        return true;
      }
      const current = await refreshActiveModelInfo();
      if (!current) {
        pushSystem('warn', 'No active model configured. Run /login first.');
        return true;
      }
      const controller = new AbortController();
      activeTurnController = controller;
      state.busy = true;
      state.statusMessage = 'compacting context…';
      startSpinner();
      scheduleRender();

      try {
        const cfg = await opts.configStore.read();
        const summaryModel = await resolveSummaryModelPort({
          summaryModel: cfg.compaction?.summaryModel,
          config: cfg,
          configStore: opts.configStore,
          credentialStore: opts.credentialStore,
          authContext: opts.authContext,
        });
        const result = await opts.runCompactFn({
          model: summaryModel ?? current.port,
          store: opts.store,
          sessionId: state.activeSessionId,
          contextWindowTokens: current.limits.contextWindowTokens,
          ...(arg ? { focusInstruction: arg } : {}),
          signal: controller.signal,
        });
        if (result.kind === 'applied') {
          state.contextUsage = result.after;
          const summaryHeader = `${formatTokens(result.before.usedTokens)} (${result.before.percent}%) → ${formatTokens(result.after.usedTokens)} (${result.after.percent}%) · saved ${formatTokens(result.savedTokens)} tokens · ${result.compactedMessages} msgs summarized`;
          pushSystem('ok', `${summaryHeader}\n\n${result.summary}`, 'Context compacted');
          await refreshSessions();
        } else if (result.kind === 'skipped') {
          state.contextUsage = result.after;
          pushSystem('info', result.reason, 'Compact skipped');
        } else if (result.kind === 'aborted') {
          pushSystem('warn', 'Context compaction cancelled.');
        } else {
          pushSystem('error', result.reason, 'Compaction failed');
        }
      } catch (error) {
        pushSystem(
          'error',
          error instanceof Error ? error.message : String(error),
          'Compaction failed',
        );
      } finally {
        activeTurnController = null;
        state.busy = false;
        state.statusMessage = null;
        stopSpinner();
        await refreshContextUsage();
        scheduleRender();
      }
      return true;
    }

    if (cmd === '/login') {
      await openLoginModal(arg || undefined);
      return true;
    }

    if (cmd === '/logout') {
      const cfg = await opts.configStore.read();
      const target = arg || cfg.defaultProvider || activeProviderId;
      if (!target) {
        pushSystem('warn', 'Usage: /logout <provider>');
        return true;
      }
      await opts.credentialStore.delete(target);
      await refreshActiveModelInfo();
      await refreshContextUsage();
      pushSystem('ok', `Removed stored credential for "${target}".`);
      return true;
    }

    if (cmd === '/auth' || cmd === '/status') {
      const { defaultProvider, defaultModel, providers } = await listProviderStatuses(
        opts.configStore,
        opts.credentialStore,
        opts.authContext,
      );
      const lines = providers.map((p) => {
        const mark = p.id === defaultProvider ? '*' : ' ';
        const oauthTag = p.supportsOAuth ? ' [OAuth]' : '';
        const st = p.configured
          ? `configured (${p.authType}, ${p.source}, ${p.masked ?? 'set'})`
          : 'not configured';
        return `${mark} ${p.id.padEnd(15)} ${p.name}${oauthTag} — ${st}`;
      });
      if (defaultProvider) {
        lines.push('', `Default: ${defaultProvider}/${defaultModel ?? ''}`);
      }
      pushSystem('info', lines.join('\n'), 'Provider Auth Status');
      return true;
    }

    if (cmd === '/model') {
      const config = await opts.configStore.read();
      if (!arg) {
        await openModelModal();
        return true;
      }
      const slash = arg.indexOf('/');
      const candidateProvider = slash > 0 ? arg.slice(0, slash) : undefined;
      const isKnownPrefix =
        candidateProvider !== undefined && Boolean(getEffectiveProvider(candidateProvider, config));
      const nextProvider = isKnownPrefix
        ? candidateProvider
        : (config.defaultProvider ?? activeProviderId ?? undefined);
      const nextModel = isKnownPrefix ? arg.slice(slash + 1) : arg;
      if (!nextProvider || !getEffectiveProvider(nextProvider, config)) {
        pushSystem(
          'error',
          `Unknown provider "${candidateProvider ?? nextProvider ?? ''}". Try /model anthropic/claude-sonnet-4-6`,
        );
        return true;
      }
      await applyModelSelection(nextProvider, nextModel);
      return true;
    }

    if (cmd === '/approve') {
      if (arg === 'on' || arg === 'true') state.autoApprove = true;
      else if (arg === 'off' || arg === 'false') state.autoApprove = false;
      else state.autoApprove = !state.autoApprove;
      pushSystem(
        'info',
        state.autoApprove
          ? 'Auto-approve enabled for this session.'
          : 'Ask mode enabled (mutating & MCP tools require approval).',
      );
      return true;
    }

    if (cmd === '/mcp') {
      const list = opts.mcp.status();
      if (list.length === 0) {
        pushSystem(
          'info',
          'No MCP servers configured. Add ~/.ari/mcp.json or <cwd>/.ari/mcp.json and restart.',
          'MCP Servers',
        );
      } else {
        const lines = list.map((s) =>
          s.status === 'connected'
            ? `● ${s.name} (${s.transport}) — ${s.toolCount} tools${s.tools.length ? `: ${s.tools.join(', ')}` : ''}`
            : `✗ ${s.name} (${s.status})${s.error ? `: ${s.error}` : ''}`,
        );
        pushSystem('info', lines.join('\n'), 'MCP Servers');
      }
      return true;
    }

    if (cmd === '/skills') {
      await refreshSkillsFromDisk();
      if (state.skills.length === 0) {
        pushSystem(
          'info',
          'No skills loaded. Place SKILL.md files under ~/.ari/skills, .ari/skills, ./skills, or set ARI_SKILLS_DIR.',
          'Skills',
        );
      } else {
        pushSystem(
          'info',
          state.skills.map((s) => `/${s.name} — ${s.description}`).join('\n'),
          'Loaded Skills',
        );
      }
      return true;
    }

    if (cmd === '/clear') {
      if (state.busy) {
        pushSystem('warn', 'Stop the active turn first (Esc) before clearing.');
        return true;
      }
      await opts.store.clear(state.activeSessionId);
      state.items = [];
      state.scrollOffset = 0;
      await refreshSessions();
      await refreshContextUsage();
      pushSystem('ok', `Cleared session ${state.activeSessionId}.`);
      return true;
    }

    // Check if it's a workspace skill invocation (e.g. `/my-skill do X`)
    const matchedSkill = state.skills.find((s) => `/${s.name}`.toLowerCase() === cmd);
    if (matchedSkill) {
      void startChatTurn(arg || `Run skill ${matchedSkill.name}`, [matchedSkill.name]);
      return true;
    }

    return false;
  }

  // ---- Chat Turn Execution ----

  async function startChatTurn(promptText: string, explicitSkills?: string[]): Promise<void> {
    if (state.busy) return;
    const current = await refreshActiveModelInfo();
    if (!current) {
      pushSystem('warn', 'No active credentials configured. Opening /login…');
      await openLoginModal();
      return;
    }

    const mentioned = await resolveMentionedFilesContext(opts.cwd, promptText);

    const userItem: ChatItem = {
      kind: 'user',
      id: randomUUID(),
      text: promptText,
    };
    const assistantItem: Extract<ChatItem, { kind: 'assistant' }> = {
      kind: 'assistant',
      id: randomUUID(),
      reasoning: '',
      tools: [],
      text: '',
      streaming: true,
      startedAt: Date.now(),
    };
    state.items.push(userItem, assistantItem);
    state.scrollOffset = 0;
    state.busy = true;
    state.statusMessage = 'thinking…';
    startSpinner();
    scheduleRender();

    const controller = new AbortController();
    activeTurnController = controller;
    await reloadSettings();

    const approvalQueue = createApprovalQueue<TuiContext>({
      signal: controller.signal,
      evaluatePolicy: (toolName, input, callCtx) =>
        evaluatePermissionPolicy(loadedSettings.entries, {
          toolName,
          input,
          cwd: callCtx.cwd,
          readOnly: Boolean(opts.readOnly),
          autoApprove: state.autoApprove,
        }),
      loadDiff: (toolName, input) =>
        previewToolFileDiff(opts.cwd, toolName, input).catch(() => null),
      onPendingChange: (pending, { queuedCount, activeToolName }) => {
        state.pendingApproval = pending;
        state.pendingApprovalQueueCount = queuedCount;
        if (pending) {
          state.statusMessage = formatApprovalStatusMessage(pending.toolName, queuedCount);
        } else if (
          !controller.signal.aborted &&
          state.statusMessage?.startsWith('awaiting approval:')
        ) {
          state.statusMessage = activeToolName ? `running ${activeToolName}…` : 'thinking…';
        }
        scheduleRender();
      },
      onSessionRule: async (ruleToAdd) => {
        sessionRules.push({ action: 'allow', raw: ruleToAdd });
        await reloadSettings();
      },
      onSaveLocalRule: async (ruleToSave) => {
        await saveLocalPermissionRule({
          cwd: opts.cwd,
          ariHome: opts.ariHome,
          action: 'allow',
          rule: ruleToSave,
        }).catch(() => {});
        await reloadSettings();
      },
    });

    const evaluateToolPermission = (
      toolName: string,
      input: unknown,
      callCtx: TuiContext,
      evalOpts?: { headless?: boolean },
    ): Promise<BeforeToolCallResult> =>
      approvalQueue.evaluateToolPermission(toolName, input, callCtx, evalOpts);

    const resolveSubagentModel = async (
      _ctx?: TuiContext,
      modelOverride?: string,
    ): Promise<ResolvedSubagentModel> => {
      const targetSpec = modelOverride ?? loadedSettings.subagentModel;
      if (targetSpec) {
        const cfg = await opts.configStore.read();
        const parsed = parseModelOverride(targetSpec, cfg);
        const subActive = await resolveActiveModel(
          opts.configStore,
          opts.credentialStore,
          opts.authContext,
          {
            ...(parsed.providerId ? { providerId: parsed.providerId } : {}),
            modelId: parsed.modelId,
          },
        ).catch(() => null);
        if (subActive) {
          const subWireApi =
            subActive.auth.auth.wireApi ?? subActive.provider.wireApi ?? 'chat-completions';
          return {
            port: buildModelPort(subActive, opts.credentialStore, opts.authContext),
            label: `${subActive.provider.id}/${subActive.modelId}`,
            providerId: subActive.provider.id,
            modelId: subActive.modelId,
            wireApi: subWireApi,
            reasoningReplay: resolveReasoningReplay({
              providerId: subActive.provider.id,
              wireApi: subWireApi,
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
        port: current.port,
        label: current.label,
        providerId: current.providerId,
        modelId: current.modelId,
        wireApi: current.wireApi,
        reasoningReplay: resolveReasoningReplay({
          providerId: current.providerId,
          wireApi: current.wireApi,
          modelId: current.modelId,
        }),
        limits: current.limits,
      };
    };

    const [turnConfig, loadedCustomAgents] = await Promise.all([
      opts.configStore.read(),
      loadCustomAgents({
        cwd: opts.cwd,
        ariHome: opts.ariHome,
        workspaceTrusted: loadedSettings.workspaceTrusted,
      }).catch(() => null),
    ]);
    const turnSessionId = state.activeSessionId;
    const [summaryModel, telemetry] = await Promise.all([
      supportsDefaultSummaryCompaction(current.limits)
        ? resolveSummaryModelPort({
            summaryModel: turnConfig.compaction?.summaryModel,
            config: turnConfig,
            configStore: opts.configStore,
            credentialStore: opts.credentialStore,
            authContext: opts.authContext,
          })
        : Promise.resolve(undefined),
      resolveHostTelemetrySink({
        telemetry: turnConfig.telemetry,
        authContext: opts.authContext,
        defaultServiceName: 'ari-tui',
      }),
    ]);

    const profile = opts.createProfile({
      model: current.port,
      modelLabel: current.label,
      providerId: current.providerId,
      modelId: current.modelId,
      ...(turnConfig.budget ? { budget: turnConfig.budget } : {}),
      ...(turnConfig.compaction ? { compactionConfig: turnConfig.compaction } : {}),
      ...(summaryModel ? { summaryModel } : {}),
      isSharedPrefixWarm: () =>
        prefixWarmth.isWarm(turnSessionId, current.label, turnConfig.compaction?.warmTtlMs),
      telemetry,
      extraTools: opts.mcp.toKernelTools<TuiContext>({ exposure: 'deferred' }),
      ...(activeSkillsProvider ? { skills: activeSkillsProvider } : {}),
      projectRules: state.rules,
      limits: current.limits,
      wireApi: current.wireApi,
      includeWebTools: true,
      includeSubagent: true,
      subagentModel: (ctx) => resolveSubagentModel(ctx),
      ...(loadedCustomAgents ? { customAgents: loadedCustomAgents.agents } : {}),
      customAgentModel: (ctx, modelOverride) => resolveSubagentModel(ctx, modelOverride),
      interactivePermissions: !opts.readOnly,
      settings: () => loadedSettings,
      cwd: opts.cwd,
      sessionId: turnSessionId,
      ...(loadedSettings.webSearchProvider
        ? { preferredSearchProvider: loadedSettings.webSearchProvider }
        : {}),
      evaluateToolPermission,
    });

    try {
      const turnCtx: TuiContext = {
        cwd: opts.cwd,
        resolveEnv: async (name) => (await opts.authContext.env(name))?.value,
        checkUrlPermission: async (targetUrl) => {
          const res = evaluatePermissionPolicy(loadedSettings.entries, {
            toolName: 'web_fetch',
            input: { url: targetUrl.toString() },
            cwd: opts.cwd,
            readOnly: Boolean(opts.readOnly),
            autoApprove: state.autoApprove,
          });
          return { allowed: res.decision === 'allow', reason: res.reason };
        },
      };
      const result = await opts.runTurnFn({
        profile,
        store: opts.store,
        sessionId: turnSessionId,
        ctx: turnCtx,
        text: promptText,
        ...(mentioned ? { extraContextText: mentioned.contextText } : {}),
        checkpointStore: opts.checkpointStore,
        ...(explicitSkills?.length ? { explicitSkills } : {}),
        prefixDrift,
        prefixWarmth,
        telemetry,
        signal: controller.signal,
        onContextUsage(usage) {
          state.contextUsage = usage;
          void Promise.resolve(resolveCacheMetrics(turnSessionId))
            .then((m) => {
              state.cacheMetrics = m ?? null;
              scheduleRender();
            })
            .catch(() => {});
          scheduleRender();
        },
        onEvent(event) {
          switch (event.type) {
            case 'reasoning_delta':
              assistantItem.reasoning += event.text;
              state.statusMessage = 'thinking…';
              scheduleRender();
              break;
            case 'text_delta':
              assistantItem.text += event.text;
              state.statusMessage = 'responding…';
              scheduleRender();
              break;
            case 'tool_call':
              assistantItem.tools.push({
                id: event.toolCallId,
                toolName: event.toolName,
                inputPreview: JSON.stringify(event.input ?? {}).slice(0, 160),
                done: false,
              });
              state.statusMessage = `running ${event.toolName}…`;
              scheduleRender();
              break;
            case 'tool_progress': {
              const target = [...assistantItem.tools]
                .reverse()
                .find((t) => t.id === event.toolCallId || !t.done);
              if (target) {
                target.progress = event.message;
                scheduleRender();
              }
              break;
            }
            case 'tool_result': {
              const target =
                assistantItem.tools.find((t) => t.id === event.toolCallId) ??
                [...assistantItem.tools].reverse().find((t) => !t.done);
              if (target) {
                target.done = true;
                target.outputPreview = event.content.slice(0, 180);
                target.fullOutput = event.content.slice(0, MAX_TOOL_FULL_OUTPUT_CHARS);
                if (isFileDiffDetails(event.details)) {
                  target.diff = event.details;
                }
                target.isError = event.isError;
              }
              state.statusMessage = 'thinking…';
              scheduleRender();
              break;
            }
            case 'compaction_start':
              state.statusMessage = 'compacting context…';
              scheduleRender();
              break;
          }
        },
      });
      assistantItem.streaming = false;
      assistantItem.meta = `${result.end.reason} · ${result.steps} step${result.steps === 1 ? '' : 's'} · ${formatTokens(result.usage.inputTokens)} in / ${formatTokens(result.usage.outputTokens)} out`;
      if (result.end.reason === 'error') {
        pushSystem('error', `${result.end.code}: ${result.end.message}`);
      }
    } catch (error) {
      assistantItem.streaming = false;
      pushSystem('error', error instanceof Error ? error.message : String(error), 'Turn failed');
    } finally {
      activeTurnController = null;
      state.busy = false;
      state.statusMessage = null;
      state.pendingApproval = null;
      state.pendingApprovalQueueCount = 0;
      stopSpinner();
      await refreshSessions();
      await refreshContextUsage();
      scheduleRender();
    }
  }

  // ---- Input Editing Helpers ----

  function syncMentionStateAfterInputChange(): void {
    state.slashIndex = 0;
    state.mentionIndex = 0;
    const mention = detectActiveMention(state.input, state.cursor);
    if (!mention) {
      state.mentionDismissedAt = null;
      return;
    }
    if (state.mentionDismissedAt !== mention.startIndex) {
      state.mentionDismissedAt = null;
      fileIndex.refreshIfStale((files) => {
        state.workspaceFiles = files;
        scheduleRender();
      });
    }
  }

  function insertTextAtCursor(text: string): void {
    const chars = [...state.input];
    const insertChars = [...text.replace(/\r\n/g, '\n')];
    chars.splice(state.cursor, 0, ...insertChars);
    state.input = chars.join('');
    state.cursor += insertChars.length;
    syncMentionStateAfterInputChange();
  }

  function backspaceAtCursor(): void {
    if (state.cursor <= 0) return;
    const chars = [...state.input];
    chars.splice(state.cursor - 1, 1);
    state.input = chars.join('');
    state.cursor -= 1;
    syncMentionStateAfterInputChange();
  }

  function deleteAtCursor(): void {
    const chars = [...state.input];
    if (state.cursor >= chars.length) return;
    chars.splice(state.cursor, 1);
    state.input = chars.join('');
    syncMentionStateAfterInputChange();
  }

  function deleteWordBackwards(): void {
    if (state.cursor <= 0) return;
    const chars = [...state.input];
    let i = state.cursor;
    while (i > 0 && chars[i - 1] === ' ') i -= 1;
    while (i > 0 && chars[i - 1] !== ' ' && chars[i - 1] !== '\n') i -= 1;
    chars.splice(i, state.cursor - i);
    state.input = chars.join('');
    state.cursor = i;
    syncMentionStateAfterInputChange();
  }

  function applyMentionCompletion(selectedPath: string): boolean {
    const mention = detectActiveMention(state.input, state.cursor);
    if (!mention) return false;
    const chars = [...state.input];
    const replacement = [...`@${selectedPath} `];
    chars.splice(mention.startIndex, mention.endIndex - mention.startIndex, ...replacement);
    state.input = chars.join('');
    state.cursor = mention.startIndex + replacement.length;
    state.mentionIndex = 0;
    state.mentionDismissedAt = null;
    scheduleRender();
    return true;
  }

  // ---- Mouse Dispatch ----

  function handleMouseEvent(ev: Extract<KeyEvent, { type: 'mouse' }>): void {
    if (state.modal) {
      if (state.modal.kind === 'select_provider' && state.modal.providers.length > 0) {
        if (ev.action === 'wheel_up') {
          state.modal.selectedIndex =
            (state.modal.selectedIndex - 1 + state.modal.providers.length) %
            state.modal.providers.length;
          scheduleRender();
        } else if (ev.action === 'wheel_down') {
          state.modal.selectedIndex =
            (state.modal.selectedIndex + 1) % state.modal.providers.length;
          scheduleRender();
        }
      } else if (state.modal.kind === 'select_model') {
        const filtered = filterModelPickerEntries(state.modal.entries, state.modal.filterQuery);
        if (filtered.length > 0) {
          if (ev.action === 'wheel_up') {
            state.modal.selectedIndex =
              (state.modal.selectedIndex - 1 + filtered.length) % filtered.length;
            scheduleRender();
          } else if (ev.action === 'wheel_down') {
            state.modal.selectedIndex = (state.modal.selectedIndex + 1) % filtered.length;
            scheduleRender();
          }
        }
      }
      return;
    }

    const inSidebar = lastLayout.sidebarWidth > 0 && ev.col <= lastLayout.sidebarWidth;
    if (inSidebar) {
      if (ev.action === 'wheel_up' && state.sessions.length > 0) {
        state.selectedSessionIndex = Math.max(0, state.selectedSessionIndex - 1);
        scheduleRender();
        return;
      }
      if (ev.action === 'wheel_down' && state.sessions.length > 0) {
        state.selectedSessionIndex = Math.min(
          state.sessions.length - 1,
          state.selectedSessionIndex + 1,
        );
        scheduleRender();
        return;
      }
      if (ev.action === 'left_down' && !state.pendingApproval) {
        // Click on `[^N]` in sidebar header row
        if (ev.row === 1 && ev.col >= Math.max(1, lastLayout.sidebarWidth - 4)) {
          void startNewSession();
          return;
        }
        if (ev.row >= lastLayout.sidebarBodyStartRow && ev.row <= lastLayout.sidebarBodyEndRow) {
          const offset = Math.floor(
            (ev.row - lastLayout.sidebarBodyStartRow) / lastLayout.sidebarItemsPerSession,
          );
          const idx = lastLayout.sidebarWindowStart + offset;
          const chosen = state.sessions[idx];
          if (chosen) {
            state.selectedSessionIndex = idx;
            if (state.busy) {
              pushSystem('warn', 'Stop current turn (Esc) before switching sessions.');
            } else {
              state.focus = 'input';
              void loadSessionIntoView(chosen.id);
            }
          }
        }
      }
      return;
    }

    // Right pane mouse events
    if (ev.action === 'wheel_up') {
      state.scrollOffset = Math.min(state.maxScrollOffset, state.scrollOffset + 3);
      scheduleRender();
      return;
    }
    if (ev.action === 'wheel_down') {
      state.scrollOffset = Math.max(0, state.scrollOffset - 3);
      scheduleRender();
      return;
    }
    if (ev.action === 'left_down' && !state.pendingApproval && state.focus !== 'input') {
      state.focus = 'input';
      scheduleRender();
    }
  }

  // ---- Key Dispatch ----

  function handleModalKey(ev: KeyEvent): void {
    const modal = state.modal;
    if (!modal) return;
    if (ev.type === 'mouse') {
      handleMouseEvent(ev);
      return;
    }

    if (ev.type === 'escape' || (ev.type === 'ctrl' && ev.key === 'c')) {
      closeModal();
      return;
    }

    if (modal.kind === 'select_provider') {
      if (ev.type === 'up') {
        modal.selectedIndex =
          (modal.selectedIndex - 1 + modal.providers.length) % modal.providers.length;
      } else if (ev.type === 'down') {
        modal.selectedIndex = (modal.selectedIndex + 1) % modal.providers.length;
      } else if (ev.type === 'enter') {
        const chosen = modal.providers[modal.selectedIndex];
        if (chosen) beginProviderConfigure(chosen);
      }
      scheduleRender();
      return;
    }

    if (modal.kind === 'select_model') {
      const filtered = filterModelPickerEntries(modal.entries, modal.filterQuery);
      if (ev.type === 'up') {
        if (filtered.length > 0) {
          modal.selectedIndex = (modal.selectedIndex - 1 + filtered.length) % filtered.length;
        }
      } else if (ev.type === 'down') {
        if (filtered.length > 0) {
          modal.selectedIndex = (modal.selectedIndex + 1) % filtered.length;
        }
      } else if (ev.type === 'backspace') {
        const chars = [...modal.filterQuery];
        chars.pop();
        modal.filterQuery = chars.join('');
        modal.selectedIndex = 0;
      } else if (ev.type === 'ctrl' && ev.key === 'u') {
        modal.filterQuery = '';
        modal.selectedIndex = 0;
      } else if (ev.type === 'char') {
        modal.filterQuery += ev.value;
        modal.selectedIndex = 0;
      } else if (ev.type === 'paste') {
        modal.filterQuery += ev.value.replace(/[\r\n]/g, '');
        modal.selectedIndex = 0;
      } else if (ev.type === 'enter') {
        const chosen = filtered[Math.max(0, Math.min(modal.selectedIndex, filtered.length - 1))];
        if (!chosen) return;
        if (chosen.isCustomEntry) {
          state.modal = {
            kind: 'input_text',
            title: `Custom Model: ${chosen.providerName}`,
            prompt: `Enter model ID for ${chosen.providerId}:`,
            value: '',
            secret: false,
            placeholder: 'e.g. claude-sonnet-4-6',
            allowEmpty: false,
            onSubmit: (val) => {
              const trimmed = val.trim();
              if (!trimmed) {
                closeModal();
                return;
              }
              void applyModelSelection(chosen.providerId, trimmed);
            },
          };
          scheduleRender();
          return;
        }
        void applyModelSelection(chosen.providerId, chosen.modelId);
        return;
      }
      scheduleRender();
      return;
    }

    if (modal.kind === 'select_method') {
      if (ev.type === 'up' || ev.type === 'down') {
        modal.selectedIndex = modal.selectedIndex === 0 ? 1 : 0;
      } else if (ev.type === 'char' && ev.value === '1') {
        beginOAuthFlow(modal.provider);
        return;
      } else if (ev.type === 'char' && ev.value === '2') {
        beginApiKeyFlow(modal.provider);
        return;
      } else if (ev.type === 'enter') {
        if (modal.selectedIndex === 0) beginOAuthFlow(modal.provider);
        else beginApiKeyFlow(modal.provider);
        return;
      }
      scheduleRender();
      return;
    }

    if (modal.kind === 'input_text') {
      if (ev.type === 'enter') {
        if (!modal.allowEmpty && !modal.value.trim()) return;
        modal.onSubmit(modal.value);
      } else if (ev.type === 'backspace') {
        const chars = [...modal.value];
        chars.pop();
        modal.value = chars.join('');
      } else if (ev.type === 'ctrl' && ev.key === 'u') {
        modal.value = '';
      } else if (ev.type === 'char') {
        modal.value += ev.value;
      } else if (ev.type === 'paste') {
        modal.value += ev.value.replace(/[\r\n]/g, '');
      }
      scheduleRender();
      return;
    }

    if (modal.kind === 'oauth_progress' && modal.prompt) {
      if (ev.type === 'enter') {
        const val = modal.prompt.value;
        modal.prompt.resolve(val);
      } else if (ev.type === 'backspace') {
        const chars = [...modal.prompt.value];
        chars.pop();
        modal.prompt.value = chars.join('');
      } else if (ev.type === 'ctrl' && ev.key === 'u') {
        modal.prompt.value = '';
      } else if (ev.type === 'char') {
        modal.prompt.value += ev.value;
      } else if (ev.type === 'paste') {
        modal.prompt.value += ev.value.replace(/[\r\n]/g, '');
      }
      scheduleRender();
    }
  }

  function handleKeyEvent(ev: KeyEvent): void {
    if (ev.type === 'mouse') {
      handleMouseEvent(ev);
      return;
    }

    // 1. Modal takes top priority
    if (state.modal) {
      handleModalKey(ev);
      return;
    }

    // 2. Pending Tool Approval takes second priority
    if (state.pendingApproval) {
      if (ev.type === 'char') {
        const lower = ev.value.toLowerCase();
        if (lower === 'y') state.pendingApproval.resolve('once');
        else if (lower === 'a') state.pendingApproval.resolve('session_rule');
        else if (lower === 's') state.pendingApproval.resolve('save_local');
        else if (lower === 'n') state.pendingApproval.resolve('deny');
      } else if (ev.type === 'tab' && ev.shift) {
        state.autoApprove = !state.autoApprove;
        if (state.autoApprove) {
          state.pendingApproval.resolve('once');
        } else {
          scheduleRender();
        }
      } else if (ev.type === 'escape' || ev.type === 'enter') {
        state.pendingApproval.resolve('deny');
      } else if (ev.type === 'ctrl' && ev.key === 'c') {
        activeTurnController?.abort();
        state.pendingApproval?.resolve('deny');
      }
      return;
    }

    // 3. Global shortcuts
    if (ev.type === 'ctrl' && ev.key === 'c') {
      if (state.busy && activeTurnController) {
        activeTurnController.abort();
        state.statusMessage = 'stopping…';
        scheduleRender();
        return;
      }
      if (state.input.length > 0) {
        state.input = '';
        state.cursor = 0;
        state.slashIndex = 0;
        state.mentionIndex = 0;
        state.mentionDismissedAt = null;
        scheduleRender();
        return;
      }
      const now = Date.now();
      if (now - state.ctrlCPressedAt < 1_500) {
        cleanupAndExit();
        return;
      }
      state.ctrlCPressedAt = now;
      pushSystem('info', 'Press Ctrl+C again (or type /exit) to quit Ari.');
      return;
    }

    if (ev.type === 'ctrl' && ev.key === 'd' && state.input.length === 0 && !state.busy) {
      cleanupAndExit();
      return;
    }

    if (ev.type === 'ctrl' && ev.key === 'o') {
      state.detailsExpanded = !state.detailsExpanded;
      scheduleRender();
      return;
    }

    if (ev.type === 'ctrl' && ev.key === 'b') {
      state.sidebarOpen = !state.sidebarOpen;
      if (!state.sidebarOpen && state.focus === 'sessions') {
        state.focus = 'input';
      }
      scheduleRender();
      return;
    }

    if (ev.type === 'ctrl' && ev.key === 'n') {
      void startNewSession();
      return;
    }

    if (ev.type === 'tab' && ev.shift) {
      state.autoApprove = !state.autoApprove;
      scheduleRender();
      return;
    }

    if (ev.type === 'pageup' || (ev.type === 'up' && ev.alt)) {
      state.scrollOffset = Math.min(state.maxScrollOffset, state.scrollOffset + 6);
      scheduleRender();
      return;
    }
    if (ev.type === 'pagedown' || (ev.type === 'down' && ev.alt)) {
      state.scrollOffset = Math.max(0, state.scrollOffset - 6);
      scheduleRender();
      return;
    }

    // 4. Sidebar focused navigation
    if (state.focus === 'sessions') {
      if (ev.type === 'tab' || ev.type === 'escape' || (ev.type === 'right' && ev.alt)) {
        state.focus = 'input';
        scheduleRender();
        return;
      }
      if (ev.type === 'up' || (ev.type === 'char' && ev.value === 'k')) {
        if (state.sessions.length > 0) {
          state.selectedSessionIndex =
            (state.selectedSessionIndex - 1 + state.sessions.length) % state.sessions.length;
        }
        scheduleRender();
        return;
      }
      if (ev.type === 'down' || (ev.type === 'char' && ev.value === 'j')) {
        if (state.sessions.length > 0) {
          state.selectedSessionIndex = (state.selectedSessionIndex + 1) % state.sessions.length;
        }
        scheduleRender();
        return;
      }
      if (ev.type === 'enter') {
        const chosen = state.sessions[state.selectedSessionIndex];
        if (chosen && !state.busy) {
          state.focus = 'input';
          void loadSessionIntoView(chosen.id);
        } else if (state.busy) {
          pushSystem('warn', 'Stop current turn (Esc) before switching sessions.');
        }
        return;
      }
      if (ev.type === 'char' && ev.value === 'n') {
        void startNewSession();
        return;
      }
      if (ev.type === 'char' && (ev.value === 'd' || ev.value === 'x')) {
        const chosen = state.sessions[state.selectedSessionIndex];
        if (!chosen) return;
        if (state.busy && chosen.id === state.activeSessionId) {
          pushSystem('warn', 'Cannot delete the active session while a turn is running.');
          return;
        }
        void (async () => {
          await opts.store.clear(chosen.id);
          if (chosen.id === state.activeSessionId) {
            state.activeSessionId = opts.makeSessionId();
            state.items = [];
            state.scrollOffset = 0;
          }
          await refreshSessions();
          scheduleRender();
        })();
        return;
      }
      return;
    }

    // 5. Chat Input Focused
    const slashMatches = filterSlashCommands(state.input, state.skills);
    const slashOpen = slashMatches.length > 0;

    const activeMention = !slashOpen ? detectActiveMention(state.input, state.cursor) : null;
    const mentionMatches =
      activeMention && activeMention.startIndex !== state.mentionDismissedAt
        ? filterWorkspaceFiles(state.workspaceFiles, activeMention.query, 8)
        : [];
    const mentionOpen = mentionMatches.length > 0;

    if (ev.type === 'escape') {
      if (state.busy && activeTurnController) {
        activeTurnController.abort();
        state.statusMessage = 'stopping…';
      } else if (slashOpen) {
        state.input = '';
        state.cursor = 0;
        state.slashIndex = 0;
      } else if (mentionOpen && activeMention) {
        state.mentionDismissedAt = activeMention.startIndex;
        state.mentionIndex = 0;
      } else if (state.scrollOffset > 0) {
        state.scrollOffset = 0;
      }
      scheduleRender();
      return;
    }

    if (ev.type === 'tab' && !ev.shift) {
      if (slashOpen) {
        const selected = slashMatches[Math.min(state.slashIndex, slashMatches.length - 1)];
        if (selected) {
          state.input = selected.takesArg ? `${selected.name} ` : selected.name;
          state.cursor = [...state.input].length;
          state.slashIndex = 0;
          scheduleRender();
        }
        return;
      }
      if (mentionOpen) {
        const selected = mentionMatches[Math.min(state.mentionIndex, mentionMatches.length - 1)];
        if (selected) {
          applyMentionCompletion(selected);
        }
        return;
      }
      // Switch focus to left sessions sidebar (opening it if hidden)
      state.sidebarOpen = true;
      state.focus = 'sessions';
      const activeIdx = state.sessions.findIndex((s) => s.id === state.activeSessionId);
      if (activeIdx >= 0) state.selectedSessionIndex = activeIdx;
      scheduleRender();
      return;
    }

    if (ev.type === 'left' && ev.alt) {
      state.sidebarOpen = true;
      state.focus = 'sessions';
      scheduleRender();
      return;
    }

    if (slashOpen) {
      if (ev.type === 'up') {
        state.slashIndex = (state.slashIndex - 1 + slashMatches.length) % slashMatches.length;
        scheduleRender();
        return;
      }
      if (ev.type === 'down') {
        state.slashIndex = (state.slashIndex + 1) % slashMatches.length;
        scheduleRender();
        return;
      }
      if (ev.type === 'enter' && !ev.shift) {
        const selected = slashMatches[Math.min(state.slashIndex, slashMatches.length - 1)];
        if (selected) {
          if (selected.takesArg) {
            state.input = `${selected.name} `;
            state.cursor = [...state.input].length;
            state.slashIndex = 0;
            scheduleRender();
            return;
          }
          state.input = '';
          state.cursor = 0;
          state.slashIndex = 0;
          scheduleRender();
          void executeSlashCommand(selected.name);
          return;
        }
      }
    }

    if (mentionOpen) {
      if (ev.type === 'up') {
        state.mentionIndex =
          (state.mentionIndex - 1 + mentionMatches.length) % mentionMatches.length;
        scheduleRender();
        return;
      }
      if (ev.type === 'down') {
        state.mentionIndex = (state.mentionIndex + 1) % mentionMatches.length;
        scheduleRender();
        return;
      }
      if (ev.type === 'enter' && !ev.shift) {
        const selected = mentionMatches[Math.min(state.mentionIndex, mentionMatches.length - 1)];
        if (selected) {
          applyMentionCompletion(selected);
          return;
        }
      }
    }

    if (ev.type === 'enter') {
      if (ev.shift) {
        insertTextAtCursor('\n');
        scheduleRender();
        return;
      }
      const line = state.input.trim();
      if (!line) return;
      state.inputHistory.push(line);
      if (state.inputHistory.length > 100) state.inputHistory.shift();
      state.historyIndex = -1;
      state.input = '';
      state.cursor = 0;
      state.slashIndex = 0;
      state.mentionIndex = 0;
      state.mentionDismissedAt = null;
      scheduleRender();

      if (line.startsWith('/')) {
        void (async () => {
          const handled = await executeSlashCommand(line);
          if (!handled) {
            pushSystem(
              'warn',
              `Unknown command "${line.split(' ')[0]}". Type /help to see available commands.`,
            );
          }
        })();
      } else {
        void startChatTurn(line);
      }
      return;
    }

    if (ev.type === 'up') {
      if (state.inputHistory.length === 0) return;
      if (state.historyIndex < 0) state.historyIndex = state.inputHistory.length - 1;
      else if (state.historyIndex > 0) state.historyIndex -= 1;
      state.input = state.inputHistory[state.historyIndex] ?? '';
      state.cursor = [...state.input].length;
      syncMentionStateAfterInputChange();
      scheduleRender();
      return;
    }

    if (ev.type === 'down') {
      if (state.historyIndex < 0) return;
      if (state.historyIndex < state.inputHistory.length - 1) {
        state.historyIndex += 1;
        state.input = state.inputHistory[state.historyIndex] ?? '';
      } else {
        state.historyIndex = -1;
        state.input = '';
      }
      state.cursor = [...state.input].length;
      syncMentionStateAfterInputChange();
      scheduleRender();
      return;
    }

    if (ev.type === 'left') {
      if (state.cursor > 0) state.cursor -= 1;
      syncMentionStateAfterInputChange();
      scheduleRender();
      return;
    }
    if (ev.type === 'right') {
      const len = [...state.input].length;
      if (state.cursor < len) state.cursor += 1;
      syncMentionStateAfterInputChange();
      scheduleRender();
      return;
    }
    if (ev.type === 'home' || (ev.type === 'ctrl' && ev.key === 'a')) {
      state.cursor = 0;
      syncMentionStateAfterInputChange();
      scheduleRender();
      return;
    }
    if (ev.type === 'end' || (ev.type === 'ctrl' && ev.key === 'e')) {
      if (state.scrollOffset > 0 && state.input.length === 0) {
        state.scrollOffset = 0;
      } else {
        state.cursor = [...state.input].length;
        syncMentionStateAfterInputChange();
      }
      scheduleRender();
      return;
    }
    if (ev.type === 'ctrl' && ev.key === 'u') {
      const chars = [...state.input];
      state.input = chars.slice(state.cursor).join('');
      state.cursor = 0;
      syncMentionStateAfterInputChange();
      scheduleRender();
      return;
    }
    if (ev.type === 'ctrl' && ev.key === 'k') {
      const chars = [...state.input];
      state.input = chars.slice(0, state.cursor).join('');
      syncMentionStateAfterInputChange();
      scheduleRender();
      return;
    }
    if (ev.type === 'ctrl' && ev.key === 'w') {
      deleteWordBackwards();
      scheduleRender();
      return;
    }
    if (ev.type === 'backspace') {
      backspaceAtCursor();
      scheduleRender();
      return;
    }
    if (ev.type === 'delete') {
      deleteAtCursor();
      scheduleRender();
      return;
    }
    if (ev.type === 'char') {
      state.scrollOffset = 0;
      insertTextAtCursor(ev.value);
      scheduleRender();
      return;
    }
    if (ev.type === 'paste') {
      state.scrollOffset = 0;
      insertTextAtCursor(ev.value);
      scheduleRender();
    }
  }

  // ---- Lifecycle Setup & Teardown ----

  const parser = new KeyParser();
  const wasRaw = stdin.isRaw;

  function restoreTerminalSync(): void {
    if (terminalRestored) return;
    terminalRestored = true;
    try {
      if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
        stdin.setRawMode(Boolean(wasRaw));
      }
    } catch {
      // ignore tty errors during shutdown
    }
    try {
      stdout.write(EXIT_TERMINAL_SAFE);
    } catch {
      // ignore write errors during shutdown
    }
  }

  const onData = (chunk: string) => {
    for (const ev of parser.feed(chunk)) {
      handleKeyEvent(ev);
    }
  };
  const onResize = () => scheduleRender();
  const onSignalExit = () => cleanupAndExit();
  const onProcessExit = () => restoreTerminalSync();
  const onUncaughtException = (err: unknown) => {
    restoreTerminalSync();
    process.stderr.write(
      `Ari TUI crashed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
    );
    process.exit(1);
  };

  function cleanupAndExit(): void {
    if (cleanedUp) return;
    cleanedUp = true;
    stopSpinner();
    activeTurnController?.abort();
    activeModalController?.abort();
    stdin.off('data', onData);
    stdout.off('resize', onResize);
    process.off('SIGTERM', onSignalExit);
    process.off('SIGHUP', onSignalExit);
    process.off('exit', onProcessExit);
    process.off('uncaughtException', onUncaughtException);
    stdin.pause();
    restoreTerminalSync();
    resolveExit();
  }

  // Load initial state before entering alternate screen
  await refreshActiveModelInfo();
  await loadSessionIntoView(opts.initialSessionId);
  fileIndex.refreshIfStale((files) => {
    state.workspaceFiles = files;
    scheduleRender();
  });

  stdout.write(state.mouseEnabled ? `${ENTER_ALT_SCREEN}${ENTER_MOUSE}` : ENTER_ALT_SCREEN);
  if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
    stdin.setRawMode(true);
  }
  stdin.setEncoding('utf8');
  stdin.resume();
  stdin.on('data', onData);
  stdout.on('resize', onResize);
  process.once('SIGTERM', onSignalExit);
  process.once('SIGHUP', onSignalExit);
  process.once('exit', onProcessExit);
  process.once('uncaughtException', onUncaughtException);

  renderNow();

  // If no provider is configured yet, pop open the in-TUI setup modal immediately.
  if (!state.modelLabel) {
    await openLoginModal();
  }

  await exitPromise;
}
