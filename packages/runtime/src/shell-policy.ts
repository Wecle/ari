/**
 * Asymmetric POSIX shell command analyzer for fine-grained permission rules:
 * - Scoped `allow` rules (`bash(git diff *)`) require a strictly literal single command with zero
 *   shell metacharacters, substitutions, redirections, newlines, leading env assignments, or
 *   path-qualified binaries (eliminating parser differentials).
 * - `deny` and `ask` rules scan ALL extracted top-level & subshell segments (including de-quoted
 *   and basename-normalized candidates) so obfuscation or command chaining never slips past.
 */

export interface ShellAnalysis {
  /** True only when the command is a single literal argv with zero metacharacters/substitutions. */
  safeForScopedAllow: boolean;
  /** Normalized literal argv when `safeForScopedAllow` is true. */
  simpleArgv?: string[];
  /**
   * Conservative list of normalized command strings extracted across compound operators,
   * pipes, newlines, subshells (`$(...)`, `` `...` ``, `(...)`), env prefixes, and path prefixes.
   */
  extractedSegments: string[];
  unsafeReason?: string;
}

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional detection of control chars
const CONTROL_OR_NEWLINE_RE = /[\x00-\x08\x0a-\x1f\x7f]/;

/**
 * Splits a shell string into top-level command segments separated by `;`, `&&`, `||`, `|`, `|&`,
 * `&`, `\n`, `\r`, while also recursively collecting subshell interiors (`$(...)`, `` `...` ``, `(...)`).
 */
function collectRawSegments(input: string, out: string[], depth = 0): void {
  if (depth > 8) return;
  let cur = '';
  let quote: "'" | '"' | null = null;

  const pushCur = () => {
    const trimmed = cur.trim();
    if (trimmed) out.push(trimmed);
    cur = '';
  };

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i] as string;

    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }

    if (ch === '\\' && i + 1 < input.length) {
      cur += ch + (input[i + 1] as string);
      i += 1;
      continue;
    }

    // Command substitution `$(...)` is evaluated both unquoted and inside double quotes
    if (ch === '$' && input[i + 1] === '(') {
      let nested = 1;
      let j = i + 2;
      let innerQuote: "'" | '"' | null = null;
      while (j < input.length && nested > 0) {
        const c = input[j] as string;
        if (innerQuote === "'") {
          if (c === "'") innerQuote = null;
        } else if (c === '\\' && j + 1 < input.length) {
          j += 1;
        } else if (innerQuote === '"') {
          if (c === '"') innerQuote = null;
        } else if (c === "'" || c === '"') {
          innerQuote = c;
        } else if (c === '(') {
          nested += 1;
        } else if (c === ')') {
          nested -= 1;
        }
        j += 1;
      }
      const inner = input.slice(i + 2, nested === 0 ? j - 1 : j);
      if (inner.trim()) collectRawSegments(inner, out, depth + 1);
      cur += input.slice(i, j);
      i = j - 1;
      continue;
    }

    // Backtick substitution `` `...` `` is evaluated both unquoted and inside double quotes
    if (ch === '`') {
      let j = i + 1;
      while (j < input.length) {
        const c = input[j] as string;
        if (c === '\\' && j + 1 < input.length) {
          j += 2;
          continue;
        }
        if (c === '`') break;
        j += 1;
      }
      const inner = input.slice(i + 1, j);
      if (inner.trim()) collectRawSegments(inner, out, depth + 1);
      cur += input.slice(i, Math.min(input.length, j + 1));
      i = j;
      continue;
    }

    if (quote === '"') {
      cur += ch;
      if (ch === '"') quote = null;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }

    // Top-level subshell `( ... )`
    if (ch === '(') {
      let nested = 1;
      let j = i + 1;
      let innerQuote: "'" | '"' | null = null;
      while (j < input.length && nested > 0) {
        const c = input[j] as string;
        if (innerQuote === "'") {
          if (c === "'") innerQuote = null;
        } else if (c === '\\' && j + 1 < input.length) {
          j += 1;
        } else if (innerQuote === '"') {
          if (c === '"') innerQuote = null;
        } else if (c === "'" || c === '"') {
          innerQuote = c;
        } else if (c === '(') {
          nested += 1;
        } else if (c === ')') {
          nested -= 1;
        }
        j += 1;
      }
      const inner = input.slice(i + 1, nested === 0 ? j - 1 : j);
      if (inner.trim()) collectRawSegments(inner, out, depth + 1);
      pushCur();
      i = j - 1;
      continue;
    }

    // Compound operators & newlines
    if (ch === ';' || ch === '\n' || ch === '\r') {
      pushCur();
      continue;
    }
    if (ch === '&') {
      pushCur();
      if (input[i + 1] === '&') i += 1;
      continue;
    }
    if (ch === '|') {
      pushCur();
      if (input[i + 1] === '|' || input[i + 1] === '&') i += 1;
      continue;
    }

    cur += ch;
  }

  pushCur();
}

