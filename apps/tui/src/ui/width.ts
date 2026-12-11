import { homedir } from 'node:os';

// Matches ANSI CSI and OSC escape sequences.
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI escape matching
const ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

export const RESET = '\x1b[0m';

/** Subtle dark-terminal ANSI palette inspired by Claude Code & tmux. */
export const ansi = {
  bold: (s: string) => `\x1b[1m${s}${RESET}`,
  dim: (s: string) => `\x1b[2m${s}${RESET}`,
  italic: (s: string) => `\x1b[3m${s}${RESET}`,
  muted: (s: string) => `\x1b[38;5;244m${s}${RESET}`,
  subtle: (s: string) => `\x1b[38;5;239m${s}${RESET}`,
  fg: (s: string) => `\x1b[38;5;252m${s}${RESET}`,
  bright: (s: string) => `\x1b[1;38;5;255m${s}${RESET}`,
  coral: (s: string) => `\x1b[38;5;209m${s}${RESET}`,
  accent: (s: string) => `\x1b[38;5;75m${s}${RESET}`,
  cyan: (s: string) => `\x1b[38;5;117m${s}${RESET}`,
  green: (s: string) => `\x1b[38;5;114m${s}${RESET}`,
  amber: (s: string) => `\x1b[38;5;221m${s}${RESET}`,
  red: (s: string) => `\x1b[38;5;203m${s}${RESET}`,
  purple: (s: string) => `\x1b[38;5;183m${s}${RESET}`,
  border: (s: string) => `\x1b[38;5;238m${s}${RESET}`,
  borderActive: (s: string) => `\x1b[38;5;75m${s}${RESET}`,
  selBg: (s: string) => `\x1b[48;5;236;38;5;255m${s}${RESET}`,
  selAccentBg: (s: string) => `\x1b[48;5;24;38;5;255m${s}${RESET}`,
  badgeBg: (s: string) => `\x1b[48;5;235;38;5;250m${s}${RESET}`,
  warnBg: (s: string) => `\x1b[48;5;58;38;5;229m${s}${RESET}`,
  diffAdd: (s: string) => `\x1b[38;5;114m${s}${RESET}`,
  diffDel: (s: string) => `\x1b[38;5;203m${s}${RESET}`,
  diffHunk: (s: string) => `\x1b[38;5;117m${s}${RESET}`,
  codeBorder: (s: string) => `\x1b[38;5;240m${s}${RESET}`,
  codeText: (s: string) => `\x1b[38;5;253m${s}${RESET}`,
};

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional stripping of C0/C1 control bytes
const CONTROL_CHARS_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/**
 * Sanitizes arbitrary text (from code blocks, diffs, or tool output) for terminal rendering:
 * normalizes CRLF, expands tabs to 2 spaces (preventing terminal tab-stop drift), and strips
 * control characters (preserving `\n`).
 */
export function sanitizeForDisplay(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/\t/g, '  ').replace(CONTROL_CHARS_RE, '');
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

function isCombiningCodePoint(cp: number): boolean {
  return (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    cp === 0x200d ||
    cp === 0x200b ||
    cp === 0x200c ||
    cp === 0xfeff
  );
}

function isFullwidthCodePoint(cp: number): boolean {
  if (cp < 0x1100) return false;
  return (
    cp <= 0x115f || // Hangul Jamo
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) || // CJK Radicals..Symbols
    (cp >= 0x3040 && cp <= 0x33ff) || // Hiragana, Katakana, Bopomofo, CJK Compat
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK Unified Ext A
    (cp >= 0x4e00 && cp <= 0xa4cf) || // CJK Unified Ideographs + Yi
    (cp >= 0xa960 && cp <= 0xa97f) || // Hangul Jamo Extended-A
    (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul Syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compat Ideographs
    (cp >= 0xfe10 && cp <= 0xfe19) || // Vertical Forms
    (cp >= 0xfe30 && cp <= 0xfe6f) || // CJK Compat Forms
    (cp >= 0xff00 && cp <= 0xff60) || // Fullwidth Forms
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) || // Emoji & Pictographs
    (cp >= 0x20000 && cp <= 0x3fffd) // CJK Ext B..G
  );
}

/** Terminal column width of a single Unicode code point (0, 1, or 2). */
export function codePointWidth(cp: number): number {
  if (cp === 0 || cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (isCombiningCodePoint(cp)) return 0;
  return isFullwidthCodePoint(cp) ? 2 : 1;
}

/** Visual terminal column width of a string (ignoring ANSI SGR sequences, CJK = 2 cols). */
export function stringWidth(text: string): number {
  const plain = stripAnsi(text);
  let width = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined) width += codePointWidth(cp);
  }
  return width;
}

