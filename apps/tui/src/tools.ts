import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { ToolDef } from '@wecle/ari-kernel';
import { z } from 'zod';

const execFileAsync = promisify(execFile);

export interface TuiContext {
  cwd: string;
}

function insideWorkspace(cwd: string, target: string): string {
  const resolved = resolve(cwd, target);
  const rel = relative(cwd, resolved);
  if (rel.startsWith('..') || rel.includes('/../')) {
    throw new Error(`Path "${target}" escapes workspace root "${cwd}".`);
  }
  return resolved;
}

export const listDirTool: ToolDef<TuiContext> = {
  name: 'list_dir',
  description: 'List files and directories inside the current workspace.',
  inputSchema: z.object({
    path: z.string().default('.').describe('Relative directory path from workspace root.'),
  }),
  exposure: 'always',
  concurrency: 'parallel',
  async execute(raw, { ctx }) {
    const { path } = raw as { path: string };
    const dir = insideWorkspace(ctx.cwd, path);
    const entries = await readdir(dir, { withFileTypes: true });
    const lines = entries
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((entry) => `${entry.isDirectory() ? '[dir] ' : '      '}${entry.name}`);
    return { content: lines.join('\n') || '(empty directory)' };
  },
};

export const readFileTool: ToolDef<TuiContext> = {
  name: 'read_file',
  description: 'Read a UTF-8 text file inside the current workspace.',
  inputSchema: z.object({
    path: z.string().min(1).describe('Relative path to the file.'),
    startLine: z.number().int().positive().optional(),
    endLine: z.number().int().positive().optional(),
  }),
  exposure: 'always',
  concurrency: 'parallel',
  async execute(raw, { ctx }) {
    const { path, startLine, endLine } = raw as {
      path: string;
      startLine?: number;
      endLine?: number;
    };
    const file = insideWorkspace(ctx.cwd, path);
    const text = await readFile(file, 'utf8');
    const lines = text.split('\n');
    const from = Math.max(1, startLine ?? 1);
    const to = Math.min(lines.length, endLine ?? lines.length);
    const slice = lines.slice(from - 1, to).map((line, i) => `${from + i}: ${line}`);
    return { content: slice.join('\n') };
  },
};

export const runCommandTool: ToolDef<TuiContext> = {
  name: 'run_command',
  description: 'Run a shell command in the current workspace (requires user confirmation).',
  inputSchema: z.object({
    command: z.string().min(1).describe('Shell command passed to /bin/sh -c.'),
  }),
  exposure: 'deferred',
  concurrency: 'exclusive',
  timeoutMs: 30_000,
  searchHints: ['shell', 'bash', 'terminal', 'exec', '命令', '终端'],
  async execute(raw, { ctx, signal, report }) {
    const { command } = raw as { command: string };
    report(`Running: ${command}`);
    const { stdout, stderr } = await execFileAsync('/bin/sh', ['-c', command], {
      cwd: ctx.cwd,
      signal,
      maxBuffer: 1024 * 1024,
    });
    const combined = [stdout.trim(), stderr.trim() ? `[stderr]\n${stderr.trim()}` : '']
      .filter(Boolean)
      .join('\n');
    return { content: combined || '(exit 0, no output)' };
  },
};

export const builtinTuiTools: ToolDef<TuiContext>[] = [listDirTool, readFileTool, runCommandTool];
