import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ToolDef } from '@wecle/ari-kernel';
import { z } from 'zod';
import {
  type CreateFileCheckpointStoreOptions,
  createFileCheckpointStore,
  type FileCheckpointStore,
  type FileSnapshotEntry,
  type RestoreCheckpointsResult,
  type TurnCheckpointManifest,
  type TurnCheckpointRecorder,
} from './checkpoints';
import {
  type ComputeUnifiedDiffOptions,
  computeUnifiedDiff,
  type FileDiffDetails,
  type FileDiffHunk,
  type FileDiffLine,
  isFileDiffDetails,
} from './diff';

export {
  type ComputeUnifiedDiffOptions,
  type CreateFileCheckpointStoreOptions,
  computeUnifiedDiff,
  createFileCheckpointStore,
  type FileCheckpointStore,
  type FileDiffDetails,
  type FileDiffHunk,
  type FileDiffLine,
  type FileSnapshotEntry,
  isFileDiffDetails,
  type RestoreCheckpointsResult,
  type TurnCheckpointManifest,
  type TurnCheckpointRecorder,
};

export interface LocalToolsContext {
  cwd: string;
  /** Strip common secret environment variables (`*_API_KEY`, `*_TOKEN`, `*_SECRET`) when running `bash`. Default `true`. */
  scrubEnv?: boolean;
  /** Optional per-turn checkpoint recorder invoked before `write_file` / `edit_file` mutate disk. */
  checkpoint?: TurnCheckpointRecorder;
}

/** Tools that mutate workspace files or execute shell commands (hosts typically require approval). */
export const MUTATING_LOCAL_TOOLS: ReadonlySet<string> = new Set([
  'write_file',
  'edit_file',
  'bash',
]);

export function isMutatingLocalTool(toolName: string): boolean {
  return MUTATING_LOCAL_TOOLS.has(toolName);
}

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  '.turbo',
  'dist',
  'coverage',
  '.cache',
]);

const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_GREP_FILE_BYTES = 512 * 1024;
const MAX_GREP_LINE_CHARS = 4_096;
const MAX_REGEX_QUERY_LEN = 500;
const MAX_BASH_OUTPUT_CHARS = 32_000;
const KILL_ESCALATION_MS = 1_500;

function isWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function resolveInsideWorkspace(cwd: string, target: string): string {
  const root = resolve(cwd);
  const resolved = isAbsolute(target) ? resolve(target) : resolve(root, target);
  if (!isWithinRoot(root, resolved)) {
    throw new Error(`Path "${target}" escapes workspace root "${root}".`);
  }
  return resolved;
}

/**
 * Resolves `target` strictly inside `cwd` after resolving symlinks on the root and deepest existing
 * ancestor (plus the target itself if present), blocking both `..` traversal and symlink escapes.
 */
export async function resolveRealInsideWorkspace(cwd: string, target: string): Promise<string> {
  const lexical = resolveInsideWorkspace(cwd, target);
  const realRoot = await realpath(resolve(cwd));

  // Walk up until an existing path is found, recording non-existent trailing segments.
  const pendingSegments: string[] = [];
  let cursor = lexical;
  for (;;) {
    const info = await lstat(cursor).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (info) {
      let realAncestor: string;
      try {
        realAncestor = await realpath(cursor);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && info.isSymbolicLink()) {
          throw new Error(`Path "${target}" points to a dangling symlink.`);
        }
        throw error;
      }
      if (!isWithinRoot(realRoot, realAncestor)) {
        throw new Error(`Path "${target}" escapes workspace root "${realRoot}" via symlink.`);
      }
      const candidate =
        pendingSegments.length > 0 ? join(realAncestor, ...pendingSegments) : realAncestor;
      if (!isWithinRoot(realRoot, candidate)) {
        throw new Error(`Path "${target}" escapes workspace root "${realRoot}".`);
      }
      return candidate;
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      throw new Error(`Path "${target}" escapes workspace root "${realRoot}".`);
    }
    pendingSegments.unshift(basename(cursor));
    cursor = parent;
  }
}

