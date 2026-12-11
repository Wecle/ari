import type { FileDiffDetails } from '@wecle/ari-tools-local';
import {
  ansi,
  codePointWidth,
  fitWidth,
  sanitizeForDisplay,
  stringWidth,
  truncateWidth,
  wrapPlainText,
} from './width';

export function renderInlineMarkdown(line: string): string {
  // Light, ANSI-safe inline emphasis for `code` and **bold** spans without altering column width.
  return line
    .replace(/`([^`]+)`/g, (_m, code: string) => ansi.cyan(code))
    .replace(/\*\*([^*]+)\*\*/g, (_m, bold: string) => ansi.bright(bold));
}

/**
 * Wraps a single sanitized code line strictly by visual column width so CJK double-width
 * characters never overflow `maxWidth` (e.g. wrapping early when only 1 column remains).
 */
export function wrapCodeLine(line: string, maxWidth: number): string[] {
  const width = Math.max(1, maxWidth);
  const clean = sanitizeForDisplay(line).replace(/\n/g, ' ');
  if (clean.length === 0) return [''];

  const out: string[] = [];
  let cur = '';
  let curW = 0;

  for (const ch of clean) {
    const cp = ch.codePointAt(0) ?? 0;
    const cw = codePointWidth(cp);
    if (curW + cw > width && cur.length > 0) {
      out.push(cur);
      cur = ch;
      curW = cw;
    } else {
      cur += ch;
      curW += cw;
    }
  }
  out.push(cur);
  return out;
}

type MarkdownSegment =
  | { kind: 'prose'; lines: string[] }
  | { kind: 'code'; lang: string; lines: string[]; closed: boolean };

const OPEN_FENCE_RE = /^\s{0,3}```([^\s`]*)\s*$/;
const CLOSE_FENCE_RE = /^\s{0,3}```\s*$/;

function parseMarkdownSegments(text: string): MarkdownSegment[] {
  const rawLines = sanitizeForDisplay(text).split('\n');
  const segments: MarkdownSegment[] = [];
  let proseBuf: string[] = [];
  let inCode = false;
  let codeLang = '';
  let codeLines: string[] = [];

  const flushProse = () => {
    if (proseBuf.length > 0) {
      segments.push({ kind: 'prose', lines: proseBuf });
      proseBuf = [];
    }
  };

  for (const line of rawLines) {
    if (!inCode) {
      const open = OPEN_FENCE_RE.exec(line);
      if (open) {
        flushProse();
        inCode = true;
        codeLang = (open[1] ?? '').trim();
        codeLines = [];
        continue;
      }
      proseBuf.push(line);
    } else {
      if (CLOSE_FENCE_RE.test(line)) {
        segments.push({ kind: 'code', lang: codeLang, lines: codeLines, closed: true });
        inCode = false;
        codeLang = '';
        codeLines = [];
        continue;
      }
      codeLines.push(line);
    }
  }

  if (inCode) {
    segments.push({ kind: 'code', lang: codeLang, lines: codeLines, closed: false });
  } else {
    flushProse();
  }

  return segments;
}

/**
 * Renders assistant markdown text into chat lines prefixed with 4-space indentation,
 * framing fenced code blocks (` ```lang ... ``` `) with exact CJK-safe column alignment
 * while keeping inline markdown disabled inside code blocks.
 */
export function renderAssistantMarkdown(text: string, contentWidth: number): string[] {
  const safeWidth = Math.max(12, contentWidth);
  const segments = parseMarkdownSegments(text);
  const out: string[] = [];

  for (const seg of segments) {
    if (seg.kind === 'prose') {
      for (const wrapped of wrapPlainText(seg.lines.join('\n'), safeWidth)) {
        out.push(`    ${renderInlineMarkdown(wrapped)}`);
      }
      continue;
    }

    const boxWidth = safeWidth;
    const innerCodeWidth = Math.max(4, boxWidth - 4); // `│ ` + text + ` │`

    // Top border with optional language label
    if (seg.lang) {
      const label = ` ${truncateWidth(seg.lang, Math.max(2, boxWidth - 6))} `;
      const labelW = stringWidth(label);
      const rightDashes = Math.max(0, boxWidth - 3 - labelW);
      out.push(
        `    ${ansi.codeBorder('╭─')}${ansi.cyan(label)}${ansi.codeBorder(`${'─'.repeat(rightDashes)}╮`)}`,
      );
    } else {
      out.push(`    ${ansi.codeBorder(`╭${'─'.repeat(Math.max(0, boxWidth - 2))}╮`)}`);
    }

    const bodyLines = seg.lines.length > 0 ? seg.lines : [''];
    for (const rawLine of bodyLines) {
      for (const wrappedLine of wrapCodeLine(rawLine, innerCodeWidth)) {
        out.push(
          `    ${ansi.codeBorder('│')} ${fitWidth(ansi.codeText(wrappedLine), innerCodeWidth)} ${ansi.codeBorder('│')}`,
        );
      }
    }

    // Bottom border (shows subtle streaming ellipsis if fence is still unclosed)
    if (seg.closed || boxWidth < 6) {
      out.push(`    ${ansi.codeBorder(`╰${'─'.repeat(Math.max(0, boxWidth - 2))}╯`)}`);
    } else {
      out.push(`    ${ansi.codeBorder(`╰${'─'.repeat(boxWidth - 4)}…─╯`)}`);
    }
  }

  return out;
}

/**
 * Renders a bounded color-coded unified diff for either the inline Tool Approval drawer
 * or the chat transcript tool result preview. Every returned line fits within `maxWidth` columns.
 */
export function renderFileDiffLines(
  diff: FileDiffDetails,
  maxWidth: number,
  maxBodyLines: number,
): string[] {
  const safeWidth = Math.max(16, maxWidth);
  const out: string[] = [];
  const opLabel = diff.operation === 'create' ? ansi.green('new') : ansi.amber('edit');
  const stats = `${ansi.green(`+${diff.additions}`)} ${ansi.red(`-${diff.deletions}`)}`;
  const pathBudget = Math.max(8, safeWidth - stringWidth(stats) - 9);
  out.push(
    fitWidth(
      ` ${opLabel} ${ansi.bright(truncateWidth(sanitizeForDisplay(diff.path), pathBudget))} ${stats}`,
      safeWidth,
    ),
  );

  let emitted = 0;
  let hidden = diff.omittedLines ?? 0;

  for (const hunk of diff.hunks) {
    if (emitted < maxBodyLines) {
      out.push(fitWidth(` ${ansi.diffHunk(truncateWidth(hunk.header, safeWidth - 1))}`, safeWidth));
      emitted += 1;
    } else {
      hidden += hunk.lines.length;
      continue;
    }

    for (const line of hunk.lines) {
      if (emitted >= maxBodyLines) {
        hidden += 1;
        continue;
      }
      const lineNo = line.kind === 'del' ? line.oldLine : (line.newLine ?? line.oldLine);
      const gutter = lineNo !== undefined ? String(lineNo).padStart(4, ' ') : '    ';
      const prefix = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' ';
      const cleanText = sanitizeForDisplay(line.text).replace(/\n/g, ' ');
      const textBudget = Math.max(4, safeWidth - 8);
      const clipped = truncateWidth(cleanText, textBudget);
      const rendered =
        line.kind === 'add'
          ? ` ${ansi.subtle(gutter)} ${ansi.diffAdd(`${prefix} ${clipped}`)}`
          : line.kind === 'del'
            ? ` ${ansi.subtle(gutter)} ${ansi.diffDel(`${prefix} ${clipped}`)}`
            : ` ${ansi.subtle(gutter)} ${ansi.muted(`${prefix} ${clipped}`)}`;
      out.push(fitWidth(rendered, safeWidth));
      emitted += 1;
    }
  }

  if (hidden > 0) {
    out.push(fitWidth(` ${ansi.subtle(`… (+${hidden} more diff lines)`)}`, safeWidth));
  }

  return out;
}
