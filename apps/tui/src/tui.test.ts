import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { call, finish, say, scriptedModel, think } from '@wecle/ari-kernel/testing';
import {
  createJsonlSessionStore,
  loadProjectRules,
  PrefixDriftTracker,
  PrefixWarmthTracker,
} from '@wecle/ari-runtime';
import {
  createNodeAuthContext,
  MemoryConfigStore,
  MemoryCredentialStore,
} from '@wecle/ari-runtime/auth';
import { computeUnifiedDiff, createFileCheckpointStore } from '@wecle/ari-tools-local';
import { afterEach, describe, expect, it } from 'vitest';
import { parseCliArgs, parseModelOverride } from './cli-args';
import { buildTuiCacheHudMetrics, createTuiProfile, runTuiCompaction, runTuiTurn } from './index';
import { runPrintMode } from './print-mode';
import { formatContextUsageReport } from './ui/cache-hud';
import { filterSlashCommands } from './ui/commands';
import {
  detectActiveMention,
  filterWorkspaceFiles,
  resolveMentionedFilesContext,
  WorkspaceFileIndex,
} from './ui/file-mentions';
import { KeyParser } from './ui/input-parser';
import { renderFrame } from './ui/render';
import { EMPTY_PROJECT_RULES, type TuiState, uiMessagesToChatItems } from './ui/state';
import { stringWidth, stripAnsi } from './ui/width';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeBaseState(overrides: Partial<TuiState> = {}): TuiState {
  return {
    version: '0.1.0',
    cwd: '/Users/demo/project',
    modelLabel: 'custom/glm-5.4',
    authSource: '~/.ari/auth.json',
    mcpServerCount: 1,
    mcpToolCount: 4,
    skills: [{ name: 'review', description: 'Review current diff' }],
    rules: {
      repoRoot: '/Users/demo/project',
      files: [
        {
          scope: 'project',
          displayPath: 'AGENTS.md',
          absolutePath: '/Users/demo/project/AGENTS.md',
          content: 'Rule 1',
          chars: 6,
          truncated: false,
        },
      ],
      skipped: [],
      totalChars: 6,
      truncated: false,
    },
    contextUsage: {
      usedTokens: 18_400,
      windowTokens: 128_000,
      ratio: 18_400 / 128_000,
      percent: 14,
      activeMessages: 2,
      totalMessages: 2,
      compactionCount: 0,
      source: 'provider',
    },
    focus: 'input',
    sidebarOpen: true,
    sessions: [
      { id: 's1', title: '重构终端界面', messageCount: 4, updatedAt: Date.now() },
      { id: 's2', title: 'OAuth 调试', messageCount: 2, updatedAt: Date.now() - 300_000 },
    ],
    activeSessionId: 's1',
    selectedSessionIndex: 0,
    items: [
      { kind: 'user', id: 'u1', text: '帮我分析架构' },
      {
        kind: 'assistant',
        id: 'a1',
        reasoning: '第一行思考\n第二行正在思考架构分层和模块边界...',
        tools: [
          {
            id: 't1',
            toolName: 'list_dir',
            inputPreview: '{"path":"."}',
            outputPreview: '[dir] packages',
            fullOutput: '[dir] packages\n[dir] apps\npackage.json',
            done: true,
          },
        ],
        text: '核心分为 **kernel**、**skills** 和 **runtime** 三层。',
        meta: 'completed · 2 steps · 1.2k in / 320 out',
        streaming: false,
      },
    ],
    scrollOffset: 0,
    maxScrollOffset: 0,
    detailsExpanded: false,
    mouseEnabled: true,
    busy: false,
    spinnerFrame: 0,
    statusMessage: null,
    autoApprove: false,
    pendingApproval: null,
    input: '',
    cursor: 0,
    inputHistory: [],
    historyIndex: -1,
    slashIndex: 0,
    workspaceFiles: [
      'README.md',
      'src/index.ts',
      'src/ui/render.ts',
      'packages/kernel/src/ai-sdk.ts',
    ],
    mentionIndex: 0,
    mentionDismissedAt: null,
    modal: null,
    ctrlCPressedAt: 0,
    ...overrides,
  };
}

function captureStream() {
  let out = '';
  const stream = new PassThrough();
  stream.on('data', (chunk) => {
    out += chunk.toString('utf8');
  });
  return { stream, text: () => out };
}