/**
 * Best-effort POSIX word tokenizer for a single segment (de-quoting `'...'`, `"..."`, and `\x`).
 * Used to produce normalized candidates for `deny` / `ask` rules even when quotes or escapes obfuscate the binary.
 */
function tokenizeLooseWords(segment: string): string[] {
  const words: string[] = [];
  let cur = '';
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i] as string;

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        cur += ch;
      }
      inToken = true;
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\' && i + 1 < segment.length) {
        cur += segment[i + 1] as string;
        i += 1;
      } else {
        cur += ch;
      }
      inToken = true;
      continue;
    }

    if (ch === '\\' && i + 1 < segment.length) {
      cur += segment[i + 1] as string;
      inToken = true;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (inToken) {
        words.push(cur);
        cur = '';
        inToken = false;
      }
      continue;
    }
    // Strip redirection operators from word matching so `cmd > file` still yields `cmd`
    if (ch === '>' || ch === '<') {
      if (inToken) {
        words.push(cur);
        cur = '';
        inToken = false;
      }
      if (segment[i + 1] === '>' || segment[i + 1] === '&' || segment[i + 1] === '<') {
        i += 1;
      }
      continue;
    }
    cur += ch;
    inToken = true;
  }

  if (inToken) words.push(cur);
  return words;
}

function expandSegmentCandidates(rawSegment: string): string[] {
  const out = new Set<string>();
  const trimmed = rawSegment.trim();
  if (!trimmed) return [];
  out.add(trimmed);

  const words = tokenizeLooseWords(trimmed);
  if (words.length === 0) return [...out];
  out.add(words.join(' '));

  // Strip leading `VAR=val` assignments and `env` / `command` wrappers
  let idx = 0;
  while (idx < words.length) {
    const w = words[idx] as string;
    if (ENV_ASSIGNMENT_RE.test(w)) {
      idx += 1;
      continue;
    }
    if (w === 'env' || w === 'command') {
      idx += 1;
      // Skip flags like `env -i` or `command -p`
      while (idx < words.length && (words[idx] as string).startsWith('-')) {
        idx += 1;
      }
      continue;
    }
    break;
  }

  const coreWords = words.slice(idx);
  if (coreWords.length > 0) {
    out.add(coreWords.join(' '));
    const bin = coreWords[0] as string;
    const slash = bin.lastIndexOf('/');
    if (slash >= 0 && slash + 1 < bin.length) {
      const baseBin = bin.slice(slash + 1);
      out.add([baseBin, ...coreWords.slice(1)].join(' '));
    }
  }

  return [...out];
}

/**
 * Strictly parses a single literal command for scoped `allow` matching.
 * Any metacharacter, quote mismatch, substitution, redirection, env prefix, or `/` in argv[0]
 * causes rejection (`safeForScopedAllow: false`).
 */
