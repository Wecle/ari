import { open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { resolveRealInsideWorkspace } from '@wecle/ari-tools-local';

export interface ActiveFileMention {
  /** Inclusive code-point index of `@` in `[...input]`. */
  startIndex: number;
  /** Exclusive code-point index at the cursor in `[...input]`. */
  endIndex: number;
  /** Query text after `@`. */
  query: string;
}

const MENTION_BOUNDARY_RE = /^[\s([{'"`：，、,;!?]$/;
const IGNORED_DIR_NAMES = new Set([
  '.git',
  'node_modules',
  '.next',
  '.turbo',
  'dist',
  'build',
  'coverage',
  '.cache',
  '.DS_Store',
]);

const MAX_INDEXED_FILES = 8_000;
const INDEX_CACHE_TTL_MS = 10_000;
const YIELD_EVERY_DIRS = 40;

const MAX_MENTIONED_FILES = 5;
const MAX_MENTIONED_FILE_BYTES = 32 * 1024;
const MAX_MENTIONED_TOTAL_CHARS = 96 * 1024;
const BINARY_PROBE_BYTES = 8 * 1024;

/**
 * Detects an active `@file` mention at the cursor in `input`.
 * Avoids false triggers on email addresses (`user@domain.com`) or leading `/slash` commands.
 */
export function detectActiveMention(input: string, cursor: number): ActiveFileMention | null {
  if (!input || cursor <= 0) return null;
  // Do not trigger while typing a slash command name with no space yet.
  if (input.startsWith('/') && !input.includes(' ') && !input.includes('\n')) return null;

  const chars = [...input];
  const clampedCursor = Math.max(0, Math.min(cursor, chars.length));
  let i = clampedCursor - 1;
  while (i >= 0) {
    const ch = chars[i] as string;
    if (ch === '@') {
      const prev = i > 0 ? (chars[i - 1] as string) : '';
      if (i === 0 || MENTION_BOUNDARY_RE.test(prev)) {
        const query = chars.slice(i + 1, clampedCursor).join('');
        if (query.includes('@') || /\s/.test(query)) return null;
        return { startIndex: i, endIndex: clampedCursor, query };
      }
      return null;
    }
    if (MENTION_BOUNDARY_RE.test(ch)) return null;
    i -= 1;
  }
  return null;
}

function scoreFileMatch(filePath: string, queryLower: string): number | null {
  if (!queryLower) return 100;
  const lower = filePath.toLowerCase();
  const slashIdx = lower.lastIndexOf('/');
  const baseName = slashIdx >= 0 ? lower.slice(slashIdx + 1) : lower;

  if (baseName === queryLower) return 1000;
  if (baseName.startsWith(queryLower)) return 850 - (baseName.length - queryLower.length);
  if (lower.startsWith(queryLower)) return 760 - (lower.length - queryLower.length) * 0.5;
  const baseSub = baseName.indexOf(queryLower);
  if (baseSub >= 0) return 680 - baseSub * 4 - baseName.length * 0.2;
  const pathSub = lower.indexOf(queryLower);
  if (pathSub >= 0) return 560 - pathSub * 2 - lower.length * 0.2;

  // Subsequence fuzzy match (prefers consecutive characters & separator boundaries)
  let qi = 0;
  let score = 300;
  let prevMatch = -2;
  for (let i = 0; i < lower.length && qi < queryLower.length; i += 1) {
    if (lower[i] === queryLower[qi]) {
      if (i === prevMatch + 1) score += 16;
      if (i === 0 || lower[i - 1] === '/' || lower[i - 1] === '-' || lower[i - 1] === '_') {
        score += 12;
      }
      prevMatch = i;
      qi += 1;
    }
  }
  if (qi < queryLower.length) return null;
  return score - lower.length * 0.3;
}

/** Synchronously fuzzy-filters and ranks indexed workspace files for the `@` picker drawer. */
export function filterWorkspaceFiles(files: readonly string[], query: string, limit = 8): string[] {
  const q = query.trim().toLowerCase();
  if (!q) return files.slice(0, limit);

  const scored: { path: string; score: number }[] = [];
  for (const file of files) {
    const score = scoreFileMatch(file, q);
    if (score !== null) scored.push({ path: file, score });
  }
  scored.sort(
    (a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path),
  );
  return scored.slice(0, limit).map((s) => s.path);
}

interface SimpleIgnoreRule {
  dirOnly: boolean;
  anchored: boolean;
  regex: RegExp;
}

function compileGitignoreLine(rawLine: string): SimpleIgnoreRule | null {
  const trimmed = rawLine.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) return null;
  const dirOnly = trimmed.endsWith('/');
  let pattern = dirOnly ? trimmed.slice(0, -1) : trimmed;
  const anchored = pattern.startsWith('/');
  if (anchored) pattern = pattern.slice(1);
  if (!pattern) return null;

  let re = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i] as string;
    if (ch === '*' && pattern[i + 1] === '*') {
      re += '.*';
      i += 1;
    } else if (ch === '*') {
      re += '[^/]*';
    } else if (ch === '?') {
      re += '[^/]';
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  const hasSlash = pattern.includes('/');
  const source = anchored || hasSlash ? `^${re}(?:/|$)` : `(?:^|/)${re}(?:/|$)`;
  try {
    return { dirOnly, anchored: anchored || hasSlash, regex: new RegExp(source) };
  } catch {
    return null;
  }
}

async function loadGitignoreRules(rootDir: string): Promise<SimpleIgnoreRule[]> {
  const content = await readFile(join(rootDir, '.gitignore'), 'utf8').catch(() => '');
  if (!content) return [];
  const rules: SimpleIgnoreRule[] = [];
  for (const line of content.split(/\r?\n/)) {
    const rule = compileGitignoreLine(line);
    if (rule) rules.push(rule);
  }
  return rules;
}

function isIgnoredByRules(
  relPosix: string,
  isDir: boolean,
  rules: readonly SimpleIgnoreRule[],
): boolean {
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    if (rule.regex.test(relPosix)) return true;
  }
  return false;
}

function isPathInside(rootDir: string, candidate: string): boolean {
  const rel = relative(rootDir, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function toPosix(p: string): string {
  return sep === '/' ? p : p.split(sep).join('/');
}

/**
 * Non-blocking cached workspace file indexer for `@` mention autocomplete.
 * Yields to the event loop during traversal and enforces symlink containment & ignore lists.
 */
export class WorkspaceFileIndex {
  private files: string[] = [];
  private lastUpdatedAt = 0;
  private inflight: Promise<string[]> | null = null;

  constructor(private readonly cwd: string) {}

  getSnapshot(): readonly string[] {
    return this.files;
  }

  refreshIfStale(onUpdated?: (files: readonly string[]) => void): void {
    const fresh = this.lastUpdatedAt > 0 && Date.now() - this.lastUpdatedAt < INDEX_CACHE_TTL_MS;
    if (fresh) return;
    if (!this.inflight) {
      this.inflight = this.scan()
        .then((next) => {
          this.files = next;
          this.lastUpdatedAt = Date.now();
          onUpdated?.(next);
          return next;
        })
        .catch(() => this.files)
        .finally(() => {
          this.inflight = null;
        });
    } else if (onUpdated) {
      void this.inflight.then((next) => onUpdated(next));
    }
  }

  async ensureLoaded(): Promise<readonly string[]> {
    const fresh = this.lastUpdatedAt > 0 && Date.now() - this.lastUpdatedAt < INDEX_CACHE_TTL_MS;
    if (fresh) return this.files;
    if (!this.inflight) {
      this.inflight = this.scan()
        .then((next) => {
          this.files = next;
          this.lastUpdatedAt = Date.now();
          return next;
        })
        .catch(() => this.files)
        .finally(() => {
          this.inflight = null;
        });
    }
    return this.inflight;
  }

  private async scan(): Promise<string[]> {
    const realRoot = await realpath(resolve(this.cwd)).catch(() => resolve(this.cwd));
    const ignoreRules = await loadGitignoreRules(realRoot);
    const results: string[] = [];
    const visitedDirs = new Set<string>([realRoot]);
    const queue: string[] = [realRoot];
    let scannedDirs = 0;

    while (queue.length > 0 && results.length < MAX_INDEXED_FILES) {
      const dir = queue.shift() as string;
      scannedDirs += 1;
      if (scannedDirs % YIELD_EVERY_DIRS === 0) {
        await new Promise<void>((r) => setImmediate(r));
      }

      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      entries.sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of entries) {
        if (results.length >= MAX_INDEXED_FILES) break;
        if (IGNORED_DIR_NAMES.has(entry.name)) continue;

        const fullPath = join(dir, entry.name);
        const relPosix = toPosix(relative(realRoot, fullPath));

        let isDir = entry.isDirectory();
        let isFile = entry.isFile();
        if (entry.isSymbolicLink()) {
          const targetReal = await realpath(fullPath).catch(() => null);
          if (!targetReal || !isPathInside(realRoot, targetReal)) continue;
          const targetStat = await stat(targetReal).catch(() => null);
          if (!targetStat) continue;
          isDir = targetStat.isDirectory();
          isFile = targetStat.isFile();
          if (isDir) {
            if (visitedDirs.has(targetReal)) continue;
            visitedDirs.add(targetReal);
          }
        }

        if (isIgnoredByRules(relPosix, isDir, ignoreRules)) continue;

        if (isDir) {
          const dirKey = await realpath(fullPath).catch(() => fullPath);
          if (!visitedDirs.has(dirKey)) {
            visitedDirs.add(dirKey);
            queue.push(fullPath);
          }
        } else if (isFile) {
          results.push(relPosix);
        }
      }
    }

    return results;
  }
}

/** Extracts candidate `@path` references from user prompt text (ignoring emails like `a@b.com`). */
export function extractMentionedPaths(promptText: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const re = /(?:^|[\s([{'"`：，、,;])@([^\s@"'`<>|]+)/g;
  for (const match of promptText.matchAll(re)) {
    const raw = match[1]?.replace(/[.,:;!?)\]}>。，；！？]+$/, '');
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
  }
  return out;
}

function escapeXmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/**
 * Resolves valid in-workspace `@relative/path` file references from a prompt into a bounded
 * `<referenced_files>` XML block suitable for a `data-context` part.
 * Silently ignores missing files, binary files, and paths escaping the workspace.
 */
export async function resolveMentionedFilesContext(
  cwd: string,
  promptText: string,
): Promise<{ contextText: string; loadedPaths: string[] } | null> {
  const candidates = extractMentionedPaths(promptText);
  if (candidates.length === 0) return null;

  const sections: string[] = [];
  const loadedPaths: string[] = [];
  let totalChars = 0;

  for (const relPath of candidates) {
    if (loadedPaths.length >= MAX_MENTIONED_FILES) break;
    if (totalChars >= MAX_MENTIONED_TOTAL_CHARS) break;

    let resolvedPath: string;
    try {
      resolvedPath = await resolveRealInsideWorkspace(cwd, relPath);
    } catch {
      continue;
    }

    const fileStat = await stat(resolvedPath).catch(() => null);
    if (!fileStat?.isFile()) continue;

    let content: string | null = null;
    let truncated = false;
    try {
      const handle = await open(resolvedPath, 'r');
      try {
        const buf = Buffer.allocUnsafe(MAX_MENTIONED_FILE_BYTES + 1);
        let bytesRead = 0;
        while (bytesRead < buf.length) {
          const r = await handle.read(buf, bytesRead, buf.length - bytesRead, bytesRead);
          if (r.bytesRead === 0) break;
          bytesRead += r.bytesRead;
        }
        const probeLen = Math.min(bytesRead, BINARY_PROBE_BYTES);
        let isBinary = false;
        for (let i = 0; i < probeLen; i += 1) {
          if (buf[i] === 0) {
            isBinary = true;
            break;
          }
        }
        if (!isBinary) {
          truncated = bytesRead > MAX_MENTIONED_FILE_BYTES;
          let used = truncated ? MAX_MENTIONED_FILE_BYTES : bytesRead;
          if (truncated && used > 0) {
            let back = 0;
            while (
              back < 3 &&
              used - 1 - back >= 0 &&
              ((buf[used - 1 - back] ?? 0) & 0xc0) === 0x80
            ) {
              back += 1;
            }
            const leadIdx = used - 1 - back;
            if (leadIdx >= 0) {
              const lead = buf[leadIdx] ?? 0;
              let expected = 1;
              if ((lead & 0xe0) === 0xc0) expected = 2;
              else if ((lead & 0xf0) === 0xe0) expected = 3;
              else if ((lead & 0xf8) === 0xf0) expected = 4;
              if (back + 1 < expected) used = leadIdx;
            }
          }
          content = buf.subarray(0, used).toString('utf8');
        }
      } finally {
        await handle.close();
      }
    } catch {
      continue;
    }

    if (content === null) continue;
    const remaining = MAX_MENTIONED_TOTAL_CHARS - totalChars;
    if (content.length > remaining) {
      content = content.slice(0, Math.max(0, remaining));
      truncated = true;
    }
    const body = truncated ? `${content}\n[... truncated ...]` : content;
    totalChars += body.length;
    loadedPaths.push(relPath);
    sections.push(`<file path="${escapeXmlAttr(relPath)}">\n${body}\n</file>`);
  }

  if (sections.length === 0) return null;
  return {
    contextText: `<referenced_files>\n${sections.join('\n\n')}\n</referenced_files>`,
    loadedPaths,
  };
}