async function writeFileAtomic(file: string, content: string): Promise<void> {
  const dir = dirname(file);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.${basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await writeFile(tmp, content, 'utf8');
    await rename(tmp, file);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

function isBinaryBuffer(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  let out = '^';
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i] as string;
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += '$';
  return new RegExp(out);
}

async function walkFiles(
  realRoot: string,
  startRoot: string,
  dir: string,
  results: string[],
  limit: number,
  signal: AbortSignal,
  visitedDirs = new Set<string>(),
): Promise<void> {
  if (results.length >= limit || signal.aborted) return;
  const realDir = await realpath(dir).catch(() => null);
  if (!realDir || !isWithinRoot(realRoot, realDir) || visitedDirs.has(realDir)) return;
  visitedDirs.add(realDir);

  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (results.length >= limit || signal.aborted) return;
    const entryPath = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      const targetReal = await realpath(entryPath).catch(() => null);
      if (!targetReal || !isWithinRoot(realRoot, targetReal)) continue;
      const targetStat = await stat(targetReal).catch(() => null);
      if (!targetStat) continue;
      if (targetStat.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        await walkFiles(realRoot, startRoot, entryPath, results, limit, signal, visitedDirs);
      } else if (targetStat.isFile()) {
        results.push(relative(startRoot, entryPath).replace(/\\/g, '/'));
      }
      continue;
    }
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      await walkFiles(realRoot, startRoot, entryPath, results, limit, signal, visitedDirs);
    } else if (entry.isFile()) {
      results.push(relative(startRoot, entryPath).replace(/\\/g, '/'));
    }
  }
}

const SENSITIVE_ENV_KEY_RE =
  /(?:^|_)(?:API_?KEY|ACCESS_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_?KEY|CREDENTIALS?|PAT|COOKIE|AUTH|DSN|CONNECTION_STRING|DATABASE_URL|REDIS_URL|MONGODB_URI)$/i;

function buildChildEnv(scrub: boolean): NodeJS.ProcessEnv {
  if (!scrub) return { ...process.env };
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SENSITIVE_ENV_KEY_RE.test(k)) continue;
    clean[k] = v;
  }
  return clean;
}

/** Rejects clearly catastrophic nested-quantifier regex patterns that could cause ReDoS. */
function isUnsafeRegexPattern(query: string): boolean {
  if (query.length > MAX_REGEX_QUERY_LEN) return true;
  // Detect nested quantifiers like `(a+)+`, `(.*)*`, `([a-z]+){2,}`
  return /\([^)]*[+*][^)]*\)\s*(?:[+*]|\{\d+,)/.test(query);
}

export const listDirTool: ToolDef<LocalToolsContext> = {
  name: 'list_dir',
  description: 'List files and directories inside the workspace (ignores .git and node_modules).',
  inputSchema: z.object({
    path: z.string().default('.').describe('Relative directory path from workspace root.'),
    depth: z.number().int().min(1).max(3).default(1).describe('Traversal depth (1–3).'),
  }),
  exposure: 'always',
  concurrency: 'parallel',
  async execute(raw, { ctx, signal }) {
    const { path, depth } = raw as { path: string; depth: number };
    const realRoot = await realpath(resolve(ctx.cwd));
    const startDir = await resolveRealInsideWorkspace(ctx.cwd, path);
    const lines: string[] = [];
    const visited = new Set<string>();

    const visit = async (dir: string, currentDepth: number, indent: string) => {
      if (signal.aborted || lines.length >= 400) return;
      const realDir = await realpath(dir).catch(() => null);
      if (!realDir || !isWithinRoot(realRoot, realDir) || visited.has(realDir)) return;
      visited.add(realDir);
      const entries = await readdir(dir, { withFileTypes: true });
      entries.sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      for (const entry of entries) {
        if (lines.length >= 400) break;
        if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
        const entryPath = join(dir, entry.name);
        let isDir = entry.isDirectory();
        if (entry.isSymbolicLink()) {
          const targetReal = await realpath(entryPath).catch(() => null);
          if (!targetReal || !isWithinRoot(realRoot, targetReal)) continue;
          const targetStat = await stat(targetReal).catch(() => null);
          isDir = Boolean(targetStat?.isDirectory());
          if (isDir && IGNORED_DIRS.has(entry.name)) continue;
        }
        lines.push(`${indent}${isDir ? '[dir] ' : '      '}${entry.name}`);
        if (isDir && currentDepth < depth) {
          await visit(entryPath, currentDepth + 1, `${indent}  `);
        }
      }
    };

    await visit(startDir, 1, '');
    return { content: lines.join('\n') || '(empty directory)' };
  },
};

