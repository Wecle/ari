import { randomUUID } from 'node:crypto';
import { stdin, stdout } from 'node:process';
import {
  type AgentEvent,
  type AgentProfile,
  type CompactHistoryResult,
  type ContextUsageSnapshot,
  estimateContextUsage,
  type ModelPort,
  type SkillProvider,
  type ToolDef,
  type TurnResult,
} from '@wecle/ari-kernel';
import type { McpManager } from '@wecle/ari-mcp';
import type { JsonlSessionStore } from '@wecle/ari-runtime';
import {
  type AuthContext,
  type AuthInteraction,
  type ConfigStore,
  type CredentialStore,
  getEffectiveProvider,
  listEffectiveProviders,
  listProviderStatuses,
  type ProviderDefinition,
  resolveActiveModel,
} from '@wecle/ari-runtime/auth';
import { openBrowserBestEffort } from '../auth-flow';
import { buildModelPort } from '../model-client';
import type { TuiContext } from '../tools';
import { filterSlashCommands, type SkillMeta } from './commands';
import { type KeyEvent, KeyParser } from './input-parser';
import { renderFrame } from './render';
import { type ChatItem, type SessionSummary, type TuiState, uiMessagesToChatItems } from './state';
import { formatTokens } from './width';

export interface RunFullscreenTuiOptions {
  version: string;
  cwd: string;
  store: JsonlSessionStore;
  configStore: ConfigStore;
  credentialStore: CredentialStore;
  authContext: AuthContext;
  mcp: McpManager;
  skills?: SkillProvider<TuiContext>;
  skillList: SkillMeta[];
  initialSessionId: string;
  initialAutoApprove: boolean;
  contextWindowTokens: number;
  createProfile: (opts: {
    model: ModelPort;
    modelLabel?: string;
    extraTools?: ToolDef<TuiContext>[];
    skills?: SkillProvider<TuiContext>;
    confirmTool?: (toolName: string, input: unknown) => Promise<boolean>;
  }) => AgentProfile<TuiContext>;
  runTurnFn: (args: {
    profile: AgentProfile<TuiContext>;
    store: JsonlSessionStore;
    sessionId: string;
    ctx: TuiContext;
    text: string;
    explicitSkills?: string[];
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
}

const ENTER_ALT_SCREEN = '\x1b[?1049h\x1b[?2004h\x1b[2J\x1b[H';
const EXIT_ALT_SCREEN = '\x1b[?2004l\x1b[?25h\x1b[?1049l';
const SYNC_START = '\x1b[?2026h';
const SYNC_END = '\x1b[?2026l';

export async function runFullscreenTui(opts: RunFullscreenTuiOptions): Promise<void> {
  const mcpStatuses = opts.mcp.status();
  const mcpServerCount = mcpStatuses.filter((s) => s.status === 'connected').length;
  const mcpToolCount = mcpStatuses.reduce((sum, s) => sum + s.toolCount, 0);

  const state: TuiState = {
    version: opts.version,
    cwd: opts.cwd,
    modelLabel: null,
    authSource: null,
    mcpServerCount,
    mcpToolCount,
    skills: opts.skillList,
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

    focus: 'input',
    sidebarOpen: true,
    sessions: [],
    activeSessionId: opts.initialSessionId,
    selectedSessionIndex: 0,

    items: [],
    scrollOffset: 0,
    maxScrollOffset: 0,

    busy: false,
    spinnerFrame: 0,
    statusMessage: null,
    autoApprove: opts.initialAutoApprove,
    pendingApproval: null,

    input: '',
    cursor: 0,
    inputHistory: [],
    historyIndex: -1,
    slashIndex: 0,

    modal: null,
    ctrlCPressedAt: 0,
  };

  let activeProviderId: string | null = null;
  let activeTurnController: AbortController | null = null;
  let activeModalController: AbortController | null = null;
  let renderScheduled = false;
  let spinnerTimer: ReturnType<typeof setInterval> | null = null;
  let cleanedUp = false;
  let resolveExit!: () => void;
  const exitPromise = new Promise<void>((r) => {
    resolveExit = r;
  });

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
      return null;
    }
    state.modelLabel = `${active.provider.id}/${active.modelId}`;
    state.authSource = active.auth.source;
    activeProviderId = active.provider.id;
    return {
      port: buildModelPort(active, opts.credentialStore, opts.authContext),
      label: state.modelLabel,
      source: active.auth.source,
      providerId: active.provider.id,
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
    const found = await opts.store.get(state.activeSessionId).catch(() => null);
    const snapshot = found
      ? estimateContextUsage({
          system: found.systemPrompt,
          messages: found.messages,
          contextWindowTokens: opts.contextWindowTokens,
          ...(found.anchor ? { anchor: found.anchor } : {}),
        })
      : {
          usedTokens: 0,
          windowTokens: opts.contextWindowTokens,
          ratio: 0,
          percent: 0,
          activeMessages: 0,
          totalMessages: 0,
          compactionCount: 0,
          source: 'estimate' as const,
        };
    state.contextUsage = snapshot;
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

  // ---- Interactive in-TUI Login Modal ----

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
    pushSystem('ok', `Active provider set to ${provider.id}/${defaultModel}.`, 'Credentials saved');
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
        placeholder: 'sk-... or $DEEPSEEK_API_KEY',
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
          '  /new                  Start a fresh session',
          '  /sessions             Toggle / focus the left sessions sidebar',
          '  /resume <id>          Resume a saved JSONL session',
          '  /compact [focus]      Compact conversation context into a summary',
          '  /context              Show detailed context window token usage',
          '  /login [provider]     Configure API key or OAuth (OpenRouter / Copilot / Codex)',
          '  /logout [provider]    Remove stored credential',
          '  /model [p/model]      View or switch active provider/model',
          '  /auth                 Show configured providers & masked keys',
          '  /approve [on|off]     Toggle auto-approve mode',
          '  /mcp                  Show connected MCP servers & tools',
          '  /skills               List loaded workspace skills',
          '  /clear                Clear current session messages',
          '  /exit                 Quit Ari TUI',
          '',
          'Shortcuts:',
          '  Tab / Ctrl+B          Focus sidebar / toggle sidebar visibility',
          '  Shift+Tab             Cycle ask mode / auto-approve',
          '  Ctrl+N                New session',
          '  PgUp / PgDn / Alt+↑↓  Scroll chat transcript (End returns to bottom)',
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

    if (cmd === '/context' || cmd === '/ctx' || cmd === '/usage') {
      const u = await refreshContextUsage();
      const barCells = 24;
      const filled = Math.min(barCells, Math.round((Math.min(100, u.percent) / 100) * barCells));
      const bar = `[${'█'.repeat(filled)}${'░'.repeat(barCells - filled)}]`;
      pushSystem(
        u.percent >= 85 ? 'warn' : 'info',
        [
          `${bar} ${u.percent}%  (${formatTokens(u.usedTokens)} / ${formatTokens(u.windowTokens)} tokens)`,
          `Active model view: ${u.activeMessages} message(s)  ·  Persisted total: ${u.totalMessages}`,
          `Compactions in session: ${u.compactionCount}  ·  Source: ${u.source === 'provider' ? 'provider-reported anchor' : 'local estimate'}`,
          '',
          'Tip: run `/compact` (or `/compact <focus>`) anytime to summarize history and free context space.',
        ].join('\n'),
        'Context Window Usage',
      );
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
        const result = await opts.runCompactFn({
          model: current.port,
          store: opts.store,
          sessionId: state.activeSessionId,
          contextWindowTokens: opts.contextWindowTokens,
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
        const current = await refreshActiveModelInfo();
        pushSystem(
          'info',
          current
            ? `Active: ${current.label} (via ${current.source})\nSwitch with: /model <provider>/<model>`
            : 'No active provider/model. Run /login to configure.',
          'Active Model',
        );
        return true;
      }
      const slash = arg.indexOf('/');
      const nextProvider =
        slash > 0 ? arg.slice(0, slash) : (config.defaultProvider ?? activeProviderId ?? undefined);
      const nextModel = slash > 0 ? arg.slice(slash + 1) : arg;
      if (!nextProvider || !getEffectiveProvider(nextProvider, config)) {
        pushSystem(
          'error',
          `Unknown provider "${nextProvider ?? ''}". Try /model deepseek/deepseek-chat`,
        );
        return true;
      }
      await opts.configStore.update((c) => ({
        ...c,
        defaultProvider: nextProvider,
        defaultModel: nextModel,
      }));
      const refreshed = await refreshActiveModelInfo();
      pushSystem(
        refreshed ? 'ok' : 'warn',
        refreshed
          ? `Switched to ${refreshed.label} (${refreshed.source}).`
          : `Saved ${nextProvider}/${nextModel}, but no credential found — run /login ${nextProvider}.`,
      );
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
      if (opts.skillList.length === 0) {
        pushSystem(
          'info',
          'No skills loaded. Set ARI_SKILLS_DIR or place SKILL.md files under ./skills.',
          'Skills',
        );
      } else {
        pushSystem(
          'info',
          opts.skillList.map((s) => `/${s.name} — ${s.description}`).join('\n'),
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
    const matchedSkill = opts.skillList.find((s) => `/${s.name}`.toLowerCase() === cmd);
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

    const profile = opts.createProfile({
      model: current.port,
      modelLabel: current.label,
      extraTools: opts.mcp.toKernelTools<TuiContext>({ exposure: 'deferred' }),
      ...(opts.skills ? { skills: opts.skills } : {}),
      confirmTool: async (toolName, input) => {
        if (state.autoApprove) return true;
        if (controller.signal.aborted) return false;
        return new Promise<boolean>((resolveApproval) => {
          const onAbort = () => {
            if (state.pendingApproval?.resolve === handleDecision) {
              state.pendingApproval = null;
              scheduleRender();
            }
            resolveApproval(false);
          };
          const handleDecision = (decision: 'yes' | 'no' | 'always') => {
            controller.signal.removeEventListener('abort', onAbort);
            state.pendingApproval = null;
            if (decision === 'always') state.autoApprove = true;
            scheduleRender();
            resolveApproval(decision === 'yes' || decision === 'always');
          };
          controller.signal.addEventListener('abort', onAbort, { once: true });
          state.pendingApproval = {
            toolName,
            inputPreview: JSON.stringify(input ?? {}).slice(0, 180),
            resolve: handleDecision,
          };
          state.statusMessage = `awaiting approval: ${toolName}`;
          scheduleRender();
        });
      },
    });

    try {
      const result = await opts.runTurnFn({
        profile,
        store: opts.store,
        sessionId: state.activeSessionId,
        ctx: { cwd: opts.cwd },
        text: promptText,
        ...(explicitSkills?.length ? { explicitSkills } : {}),
        signal: controller.signal,
        onContextUsage(usage) {
          state.contextUsage = usage;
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
      stopSpinner();
      await refreshSessions();
      await refreshContextUsage();
      scheduleRender();
    }
  }

  // ---- Input Editing Helpers ----

  function insertTextAtCursor(text: string): void {
    const chars = [...state.input];
    const insertChars = [...text.replace(/\r\n/g, '\n')];
    chars.splice(state.cursor, 0, ...insertChars);
    state.input = chars.join('');
    state.cursor += insertChars.length;
    state.slashIndex = 0;
  }

  function backspaceAtCursor(): void {
    if (state.cursor <= 0) return;
    const chars = [...state.input];
    chars.splice(state.cursor - 1, 1);
    state.input = chars.join('');
    state.cursor -= 1;
    state.slashIndex = 0;
  }

  function deleteAtCursor(): void {
    const chars = [...state.input];
    if (state.cursor >= chars.length) return;
    chars.splice(state.cursor, 1);
    state.input = chars.join('');
    state.slashIndex = 0;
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
    state.slashIndex = 0;
  }

  // ---- Key Dispatch ----

  function handleModalKey(ev: KeyEvent): void {
    const modal = state.modal;
    if (!modal) return;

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
    // 1. Modal takes top priority
    if (state.modal) {
      handleModalKey(ev);
      return;
    }

    // 2. Pending Tool Approval takes second priority
    if (state.pendingApproval) {
      if (ev.type === 'char') {
        const lower = ev.value.toLowerCase();
        if (lower === 'y') state.pendingApproval.resolve('yes');
        else if (lower === 'a') state.pendingApproval.resolve('always');
        else if (lower === 'n') state.pendingApproval.resolve('no');
      } else if (ev.type === 'escape' || ev.type === 'enter') {
        state.pendingApproval.resolve('no');
      } else if (ev.type === 'ctrl' && ev.key === 'c') {
        state.pendingApproval.resolve('no');
        activeTurnController?.abort();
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

    if (ev.type === 'escape') {
      if (state.busy && activeTurnController) {
        activeTurnController.abort();
        state.statusMessage = 'stopping…';
      } else if (slashOpen) {
        state.input = '';
        state.cursor = 0;
        state.slashIndex = 0;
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
      scheduleRender();
      return;
    }

    if (ev.type === 'left') {
      if (state.cursor > 0) state.cursor -= 1;
      scheduleRender();
      return;
    }
    if (ev.type === 'right') {
      const len = [...state.input].length;
      if (state.cursor < len) state.cursor += 1;
      scheduleRender();
      return;
    }
    if (ev.type === 'home' || (ev.type === 'ctrl' && ev.key === 'a')) {
      state.cursor = 0;
      scheduleRender();
      return;
    }
    if (ev.type === 'end' || (ev.type === 'ctrl' && ev.key === 'e')) {
      if (state.scrollOffset > 0 && state.input.length === 0) {
        state.scrollOffset = 0;
      } else {
        state.cursor = [...state.input].length;
      }
      scheduleRender();
      return;
    }
    if (ev.type === 'ctrl' && ev.key === 'u') {
      const chars = [...state.input];
      state.input = chars.slice(state.cursor).join('');
      state.cursor = 0;
      state.slashIndex = 0;
      scheduleRender();
      return;
    }
    if (ev.type === 'ctrl' && ev.key === 'k') {
      const chars = [...state.input];
      state.input = chars.slice(0, state.cursor).join('');
      state.slashIndex = 0;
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

  const onData = (chunk: string) => {
    for (const ev of parser.feed(chunk)) {
      handleKeyEvent(ev);
    }
  };
  const onResize = () => scheduleRender();
  const onSigterm = () => cleanupAndExit();

  function cleanupAndExit(): void {
    if (cleanedUp) return;
    cleanedUp = true;
    stopSpinner();
    activeTurnController?.abort();
    activeModalController?.abort();
    stdin.off('data', onData);
    stdout.off('resize', onResize);
    process.off('SIGTERM', onSigterm);
    if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
      stdin.setRawMode(Boolean(wasRaw));
    }
    stdin.pause();
    stdout.write(EXIT_ALT_SCREEN);
    resolveExit();
  }

  // Load initial state before entering alternate screen
  await refreshActiveModelInfo();
  await loadSessionIntoView(opts.initialSessionId);

  stdout.write(ENTER_ALT_SCREEN);
  if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
    stdin.setRawMode(true);
  }
  stdin.setEncoding('utf8');
  stdin.resume();
  stdin.on('data', onData);
  stdout.on('resize', onResize);
  process.once('SIGTERM', onSigterm);

  renderNow();

  // If no provider is configured yet, pop open the in-TUI setup modal immediately.
  if (!state.modelLabel) {
    await openLoginModal();
  }

  await exitPromise;
}