/** Truncates a plain or ANSI-styled string to fit within `maxWidth` terminal columns. */
export function truncateWidth(text: string, maxWidth: number, ellipsis = '…'): string {
  if (maxWidth <= 0) return '';
  if (stringWidth(text) <= maxWidth) return text;
  const ellWidth = stringWidth(ellipsis);
  const target = Math.max(0, maxWidth - ellWidth);

  let out = '';
  let width = 0;
  let i = 0;
  let hadAnsi = false;

  while (i < text.length) {
    if (text[i] === '\x1b') {
      ANSI_RE.lastIndex = i;
      const match = ANSI_RE.exec(text);
      if (match && match.index === i) {
        out += match[0];
        i += match[0].length;
        hadAnsi = true;
        continue;
      }
    }
    const cp = text.codePointAt(i);
    if (cp === undefined) break;
    const ch = String.fromCodePoint(cp);
    const w = codePointWidth(cp);
    if (width + w > target) break;
    out += ch;
    width += w;
    i += ch.length;
  }

  return `${out}${hadAnsi ? RESET : ''}${maxWidth >= ellWidth ? ellipsis : ''}`;
}

/** Truncates if needed and pads with trailing spaces to exact `targetWidth` visual columns. */
export function fitWidth(text: string, targetWidth: number, ellipsis = '…'): string {
  if (targetWidth <= 0) return '';
  const fitted =
    stringWidth(text) > targetWidth ? truncateWidth(text, targetWidth, ellipsis) : text;
  const pad = Math.max(0, targetWidth - stringWidth(fitted));
  return `${fitted}${' '.repeat(pad)}`;
}

/**
 * Wraps plain text into lines whose visual column width never exceeds `maxWidth`.
 * Handles explicit newlines, CJK wide characters, and long unbroken tokens cleanly.
 */
export function wrapPlainText(text: string, maxWidth: number): string[] {
  const width = Math.max(1, maxWidth);
  const paragraphs = text.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];

  for (const para of paragraphs) {
    if (para.length === 0) {
      out.push('');
      continue;
    }
    let line = '';
    let lineW = 0;
    let lastSpaceIdx = -1;

    const chars = [...para];
    for (let i = 0; i < chars.length; i += 1) {
      const ch = chars[i] as string;
      const cp = ch.codePointAt(0) ?? 0;
      const cw = codePointWidth(cp);

      if (lineW + cw > width && line.length > 0) {
        if (lastSpaceIdx > 0 && ch !== ' ' && cw === 1) {
          const head = line.slice(0, lastSpaceIdx).trimEnd();
          const tail = line.slice(lastSpaceIdx + 1);
          out.push(head);
          line = tail + ch;
          lineW = stringWidth(line);
          lastSpaceIdx = line.lastIndexOf(' ');
          continue;
        }
        out.push(line);
        line = ch === ' ' ? '' : ch;
        lineW = ch === ' ' ? 0 : cw;
        lastSpaceIdx = -1;
        continue;
      }

      if (ch === ' ') lastSpaceIdx = line.length;
      line += ch;
      lineW += cw;
    }

    out.push(line);
  }

  return out;
}

/** Shortens a path under `$HOME` to `~/...` (e.g. `~/Desktop/Work/ari`). */
export function shortenHome(path: string): string {
  const home = homedir();
  if (path === home) return '~';
  if (path.startsWith(`${home}/`) || path.startsWith(`${home}\\`)) {
    return `~${path.slice(home.length)}`;
  }
  return path;
}

/** Formats an epoch millisecond timestamp into a compact relative label. */
export function formatRelativeTime(timestampMs: number, nowMs = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 45) return 'just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(timestampMs).toISOString().slice(0, 10);
}

/** Formats token counts compactly (e.g. `1240` -> `1.2k`, `128000` -> `128k`, `1048576` -> `1M`). */
export function formatTokens(count: number): string {
  if (count >= 1_000_000) {
    const m = count / 1_000_000;
    return Math.abs(m - Math.round(m)) < 0.06 ? `${Math.round(m)}M` : `${m.toFixed(1)}M`;
  }
  if (count >= 1000) {
    const k = count / 1000;
    return k >= 100 || Number.isInteger(k) ? `${Math.round(k)}k` : `${k.toFixed(1)}k`;
  }
  return String(count);
}
