import { lstat, open, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { PromptPipe } from '@wecle/ari-kernel';
import { resolveAriHome } from './auth/config-store';

export const DEFAULT_MAX_RULE_FILE_BYTES = 32 * 1024;
export const DEFAULT_MAX_TOTAL_RULES_CHARS = 64 * 1024;

const BINARY_PROBE_BYTES = 8 * 1024;
const TRUNCATION_NOTICE = '\n[... truncated at limit ...]';

const GLOBAL_RULE_FILES = ['AGENTS.md', 'ARI.md'] as const;
const PROJECT_RULE_REL_PATHS = [
  'AGENTS.md',
  'ARI.md',
  join('.ari', 'AGENTS.md'),
  join('.ari', 'ARI.md'),
] as const;

export interface LoadedRuleFile {
  scope: 'global' | 'project';
  /** Human-readable display path, e.g. `~/.ari/AGENTS.md` or `apps/tui/AGENTS.md`. */
  displayPath: string;
  absolutePath: string;
  content: string;
  chars: number;
  truncated: boolean;
}

export interface SkippedRuleFile {
  displayPath: string;
  reason: 'symlink_escape' | 'binary' | 'not_regular_file' | 'total_cap_exceeded' | 'read_error';
}

export interface ProjectRulesBundle {
  repoRoot: string | null;
  files: readonly LoadedRuleFile[];
  skipped: readonly SkippedRuleFile[];
  totalChars: number;
  truncated: boolean;
}

export interface LoadProjectRulesOptions {
  cwd: string;
  ariHome?: string;
  maxFileBytes?: number;
  maxTotalChars?: number;
}

function isErrno(error: unknown, codes: readonly string[]): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && codes.includes(code);
}

function isPathInside(rootDir: string, candidatePath: string): boolean {
  const rel = relative(rootDir, candidatePath);
  if (rel === '') return true;
  return !rel.startsWith('..') && !isAbsolute(rel);
}

function toPosixPath(p: string): string {
  return sep === '/' ? p : p.split(sep).join('/');
}

/**
 * Decodes a UTF-8 buffer slice without leaving a split multi-byte sequence at the end.
 */
function decodeUtf8Safe(buf: Uint8Array, wasTruncated: boolean): string {
  let end = buf.length;
  if (wasTruncated && end > 0) {
    // Walk back over any incomplete trailing UTF-8 sequence (max 3 bytes).
    let back = 0;
    while (back < 3 && end - 1 - back >= 0 && ((buf[end - 1 - back] ?? 0) & 0xc0) === 0x80) {
      back++;
    }
    const leadIndex = end - 1 - back;
    if (leadIndex >= 0) {
      const lead = buf[leadIndex] ?? 0;
      let expected = 1;
      if ((lead & 0xe0) === 0xc0) expected = 2;
      else if ((lead & 0xf0) === 0xe0) expected = 3;
      else if ((lead & 0xf8) === 0xf0) expected = 4;
      if (back + 1 < expected) {
        end = leadIndex;
      }
    }
  }
  return new TextDecoder('utf-8').decode(buf.subarray(0, end));
}

/**
 * Truncates a JS string to at most `maxChars` UTF-16 code units without splitting a surrogate pair.
 */
function sliceUnicodeSafe(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  let cut = maxChars;
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    cut -= 1;
  }
  return text.slice(0, cut);
}

async function safeRealpath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Finds the nearest ancestor directory containing `.git` (directory or file, supporting git worktrees
 * and submodules) using pure filesystem checks. Stops before scanning above `$HOME` or root.
 */
