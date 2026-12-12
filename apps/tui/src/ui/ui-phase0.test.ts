import { getEventListeners } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContextUsageSnapshot, ToolDef } from '@wecle/ari-kernel';
import { call, finish, say, scriptedModel } from '@wecle/ari-kernel/testing';
import {
  createJsonlSessionStore,
  evaluatePermissionPolicy,
  type LoadedAriSettings,
  loadAriSettings,
  type PermissionAction,
  saveLocalPermissionRule,
  trustWorkspaceForLocalSettings,
} from '@wecle/ari-runtime';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createTuiProfile, runTuiTurn } from '../index';
import type { TuiContext } from '../tools';
import {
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
} from './cache-hud';
import { renderFrame } from './render';
import { EMPTY_PROJECT_RULES, type PendingApproval, type TuiState } from './state';
import { stringWidth, stripAnsi } from './width';

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempSandbox() {
  const cwd = await mkdtemp(join(tmpdir(), 'ari-ui-cwd-'));
  const ariHome = await mkdtemp(join(tmpdir(), 'ari-ui-home-'));
  tempDirs.push(cwd, ariHome);
  return { cwd, ariHome };
}

function makeTestTuiState(overrides: Partial<TuiState> = {}): TuiState {
  return {
    version: '0.1.0',
    cwd: '/Users/demo/project',
    modelLabel: 'anthropic/claude-sonnet-4-6',
    authSource: '~/.ari/auth.json',
    mcpServerCount: 0,
    mcpToolCount: 0,
    skills: [],
    rules: EMPTY_PROJECT_RULES,
    contextUsage: {
      usedTokens: 24_000,
      windowTokens: 200_000,
      ratio: 0.12,
      percent: 12,
      activeMessages: 4,
      totalMessages: 4,
      compactionCount: 0,
      source: 'provider',
    },
    cacheMetrics: null,
    focus: 'input',
    sidebarOpen: true,
    sessions: [{ id: 's1', title: 'Cache & Approval QA', messageCount: 4, updatedAt: Date.now() }],
    activeSessionId: 's1',
    selectedSessionIndex: 0,
    items: [],
    scrollOffset: 0,
    maxScrollOffset: 0,
    detailsExpanded: false,
    mouseEnabled: true,
    busy: true,
    spinnerFrame: 0,
    statusMessage: null,
    autoApprove: false,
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
    ...overrides,
  };
}

