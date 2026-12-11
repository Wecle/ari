import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { call, finish, say, scriptedModel } from '@wecle/ari-kernel/testing';
import { createJsonlSessionStore } from '@wecle/ari-runtime';
import { afterEach, describe, expect, it } from 'vitest';
import { createTuiProfile, runTuiCompaction, runTuiTurn } from './index';
import { filterSlashCommands } from './ui/commands';
import { KeyParser } from './ui/input-parser';
import { renderFrame } from './ui/render';
import type { TuiState } from './ui/state';
import { stringWidth, stripAnsi } from './ui/width';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('@wecle/ari-tui', () => {
  it('runs read_file and edit_file tools and persists session history in JSONL', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ari-tui-'));
    const sessionDir = await mkdtemp(join(tmpdir(), 'ari-tui-sessions-'));
    dirs.push(cwd, sessionDir);
    await writeFile(join(cwd, 'hello.txt'), 'hello from workspace');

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
    expect(await readFile(join(cwd, 'hello.txt'), 'utf8')).toBe('hello from ari');

    const saved = await store.get('s1');
    expect(saved?.messages.length).toBeGreaterThanOrEqual(4);
  });

  it('renders a tmux-style full-screen layout with left sessions, top header, thinking above pinned input, and / command palette', () => {
    const baseState: TuiState = {
      version: '0.1.0',
      cwd: '/Users/demo/project',
      modelLabel: 'custom/glm-5.4',
      authSource: '~/.ari/auth.json',
      mcpServerCount: 1,
      mcpToolCount: 4,
      skills: [{ name: 'review', description: 'Review current diff' }],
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
          reasoning: '正在思考架构分层和模块边界...',
          tools: [
            {
              id: 't1',
              toolName: 'list_dir',
              inputPreview: '{"path":"."}',
              outputPreview: '[dir] packages',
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
      modal: null,
      ctrlCPressedAt: 0,
    };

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
    // Top Claude Code-style header
    expect(plain[0]).toContain('Ari v0.1.0');
    expect(plain[1]).toContain('custom/glm-5.4');
    // Thinking appears strictly ABOVE the pinned input line (`❯`)
    const thinkingRow = plain.findIndex((l) => l.includes('Thinking'));
    const inputRow = plain.findIndex((l) => l.includes('❯'));
    expect(thinkingRow).toBeGreaterThan(3);
    expect(inputRow).toBe(rows - 3);
    expect(thinkingRow).toBeLessThan(inputRow);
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

  it('parses UTF-8 CJK characters, bracketed paste, Shift+Tab, Ctrl keys, and navigation keys', () => {
    const parser = new KeyParser();
    expect(parser.feed('你好\x1b[Z\x02\x1b[5~\x1b[200~hello\nworld\x1b[201~\r')).toEqual([
      { type: 'char', value: '你' },
      { type: 'char', value: '好' },
      { type: 'tab', shift: true },
      { type: 'ctrl', key: 'b' },
      { type: 'pageup' },
      { type: 'paste', value: 'hello\nworld' },
      { type: 'enter' },
    ]);
  });
});