export async function findGitRoot(startDir: string): Promise<string | null> {
  const realStart = await safeRealpath(startDir);
  const realHome = await safeRealpath(homedir());
  let current = realStart;

  while (true) {
    // Do not treat `$HOME/.git` as a project repository when invoked from a subdirectory inside `$HOME`.
    if (current === realHome && realStart !== realHome) {
      return null;
    }

    const gitEntry = join(current, '.git');
    try {
      const info = await lstat(gitEntry);
      if (info.isDirectory() || info.isFile() || info.isSymbolicLink()) {
        return current;
      }
    } catch (error) {
      if (!isErrno(error, ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'])) {
        return null;
      }
    }

    const parent = dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

function collectAncestorChain(repoRoot: string, cwd: string): string[] {
  const dirs: string[] = [];
  let current = cwd;
  while (true) {
    dirs.push(current);
    if (current === repoRoot) break;
    const parent = dirname(current);
    if (parent === current || !isPathInside(repoRoot, parent)) break;
    current = parent;
  }
  return dirs.reverse();
}

function formatDisplayPath(
  scope: 'global' | 'project',
  candidatePath: string,
  ariHome: string,
  projectBase: string,
): string {
  if (scope === 'global') {
    const rel = toPosixPath(relative(ariHome, candidatePath));
    const homeAri = resolve(join(homedir(), '.ari'));
    if (resolve(ariHome) === homeAri) {
      return `~/.ari/${rel}`;
    }
    return toPosixPath(candidatePath);
  }
  const rel = toPosixPath(relative(projectBase, candidatePath));
  return rel || toPosixPath(candidatePath);
}

interface RuleCandidate {
  scope: 'global' | 'project';
  candidatePath: string;
  displayPath: string;
}

async function readBoundedTextFile(
  filePath: string,
  maxBytes: number,
): Promise<{ content: string; truncated: boolean } | { binary: true }> {
  const handle = await open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    let totalRead = 0;
    while (totalRead < buf.length) {
      const { bytesRead } = await handle.read(buf, totalRead, buf.length - totalRead, totalRead);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }
    const probeLen = Math.min(totalRead, BINARY_PROBE_BYTES);
    for (let i = 0; i < probeLen; i++) {
      if (buf[i] === 0) return { binary: true };
    }
    const wasTruncated = totalRead > maxBytes;
    const usedLen = wasTruncated ? maxBytes : totalRead;
    const content = decodeUtf8Safe(buf.subarray(0, usedLen), wasTruncated);
    return { content, truncated: wasTruncated };
  } finally {
    await handle.close();
  }
}

/**
 * Discovers and loads global (`~/.ari/AGENTS.md`, `~/.ari/ARI.md`) and project (`AGENTS.md`,
 * `ARI.md`, `.ari/AGENTS.md`, `.ari/ARI.md` from git root down to `cwd`) instruction files.
 *
 * Enforces symlink containment for project files, regular-file & binary checks, inode/path
 * deduplication (safe on case-insensitive filesystems), and bounded per-file / total size limits.
 */
export async function loadProjectRules(
  options: LoadProjectRulesOptions,
): Promise<ProjectRulesBundle> {
  const maxFileBytes = Math.max(256, options.maxFileBytes ?? DEFAULT_MAX_RULE_FILE_BYTES);
  const maxTotalChars = Math.max(256, options.maxTotalChars ?? DEFAULT_MAX_TOTAL_RULES_CHARS);

  const realCwd = await safeRealpath(options.cwd);
  const ariHome = resolve(options.ariHome ?? resolveAriHome());
  const repoRoot = await findGitRoot(realCwd);
  const projectBoundary = repoRoot ?? realCwd;

  const candidates: RuleCandidate[] = [];

  // 1. Global instruction files (most general, placed first in prompt)
  for (const name of GLOBAL_RULE_FILES) {
    const candidatePath = join(ariHome, name);
    candidates.push({
      scope: 'global',
      candidatePath,
      displayPath: formatDisplayPath('global', candidatePath, ariHome, projectBoundary),
    });
  }

  // 2. Project instruction files (from repoRoot down to cwd; more specific overrides earlier)
  const projectDirs = repoRoot ? collectAncestorChain(repoRoot, realCwd) : [realCwd];
  for (const dir of projectDirs) {
    for (const relPath of PROJECT_RULE_REL_PATHS) {
      const candidatePath = join(dir, relPath);
      candidates.push({
        scope: 'project',
        candidatePath,
        displayPath: formatDisplayPath('project', candidatePath, ariHome, projectBoundary),
      });
    }
  }

  const seen = new Set<string>();
  const files: LoadedRuleFile[] = [];
  const skipped: SkippedRuleFile[] = [];
  let totalChars = 0;
  let bundleTruncated = false;

  for (const candidate of candidates) {
    let linkStat: Awaited<ReturnType<typeof lstat>>;
    try {
      linkStat = await lstat(candidate.candidatePath);
    } catch (error) {
      if (isErrno(error, ['ENOENT', 'ENOTDIR'])) continue;
      skipped.push({ displayPath: candidate.displayPath, reason: 'read_error' });
      continue;
    }

    // Resolve realpath and verify containment BEFORE stat/open so symlinks cannot escape project boundary.
    let realFilePath: string;
    try {
      realFilePath = await realpath(candidate.candidatePath);
    } catch (error) {
      if (isErrno(error, ['ENOENT', 'ENOTDIR'])) continue;
      skipped.push({ displayPath: candidate.displayPath, reason: 'read_error' });
      continue;
    }

    if (candidate.scope === 'project' && !isPathInside(projectBoundary, realFilePath)) {
      skipped.push({ displayPath: candidate.displayPath, reason: 'symlink_escape' });
      continue;
    }

    let fileStat: Awaited<ReturnType<typeof stat>>;
    try {
      fileStat = linkStat.isSymbolicLink() ? await stat(realFilePath) : linkStat;
    } catch (error) {
      if (isErrno(error, ['ENOENT', 'ENOTDIR'])) continue;
      skipped.push({ displayPath: candidate.displayPath, reason: 'read_error' });
      continue;
    }

    if (!fileStat.isFile()) {
      skipped.push({ displayPath: candidate.displayPath, reason: 'not_regular_file' });
      continue;
    }

    const dedupKey = fileStat.ino !== 0 ? `${fileStat.dev}:${fileStat.ino}` : realFilePath;
    if (seen.has(dedupKey)) {
      continue;
    }
    seen.add(dedupKey);

    let readResult: Awaited<ReturnType<typeof readBoundedTextFile>>;
    try {
      readResult = await readBoundedTextFile(realFilePath, maxFileBytes);
    } catch {
      skipped.push({ displayPath: candidate.displayPath, reason: 'read_error' });
      continue;
    }

    if ('binary' in readResult) {
      skipped.push({ displayPath: candidate.displayPath, reason: 'binary' });
      continue;
    }

    let content = readResult.content.replace(/\r\n?/g, '\n').trim();
    if (!content) continue;

    let fileTruncated = readResult.truncated;
    const remaining = maxTotalChars - totalChars;
    if (remaining <= 0) {
      bundleTruncated = true;
      skipped.push({ displayPath: candidate.displayPath, reason: 'total_cap_exceeded' });
      continue;
    }

    if (content.length > remaining) {
      const bodyBudget = Math.max(0, remaining - TRUNCATION_NOTICE.length);
      content = sliceUnicodeSafe(content, bodyBudget).trimEnd();
      fileTruncated = true;
    }

    if (fileTruncated) {
      bundleTruncated = true;
      content = `${content}${TRUNCATION_NOTICE}`;
    }

    totalChars += content.length;
    files.push({
      scope: candidate.scope,
      displayPath: candidate.displayPath,
      absolutePath: realFilePath,
      content,
      chars: content.length,
      truncated: fileTruncated,
    });
  }

  return {
    repoRoot,
    files,
    skipped,
    totalChars,
    truncated: bundleTruncated,
  };
}

function escapeXmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/**
 * Deterministically renders loaded project instruction files as a prompt section.
 * Contains no timestamps or randomness so KV-cache prefixes remain byte-identical across turns.
 */
export function formatProjectRulesBlock(bundle: ProjectRulesBundle): string | null {
  if (bundle.files.length === 0) return null;
  const sections = bundle.files.map(
    (file) =>
      `<instruction_file scope="${file.scope}" path="${escapeXmlAttr(file.displayPath)}">\n${file.content}\n</instruction_file>`,
  );
  return `<project_instructions>\n${sections.join('\n\n')}\n</project_instructions>`;
}

/**
 * Pure deterministic PromptPipe for injecting loaded project rules into `prompt.system.session`.
 */
export function projectRulesPipe<TCtx = unknown>(bundle: ProjectRulesBundle): PromptPipe<TCtx> {
  return {
    id: 'project_rules',
    render: () => formatProjectRulesBlock(bundle),
  };
}
