import { filterSlashCommands, type SlashCommandItem } from './commands';
import type { ChatItem, LoginModalStep, TuiState } from './state';
import {
  ansi,
  fitWidth,
  formatRelativeTime,
  formatTokens,
  RESET,
  shortenHome,
  stringWidth,
  truncateWidth,
  wrapPlainText,
} from './width';

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

const ARI_MASCOT = [' ▄███▄ ', ' █▀▄▀█ ', ' ▀█▄█▀ '];

export function renderContextMeter(usage: TuiState['contextUsage'], barCells = 8): string {
  const pct = Math.max(0, usage.percent);
  const filled = Math.min(barCells, Math.round((Math.min(100, pct) / 100) * barCells));
  const bar = `${'█'.repeat(filled)}${'░'.repeat(barCells - filled)}`;
  const color = pct >= 85 ? ansi.red : pct >= 65 ? ansi.amber : ansi.green;
  const label = `ctx ${formatTokens(usage.usedTokens)}/${formatTokens(usage.windowTokens)} (${pct}%)`;
  const suffix = pct >= 80 ? ' · /compact' : '';
  return `${color(`[${bar}]`)} ${pct >= 65 ? color(label) : ansi.muted(label)}${suffix ? ansi.amber(suffix) : ''}`;
}

export interface RenderedFrame {
  lines: string[];
  /** 1-based terminal row for the hardware cursor. */
  cursorRow: number;
  /** 1-based terminal column for the hardware cursor. */
  cursorCol: number;
  cursorVisible: boolean;
  /** Maximum valid upward scroll offset for the chat viewport. */
  maxScrollOffset: number;
  /** Currently matched slash commands (when palette is open). */
  slashMatches: SlashCommandItem[];
}