function parseStrictSimpleArgv(command: string): { argv?: string[]; unsafeReason?: string } {
  const trimmed = command.trim();
  if (!trimmed) return { unsafeReason: 'empty command' };
  if (CONTROL_OR_NEWLINE_RE.test(command)) {
    return { unsafeReason: 'contains newline or control character' };
  }

  const argv: string[] = [];
  let cur = '';
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i] as string;

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        cur += ch;
      }
      inToken = true;
      continue;
    }

    if (quote === '"') {
      if (ch === '$' || ch === '`') {
        return { unsafeReason: `shell expansion (${ch}) inside double quotes` };
      }
      if (ch === '\\') {
        if (i + 1 >= trimmed.length) return { unsafeReason: 'dangling backslash escape' };
        cur += trimmed[i + 1] as string;
        i += 1;
        inToken = true;
        continue;
      }
      if (ch === '"') {
        quote = null;
      } else {
        cur += ch;
      }
      inToken = true;
      continue;
    }

    // Unquoted state
    if (ch === ' ' || ch === '\t') {
      if (inToken) {
        argv.push(cur);
        cur = '';
        inToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === '\\') {
      if (i + 1 >= trimmed.length) return { unsafeReason: 'dangling backslash escape' };
      cur += trimmed[i + 1] as string;
      inToken = true;
      i += 1;
      continue;
    }

    // Disallow ALL shell control/compound/redirection/expansion/comment/subshell operators
    if (
      ch === ';' ||
      ch === '&' ||
      ch === '|' ||
      ch === '<' ||
      ch === '>' ||
      ch === '(' ||
      ch === ')' ||
      ch === '`' ||
      ch === '$' ||
      ch === '#' ||
      ch === '{' ||
      ch === '}'
    ) {
      return { unsafeReason: `contains shell metacharacter "${ch}"` };
    }

    cur += ch;
    inToken = true;
  }

  if (quote !== null) return { unsafeReason: 'unclosed quote' };
  if (inToken) argv.push(cur);
  if (argv.length === 0) return { unsafeReason: 'empty argv' };

  const first = argv[0] as string;
  if (ENV_ASSIGNMENT_RE.test(first)) {
    return { unsafeReason: 'leading environment variable assignment' };
  }
  if (first.includes('/')) {
    return { unsafeReason: 'path-qualified executable disallowed in scoped allow' };
  }
  if (
    first === 'env' ||
    first === 'sh' ||
    first === 'bash' ||
    first === 'zsh' ||
    first === 'eval'
  ) {
    return { unsafeReason: `shell launcher "${first}" disallowed in scoped allow` };
  }

  return { argv };
}

export function analyzeShellCommand(command: string): ShellAnalysis {
  const rawSegments: string[] = [];
  collectRawSegments(command, rawSegments);
  const candidateSet = new Set<string>();
  for (const seg of rawSegments) {
    for (const cand of expandSegmentCandidates(seg)) {
      candidateSet.add(cand);
    }
  }

  const strict = parseStrictSimpleArgv(command);
  if (strict.argv) {
    return {
      safeForScopedAllow: true,
      simpleArgv: strict.argv,
      extractedSegments: [...candidateSet],
    };
  }
  return {
    safeForScopedAllow: false,
    extractedSegments: [...candidateSet],
    ...(strict.unsafeReason ? { unsafeReason: strict.unsafeReason } : {}),
  };
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

function compileCommandGlob(pattern: string): RegExp {
  // Trailing ` *` (space + star) enforces a word boundary:
  // `git diff *` matches `git diff` AND `git diff a.ts`, but NOT `git difftool`.
  if (pattern.endsWith(' *')) {
    const prefix = pattern.slice(0, -2);
    const prefixRe = prefix.split('*').map(escapeRegExp).join('.*');
    return new RegExp(`^${prefixRe}(?:\\s.*)?$`);
  }
  const body = pattern.split('*').map(escapeRegExp).join('.*');
  return new RegExp(`^${body}$`);
}

/**
 * Evaluates a `bash(<pattern>)` rule against a `ShellAnalysis`.
 * - In `'allow'` mode: scoped patterns (everything except bare `*`) require `safeForScopedAllow === true`.
 * - In `'deny_or_ask'` mode: matches if ANY extracted segment/subshell/normalized candidate hits.
 */
export function matchBashCommandPattern(
  rawPattern: string,
  analysis: ShellAnalysis,
  mode: 'allow' | 'deny_or_ask',
): boolean {
  const pattern = rawPattern.trim();
  if (!pattern) return false;
  if (pattern === '*') return true;

  const regex = compileCommandGlob(pattern);

  if (mode === 'allow') {
    if (!analysis.safeForScopedAllow || !analysis.simpleArgv) return false;
    return regex.test(analysis.simpleArgv.join(' '));
  }

  return analysis.extractedSegments.some((seg) => regex.test(seg));
}