export const readFileTool: ToolDef<LocalToolsContext> = {
  name: 'read_file',
  description: 'Read a UTF-8 text file inside the workspace with 1-based line numbers.',
  inputSchema: z.object({
    path: z.string().min(1).describe('Relative path to the file.'),
    startLine: z.number().int().positive().optional().describe('1-based inclusive start line.'),
    endLine: z.number().int().positive().optional().describe('1-based inclusive end line.'),
  }),
  exposure: 'always',
  concurrency: 'parallel',
  truncationHint: 'Pass smaller startLine/endLine ranges to read specific sections.',
  async execute(raw, { ctx }) {
    const { path, startLine, endLine } = raw as {
      path: string;
      startLine?: number;
      endLine?: number;
    };
    const file = await resolveRealInsideWorkspace(ctx.cwd, path);
    const info = await stat(file);
    if (info.size > MAX_READ_BYTES) {
      return {
        content: `File "${path}" is ${info.size} bytes (exceeds ${MAX_READ_BYTES} byte read limit).`,
        isError: true,
      };
    }
    const buf = await readFile(file);
    if (isBinaryBuffer(buf)) {
      return {
        content: `File "${path}" appears to be binary (${buf.length} bytes).`,
        isError: true,
      };
    }
    const lines = buf.toString('utf8').split('\n');
    const from = Math.max(1, startLine ?? 1);
    const requestedEnd = endLine ?? lines.length;
    if (requestedEnd < from) {
      return {
        content: `Invalid line range for "${path}": endLine (${requestedEnd}) is less than startLine (${from}).`,
        isError: true,
      };
    }
    if (from > lines.length) {
      return {
        content: `File: ${path} has only ${lines.length} line(s) (requested startLine ${from}).`,
      };
    }
    const to = Math.min(lines.length, requestedEnd);
    const slice = lines.slice(from - 1, to).map((line, i) => `${from + i}: ${line}`);
    return {
      content: `File: ${path} (lines ${from}-${to} of ${lines.length})\n${slice.join('\n')}`,
    };
  },
};

export const writeFileTool: ToolDef<LocalToolsContext> = {
  name: 'write_file',
  description:
    'Create a new file or overwrite an existing UTF-8 file inside the workspace (creates parent directories automatically).',
  inputSchema: z.object({
    path: z.string().min(1).describe('Relative path to write.'),
    content: z.string().describe('Full UTF-8 text content to write.'),
  }),
  exposure: 'always',
  concurrency: 'exclusive',
  async execute(raw, { ctx }) {
    const { path, content } = raw as { path: string; content: string };
    const file = await resolveRealInsideWorkspace(ctx.cwd, path);
    let existed = false;
    let previousText = '';
    try {
      const prevStat = await stat(file);
      if (prevStat.isFile()) {
        existed = true;
        if (prevStat.size <= MAX_READ_BYTES) {
          const prevBuf = await readFile(file);
          if (!isBinaryBuffer(prevBuf)) {
            previousText = prevBuf.toString('utf8');
          }
        }
      }
    } catch {
      // New file
    }
    await ctx.checkpoint?.captureBeforeWrite(ctx.cwd, path);
    await writeFileAtomic(file, content);
    const lineCount = content === '' ? 0 : content.split('\n').length;
    const details = computeUnifiedDiff(previousText, content, {
      path,
      operation: existed ? 'update' : 'create',
    });
    return {
      content: `Wrote ${path} (${Buffer.byteLength(content, 'utf8')} bytes, ${lineCount} lines).`,
      details,
    };
  },
};