function renderInlineMarkdown(line: string): string {
  // Light, ANSI-safe inline emphasis for `code` and **bold** spans without altering column width.
  return line
    .replace(/`([^`]+)`/g, (_m, code: string) => ansi.cyan(code))
    .replace(/\*\*([^*]+)\*\*/g, (_m, bold: string) => ansi.bright(bold));
}

function renderChatLines(
  items: readonly ChatItem[],
  width: number,
  spinnerFrame: number,
): string[] {
  const innerWidth = Math.max(12, width - 2);
  const contentWidth = Math.max(10, innerWidth - 2);
  const spinner = SPINNER_FRAMES[spinnerFrame % SPINNER_FRAMES.length] as string;
  const out: string[] = [];

  if (items.length === 0) {
    out.push('');
    out.push(
      `  ${ansi.muted('开始对话吧 — 输入消息直接提问，输入 / 查看指令，按 Tab 切换左侧会话。')}`,
    );
    out.push(
      `  ${ansi.subtle('快捷键：Shift+Tab 切换审批模式 · Ctrl+B 展开/收起侧栏 · Ctrl+N 新建会话 · PgUp/PgDn 滚动')}`,
    );
    return out;
  }

  for (const item of items) {
    if (out.length > 0) out.push('');

    if (item.kind === 'user') {
      out.push(`  ${ansi.accent('●')} ${ansi.bright('You')}`);
      for (const line of wrapPlainText(item.text, contentWidth)) {
        out.push(`    ${ansi.fg(line)}`);
      }
      continue;
    }

    if (item.kind === 'system') {
      const icon =
        item.tone === 'ok'
          ? ansi.green('✓')
          : item.tone === 'warn'
            ? ansi.amber('⚠')
            : item.tone === 'error'
              ? ansi.red('✗')
              : ansi.accent('ℹ');
      if (item.title) {
        out.push(`  ${icon} ${ansi.bright(item.title)}`);
      }
      const wrapped = wrapPlainText(item.text, contentWidth);
      for (let i = 0; i < wrapped.length; i += 1) {
        const line = wrapped[i] as string;
        const colored =
          item.tone === 'error'
            ? ansi.red(line)
            : item.tone === 'warn'
              ? ansi.amber(line)
              : ansi.muted(line);
        if (!item.title && i === 0) {
          out.push(`  ${icon} ${colored}`);
        } else {
          out.push(`    ${colored}`);
        }
      }
      continue;
    }

    // Assistant message (Thinking + Tools + Response — strictly rendered inside the chat viewport above input)
    if (item.reasoning) {
      const thinkingActive = item.streaming && !item.text && item.tools.every((t) => t.done);
      const elapsedSec =
        item.startedAt !== undefined ? `${((Date.now() - item.startedAt) / 1000).toFixed(1)}s` : '';
      const label = thinkingActive
        ? `${ansi.purple(spinner)} ${ansi.purple('Thinking')}${elapsedSec ? ansi.subtle(` (${elapsedSec})`) : ''}`
        : `${ansi.muted('◆')} ${ansi.muted('Thinking')}`;
      out.push(`  ${label}`);
      const rLines = wrapPlainText(item.reasoning.trimEnd(), Math.max(8, contentWidth - 2));
      const maxVisibleReasoning = item.streaming ? 16 : 8;
      const hiddenCount = Math.max(0, rLines.length - maxVisibleReasoning);
      const visibleReasoning = hiddenCount > 0 ? rLines.slice(-maxVisibleReasoning) : rLines;
      if (hiddenCount > 0) {
        out.push(`    ${ansi.subtle(`│ … (${hiddenCount} earlier lines)`)}`);
      }
      for (const rl of visibleReasoning) {
        out.push(`    ${ansi.subtle('│')} ${ansi.muted(rl)}`);
      }
    }

    for (const tool of item.tools) {
      const statusIcon = !tool.done
        ? ansi.cyan(spinner)
        : tool.isError
          ? ansi.red('✗')
          : ansi.green('✓');
      const header = `${statusIcon} ${ansi.cyan(tool.toolName)}${ansi.muted(`(${truncateWidth(tool.inputPreview, Math.max(12, contentWidth - tool.toolName.length - 6))})`)}`;
      out.push(`  ${header}`);
      if (!tool.done && tool.progress) {
        out.push(
          `    ${ansi.subtle('└')} ${ansi.muted(truncateWidth(tool.progress, Math.max(10, contentWidth - 4)))}`,
        );
      } else if (tool.outputPreview) {
        const firstLine = tool.outputPreview.replace(/\s+/g, ' ').trim();
        const styled = tool.isError
          ? ansi.red(truncateWidth(firstLine, Math.max(10, contentWidth - 4)))
          : ansi.muted(truncateWidth(firstLine, Math.max(10, contentWidth - 4)));
        out.push(`    ${ansi.subtle('└')} ${styled}`);
      }
    }

    if (item.text) {
      out.push(`  ${ansi.coral('●')} ${ansi.bright('Ari')}`);
      for (const line of wrapPlainText(item.text, contentWidth)) {
        out.push(`    ${renderInlineMarkdown(line)}`);
      }
    } else if (item.streaming && !item.reasoning && item.tools.length === 0) {
      out.push(`  ${ansi.coral(spinner)} ${ansi.muted('Ari is thinking…')}`);
    }

    if (item.meta) {
      out.push(`    ${ansi.subtle(item.meta)}`);
    }
  }

  return out;
}

function renderSidebar(state: TuiState, width: number, rows: number): string[] {
  const focused = state.focus === 'sessions';
  const hLine = (focused ? ansi.borderActive : ansi.border)('─'.repeat(width));
  const lines: string[] = [];

  // Row 0: Sidebar Header
  const titleText = ` Sessions (${state.sessions.length})`;
  const newHint = focused ? ansi.accent('[^N]') : ansi.subtle('[^N]');
  const titleLeft = fitWidth(
    focused ? ansi.accent(ansi.bold(titleText)) : ansi.bright(titleText),
    Math.max(1, width - 5),
  );
  lines.push(fitWidth(`${titleLeft}${newHint}`, width));
  // Row 1: Divider
  lines.push(hLine);

  // Body rows: 2 .. rows - 3
  const bodyRows = Math.max(1, rows - 4);
  const itemsPerSession = 3; // title, meta, spacer
  const maxVisibleSessions = Math.max(1, Math.floor(bodyRows / itemsPerSession));
  const selectedIdx = Math.max(
    0,
    Math.min(state.selectedSessionIndex, Math.max(0, state.sessions.length - 1)),
  );
  const windowStart = Math.max(
    0,
    Math.min(
      selectedIdx - Math.floor(maxVisibleSessions / 2),
      Math.max(0, state.sessions.length - maxVisibleSessions),
    ),
  );

  const body: string[] = [];
  if (state.sessions.length === 0) {
    body.push(fitWidth(` ${ansi.muted('No sessions yet')}`, width));
  } else {
    for (let i = windowStart; i < state.sessions.length && body.length < bodyRows; i += 1) {
      const s = state.sessions[i] as (typeof state.sessions)[number];
      const isActive = s.id === state.activeSessionId;
      const isSelected = focused && i === selectedIdx;
      const label = s.title?.trim() || s.id;
      const marker = isSelected ? '▸' : isActive ? '●' : ' ';
      const rowText = ` ${marker} ${truncateWidth(label, Math.max(4, width - 4))}`;
      const styledTitle = isSelected
        ? ansi.selAccentBg(fitWidth(rowText, width))
        : isActive
          ? ansi.selBg(
              fitWidth(
                ` ${ansi.coral('●')} ${ansi.bright(truncateWidth(label, Math.max(4, width - 4)))}`,
                width,
              ),
            )
          : fitWidth(`   ${ansi.fg(truncateWidth(label, Math.max(4, width - 4)))}`, width);
      body.push(styledTitle);

      if (body.length < bodyRows) {
        const meta = `   ${s.messageCount} msgs · ${formatRelativeTime(s.updatedAt)}`;
        const styledMeta = isSelected
          ? ansi.selAccentBg(fitWidth(meta, width))
          : fitWidth(ansi.subtle(meta), width);
        body.push(styledMeta);
      }

      if (body.length < bodyRows) {
        body.push(' '.repeat(width));
      }
    }
  }

  while (body.length < bodyRows) body.push(' '.repeat(width));
  lines.push(...body.slice(0, bodyRows));

  // Row rows - 2: Divider
  lines.push(ansi.border('─'.repeat(width)));
  // Row rows - 1: Sidebar Footer
  const footer = focused
    ? ` ${ansi.accent('↑↓')} ${ansi.muted('move')} ${ansi.subtle('·')} ${ansi.accent('↵')} ${ansi.muted('open')} ${ansi.subtle('·')} ${ansi.accent('d')} ${ansi.muted('del')}`
    : ` ${ansi.muted('Tab')} ${ansi.subtle('focus · ^N new')}`;
  lines.push(fitWidth(footer, width));

  return lines.slice(0, rows);
}

function renderSlashPalette(
  matches: readonly SlashCommandItem[],
  selectedIndex: number,
  rightWidth: number,
): string[] {
  if (matches.length === 0) return [];
  const boxWidth = Math.max(24, rightWidth - 2);
  const innerWidth = boxWidth - 2;
  const maxVisible = 7;
  const clamped = Math.max(0, Math.min(selectedIndex, matches.length - 1));
  const start = Math.max(
    0,
    Math.min(clamped - Math.floor(maxVisible / 2), Math.max(0, matches.length - maxVisible)),
  );
  const slice = matches.slice(start, start + maxVisible);

  const title = ` Commands (${matches.length}) `;
  const topDash = Math.max(0, innerWidth - stringWidth(title) - 1);
  const out: string[] = [];
  out.push(
    ` ${ansi.borderActive('╭─')}${ansi.accent(ansi.bold(title))}${ansi.borderActive(`${'─'.repeat(topDash)}╮`)}`,
  );

  for (let i = 0; i < slice.length; i += 1) {
    const item = slice[i] as SlashCommandItem;
    const isSel = start + i === clamped;
    const leftLabel = `${item.name}${item.usage ? ` ${item.usage}` : ''}`;
    const col1Width = Math.min(24, Math.max(12, Math.floor(innerWidth * 0.36)));
    const tag = item.kind === 'skill' ? ' [skill]' : '';
    const descWidth = Math.max(6, innerWidth - col1Width - 4 - tag.length);
    const plainLine = ` ${isSel ? '▸' : ' '} ${fitWidth(leftLabel, col1Width)} ${truncateWidth(item.description, descWidth)}${tag}`;
    const body = isSel
      ? ansi.selAccentBg(fitWidth(plainLine, innerWidth))
      : fitWidth(
          `   ${ansi.cyan(fitWidth(leftLabel, col1Width))} ${ansi.muted(truncateWidth(item.description, descWidth))}${tag ? ansi.purple(tag) : ''}`,
          innerWidth,
        );
    out.push(` ${ansi.borderActive('│')}${body}${ansi.borderActive('│')}`);
  }

  const hint = ' ↑↓ select · Tab complete · ↵ run · Esc close ';
  const botDash = Math.max(0, innerWidth - stringWidth(hint) - 1);
  out.push(
    ` ${ansi.borderActive('╰─')}${ansi.subtle(truncateWidth(hint, innerWidth - 1))}${ansi.borderActive(`${'─'.repeat(botDash)}╯`)}`,
  );
  return out;
}

function renderApprovalBar(
  approval: NonNullable<TuiState['pendingApproval']>,
  rightWidth: number,
): string[] {
  const boxWidth = Math.max(24, rightWidth - 2);
  const innerWidth = boxWidth - 2;
  const title = ' ⚠ Tool Approval Required ';
  const topDash = Math.max(0, innerWidth - stringWidth(title) - 1);
  const callLine = ` ${approval.toolName}(${approval.inputPreview})`;
  const actionLine = ' [y] Allow once   [a] Always allow (session)   [n / Esc] Deny';
  return [
    ` ${ansi.amber('╭─')}${ansi.amber(ansi.bold(title))}${ansi.amber(`${'─'.repeat(topDash)}╮`)}`,
    ` ${ansi.amber('│')}${fitWidth(ansi.bright(truncateWidth(callLine, innerWidth)), innerWidth)}${ansi.amber('│')}`,
    ` ${ansi.amber('│')}${fitWidth(ansi.warnBg(fitWidth(actionLine, innerWidth)), innerWidth)}${ansi.amber('│')}`,
    ` ${ansi.amber('╰')}${ansi.amber('─'.repeat(innerWidth))}${ansi.amber('╯')}`,
  ];
}

function renderInputSection(
  state: TuiState,
  rightWidth: number,
): {
  lines: string[];
  /** 0-based line index inside `lines` where cursor sits. */
  cursorLineOffset: number;
  /** 0-based visual column inside the right pane where cursor sits. */
  cursorColOffset: number;
} {
  const focused = state.focus === 'input' && !state.modal && !state.pendingApproval;
  const rule = (focused ? ansi.borderActive : ansi.border)('─'.repeat(rightWidth));
  const promptPrefix = focused ? `${ansi.accent(ansi.bold('❯'))} ` : `${ansi.muted('❯')} `;
  const contPrefix = '  ';
  const textWidth = Math.max(8, rightWidth - 4);

  if (state.input.length === 0) {
    const placeholder = state.busy
      ? ansi.muted('Running… press Esc or Ctrl+C to stop')
      : ansi.subtle('输入消息，或输入 / 查看指令（Shift+Tab 切换审批模式）');
    return {
      lines: [
        rule,
        fitWidth(` ${promptPrefix}${placeholder}`, rightWidth),
        ansi.border('─'.repeat(rightWidth)),
      ],
      cursorLineOffset: 1,
      cursorColOffset: 3, // " ❯ " = 3 columns
    };
  }

  // Wrap input into visual lines while tracking cursor position in code points.
  const chars = [...state.input];
  const cursorIdx = Math.max(0, Math.min(state.cursor, chars.length));
  const visualLines: string[] = [];
  let curLine = '';
  let curW = 0;
  let cursorLine = 0;
  let cursorCol = 0;

  for (let i = 0; i <= chars.length; i += 1) {
    if (i === cursorIdx) {
      cursorLine = visualLines.length;
      cursorCol = curW;
    }
    if (i === chars.length) break;
    const ch = chars[i] as string;
    if (ch === '\n') {
      visualLines.push(curLine);
      curLine = '';
      curW = 0;
      continue;
    }
    const cw = stringWidth(ch);
    if (curW + cw > textWidth && curLine.length > 0) {
      visualLines.push(curLine);
      curLine = ch;
      curW = cw;
    } else {
      curLine += ch;
      curW += cw;
    }
  }
  visualLines.push(curLine);

  const maxLines = 4;
  const startLine = Math.max(
    0,
    Math.min(cursorLine - (maxLines - 1), Math.max(0, visualLines.length - maxLines)),
  );
  const shown = visualLines.slice(startLine, startLine + maxLines);

  const rendered: string[] = [rule];
  for (let i = 0; i < shown.length; i += 1) {
    const prefix = startLine + i === 0 ? promptPrefix : contPrefix;
    rendered.push(fitWidth(` ${prefix}${ansi.fg(shown[i] as string)}`, rightWidth));
  }
  rendered.push(ansi.border('─'.repeat(rightWidth)));

  return {
    lines: rendered,
    cursorLineOffset: 1 + (cursorLine - startLine),
    cursorColOffset: 3 + cursorCol,
  };
}

function renderModalOverlay(
  modal: LoginModalStep,
  baseLines: string[],
  paneWidth: number,
  paneLeftCol: number,
): { lines: string[]; cursorRow?: number; cursorCol?: number; cursorVisible: boolean } {
  const boxWidth = Math.min(Math.max(40, paneWidth - 6), 68);
  const innerWidth = boxWidth - 2;
  const body: string[] = [];
  let title = ' Ari Login ';
  let cursorRelRow: number | undefined;
  let cursorRelCol: number | undefined;

  if (modal.kind === 'select_provider') {
    title = ' Configure Provider ';
    body.push(ansi.muted(' Select a provider (↑↓ move · ↵ select · Esc cancel):'));
    body.push('');
    for (let i = 0; i < modal.providers.length; i += 1) {
      const p = modal.providers[i] as (typeof modal.providers)[number];
      const sel = i === modal.selectedIndex;
      const tag = p.oauth ? ' [OAuth]' : '';
      const row = ` ${sel ? '▸' : ' '} ${fitWidth(p.id, 15)} ${p.name}${tag}`;
      body.push(sel ? ansi.selAccentBg(fitWidth(row, innerWidth)) : ansi.fg(row));
    }
  } else if (modal.kind === 'select_method') {
    title = ` ${modal.provider.name} `;
    body.push(ansi.muted(' Choose authentication method (↑↓ move · ↵ confirm · Esc back):'));
    body.push('');
    const opts = [
      'OAuth Sign-In (Browser / Device Code — recommended)',
      'API Key (saved to ~/.ari/auth.json with 0600 permissions)',
    ];
    for (let i = 0; i < opts.length; i += 1) {
      const sel = i === modal.selectedIndex;
      const row = ` ${sel ? '▸' : ' '} ${opts[i]}`;
      body.push(sel ? ansi.selAccentBg(fitWidth(row, innerWidth)) : ansi.fg(row));
    }
  } else if (modal.kind === 'input_text') {
    title = ` ${modal.title} `;
    if (modal.subtitle) {
      for (const l of wrapPlainText(modal.subtitle, innerWidth - 2)) {
        body.push(` ${ansi.muted(l)}`);
      }
      body.push('');
    }
    body.push(` ${ansi.bright(modal.prompt)}`);
    const displayVal = modal.secret ? '•'.repeat([...modal.value].length) : modal.value;
    const shown = displayVal || (modal.placeholder ? ansi.subtle(modal.placeholder) : '');
    cursorRelRow = body.length;
    cursorRelCol = 3 + stringWidth(displayVal);
    body.push(` ${ansi.accent('❯')} ${shown}`);
    body.push('');
    body.push(ansi.subtle(' ↵ confirm · Esc cancel'));
  } else if (modal.kind === 'oauth_progress') {
    title = ` OAuth: ${modal.provider.name} `;
    if (modal.deviceCode) {
      body.push(` ${ansi.muted('Open in browser:')}`);
      body.push(` ${ansi.cyan(truncateWidth(modal.deviceCode.verificationUri, innerWidth - 2))}`);
      body.push('');
      body.push(
        ` ${ansi.muted('Enter code:')}  ${ansi.warnBg(`  ${modal.deviceCode.userCode}  `)}`,
      );
      body.push('');
    } else if (modal.authUrl) {
      body.push(` ${ansi.muted('Authorize URL (opened in browser best-effort):')}`);
      for (const l of wrapPlainText(modal.authUrl, innerWidth - 2)) {
        body.push(` ${ansi.cyan(l)}`);
      }
      body.push('');
    }
    if (modal.status) {
      for (const l of wrapPlainText(modal.status, innerWidth - 2)) {
        body.push(` ${ansi.muted(l)}`);
      }
    }
    if (modal.prompt) {
      body.push('');
      body.push(` ${ansi.bright(modal.prompt.message)}`);
      const displayVal = modal.prompt.secret
        ? '•'.repeat([...modal.prompt.value].length)
        : modal.prompt.value;
      const shown =
        displayVal || (modal.prompt.placeholder ? ansi.subtle(modal.prompt.placeholder) : '');
      cursorRelRow = body.length;
      cursorRelCol = 3 + stringWidth(displayVal);
      body.push(` ${ansi.accent('❯')} ${shown}`);
    }
    if (modal.error) {
      body.push('');
      for (const l of wrapPlainText(modal.error, innerWidth - 2)) {
        body.push(` ${ansi.red(l)}`);
      }
    }
    body.push('');
    body.push(ansi.subtle(' Esc cancel'));
  }

  const topDash = Math.max(0, innerWidth - stringWidth(title) - 1);
  const modalLines = [
    `${ansi.borderActive('╭─')}${ansi.bright(title)}${ansi.borderActive(`${'─'.repeat(topDash)}╮`)}`,
    ...body.map(
      (l) => `${ansi.borderActive('│')}${fitWidth(l, innerWidth)}${ansi.borderActive('│')}`,
    ),
    `${ansi.borderActive('╰')}${ansi.borderActive('─'.repeat(innerWidth))}${ansi.borderActive('╯')}`,
  ];

  const out = [...baseLines];
  const topRow = Math.max(1, Math.floor((out.length - modalLines.length) / 2));
  const leftPad = Math.max(1, Math.floor((paneWidth - boxWidth) / 2));

  for (let i = 0; i < modalLines.length && topRow + i < out.length - 1; i += 1) {
    const padL = ' '.repeat(leftPad);
    const padR = ' '.repeat(Math.max(0, paneWidth - leftPad - boxWidth));
    out[topRow + i] = `${padL}${modalLines[i]}${padR}`;
  }

  return {
    lines: out,
    cursorVisible: cursorRelRow !== undefined,
    ...(cursorRelRow !== undefined && cursorRelCol !== undefined
      ? {
          cursorRow: topRow + 1 + cursorRelRow + 1, // 1-based row (+1 for modal top border)
          cursorCol: paneLeftCol + leftPad + 1 + cursorRelCol + 1, // 1-based col (+1 for left border)
        }
      : {}),
  };
}

/**
 * Pure deterministic full-screen TUI frame renderer:
 * - Left pane (optional, tmux-style): persisted JSONL sessions with active & focus indicators
 * - Right pane (Claude Code-inspired):
 *   1. Compact 3-line header with mascot, model/auth/MCP/skills, shortened `~/...` cwd
 *   2. Scrollable chat viewport (user messages, thinking/reasoning, tools, assistant replies)
 *   3. Contextual floating drawer above input (Tool approval OR `/` slash command palette)
 *   4. Pinned bottom input box (`❯ ...`) + status bar
 */
export function renderFrame(state: TuiState, cols: number, rows: number): RenderedFrame {
  const safeCols = Math.max(40, cols);
  const safeRows = Math.max(12, rows);

  const showSidebar = state.sidebarOpen && safeCols >= 74;
  const leftWidth = showSidebar ? Math.min(30, Math.max(22, Math.floor(safeCols * 0.24))) : 0;
  const rightWidth = showSidebar ? safeCols - leftWidth - 1 : safeCols;

  // 1. Header (4 rows: 3 content rows + hairline divider)
  const activeSession = state.sessions.find((s) => s.id === state.activeSessionId);
  const sessionLabel = activeSession?.title?.trim() || state.activeSessionId;
  const metaRightWidth = Math.max(12, rightWidth - 10);

  const headerLine1 = `${ansi.coral(ARI_MASCOT[0] as string)} ${ansi.bright('Ari')} ${ansi.muted(`v${state.version}`)}  ${ansi.subtle('·')}  ${ansi.fg(truncateWidth(sessionLabel, Math.max(8, metaRightWidth - 18)))}`;
  const modelDisplay = state.modelLabel
    ? `${ansi.fg(state.modelLabel)}${state.authSource ? ansi.muted(` · ${state.authSource}`) : ''}`
    : ansi.amber('No model configured (/login)');
  const metaParts = `${modelDisplay} ${ansi.subtle('·')} ${ansi.muted(`MCP ${state.mcpServerCount}/${state.mcpToolCount}`)} ${ansi.subtle('·')} ${ansi.muted(`Skills ${state.skills.length}`)}`;
  const headerLine2 = `${ansi.coral(ARI_MASCOT[1] as string)} ${truncateWidth(metaParts, metaRightWidth)}`;
  const headerLine3 = `${ansi.coral(ARI_MASCOT[2] as string)} ${ansi.muted(truncateWidth(shortenHome(state.cwd), metaRightWidth))}`;
  const headerDivider = ansi.border('─'.repeat(rightWidth));
  const headerLines = [
    fitWidth(headerLine1, rightWidth),
    fitWidth(headerLine2, rightWidth),
    fitWidth(headerLine3, rightWidth),
    headerDivider,
  ];

  // 2. Bottom Pinned Stack: Status Bar (1 row) + Input Box (3..6 rows)
  const spinner = SPINNER_FRAMES[state.spinnerFrame % SPINNER_FRAMES.length] as string;
  const ctxMeter = renderContextMeter(state.contextUsage, rightWidth >= 88 ? 8 : 5);
  const modeBase = state.busy
    ? ` ${ansi.coral(spinner)} ${ansi.bright(state.statusMessage ?? 'working…')} ${ansi.subtle('· Esc stop')}`
    : state.autoApprove
      ? ` ${ansi.amber('▸▸ auto-approve')} ${ansi.subtle('(Shift+Tab)')}`
      : ` ${ansi.cyan('▸ ask mode')} ${ansi.subtle('(Shift+Tab)')}`;
  const modeLeft = `${modeBase} ${ansi.subtle('·')} ${ctxMeter}`;
  const modeRight = state.sidebarOpen
    ? `${ansi.subtle('Tab sessions · / cmd · ^B hide')} `
    : `${ansi.subtle('^B sessions · / cmd · ^N new')} `;
  const rightHintW = stringWidth(modeRight);
  const statusBarLine =
    rightWidth > stringWidth(modeLeft) + rightHintW + 2
      ? `${fitWidth(modeLeft, rightWidth - rightHintW)}${modeRight}`
      : fitWidth(modeLeft, rightWidth);

  const inputSection = renderInputSection(state, rightWidth);

  // 3. Contextual Drawer directly above Input (Approval OR Slash Palette)
  const slashMatches =
    !state.modal && !state.pendingApproval && state.focus === 'input'
      ? filterSlashCommands(state.input, state.skills)
      : [];
  let drawerLines: string[] = [];
  if (state.pendingApproval) {
    drawerLines = renderApprovalBar(state.pendingApproval, rightWidth);
  } else if (slashMatches.length > 0) {
    drawerLines = renderSlashPalette(slashMatches, state.slashIndex, rightWidth);
  }

  // Reserve space for header + drawer + input + status bar
  const minChatRows = 3;
  const maxDrawerRows = Math.max(
    0,
    safeRows - headerLines.length - inputSection.lines.length - 1 - minChatRows,
  );
  if (drawerLines.length > maxDrawerRows) {
    drawerLines = drawerLines.slice(0, maxDrawerRows);
  }
  const chatViewportRows = Math.max(
    1,
    safeRows - headerLines.length - drawerLines.length - inputSection.lines.length - 1,
  );

  // 4. Scrollable Chat Viewport (strictly ABOVE drawer & pinned input)
  const allChatLines = renderChatLines(state.items, rightWidth, state.spinnerFrame);
  const maxScrollOffset = Math.max(0, allChatLines.length - chatViewportRows);
  const clampedScroll = Math.max(0, Math.min(state.scrollOffset, maxScrollOffset));
  const endIdx = Math.max(0, allChatLines.length - clampedScroll);
  const startIdx = Math.max(0, endIdx - chatViewportRows);
  const visibleChat = allChatLines.slice(startIdx, endIdx).map((l) => fitWidth(l, rightWidth));

  while (visibleChat.length < chatViewportRows) {
    visibleChat.push(' '.repeat(rightWidth));
  }

  if (clampedScroll > 0 && visibleChat.length > 0) {
    const scrollTag = ansi.badgeBg(` ↑ scrolled +${clampedScroll} · End for bottom `);
    const tagW = stringWidth(scrollTag);
    if (rightWidth > tagW + 2) {
      visibleChat[visibleChat.length - 1] = `${' '.repeat(rightWidth - tagW - 1)}${scrollTag} `;
    }
  }

  // Assemble Right Pane (exact `safeRows` rows)
  let rightLines = [
    ...headerLines,
    ...visibleChat,
    ...drawerLines.map((l) => fitWidth(l, rightWidth)),
    ...inputSection.lines,
    statusBarLine,
  ].slice(0, safeRows);
  while (rightLines.length < safeRows) rightLines.push(' '.repeat(rightWidth));

  const paneLeftCol = showSidebar ? leftWidth + 1 : 0;
  const inputTopRowIndex = headerLines.length + visibleChat.length + drawerLines.length;

  let cursorRow = inputTopRowIndex + inputSection.cursorLineOffset + 1;
  let cursorCol = paneLeftCol + inputSection.cursorColOffset + 1;
  let cursorVisible = state.focus === 'input' && !state.pendingApproval && !state.modal;

  // Apply modal overlay on the right pane if active
  if (state.modal) {
    const overlaid = renderModalOverlay(state.modal, rightLines, rightWidth, paneLeftCol);
    rightLines = overlaid.lines;
    cursorVisible = overlaid.cursorVisible;
    if (overlaid.cursorRow !== undefined) cursorRow = overlaid.cursorRow;
    if (overlaid.cursorCol !== undefined) cursorCol = overlaid.cursorCol;
  }

  // Combine Left Sidebar + Tmux Divider + Right Pane
  let finalLines: string[];
  if (showSidebar) {
    const leftLines = renderSidebar(state, leftWidth, safeRows);
    const sepStyle = state.focus === 'sessions' ? ansi.borderActive : ansi.border;
    const rightRuleRows = new Set<number>([headerLines.length - 1, inputTopRowIndex, safeRows - 2]);
    const leftRuleRows = new Set<number>([1, safeRows - 2]);
    finalLines = [];
    for (let r = 0; r < safeRows; r += 1) {
      const hasL = leftRuleRows.has(r);
      const hasR = rightRuleRows.has(r);
      const glyph = hasL && hasR ? '┼' : hasL ? '┤' : hasR ? '├' : '│';
      finalLines.push(
        `${leftLines[r] ?? ' '.repeat(leftWidth)}${sepStyle(glyph)}${rightLines[r] ?? ''}${RESET}`,
      );
    }
  } else {
    finalLines = rightLines.map((l) => `${l}${RESET}`);
  }

  return {
    lines: finalLines,
    cursorRow: Math.max(1, Math.min(safeRows, cursorRow)),
    cursorCol: Math.max(1, Math.min(safeCols, cursorCol)),
    cursorVisible,
    maxScrollOffset,
    slashMatches,
  };
}