describe('@wecle/ari-tui', () => {
  it('runs read_file and edit_file tools, persists structured diff details in JSONL, and restores them via uiMessagesToChatItems', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ari-tui-'));
    const sessionDir = await mkdtemp(join(tmpdir(), 'ari-tui-sessions-'));
    dirs.push(cwd, sessionDir);
    await writeFile(join(cwd, 'hello.txt'), 'hello from workspace\nsecond line\n');

    const model = scriptedModel([
      [call('c1', 'read_file', { path: 'hello.txt' }), finish('tool-calls')],
      [
        call('c2', 'edit_file', {
          path: 'hello.txt',
          oldText: 'workspace',
          newText: 'ari',
        }),
        finish('tool-calls'),
      ],
      [say('Updated hello.txt to "hello from ari".'), finish('stop')],
    ]);
    const store = createJsonlSessionStore({ dir: sessionDir });
    const profile = createTuiProfile({
      model,
      modelLabel: 'scripted',
      confirmTool: async () => true,
    });

    const seen: string[] = [];
    const result = await runTuiTurn({
      profile,
      store,
      sessionId: 's1',
      ctx: { cwd },
      text: 'Update hello.txt',
      signal: new AbortController().signal,
      onEvent: (event) => seen.push(event.type),
    });

    expect(result.end).toEqual({ reason: 'completed' });
    expect(seen).toContain('tool_call');
    expect(seen).toContain('tool_result');
    expect(await readFile(join(cwd, 'hello.txt'), 'utf8')).toBe('hello from ari\nsecond line\n');

    const saved = await store.get('s1');
    expect(saved?.messages.length).toBeGreaterThanOrEqual(4);

    // Restoring from JSONL must unwrap structured FileDiffDetails cleanly
    const restoredItems = uiMessagesToChatItems(saved?.messages ?? []);
    const editTool = restoredItems
      .filter((i) => i.kind === 'assistant')
      .flatMap((i) => i.tools)
      .find((t) => t.toolName === 'edit_file');
    expect(editTool?.diff).toMatchObject({
      kind: 'file_diff',
      path: 'hello.txt',
      additions: 1,
      deletions: 1,
    });
  });

  it('renders a tmux-style full-screen layout with left sessions, top header, thinking above pinned input, and / command palette', () => {
    const baseState = makeBaseState();
    const cols = 104;
    const rows = 28;
    const frame = renderFrame(baseState, cols, rows);

    // Exact terminal height and CJK-aligned exact row width
    expect(frame.lines).toHaveLength(rows);
    for (const line of frame.lines) {
      expect(stringWidth(line)).toBe(cols);
    }

    const plain = frame.lines.map(stripAnsi);
    // Left sidebar shows sessions & divider
    expect(plain[0]).toContain('Sessions (2)');
    expect(plain.some((l) => l.includes('重构终端界面'))).toBe(true);
    expect(plain.some((l) => l.includes('OAuth 调试'))).toBe(true);
    // Top header shows model & rules count
    expect(plain[0]).toContain('Ari v0.1.0');
    expect(plain[1]).toContain('custom/glm-5.4');
    expect(plain[1]).toContain('Rules 1');
    // Thinking appears strictly ABOVE the pinned input line (`❯`) and defaults to collapsed summary
    const thinkingRow = plain.findIndex((l) => l.includes('Thinking'));
    const inputRow = plain.findIndex((l) => l.includes('❯'));
    expect(thinkingRow).toBeGreaterThan(3);
    expect(inputRow).toBe(rows - 3);
    expect(thinkingRow).toBeLessThan(inputRow);
    expect(plain[thinkingRow]).toContain('Ctrl+O to expand');
    // Status bar pinned at bottom row with context usage meter
    expect(plain[rows - 1]).toContain('ask mode');
    expect(plain[rows - 1]).toContain('ctx 18.4k/128k (14%)');

    // Typing `/co` filters to /compact and /context
    const compactCmdFrame = renderFrame({ ...baseState, input: '/co', cursor: 3 }, cols, rows);
    expect(compactCmdFrame.slashMatches.map((m) => m.name)).toEqual(['/compact', '/context']);

    // Typing `/` shows the floating command palette above the input box
    const slashFrame = renderFrame({ ...baseState, input: '/lo', cursor: 3 }, cols, rows);
    expect(slashFrame.slashMatches.map((m) => m.name)).toEqual(['/login', '/logout']);
    const slashPlain = slashFrame.lines.map(stripAnsi);
    const paletteRow = slashPlain.findIndex((l) => l.includes('Commands (2)'));
    const slashInputRow = slashPlain.findIndex((l) => l.includes('❯ /lo'));
    expect(paletteRow).toBeGreaterThan(3);
    expect(paletteRow).toBeLessThan(slashInputRow);
    expect(slashInputRow).toBe(rows - 3);

    // Skills appear in slash command suggestions
    expect(filterSlashCommands('/rev', baseState.skills).map((m) => m.name)).toEqual(['/review']);
  });

  it('maintains exact CJK visual column width across code blocks (with tabs), unified diffs, Ctrl+O expand, @ picker, and /model modal', () => {
    const diff = computeUnifiedDiff(
      'const msg = "旧文案";\n\treturn msg;\n',
      'const msg = "新文案 中文测试";\n\tconsole.log(msg);\n\treturn msg;\n',
      { path: 'src/中文路径/app.ts', operation: 'update' },
    );

    const richItems: TuiState['items'] = [
      { kind: 'user', id: 'u1', text: '重构 @src/ui/render.ts 并展示代码' },
      {
        kind: 'assistant',
        id: 'a1',
        reasoning: '思考一：检查中英文混排宽度\n思考二：确认制表符展开后不越界',
        tools: [
          {
            id: 't-edit',
            toolName: 'edit_file',
            inputPreview: '{"path":"src/中文路径/app.ts"}',
            outputPreview: 'Edited src/中文路径/app.ts',
            diff,
            done: true,
          },
        ],
        text: [
          '下面是示例代码：',
          '```ts',
          'function greet(name: string) {',
          '\t// 中文注释：测试超长中英文混排换行边界对齐情况 ABCDEFGHIJKLMNOPQRSTUVWXYZ',
          '\treturn "你好，" + name + "!";',
          '}',
          '```',
          '还有流式未闭合代码块：',
          '```python',
          'def 测试():',
          '\tprint("ok")',
        ].join('\n'),
        streaming: true,
      },
    ];

    const scenarios: { name: string; state: TuiState }[] = [
      {
        name: 'expanded details + fenced code + chat diff',
        state: makeBaseState({ items: richItems, detailsExpanded: true }),
      },
      {
        name: 'approval drawer with unified diff',
        state: makeBaseState({
          items: richItems,
          pendingApproval: {
            toolName: 'edit_file',
            inputPreview: '{"path":"src/中文路径/app.ts"}',
            suggestedRule: 'edit_file(src/中文路径/**)',
            reason: 'Requires confirmation',
            diff,
            resolve: () => {},
          },
        }),
      },
      {
        name: '@ file mention picker above input',
        state: makeBaseState({ input: '请查看 @rend', cursor: 9 }),
      },
      {
        name: 'visual /model picker modal',
        state: makeBaseState({
          modal: {
            kind: 'select_model',
            filterQuery: 'claude',
            selectedIndex: 0,
            entries: [
              {
                providerId: 'anthropic',
                providerName: 'Anthropic (Claude)',
                modelId: 'claude-sonnet-4-6',
                configured: true,
                contextWindowTokens: 200_000,
                isActive: true,
              },
              {
                providerId: 'google',
                providerName: 'Google (Gemini)',
                modelId: 'gemini-2.5-pro',
                configured: false,
                contextWindowTokens: 1_048_576,
                isActive: false,
              },
            ],
          },
        }),
      },
    ];

    for (const cols of [80, 108]) {
      const rows = 30;
      for (const scenario of scenarios) {
        const frame = renderFrame(scenario.state, cols, rows);
        expect(frame.lines, `${scenario.name} (${cols}x${rows})`).toHaveLength(rows);
        for (const line of frame.lines) {
          expect(stringWidth(line), `${scenario.name}: ${stripAnsi(line)}`).toBe(cols);
        }
      }
    }

    // Verify specific visual elements rendered
    const expandedPlain = renderFrame(
      makeBaseState({ items: richItems, detailsExpanded: true }),
      108,
      36,
    ).lines.map(stripAnsi);
    expect(expandedPlain.some((l) => l.includes('Ctrl+O to collapse'))).toBe(true);
    expect(expandedPlain.some((l) => l.includes('╭─ ts '))).toBe(true);
    expect(expandedPlain.some((l) => l.includes('+2 -1'))).toBe(true);

    const mentionFrame = renderFrame(makeBaseState({ input: '看 @rend', cursor: 7 }), 108, 28);
    expect(mentionFrame.mentionMatches).toEqual(['src/ui/render.ts']);
    expect(mentionFrame.lines.map(stripAnsi).some((l) => l.includes('Files (1)'))).toBe(true);
  });

  it('proactively compacts JSONL session history via runTuiCompaction', async () => {
    const sessionDir = await mkdtemp(join(tmpdir(), 'ari-tui-compact-'));
    dirs.push(sessionDir);
    const store = createJsonlSessionStore({ dir: sessionDir });
    await store.create('s-compact', 'System prompt');
    await store.append('s-compact', [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'a'.repeat(3000) }] },
      { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'b'.repeat(3000) }] },
    ]);

    const summary = [
      '## 目标',
      '测试主动压缩',
      '## 已确认的事实与决定',
      '完成了长上下文对话',
      '## 未完成事项',
      '无',
      '## 重要的引用 ID',
      's-compact',
    ].join('\n');
    const summaryModel = scriptedModel([[say(summary), finish('stop')]]);

    const res = await runTuiCompaction({
      model: summaryModel,
      store,
      sessionId: 's-compact',
      contextWindowTokens: 128_000,
      focusInstruction: '保留测试目标',
      signal: new AbortController().signal,
    });

    expect(res.kind).toBe('applied');
    if (res.kind !== 'applied') return;
    expect(res.after.usedTokens).toBeLessThan(res.before.usedTokens);
    expect(res.after.compactionCount).toBe(1);

    const reloaded = await store.get('s-compact');
    expect(reloaded?.messages).toHaveLength(3);
  });

  it('parses UTF-8 CJK, bracketed paste, Ctrl+O, and chunk-split SGR mouse sequences cleanly', () => {
    const parser = new KeyParser();
    expect(parser.feed('你好\x1b[Z\x0f\x1b[5~\x1b[200~hello\nworld\x1b[201~\r')).toEqual([
      { type: 'char', value: '你' },
      { type: 'char', value: '好' },
      { type: 'tab', shift: true },
      { type: 'ctrl', key: 'o' },
      { type: 'pageup' },
      { type: 'paste', value: 'hello\nworld' },
      { type: 'enter' },
    ]);

    // SGR mouse wheel + left click + wide-terminal split packet (> 16 bytes) + swallowed motion
    const p2 = new KeyParser();
    expect(p2.feed('\x1b[<64;45;12M\x1b[<0;10;5M\x1b[<0;10;5m\x1b[<35;80;20M')).toEqual([
      {
        type: 'mouse',
        action: 'wheel_up',
        col: 45,
        row: 12,
        shift: false,
        alt: false,
        ctrl: false,
      },
      {
        type: 'mouse',
        action: 'left_down',
        col: 10,
        row: 5,
        shift: false,
        alt: false,
        ctrl: false,
      },
      { type: 'mouse', action: 'left_up', col: 10, row: 5, shift: false, alt: false, ctrl: false },
    ]);
    // Split wide-coordinate SGR packet across two chunks
    expect(p2.feed('\x1b[<65;240;10')).toEqual([]);
    expect(p2.feed('8M')).toEqual([
      {
        type: 'mouse',
        action: 'wheel_down',
        col: 240,
        row: 108,
        shift: false,
        alt: false,
        ctrl: false,
      },
    ]);
  });

  it('detects @file mentions without triggering on emails, respects .gitignore, and safely loads in-workspace files', async () => {
    expect(detectActiveMention('email user@example.com', 22)).toBeNull();
    expect(detectActiveMention('/model @foo', 11)).toEqual({
      startIndex: 7,
      endIndex: 11,
      query: 'foo',
    });
    expect(detectActiveMention('inspect @src/app', 16)).toEqual({
      startIndex: 8,
      endIndex: 16,
      query: 'src/app',
    });

    const cwd = await mkdtemp(join(tmpdir(), 'ari-mentions-'));
    dirs.push(cwd);
    await mkdir(join(cwd, 'src'), { recursive: true });
    await mkdir(join(cwd, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(join(cwd, '.gitignore'), 'ignored.log\n');
    await writeFile(join(cwd, 'ignored.log'), 'noise');
    await writeFile(join(cwd, 'node_modules', 'pkg', 'index.js'), 'dep');
    await writeFile(join(cwd, 'src', 'alpha.ts'), 'export const alpha = 1;\n');
    await writeFile(join(cwd, 'src', 'beta.ts'), 'export const beta = 2;\n');

    const index = new WorkspaceFileIndex(cwd);
    const files = await index.ensureLoaded();
    expect(files).toContain('src/alpha.ts');
    expect(files).not.toContain('ignored.log');
    expect(files.some((f) => f.includes('node_modules'))).toBe(false);
    expect(filterWorkspaceFiles(files, 'alp')).toEqual(['src/alpha.ts']);

    const resolved = await resolveMentionedFilesContext(
      cwd,
      'Compare @src/alpha.ts with @../outside.txt and @missing.ts',
    );
    expect(resolved?.loadedPaths).toEqual(['src/alpha.ts']);
    expect(resolved?.contextText).toContain('export const alpha = 1;');
    expect(resolved?.contextText).not.toContain('outside');
  });

  it('parses CLI flags and executes non-interactive ari -p print/pipe mode with safe defaults and exit codes', async () => {
    expect(parseCliArgs(['-p', 'hello world'])).toEqual({
      ok: true,
      command: {
        kind: 'print',
        prompt: 'hello world',
        outputFormat: 'text',
        autoApprove: false,
        readOnly: false,
      },
    });
    expect(
      parseCliArgs([
        '--print',
        '--output-format',
        'json',
        '-m',
        'openrouter/anthropic/claude-sonnet-4',
        '--read-only',
        'review',
      ]),
    ).toEqual({
      ok: true,
      command: {
        kind: 'print',
        prompt: 'review',
        outputFormat: 'json',
        model: 'openrouter/anthropic/claude-sonnet-4',
        autoApprove: false,
        readOnly: true,
      },
    });
    expect(parseModelOverride('openrouter/anthropic/claude-sonnet-4', { version: 1 })).toEqual({
      providerId: 'openrouter',
      modelId: 'anthropic/claude-sonnet-4',
    });
    expect(parseCliArgs(['--unknown-flag']).ok).toBe(false);

    const cwd = await mkdtemp(join(tmpdir(), 'ari-print-'));
    const ariHome = await mkdtemp(join(tmpdir(), 'ari-print-home-'));
    dirs.push(cwd, ariHome);
    await writeFile(join(cwd, 'AGENTS.md'), 'Keep answers brief.');

    const store = createJsonlSessionStore({ dir: join(ariHome, 'sessions') });
    const configStore = new MemoryConfigStore();
    const credentialStore = new MemoryCredentialStore();
    const authContext = createNodeAuthContext({ env: {}, cwd, ariHome });
    const projectRules = await loadProjectRules({ cwd, ariHome });

    // 1. Piped stdin + prompt -> JSON output with clean stdout & exit code 0
    const model1 = scriptedModel([[say('Looks good!'), finish('stop')]]);
    const out1 = captureStream();
    const err1 = captureStream();
    const code1 = await runPrintMode({
      prompt: 'Review this diff',
      outputFormat: 'json',
      injectedModel: { port: model1, label: 'test/scripted' },
      sessionId: 'pipe-s1',
      autoApprove: false,
      readOnly: false,
      cwd,
      projectRules,
      store,
      configStore,
      credentialStore,
      authContext,
      stdin: Readable.from(['diff --git a/foo.ts b/foo.ts\n+const x = 1;\n']),
      stdout: out1.stream,
      stderr: err1.stream,
      createProfile: createTuiProfile,
      runTurnFn: runTuiTurn,
    });
    expect(code1).toBe(0);
    const json1 = JSON.parse(out1.text());
    expect(json1).toMatchObject({
      ok: true,
      sessionId: 'pipe-s1',
      model: 'test/scripted',
      text: 'Looks good!',
    });

    // 2. Default non-interactive policy DENIES write_file unless --auto-approve is passed
    const modelDeny = scriptedModel([
      [call('w1', 'write_file', { path: 'blocked.txt', content: 'nope' }), finish('tool-calls')],
      [say('Denied as expected.'), finish('stop')],
    ]);
    const outDeny = captureStream();
    const errDeny = captureStream();
    const codeDeny = await runPrintMode({
      prompt: 'Write blocked.txt',
      outputFormat: 'json',
      injectedModel: { port: modelDeny, label: 'test/scripted' },
      sessionId: 'pipe-deny',
      autoApprove: false,
      readOnly: false,
      cwd,
      projectRules,
      store,
      configStore,
      credentialStore,
      authContext,
      stdin: Object.assign(Readable.from([]), { isTTY: true }),
      stdout: outDeny.stream,
      stderr: errDeny.stream,
      createProfile: createTuiProfile,
      runTurnFn: runTuiTurn,
    });
    expect(codeDeny).toBe(0);
    const denyPayload = JSON.parse(outDeny.text());
    expect(denyPayload.toolCalls[0]?.isError).toBe(true);
    expect(denyPayload.toolCalls[0]?.content).toContain('--auto-approve');

    // 3. --auto-approve permits write_file
    const modelAllow = scriptedModel([
      [call('w2', 'write_file', { path: 'allowed.txt', content: 'yes' }), finish('tool-calls')],
      [say('Done.'), finish('stop')],
    ]);
    const outAllow = captureStream();
    const codeAllow = await runPrintMode({
      prompt: 'Write allowed.txt',
      outputFormat: 'text',
      injectedModel: { port: modelAllow, label: 'test/scripted' },
      sessionId: 'pipe-allow',
      autoApprove: true,
      readOnly: false,
      cwd,
      projectRules,
      store,
      configStore,
      credentialStore,
      authContext,
      stdin: Object.assign(Readable.from([]), { isTTY: true }),
      stdout: outAllow.stream,
      stderr: captureStream().stream,
      createProfile: createTuiProfile,
      runTurnFn: runTuiTurn,
    });
    expect(codeAllow).toBe(0);
    expect(outAllow.text()).toBe('Done.\n');
    expect(await readFile(join(cwd, 'allowed.txt'), 'utf8')).toBe('yes');

    // 4. --read-only unmounts write/bash tools even when --auto-approve is true
    const roProfile = createTuiProfile({
      model: scriptedModel([]),
      readOnly: true,
    });
    expect(roProfile.tools.map((t) => t.name)).toEqual([
      'list_dir',
      'read_file',
      'glob_files',
      'grep_search',
    ]);

    // 5. Missing prompt & empty stdin -> exit code 2
    const codeEmpty = await runPrintMode({
      outputFormat: 'text',
      injectedModel: { port: scriptedModel([]), label: 'test/scripted' },
      sessionId: 'pipe-empty',
      autoApprove: false,
      readOnly: false,
      cwd,
      projectRules: EMPTY_PROJECT_RULES,
      store,
      configStore,
      credentialStore,
      authContext,
      stdin: Object.assign(Readable.from([]), { isTTY: true }),
      stdout: captureStream().stream,
      stderr: captureStream().stream,
      createProfile: createTuiProfile,
      runTurnFn: runTuiTurn,
    });
    expect(codeEmpty).toBe(2);

    // 6. Missing credentials -> exit code 3; auth model error -> exit code 3
    const codeNoAuth = await runPrintMode({
      prompt: 'hi',
      outputFormat: 'json',
      sessionId: 'pipe-noauth',
      autoApprove: false,
      readOnly: false,
      cwd,
      projectRules: EMPTY_PROJECT_RULES,
      store,
      configStore,
      credentialStore,
      authContext,
      stdin: Object.assign(Readable.from([]), { isTTY: true }),
      stdout: captureStream().stream,
      stderr: captureStream().stream,
      createProfile: createTuiProfile,
      runTurnFn: runTuiTurn,
    });
    expect(codeNoAuth).toBe(3);

    const codeAuthErr = await runPrintMode({
      prompt: 'hi',
      outputFormat: 'text',
      injectedModel: {
        port: scriptedModel([[{ type: 'error', code: 'auth', message: 'bad key' }]]),
        label: 'test/scripted',
      },
      sessionId: 'pipe-autherr',
      autoApprove: false,
      readOnly: false,
      cwd,
      projectRules: EMPTY_PROJECT_RULES,
      store,
      configStore,
      credentialStore,
      authContext,
      stdin: Object.assign(Readable.from([]), { isTTY: true }),
      stdout: captureStream().stream,
      stderr: captureStream().stream,
      createProfile: createTuiProfile,
      runTurnFn: runTuiTurn,
    });
    expect(codeAuthErr).toBe(3);

    // 7. --session continuity persists conversation across consecutive calls
    const modelCont = scriptedModel([[say('Remembered!'), finish('stop')]]);
    const codeCont = await runPrintMode({
      prompt: 'Follow up',
      outputFormat: 'text',
      injectedModel: { port: modelCont, label: 'test/scripted' },
      sessionId: 'pipe-s1',
      autoApprove: false,
      readOnly: false,
      cwd,
      projectRules,
      store,
      configStore,
      credentialStore,
      authContext,
      stdin: Object.assign(Readable.from([]), { isTTY: true }),
      stdout: captureStream().stream,
      stderr: captureStream().stream,
      createProfile: createTuiProfile,
      runTurnFn: runTuiTurn,
    });
    expect(codeCont).toBe(0);
    const continuedSession = await store.get('pipe-s1');
    expect(continuedSession?.messages.length).toBe(4);
    expect(continuedSession?.systemPrompt).toContain('Keep answers brief.');
  });

  it('integrates P1 permissions, web/subagent tool mounting, and checkpoint-backed /fork + /rewind', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ari-p1-cwd-'));
    const ariHome = await mkdtemp(join(tmpdir(), 'ari-p1-home-'));
    dirs.push(cwd, ariHome);

    await writeFile(join(cwd, '.env'), 'SECRET=top-secret\n');
    await writeFile(join(cwd, 'notes.txt'), 'v0\n');
    await writeFile(
      join(ariHome, 'settings.json'),
      JSON.stringify({
        permissions: {
          allow: ['bash(echo *)'],
          deny: ['read_file(.env*)'],
        },
      }),
    );

    // 1. Optional web tools & read-only explore subagent mount cleanly when enabled
    const richProfile = createTuiProfile({
      model: scriptedModel([]),
      includeWebTools: true,
      includeSubagent: true,
    });
    const mountedNames = richProfile.tools.map((t) => t.name);
    expect(mountedNames).toContain('web_fetch');
    expect(mountedNames).toContain('web_search');
    expect(mountedNames).toContain('delegate_explore');

    // 2. Slash command catalog exposes P1 commands
    expect(filterSlashCommands('/perm', []).some((c) => c.name === '/permissions')).toBe(true);
    expect(filterSlashCommands('/for', []).some((c) => c.name === '/fork')).toBe(true);
    expect(filterSlashCommands('/rew', []).some((c) => c.name === '/rewind')).toBe(true);

    // 3. Print mode enforces settings.json allow without --auto-approve AND hard deny even WITH --auto-approve
    const store = createJsonlSessionStore({ dir: join(ariHome, 'sessions') });
    const configStore = new MemoryConfigStore();
    const credentialStore = new MemoryCredentialStore();
    const authContext = createNodeAuthContext({ env: {}, cwd, ariHome });

    const policyModel = scriptedModel([
      [call('c1', 'bash', { command: 'echo policy-ok' }), finish('tool-calls')],
      [call('c2', 'read_file', { path: '.env' }), finish('tool-calls')],
      [say('Policy checked.'), finish('stop')],
    ]);
    const outPolicy = captureStream();
    const codePolicy = await runPrintMode({
      prompt: 'Run echo and read .env',
      outputFormat: 'json',
      injectedModel: { port: policyModel, label: 'test/scripted' },
      sessionId: 'p1-policy',
      autoApprove: true,
      readOnly: false,
      cwd,
      ariHome,
      projectRules: EMPTY_PROJECT_RULES,
      store,
      configStore,
      credentialStore,
      authContext,
      stdin: Object.assign(Readable.from([]), { isTTY: true }),
      stdout: outPolicy.stream,
      stderr: captureStream().stream,
      createProfile: createTuiProfile,
      runTurnFn: runTuiTurn,
    });
    expect(codePolicy).toBe(0);
    const policyJson = JSON.parse(outPolicy.text());
    expect(policyJson.toolCalls[0]).toMatchObject({ toolName: 'bash', isError: false });
    expect(policyJson.toolCalls[0]?.content).toContain('policy-ok');
    expect(policyJson.toolCalls[1]).toMatchObject({ toolName: 'read_file', isError: true });
    expect(policyJson.toolCalls[1]?.content).not.toContain('top-secret');

    // 4. End-to-end checkpoint capture during runTuiTurn + /fork + /rewind restore
    const checkpoints = createFileCheckpointStore({ dir: join(ariHome, 'checkpoints') });
    const turnModel = scriptedModel([
      [call('t1', 'write_file', { path: 'notes.txt', content: 'v1\n' }), finish('tool-calls')],
      [say('Updated to v1.'), finish('stop')],
      [
        call('t2a', 'write_file', { path: 'notes.txt', content: 'v2\n' }),
        call('t2b', 'write_file', { path: 'extra.txt', content: 'temp\n' }),
        finish('tool-calls'),
      ],
      [say('Updated to v2.'), finish('stop')],
    ]);
    const profile = createTuiProfile({ model: turnModel });

    await runTuiTurn({
      profile,
      store,
      sessionId: 'p1-ckpt',
      ctx: { cwd },
      checkpointStore: checkpoints,
      text: 'Write v1',
      signal: new AbortController().signal,
    });
    await runTuiTurn({
      profile,
      store,
      sessionId: 'p1-ckpt',
      ctx: { cwd },
      checkpointStore: checkpoints,
      text: 'Write v2 and extra',
      signal: new AbortController().signal,
    });
    expect(await readFile(join(cwd, 'notes.txt'), 'utf8')).toBe('v2\n');
    expect(await readFile(join(cwd, 'extra.txt'), 'utf8')).toBe('temp\n');

    const forked = await store.fork('p1-ckpt', 'p1-ckpt-branch', { title: 'Keep v2' });
    expect(forked.parentSessionId).toBe('p1-ckpt');
    expect(forked.messages.length).toBeGreaterThanOrEqual(4);

    const rewound = await store.rewind('p1-ckpt', 1);
    expect(rewound.rewoundTurns).toBe(1);
    const restored = await checkpoints.restoreTurns('p1-ckpt', rewound.removedUserMessageIds, cwd);
    expect(restored.restoredFiles).toContain('notes.txt');
    expect(restored.deletedFiles).toContain('extra.txt');
    expect(await readFile(join(cwd, 'notes.txt'), 'utf8')).toBe('v1\n');
    await expect(readFile(join(cwd, 'extra.txt'), 'utf8')).rejects.toThrow();

    // Forked branch retains full pre-rewind conversation
    const branchAfter = await store.get('p1-ckpt-branch');
    expect(branchAfter?.messages.length).toBe(forked.messages.length);
  });

  it('wires protocol ReasoningReplay (DeepSeek current_turn, OpenAI Responses encrypted_only, Anthropic/Gemini preserve)', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ari-p0-replay-cwd-'));
    const ariHome = await mkdtemp(join(tmpdir(), 'ari-p0-replay-home-'));
    dirs.push(cwd, ariHome);
    await writeFile(join(cwd, 'a.txt'), 'alpha\n');

    const deepseekProfile = createTuiProfile({
      model: scriptedModel([]),
      modelLabel: 'deepseek/deepseek-reasoner',
      wireApi: 'chat-completions',
    });
    expect(deepseekProfile.reasoningReplay).toBe('current_turn');
    expect(deepseekProfile.toolResultMedia).toBe('hoist');

    const responsesProfile = createTuiProfile({
      model: scriptedModel([]),
      providerId: 'openai',
      modelId: 'gpt-5.4',
      wireApi: 'openai-responses',
    });
    expect(responsesProfile.reasoningReplay).toBe('encrypted_only');
    expect(responsesProfile.toolResultMedia).toBe('inline');

    const anthropicProfile = createTuiProfile({
      model: scriptedModel([]),
      providerId: 'anthropic',
      modelId: 'claude-sonnet-4-6',
      wireApi: 'anthropic-messages',
    });
    expect(anthropicProfile.reasoningReplay).toBe('preserve');
    expect(anthropicProfile.toolResultMedia).toBe('inline');

    const geminiProfile = createTuiProfile({
      model: scriptedModel([]),
      providerId: 'google',
      modelId: 'gemini-2.5-pro',
      wireApi: 'google-generative-ai',
    });
    expect(geminiProfile.reasoningReplay).toBe('preserve');
    expect(geminiProfile.toolResultMedia).toBe('inline');

    // End-to-end DeepSeek current_turn replay: keeps reasoning across intra-turn tool steps, strips on Turn 2
    const dsModel = scriptedModel([
      [
        think('intra-turn-deepseek-cot'),
        call('ds1', 'read_file', { path: 'a.txt' }),
        finish('tool-calls'),
      ],
      [say('Read alpha.'), finish('stop')],
      [say('Second turn answer.'), finish('stop')],
    ]);
    const store = createJsonlSessionStore({ dir: join(ariHome, 'sessions') });
    const liveDsProfile = createTuiProfile({
      model: dsModel,
      providerId: 'deepseek',
      modelId: 'deepseek-reasoner',
      modelLabel: 'deepseek/deepseek-reasoner',
      wireApi: 'chat-completions',
    });

    await runTuiTurn({
      profile: liveDsProfile,
      store,
      sessionId: 'ds-replay',
      ctx: { cwd },
      text: 'Read a.txt',
      signal: new AbortController().signal,
    });
    await runTuiTurn({
      profile: liveDsProfile,
      store,
      sessionId: 'ds-replay',
      ctx: { cwd },
      text: 'Follow-up question',
      signal: new AbortController().signal,
    });

    expect(dsModel.requests).toHaveLength(3);
    expect(JSON.stringify(dsModel.requests[1]?.messages)).toContain('intra-turn-deepseek-cot');
    expect(JSON.stringify(dsModel.requests[2]?.messages)).not.toContain('intra-turn-deepseek-cot');
  });

  it('honors config.budget overrides, sharedPrefix warm-cache + summaryModel wiring, PrefixDrift HUD, and zero-PII JSONL TelemetrySink', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ari-p0-tui-cwd-'));
    const ariHome = await mkdtemp(join(tmpdir(), 'ari-p0-tui-home-'));
    dirs.push(cwd, ariHome);
    await writeFile(join(cwd, 'hello.txt'), 'world\n');

    const telemetryPath = join(ariHome, 'telemetry', 'tui-spans.jsonl');
    const store = createJsonlSessionStore({ dir: join(ariHome, 'sessions') });
    const configStore = new MemoryConfigStore({
      version: 1,
      defaultProvider: 'anthropic',
      defaultModel: 'claude-sonnet-4-6',
      budget: {
        maxSteps: 1,
        maxToolCalls: 4,
        maxTotalTokens: 90_000,
        maxWallMs: 45_000,
      },
      compaction: {
        sharedPrefix: true,
        summaryModel: 'deepseek/deepseek-chat',
        warmTtlMs: 300_000,
      },
      telemetry: {
        enabled: true,
        jsonlPath: telemetryPath,
      },
    });
    const credentialStore = new MemoryCredentialStore({
      anthropic: { type: 'api_key', key: 'sk-ant-test' },
      deepseek: { type: 'api_key', key: 'sk-ds-summary' },
    });
    const authContext = createNodeAuthContext({ env: {}, cwd, ariHome });

    let capturedProfile: ReturnType<typeof createTuiProfile> | undefined;
    const prefixDrift = new PrefixDriftTracker();
    let nowMs = 1_000_000;
    const prefixWarmth = new PrefixWarmthTracker(64, () => nowMs);

    // Model attempts a tool call on step 1, so maxSteps: 1 terminates at step 1 instead of default 20
    const model = scriptedModel([
      [
        call('b1', 'read_file', { path: 'hello.txt' }),
        finish('tool-calls', {
          inputTokens: 10_000,
          outputTokens: 400,
          cacheReadTokens: 8_500,
          cacheWriteTokens: 1_500,
          reasoningTokens: 0,
        }),
      ],
      [say('Unreachable step 2'), finish('stop')],
    ]);

    const stdoutCapture = {
      chunks: [] as string[],
      stream: new PassThrough(),
      text() {
        return this.chunks.join('');
      },
    };
    stdoutCapture.stream.on('data', (chunk: Buffer) =>
      stdoutCapture.chunks.push(chunk.toString('utf8')),
    );

    const exitCode = await runPrintMode({
      prompt: 'Inspect hello.txt with secret token sk-DO-NOT-LEAK-99999',
      outputFormat: 'json',
      injectedModel: {
        port: model,
        label: 'anthropic/claude-sonnet-4-6',
        providerId: 'anthropic',
        modelId: 'claude-sonnet-4-6',
        wireApi: 'anthropic-messages',
      },
      sessionId: 'p0-session',
      autoApprove: false,
      readOnly: false,
      cwd,
      ariHome,
      projectRules: EMPTY_PROJECT_RULES,
      store,
      configStore,
      credentialStore,
      authContext,
      prefixDrift,
      prefixWarmth,
      stdin: Object.assign(Readable.from([]), { isTTY: true }),
      stdout: stdoutCapture.stream,
      stderr: new PassThrough(),
      createProfile: (opts) => {
        const p = createTuiProfile(opts);
        capturedProfile = p;
        return p;
      },
      runTurnFn: runTuiTurn,
    });

    // Exit code 1 because config.budget.maxSteps = 1 stopped the turn at max_steps
    expect(exitCode).toBe(1);
    const parsedOut = JSON.parse(stdoutCapture.text());
    expect(parsedOut.end).toEqual({ reason: 'max_steps' });
    expect(parsedOut.steps).toBe(1);

    // Profile wired config.budget, sharedPrefix warm-cache callback, and resolved summaryModel
    expect(capturedProfile?.budget).toEqual({
      maxSteps: 1,
      maxToolCalls: 4,
      maxTotalTokens: 90_000,
      maxWallMs: 45_000,
    });
    expect(capturedProfile?.reasoningReplay).toBe('preserve');
    const summaryCfg =
      capturedProfile?.compaction?.summary && typeof capturedProfile.compaction.summary === 'object'
        ? capturedProfile.compaction.summary
        : undefined;
    expect(summaryCfg?.model).toBeDefined();
    expect(summaryCfg?.model).not.toBe(model);
    expect(summaryCfg?.sharedPrefix?.isWarm()).toBe(true);

    // Advance fake clock past warmTtlMs (300_000ms) -> sharedPrefix cache becomes cold
    nowMs += 300_001;
    expect(summaryCfg?.sharedPrefix?.isWarm()).toBe(false);
    nowMs -= 300_001;

    // Explicit sharedPrefix: false disables sharedPrefix while keeping summary compaction active
    const noSharedProfile = createTuiProfile({
      model,
      compactionConfig: { sharedPrefix: false },
    });
    const noSharedSummary =
      noSharedProfile.compaction?.summary && typeof noSharedProfile.compaction.summary === 'object'
        ? noSharedProfile.compaction.summary
        : undefined;
    expect(noSharedSummary?.sharedPrefix).toBeUndefined();

    // PrefixDriftTracker & /context HUD metrics reflect cacheHitRatio (85%) and locked 16-hex hashes
    const hud = buildTuiCacheHudMetrics({
      sessionId: 'p0-session',
      prefixDrift,
      prefixWarmth,
      modelKey: 'anthropic/claude-sonnet-4-6',
      reasoningReplay: capturedProfile?.reasoningReplay,
      sharedPrefixEnabled: true,
      warmTtlMs: 300_000,
    });
    expect(hud).not.toBeNull();
    expect(hud?.stepsObserved).toBe(1);
    expect(hud?.withinTurnDrifts).toBe(0);
    expect(hud?.acrossTurnDrifts).toBe(0);
    expect(hud?.cacheHitRatio).toBeCloseTo(0.85, 5);
    expect(hud?.sharedPrefixWarm).toBe(true);
    expect(hud?.currentHashes?.systemHash).toMatch(/^[0-9a-f]{16}$/);
    expect(hud?.currentHashes?.toolsHash).toMatch(/^[0-9a-f]{16}$/);
    expect(hud?.currentHashes?.pinnedHash).toMatch(/^[0-9a-f]{16}$/);

    const report = formatContextUsageReport({
      usage: parsedOut.estimatedUsage,
      rules: EMPTY_PROJECT_RULES,
      cacheMetrics: hud,
    });
    expect(report.text).toContain('KV-Cache & Prefix Stability:');
    expect(report.text).toContain('Cache Hit: 85%');
    expect(report.text).toContain('Shared-Prefix Cache: warm (L3 shared-prefix active)');

    // Zero-PII JSONL TelemetrySink flushed turn, step, and tool_call spans with zero prompt/secret text
    const rawTelemetry = await readFile(telemetryPath, 'utf8');
    expect(rawTelemetry).not.toContain('DO-NOT-LEAK');
    expect(rawTelemetry).not.toContain('hello.txt');
    const records = rawTelemetry
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as {
            name: string;
            traceId: string;
            spanId: string;
            parentSpanId: string | null;
            attrs: Record<string, unknown>;
          },
      );
    const spanNames = records.map((r) => r.name);
    expect(spanNames).toContain('turn');
    expect(spanNames).toContain('step');
    expect(spanNames).toContain('tool_call');
    const turnSpan = records.find((r) => r.name === 'turn');
    const stepSpan = records.find((r) => r.name === 'step');
    expect(turnSpan?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(stepSpan?.traceId).toBe(turnSpan?.traceId);
    expect(stepSpan?.parentSpanId).toBe(turnSpan?.spanId);
  });
});