export const editFileTool: ToolDef<LocalToolsContext> = {
  name: 'edit_file',
  description:
    'Make a surgical exact-string replacement in an existing workspace file. Fails if oldText is not found or matches multiple times unless replaceAll is true.',
  inputSchema: z.object({
    path: z.string().min(1).describe('Relative path to the file.'),
    oldText: z.string().min(1).describe('Exact existing text to replace (including whitespace).'),
    newText: z.string().describe('Replacement text (empty string deletes oldText).'),
    replaceAll: z
      .boolean()
      .default(false)
      .describe('Replace every occurrence instead of requiring a unique match.'),
  }),
  exposure: 'always',
  concurrency: 'exclusive',
  async execute(raw, { ctx }) {
    const { path, oldText, newText, replaceAll } = raw as {
      path: string;
      oldText: string;
      newText: string;
      replaceAll: boolean;
    };
    const file = await resolveRealInsideWorkspace(ctx.cwd, path);
    const info = await stat(file);
    if (info.size > MAX_READ_BYTES) {
      return {
        content: `edit_file failed: "${path}" is ${info.size} bytes (exceeds ${MAX_READ_BYTES} byte limit).`,
        isError: true,
      };
    }
    const buf = await readFile(file);
    if (isBinaryBuffer(buf)) {
      return {
        content: `edit_file failed: "${path}" appears to be a binary file.`,
        isError: true,
      };
    }
    const original = buf.toString('utf8');
    const usesCrlf = original.includes('\r\n') && !oldText.includes('\r');
    const workingText = usesCrlf ? original.replace(/\r\n/g, '\n') : original;
    const normalizedOld = usesCrlf ? oldText.replace(/\r\n/g, '\n') : oldText;
    const normalizedNew = usesCrlf ? newText.replace(/\r\n/g, '\n') : newText;

    const occurrences = workingText.split(normalizedOld).length - 1;
    if (occurrences === 0) {
      return {
        content: `edit_file failed: oldText not found in "${path}". Read the file first and copy exact text.`,
        isError: true,
      };
    }
    if (occurrences > 1 && !replaceAll) {
      return {
        content: `edit_file failed: oldText matched ${occurrences} times in "${path}". Include more surrounding context or pass replaceAll: true.`,
        isError: true,
      };
    }
    const updatedWorking = replaceAll
      ? workingText.split(normalizedOld).join(normalizedNew)
      : workingText.replace(normalizedOld, () => normalizedNew);
    const updated = usesCrlf ? updatedWorking.replace(/\n/g, '\r\n') : updatedWorking;
    await ctx.checkpoint?.captureBeforeWrite(ctx.cwd, path);
    await writeFileAtomic(file, updated);
    const details = computeUnifiedDiff(workingText, updatedWorking, {
      path,
      operation: 'update',
    });
    return {
      content: `Edited ${path}: replaced ${replaceAll ? occurrences : 1} occurrence(s) (${workingText.split('\n').length} -> ${updatedWorking.split('\n').length} lines).`,
      details,
    };
  },
};

export const globFilesTool: ToolDef<LocalToolsContext> = {
  name: 'glob_files',
  description: 'Find workspace files matching a glob pattern (e.g. "src/**/*.ts", "*.json").',
  inputSchema: z.object({
    pattern: z.string().min(1).describe('Glob pattern relative to workspace root.'),
    dir: z.string().default('.').describe('Optional subdirectory to search within.'),
    limit: z.number().int().min(1).max(200).default(100),
  }),
  exposure: 'always',
  concurrency: 'parallel',
  async execute(raw, { ctx, signal }) {
    const { pattern, dir, limit } = raw as { pattern: string; dir: string; limit: number };
    const realRoot = await realpath(resolve(ctx.cwd));
    const startDir = await resolveRealInsideWorkspace(ctx.cwd, dir);
    const allFiles: string[] = [];
    await walkFiles(realRoot, startDir, startDir, allFiles, 10_000, signal);
    const matcher = globToRegExp(pattern);
    const matched = allFiles.filter((file) => matcher.test(file));
    const shown = matched.slice(0, limit);
    const suffix =
      matched.length > shown.length
        ? `\n… (${matched.length - shown.length} more matches omitted)`
        : '';
    return {
      content: shown.length > 0 ? `${shown.join('\n')}${suffix}` : '(no matching files)',
    };
  },
};