describe('Parallel Tool Approval FIFO Queue', () => {
  it('(a) resolves 3 concurrent parallel ask calls sequentially in FIFO order without overwriting pendingApproval', async () => {
    const { cwd, ariHome } = await makeTempSandbox();
    const controller = new AbortController();
    const sessionRules: { action: PermissionAction; raw: string }[] = [];
    let loadedSettings: LoadedAriSettings = await loadAriSettings({ cwd, ariHome, sessionRules });

    const ui: { pendingApproval: PendingApproval | null; queuedCount: number } = {
      pendingApproval: null,
      queuedCount: 0,
    };
    const observedDrawers: { toolName: string; inputPreview: string; queuedCount: number }[] = [];

    const queue = createApprovalQueue<{ cwd: string }>({
      signal: controller.signal,
      evaluatePolicy: (toolName, input, ctx) =>
        evaluatePermissionPolicy(loadedSettings.entries, {
          toolName,
          input,
          cwd: ctx.cwd,
          autoApprove: false,
        }),
      loadDiff: async () => {
        await Promise.resolve();
        return null;
      },
      onPendingChange: (pending, meta) => {
        ui.pendingApproval = pending;
        ui.queuedCount = meta.queuedCount;
        if (pending && meta.isNewPrompt) {
          observedDrawers.push({
            toolName: pending.toolName,
            inputPreview: pending.inputPreview,
            queuedCount: meta.queuedCount,
          });
        }
      },
      onSessionRule: async (rule) => {
        sessionRules.push({ action: 'allow', raw: rule });
        loadedSettings = await loadAriSettings({ cwd, ariHome, sessionRules });
      },
    });

    // Fire 3 concurrent `ask` tool calls in the same step
    const p1 = queue.evaluateToolPermission(
      'web_fetch',
      { url: 'https://one.example.com/a' },
      { cwd },
    );
    const p2 = queue.evaluateToolPermission(
      'web_fetch',
      { url: 'https://two.example.com/b' },
      { cwd },
    );
    const p3 = queue.evaluateToolPermission(
      'write_file',
      { path: 'out.txt', content: 'hi' },
      { cwd },
    );

    // Wait for call #1's async loadDiff to settle and open the first drawer
    await new Promise((r) => setTimeout(r, 5));

    expect(ui.pendingApproval).not.toBeNull();
    expect(ui.pendingApproval?.toolName).toBe('web_fetch');
    expect(ui.pendingApproval?.inputPreview).toContain('one.example.com');
    expect(ui.queuedCount).toBe(2);
    expect(formatApprovalDrawerTitle(ui.queuedCount)).toBe(
      ' ⚠ Tool Approval Required (1 of 3 queued) ',
    );
    expect(formatApprovalStatusMessage('web_fetch', ui.queuedCount)).toBe(
      'awaiting approval: web_fetch (1 of 3 queued)',
    );

    const resolutionOrder: string[] = [];
    void p1.then((res) => resolutionOrder.push(`1:${res.type}`));
    void p2.then((res) => resolutionOrder.push(`2:${res.type}`));
    void p3.then((res) => resolutionOrder.push(`3:${res.type}`));

    // Resolve call #1 ('once') -> call #2 must take the drawer next with 1 waiting behind
    ui.pendingApproval?.resolve('once');
    await new Promise((r) => setTimeout(r, 5));

    expect(resolutionOrder).toEqual(['1:allow']);
    expect(ui.pendingApproval?.toolName).toBe('web_fetch');
    expect(ui.pendingApproval?.inputPreview).toContain('two.example.com');
    expect(ui.queuedCount).toBe(1);
    expect(formatApprovalDrawerTitle(ui.queuedCount)).toBe(
      ' ⚠ Tool Approval Required (1 of 2 queued) ',
    );

    // Resolve call #2 ('deny') -> call #3 must take the drawer next with 0 waiting behind
    ui.pendingApproval?.resolve('deny');
    await new Promise((r) => setTimeout(r, 5));

    expect(resolutionOrder).toEqual(['1:allow', '2:deny']);
    expect(ui.pendingApproval?.toolName).toBe('write_file');
    expect(ui.queuedCount).toBe(0);
    expect(formatApprovalDrawerTitle(ui.queuedCount)).toBe(' ⚠ Tool Approval Required ');

    // Resolve call #3 ('once') -> queue drains cleanly with zero leaked abort listeners
    ui.pendingApproval?.resolve('once');
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

    expect(r1).toEqual({ type: 'allow' });
    expect(r2).toEqual({ type: 'deny', reason: 'User rejected tool call.' });
    expect(r3).toEqual({ type: 'allow' });
    expect(resolutionOrder).toEqual(['1:allow', '2:deny', '3:allow']);
    expect(ui.pendingApproval).toBeNull();
    expect(ui.queuedCount).toBe(0);
    expect(queue.isActive()).toBe(false);
    expect(observedDrawers.map((d) => d.queuedCount)).toEqual([2, 1, 0]);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('(b) re-evaluates permission policy at the front of the queue so session_rule and save_local auto-approve matching queued siblings without prompting', async () => {
    const { cwd, ariHome } = await makeTempSandbox();
    await trustWorkspaceForLocalSettings({ cwd, ariHome });
    const controller = new AbortController();
    const sessionRules: { action: PermissionAction; raw: string }[] = [];
    let loadedSettings: LoadedAriSettings = await loadAriSettings({ cwd, ariHome, sessionRules });

    const ui: { pendingApproval: PendingApproval | null } = { pendingApproval: null };
    const promptedInputs: string[] = [];

    const queue = createApprovalQueue<{ cwd: string }>({
      signal: controller.signal,
      evaluatePolicy: (toolName, input, ctx) =>
        evaluatePermissionPolicy(loadedSettings.entries, {
          toolName,
          input,
          cwd: ctx.cwd,
          autoApprove: false,
        }),
      onPendingChange: (pending, meta) => {
        if (pending && meta.isNewPrompt) {
          promptedInputs.push(`${pending.toolName}:${pending.inputPreview}`);
        }
        ui.pendingApproval = pending;
      },
      onSessionRule: async (rule) => {
        sessionRules.push({ action: 'allow', raw: rule });
        loadedSettings = await loadAriSettings({ cwd, ariHome, sessionRules });
      },
      onSaveLocalRule: async (rule) => {
        await saveLocalPermissionRule({ cwd, ariHome, action: 'allow', rule });
        loadedSettings = await loadAriSettings({ cwd, ariHome, sessionRules });
      },
    });

    // Parallel batch 1: 2 web_fetch calls to docs.github.com + 1 unrelated edit_file call
    const wf1 = queue.enqueueApproval(
      'web_fetch',
      { url: 'https://docs.github.com/en/actions' },
      { cwd },
    );
    const wf2 = queue.enqueueApproval(
      'web_fetch',
      { url: 'https://docs.github.com/en/packages' },
      { cwd },
    );
    const edit1 = queue.enqueueApproval(
      'edit_file',
      { path: 'src/index.ts', oldText: 'a', newText: 'b' },
      { cwd },
    );

    // Initially call #1 holds the drawer with 2 waiting items behind it
    expect(ui.pendingApproval?.toolName).toBe('web_fetch');
    expect(ui.pendingApproval?.suggestedRule).toBe('web_fetch(domain:docs.github.com)');
    expect(queue.getQueuedCount()).toBe(2);

    // User presses `[a]` (`session_rule`) on wf1
    ui.pendingApproval?.resolve('session_rule');

    const [wf1Out, wf2Out] = await Promise.all([wf1, wf2]);
    expect(wf1Out).toEqual({
      decision: 'session_rule',
      prompted: true,
      result: { type: 'allow' },
    });
    // wf2 auto-approved without popping a redundant drawer!
    expect(wf2Out).toEqual({
      decision: 'auto_allow',
      prompted: false,
      result: { type: 'allow' },
    });

    // Meanwhile unrelated edit_file IS prompted
    await new Promise((r) => setTimeout(r, 5));
    expect(ui.pendingApproval?.toolName).toBe('edit_file');
    expect(promptedInputs).toHaveLength(2);

    // User presses `[s]` (`save_local`) on edit1 while a sibling edit2 to the same file is queued
    const edit2 = queue.enqueueApproval(
      'edit_file',
      { path: 'src/index.ts', oldText: 'b', newText: 'c' },
      { cwd },
    );
    ui.pendingApproval?.resolve('save_local');

    const [edit1Out, edit2Out] = await Promise.all([edit1, edit2]);
    expect(edit1Out.result).toEqual({ type: 'allow' });
    expect(edit2Out).toEqual({
      decision: 'auto_allow',
      prompted: false,
      result: { type: 'allow' },
    });
    // Still only 2 prompts shown across all 4 parallel tool calls!
    expect(promptedInputs).toHaveLength(2);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('(c) aborting AbortController mid-queue drains and resolves active + all waiting calls to deny cleanly with zero leaked listeners', async () => {
    const { cwd, ariHome } = await makeTempSandbox();
    const controller = new AbortController();
    const loadedSettings = await loadAriSettings({ cwd, ariHome });

    let pendingApproval: PendingApproval | null = null;
    let queuedCount = 0;

    const queue = createApprovalQueue<{ cwd: string }>({
      signal: controller.signal,
      evaluatePolicy: (toolName, input, ctx) =>
        evaluatePermissionPolicy(loadedSettings.entries, {
          toolName,
          input,
          cwd: ctx.cwd,
          autoApprove: false,
        }),
      onPendingChange: (pending, meta) => {
        pendingApproval = pending;
        queuedCount = meta.queuedCount;
      },
    });

    const c1 = queue.enqueueApproval('bash', { command: 'rm -rf tmp1' }, { cwd });
    const c2 = queue.enqueueApproval('bash', { command: 'rm -rf tmp2' }, { cwd });
    const c3 = queue.enqueueApproval('bash', { command: 'rm -rf tmp3' }, { cwd });

    expect(pendingApproval).not.toBeNull();
    expect(queuedCount).toBe(2);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);

    // Abort mid-queue (Esc / Ctrl+C)
    controller.abort();

    const [o1, o2, o3] = await Promise.all([c1, c2, c3]);
    expect(o1.decision).toBe('deny');
    expect(o2.decision).toBe('deny');
    expect(o3.decision).toBe('deny');
    expect(o1.result).toEqual({ type: 'deny', reason: 'Turn aborted.' });
    expect(o2.result).toEqual({ type: 'deny', reason: 'Turn aborted.' });
    expect(o3.result).toEqual({ type: 'deny', reason: 'Turn aborted.' });

    expect(pendingApproval).toBeNull();
    expect(queuedCount).toBe(0);
    expect(queue.getQueuedCount()).toBe(0);
    expect(queue.isActive()).toBe(false);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);

    // Subsequent calls on an already-aborted signal resolve immediately to deny
    const afterAbort = await queue.evaluateToolPermission('bash', { command: 'ls' }, { cwd });
    expect(afterAbort).toEqual({ type: 'deny', reason: 'Turn aborted.' });
  });

  it('bypasses the interactive queue for fast-path allow, explicit deny, and headless subagent checks', async () => {
    const { cwd, ariHome } = await makeTempSandbox();
    const controller = new AbortController();
    const loadedSettings = await loadAriSettings({
      cwd,
      ariHome,
      sessionRules: [{ action: 'deny', raw: 'read_file(.env*)' }],
    });

    let promptCount = 0;
    const queue = createApprovalQueue<{ cwd: string }>({
      signal: controller.signal,
      evaluatePolicy: (toolName, input, ctx) =>
        evaluatePermissionPolicy(loadedSettings.entries, {
          toolName,
          input,
          cwd: ctx.cwd,
          autoApprove: false,
        }),
      onPendingChange: (pending) => {
        if (pending) promptCount += 1;
      },
    });

    expect(await queue.evaluateToolPermission('read_file', { path: 'README.md' }, { cwd })).toEqual(
      { type: 'allow' },
    );
    const denied = await queue.evaluateToolPermission('read_file', { path: '.env' }, { cwd });
    expect(denied.type).toBe('deny');
    const headlessAsk = await queue.evaluateToolPermission(
      'write_file',
      { path: 'a.txt', content: '1' },
      { cwd },
      { headless: true },
    );
    expect(headlessAsk.type).toBe('deny');
    expect(promptCount).toBe(0);
  });

  it('integrates end-to-end with runTuiTurn when a model invokes 2 parallel ask tools in a single step', async () => {
    const { cwd, ariHome } = await makeTempSandbox();
    const controller = new AbortController();
    const sessionRules: { action: PermissionAction; raw: string }[] = [];
    let loadedSettings = await loadAriSettings({ cwd, ariHome, sessionRules });

    const executedCalls: string[] = [];
    const parallelMcpTool: ToolDef<TuiContext> = {
      name: 'mcp__docs__fetch',
      description: 'Parallel MCP fetch tool for approval race testing.',
      inputSchema: z.object({ page: z.string() }),
      exposure: 'always',
      concurrency: 'parallel',
      async execute(raw) {
        const { page } = raw as { page: string };
        executedCalls.push(page);
        return { content: `fetched:${page}` };
      },
    };

    const promptsSeen: string[] = [];
    const approvalQueue = createApprovalQueue<TuiContext>({
      signal: controller.signal,
      evaluatePolicy: (toolName, input, callCtx) =>
        evaluatePermissionPolicy(loadedSettings.entries, {
          toolName,
          input,
          cwd: callCtx.cwd,
          autoApprove: false,
        }),
      onPendingChange: (pending, meta) => {
        if (pending && meta.isNewPrompt) {
          promptsSeen.push(pending.inputPreview);
          // Approve the first prompt with `session_rule` on the next microtask
          queueMicrotask(() => pending.resolve('session_rule'));
        }
      },
      onSessionRule: async (rule) => {
        sessionRules.push({ action: 'allow', raw: rule });
        loadedSettings = await loadAriSettings({ cwd, ariHome, sessionRules });
      },
    });

    const model = scriptedModel([
      [
        call('p1', 'mcp__docs__fetch', { page: 'intro' }),
        call('p2', 'mcp__docs__fetch', { page: 'api' }),
        finish('tool-calls'),
      ],
      [say('Fetched both pages.'), finish('stop')],
    ]);

    const store = createJsonlSessionStore({ dir: join(ariHome, 'sessions') });
    const profile = createTuiProfile({
      model,
      extraTools: [parallelMcpTool],
      evaluateToolPermission: (toolName, input, ctx, opts) =>
        approvalQueue.evaluateToolPermission(toolName, input, ctx, opts),
    });

    const turnResult = await runTuiTurn({
      profile,
      store,
      sessionId: 'parallel-turn',
      ctx: { cwd },
      text: 'Fetch intro and api docs in parallel',
      signal: controller.signal,
    });

    expect(turnResult.end).toEqual({ reason: 'completed' });
    expect(executedCalls.sort()).toEqual(['api', 'intro']);
    // Only ONE interactive prompt was shown; sibling parallel call auto-approved after session_rule!
    expect(promptsSeen).toHaveLength(1);
  });
});

describe('KV-Cache Economics & Prefix-Drift HUD Formatter', () => {
  const sampleUsage: ContextUsageSnapshot = {
    usedTokens: 18_400,
    windowTokens: 128_000,
    ratio: 18_400 / 128_000,
    percent: 14,
    activeMessages: 6,
    totalMessages: 6,
    compactionCount: 1,
    source: 'provider',
  };

  it('formats locked prefix hashes, cache hit %, cached read tokens, reasoning replay, and warm shared-prefix status', () => {
    const metrics: TuiCacheHudMetrics = {
      stepsObserved: 4,
      withinTurnDrifts: 0,
      acrossTurnDrifts: 0,
      lastDriftedComponents: [],
      currentHashes: {
        systemHash: 'a1b2c3d4e5f60718',
        toolsHash: '1122334455667788',
        pinnedHash: '99aabbccddeeff00',
      },
      totals: {
        inputTokens: 50_000,
        outputTokens: 3_200,
        cacheReadTokens: 42_250,
        cacheWriteTokens: 7_750,
      },
      cacheHitRatio: 42_250 / 50_000,
      reasoningReplay: 'current_turn',
      sharedPrefixWarm: true,
    };

    expect(formatCacheHitPercent(metrics.cacheHitRatio)).toBe('84.5%');
    expect(formatCacheStatusBadgePlain(metrics)).toBe('cache 85%');

    const section = formatCacheHudSection(metrics);
    expect(section).toContain('KV-Cache & Prefix Stability:');
    expect(section).toContain('Cache Hit: 84.5%');
    expect(section).toContain('Cached Read: 42.3k / 50k in');
    expect(section).toContain('Cache Write: 7.8k');
    expect(section).toContain(
      'Prefix Lock [sys/tools/pin]: [a1b2c3d4e5f60718/1122334455667788/99aabbccddeeff00]',
    );
    expect(section).toContain('Prefix Drift: 0 within-turn / 0 across-turn (locked · 4 steps)');
    expect(section).toContain(
      'Reasoning Replay: current_turn  ·  Shared-Prefix Cache: warm (L3 shared-prefix active)',
    );

    const report = formatContextUsageReport({
      usage: sampleUsage,
      rules: EMPTY_PROJECT_RULES,
      cacheMetrics: metrics,
    });
    expect(report.tone).toBe('info');
    expect(report.title).toBe('Context Window Usage');
    expect(report.text).toContain('14%  (18.4k / 128k tokens)');
    expect(report.text).toContain('KV-Cache & Prefix Stability:');
  });

  it('highlights drifted components and escalates /context tone to warn on within-turn prefix drift', () => {
    const driftedMetrics: TuiCacheHudMetrics = {
      stepsObserved: 3,
      withinTurnDrifts: 1,
      acrossTurnDrifts: 2,
      lastDriftedComponents: ['tools', 'pinned', 'tools'],
      totals: {
        inputTokens: 12_000,
        outputTokens: 900,
        cacheReadTokens: 3_000,
        cacheWriteTokens: 0,
      },
      cacheHitRatio: 0.25,
      reasoningReplay: 'encrypted_only',
      sharedPrefixWarm: false,
    };

    expect(formatCacheStatusBadgePlain(driftedMetrics)).toBe('cache 25% ⚠drift');
    const report = formatContextUsageReport({
      usage: sampleUsage,
      rules: EMPTY_PROJECT_RULES,
      cacheMetrics: driftedMetrics,
    });
    expect(report.tone).toBe('warn');
    expect(report.text).toContain(
      'Prefix Drift: 1 within-turn / 2 across-turn (3 steps) — warning: drifted [tools, pinned]',
    );
    expect(report.text).toContain('Prefix Lock [sys/tools/pin]: [pending first step]');
    expect(report.text).toContain('Reasoning Replay: encrypted_only  ·  Shared-Prefix Cache: cold');
  });

  it('omits KV-Cache section when metrics are absent and handles zero-token pre-turn state cleanly', () => {
    const noMetricsReport = formatContextUsageReport({
      usage: sampleUsage,
      rules: EMPTY_PROJECT_RULES,
      cacheMetrics: null,
    });
    expect(noMetricsReport.text).not.toContain('KV-Cache & Prefix Stability');

    const emptyMetrics: TuiCacheHudMetrics = {
      stepsObserved: 0,
      withinTurnDrifts: 0,
      acrossTurnDrifts: 0,
      lastDriftedComponents: [],
      totals: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      cacheHitRatio: null,
    };
    expect(formatCacheStatusBadgePlain(emptyMetrics)).toBeNull();
    expect(formatCacheHudSection(emptyMetrics)).toContain('Cache Hit: n/a');
  });

  it('renders queued approval drawer badge and cache status badge across terminal widths without breaking column alignment', () => {
    const state = makeTestTuiState({
      busy: false,
      pendingApproval: {
        toolName: 'web_fetch',
        inputPreview: '{"url":"https://docs.example.com/架构说明"}',
        suggestedRule: 'web_fetch(domain:docs.example.com)',
        reason: 'Requires confirmation',
        resolve: () => {},
      },
      pendingApprovalQueueCount: 2,
      cacheMetrics: {
        stepsObserved: 5,
        withinTurnDrifts: 0,
        acrossTurnDrifts: 0,
        lastDriftedComponents: [],
        totals: {
          inputTokens: 40_000,
          outputTokens: 2_000,
          cacheReadTokens: 36_000,
          cacheWriteTokens: 4_000,
        },
        cacheHitRatio: 0.9,
      },
    });

    for (const cols of [48, 80, 116]) {
      const rows = 26;
      const frame = renderFrame(state, cols, rows);
      expect(frame.lines).toHaveLength(rows);
      for (const line of frame.lines) {
        expect(stringWidth(line)).toBe(cols);
      }
    }

    const widePlain = renderFrame(state, 116, 26).lines.map(stripAnsi);
    expect(widePlain.some((l) => l.includes('Tool Approval Required (1 of 3 queued)'))).toBe(true);
    expect(widePlain[25]).toContain('cache 90%');
  });
});