export const grepSearchTool: ToolDef<LocalToolsContext> = {
  name: 'grep_search',
  description: 'Search text or regex across workspace files, returning path:line:text matches.',
  inputSchema: z.object({
    query: z.string().min(1).describe('Search string or regular expression.'),
    regex: z.boolean().default(false).describe('Interpret query as a JavaScript RegExp.'),
    caseSensitive: z.boolean().default(false),
    dir: z.string().default('.').describe('Optional subdirectory to search.'),
    include: z.string().optional().describe('Optional file glob filter, e.g. "**/*.ts".'),
    maxMatches: z.number().int().min(1).max(200).default(60),
  }),
  exposure: 'always',
  concurrency: 'parallel',
  async execute(raw, { ctx, signal }) {
    const { query, regex, caseSensitive, dir, include, maxMatches } = raw as {
      query: string;
      regex: boolean;
      caseSensitive: boolean;
      dir: string;
      include?: string;
      maxMatches: number;
    };
    const realRoot = await realpath(resolve(ctx.cwd));
    const startDir = await resolveRealInsideWorkspace(ctx.cwd, dir);
    if (regex && isUnsafeRegexPattern(query)) {
      return {
        content: `Rejected unsafe or overly complex regex "${query.slice(0, 80)}". Simplify the pattern or set regex: false.`,
        isError: true,
      };
    }
    let pattern: RegExp;
    try {
      const escaped = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      pattern = new RegExp(escaped, caseSensitive ? '' : 'i');
    } catch (error) {
      return {
        content: `Invalid regex "${query}": ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
      };
    }

    const fileFilter = include ? globToRegExp(include) : null;
    const files: string[] = [];
    await walkFiles(realRoot, startDir, startDir, files, 5_000, signal);

    const matches: string[] = [];
    for (let idx = 0; idx < files.length; idx += 1) {
      const relPath = files[idx] as string;
      if (signal.aborted || matches.length >= maxMatches) break;
      if (idx > 0 && idx % 25 === 0) {
        await new Promise<void>((r) => setImmediate(r));
      }
      if (fileFilter && !fileFilter.test(relPath)) continue;
      const absPath = join(startDir, relPath);
      const info = await stat(absPath).catch(() => null);
      if (!info || info.size > MAX_GREP_FILE_BYTES) continue;
      const buf = await readFile(absPath).catch(() => null);
      if (!buf || isBinaryBuffer(buf)) continue;
      const lines = buf.toString('utf8').split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] as string;
        const testable =
          regex && line.length > MAX_GREP_LINE_CHARS ? line.slice(0, MAX_GREP_LINE_CHARS) : line;
        if (pattern.test(testable)) {
          const displayPath = relative(realRoot, absPath).replace(/\\/g, '/');
          matches.push(`${displayPath}:${i + 1}: ${line.slice(0, 240)}`);
          if (matches.length >= maxMatches) break;
        }
      }
    }

    if (matches.length === 0) return { content: '(no matches)' };
    const clipped = matches.length >= maxMatches ? `\n(capped at ${maxMatches} matches)` : '';
    return { content: `${matches.join('\n')}${clipped}` };
  },
};

export const bashTool: ToolDef<LocalToolsContext> = {
  name: 'bash',
  description:
    'Run a shell command via /bin/sh -c inside the workspace. Captures stdout, stderr, and exit code.',
  inputSchema: z.object({
    command: z.string().min(1).describe('Shell command to execute.'),
    cwd: z.string().default('.').describe('Optional working directory inside the workspace.'),
    timeoutMs: z.number().int().min(1000).max(120_000).default(30_000),
  }),
  exposure: 'deferred',
  concurrency: 'exclusive',
  timeoutMs: 125_000,
  searchHints: ['shell', 'bash', 'command', 'run_command', 'terminal', 'exec', '命令', '终端'],
  async execute(raw, { ctx, signal, report }) {
    const { command, cwd, timeoutMs } = raw as {
      command: string;
      cwd: string;
      timeoutMs: number;
    };
    if (signal.aborted) {
      return { content: 'Command aborted before start.', isError: true };
    }
    const workdir = await resolveRealInsideWorkspace(ctx.cwd, cwd);
    report(`$ ${command}`);

    const isWin = process.platform === 'win32';
    const shell = isWin ? process.env.ComSpec || 'cmd.exe' : '/bin/sh';
    const shellArgs = isWin ? ['/d', '/s', '/c', command] : ['-c', command];

    return new Promise((resolveResult) => {
      const child = spawn(shell, shellArgs, {
        cwd: workdir,
        env: buildChildEnv(ctx.scrubEnv !== false),
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: !isWin,
      });

      let output = '';
      let truncated = false;
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;

      const append = (chunk: Buffer, prefix = '') => {
        if (truncated) return;
        const text = chunk.toString('utf8');
        if (output.length + text.length > MAX_BASH_OUTPUT_CHARS) {
          output += `${prefix}${text.slice(0, MAX_BASH_OUTPUT_CHARS - output.length)}`;
          truncated = true;
        } else {
          output += `${prefix}${text}`;
        }
        const lastLine = text.trim().split('\n').at(-1);
        if (lastLine) report(lastLine.slice(0, 120));
      };

      child.stdout.on('data', (chunk: Buffer) => append(chunk));
      child.stderr.on('data', (chunk: Buffer) => append(chunk, ''));

      const finish = (code: number | null, err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        signal.removeEventListener('abort', onAbort);
        const body = output.trim();
        const note = truncated ? '\n[output truncated]' : '';
        if (err) {
          resolveResult({ content: `bash failed: ${err.message}`, isError: true });
          return;
        }
        if (timedOut) {
          resolveResult({
            content: `Command timed out after ${timeoutMs}ms.\n${body}${note}`.trim(),
            isError: true,
          });
          return;
        }
        if (aborted) {
          resolveResult({
            content: `Command aborted.\n${body}${note}`.trim(),
            isError: true,
          });
          return;
        }
        if (code !== 0) {
          resolveResult({
            content: `Exit code ${code ?? 'unknown'}\n${body}${note}`.trim(),
            isError: true,
          });
          return;
        }
        resolveResult({ content: `${body || '(exit 0, no output)'}${note}` });
      };

      const terminateProcessTree = () => {
        if (settled) return;
        const pid = child.pid;
        if (isWin && pid) {
          const killer = spawn('taskkill', ['/F', '/T', '/PID', String(pid)], {
            stdio: 'ignore',
          });
          killer.on('error', () => {});
        } else if (!isWin && pid) {
          try {
            process.kill(-pid, 'SIGTERM');
          } catch {
            child.kill('SIGTERM');
          }
        } else {
          child.kill('SIGTERM');
        }

        if (!killTimer) {
          killTimer = setTimeout(() => {
            if (!isWin && pid) {
              try {
                process.kill(-pid, 'SIGKILL');
              } catch {
                child.kill('SIGKILL');
              }
            } else {
              child.kill('SIGKILL');
            }
            // Destroy stdio handles so an orphaned grandchild cannot keep `close` pending forever.
            child.stdout.destroy();
            child.stderr.destroy();
            finish(null);
          }, KILL_ESCALATION_MS);
          killTimer.unref?.();
        }
      };

      const timer = setTimeout(() => {
        timedOut = true;
        terminateProcessTree();
      }, timeoutMs);
      timer.unref?.();

      const onAbort = () => {
        aborted = true;
        terminateProcessTree();
      };
      signal.addEventListener('abort', onAbort, { once: true });

      child.once('error', (err) => finish(null, err));
      child.once('close', (code) => finish(code));
    });
  },
};

export interface CreateLocalToolsOptions {
  /** Include mutating file tools (`write_file`, `edit_file`). Default `true`. */
  includeWrite?: boolean;
  /** Include shell `bash` tool. Default `true`. */
  includeBash?: boolean;
  /** Exposure mode for `bash` (`'always'` or `'deferred'`). Default `'always'` for coding agents. */
  bashExposure?: 'always' | 'deferred';
}

/** Creates the standard set of workspace-scoped local tools for TUI or local Web agents. */
export function createLocalTools(
  options: CreateLocalToolsOptions = {},
): ToolDef<LocalToolsContext>[] {
  const includeWrite = options.includeWrite ?? true;
  const includeBash = options.includeBash ?? true;
  const bashExposure = options.bashExposure ?? 'always';

  const tools: ToolDef<LocalToolsContext>[] = [
    listDirTool,
    readFileTool,
    globFilesTool,
    grepSearchTool,
  ];
  if (includeWrite) {
    tools.push(writeFileTool, editFileTool);
  }
  if (includeBash) {
    tools.push({ ...bashTool, exposure: bashExposure });
  }
  return tools;
}

/**
 * Pre-computes a bounded `FileDiffDetails` preview BEFORE `edit_file` or `write_file` executes
 * (used by interactive approval drawers so users inspect exact changes before approving).
 * Returns `null` on unsupported tools, invalid inputs, binary files, or workspace-escaping paths.
 */
export async function previewToolFileDiff(
  cwd: string,
  toolName: string,
  input: unknown,
): Promise<FileDiffDetails | null> {
  if (toolName !== 'edit_file' && toolName !== 'write_file') return null;
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  const rec = input as Record<string, unknown>;
  const relPath = typeof rec.path === 'string' ? rec.path : '';
  if (!relPath) return null;

  let file: string;
  try {
    file = await resolveRealInsideWorkspace(cwd, relPath);
  } catch {
    return null;
  }

  if (toolName === 'write_file') {
    const content = typeof rec.content === 'string' ? rec.content : null;
    if (content === null) return null;
    let existed = false;
    let previousText = '';
    try {
      const info = await stat(file);
      if (info.isFile()) {
        existed = true;
        if (info.size > MAX_READ_BYTES) return null;
        const buf = await readFile(file);
        if (isBinaryBuffer(buf)) return null;
        previousText = buf.toString('utf8');
      }
    } catch {
      // New file
    }
    return computeUnifiedDiff(previousText, content, {
      path: relPath,
      operation: existed ? 'update' : 'create',
    });
  }

  // edit_file
  const oldText = typeof rec.oldText === 'string' ? rec.oldText : '';
  const newText = typeof rec.newText === 'string' ? rec.newText : null;
  const replaceAll = rec.replaceAll === true;
  if (!oldText || newText === null) return null;

  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > MAX_READ_BYTES) return null;
    const buf = await readFile(file);
    if (isBinaryBuffer(buf)) return null;
    const original = buf.toString('utf8');
    const usesCrlf = original.includes('\r\n') && !oldText.includes('\r');
    const workingText = usesCrlf ? original.replace(/\r\n/g, '\n') : original;
    const normalizedOld = usesCrlf ? oldText.replace(/\r\n/g, '\n') : oldText;
    const normalizedNew = usesCrlf ? newText.replace(/\r\n/g, '\n') : newText;
    const occurrences = workingText.split(normalizedOld).length - 1;
    if (occurrences === 0 || (occurrences > 1 && !replaceAll)) return null;
    const updatedWorking = replaceAll
      ? workingText.split(normalizedOld).join(normalizedNew)
      : workingText.replace(normalizedOld, () => normalizedNew);
    return computeUnifiedDiff(workingText, updatedWorking, {
      path: relPath,
      operation: 'update',
    });
  } catch {
    return null;
  }
}
