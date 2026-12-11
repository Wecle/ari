import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolCallCtx } from '@wecle/ari-kernel';
import { afterEach, describe, expect, it } from 'vitest';
import {
  bashTool,
  createLocalTools,
  editFileTool,
  globFilesTool,
  grepSearchTool,
  isMutatingLocalTool,
  type LocalToolsContext,
  listDirTool,
  readFileTool,
  resolveInsideWorkspace,
  writeFileTool,
} from './index';

const dirs: string[] = [];
async function makeWorkspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ari-tools-local-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const toolCtx = (cwd: string, scrubEnv = true): ToolCallCtx<LocalToolsContext> => ({
  ctx: { cwd, scrubEnv },
  signal: new AbortController().signal,
  toolCallId: 'tc-1',
  report() {},
});

describe('@wecle/ari-tools-local', () => {
  it('writes, reads, edits, globs, and greps files strictly inside the workspace', async () => {
    const cwd = await makeWorkspace();
    const ctx = toolCtx(cwd);

    expect(() => resolveInsideWorkspace(cwd, '../outside.txt')).toThrow(/escapes workspace/);

    const w = await writeFileTool.execute?.(
      { path: 'src/app.ts', content: 'export const greeting = "hello";\nexport const n = 1;\n' },
      ctx,
    );
    expect(w?.isError).toBeFalsy();

    const r = await readFileTool.execute?.({ path: 'src/app.ts', startLine: 1, endLine: 2 }, ctx);
    expect(r?.content).toContain('1: export const greeting = "hello";');

    const e = await editFileTool.execute?.(
      { path: 'src/app.ts', oldText: '"hello"', newText: '"hi ari"', replaceAll: false },
      ctx,
    );
    expect(e?.isError).toBeFalsy();
    expect(await readFile(join(cwd, 'src/app.ts'), 'utf8')).toContain('"hi ari"');

    // Ambiguous edit fails cleanly
    await writeFileTool.execute?.({ path: 'dup.txt', content: 'foo\nfoo\n' }, ctx);
    const amb = await editFileTool.execute?.(
      { path: 'dup.txt', oldText: 'foo', newText: 'bar', replaceAll: false },
      ctx,
    );
    expect(amb?.isError).toBe(true);

    const all = await editFileTool.execute?.(
      { path: 'dup.txt', oldText: 'foo', newText: 'bar', replaceAll: true },
      ctx,
    );
    expect(all?.isError).toBeFalsy();
    expect(await readFile(join(cwd, 'dup.txt'), 'utf8')).toBe('bar\nbar\n');

    const listed = await listDirTool.execute?.({ path: '.', depth: 2 }, ctx);
    expect(listed?.content).toContain('app.ts');

    const globbed = await globFilesTool.execute?.({ pattern: '**/*.ts', dir: '.', limit: 50 }, ctx);
    expect(globbed?.content).toBe('src/app.ts');

    const grepped = await grepSearchTool.execute?.(
      { query: 'hi ari', regex: false, caseSensitive: false, dir: '.', maxMatches: 20 },
      ctx,
    );
    expect(grepped?.content).toContain('src/app.ts:1:');
  });

  it('executes bash commands inside workspace and scrubs secret env vars by default', async () => {
    const cwd = await makeWorkspace();
    const prev = process.env.TEST_DUMMY_API_KEY;
    process.env.TEST_DUMMY_API_KEY = 'super-secret-value';
    try {
      const ok = await bashTool.execute?.(
        { command: 'printf "ok:$TEST_DUMMY_API_KEY"', cwd: '.', timeoutMs: 5_000 },
        toolCtx(cwd, true),
      );
      expect(ok?.isError).toBeFalsy();
      expect(ok?.content).toBe('ok:');

      const fail = await bashTool.execute?.(
        { command: 'exit 7', cwd: '.', timeoutMs: 5_000 },
        toolCtx(cwd, true),
      );
      expect(fail?.isError).toBe(true);
      expect(fail?.content).toContain('Exit code 7');
    } finally {
      if (prev === undefined) delete process.env.TEST_DUMMY_API_KEY;
      else process.env.TEST_DUMMY_API_KEY = prev;
    }
  });

  it('classifies mutating tools and respects factory options', () => {
    expect(isMutatingLocalTool('bash')).toBe(true);
    expect(isMutatingLocalTool('edit_file')).toBe(true);
    expect(isMutatingLocalTool('write_file')).toBe(true);
    expect(isMutatingLocalTool('read_file')).toBe(false);

    const ro = createLocalTools({ includeWrite: false, includeBash: false });
    expect(ro.map((t) => t.name)).toEqual(['list_dir', 'read_file', 'glob_files', 'grep_search']);
  });

  it('blocks symlink escapes, scrubs extended secrets, rejects ReDoS, preserves CRLF, and kills timed-out process trees', async () => {
    const cwd = await makeWorkspace();
    const outsideDir = await makeWorkspace();
    const secretFile = join(outsideDir, 'secret.txt');
    await writeFile(secretFile, 'top-secret', 'utf8');
    await symlink(secretFile, join(cwd, 'escape.txt'));

    const ctx = toolCtx(cwd);
    await expect(readFileTool.execute?.({ path: 'escape.txt' }, ctx)).rejects.toThrow(
      /escapes workspace/i,
    );
    await expect(
      writeFileTool.execute?.({ path: 'escape.txt', content: 'pwned' }, ctx),
    ).rejects.toThrow(/escapes workspace/i);

    // CRLF preservation when model sends LF-only oldText
    await writeFile(join(cwd, 'win.txt'), 'line1\r\nline2\r\nline3\r\n', 'utf8');
    const crlfEdit = await editFileTool.execute?.(
      { path: 'win.txt', oldText: 'line1\nline2', newText: 'one\ntwo', replaceAll: false },
      ctx,
    );
    expect(crlfEdit?.isError).toBeFalsy();
    expect(await readFile(join(cwd, 'win.txt'), 'utf8')).toBe('one\r\ntwo\r\nline3\r\n');

    // ReDoS regex rejected cleanly
    const redos = await grepSearchTool.execute?.(
      { query: '(a+)+$', regex: true, caseSensitive: false, dir: '.', maxMatches: 10 },
      ctx,
    );
    expect(redos?.isError).toBe(true);

    // Extended secret env var scrubbed
    const prevAws = process.env.AWS_SECRET_ACCESS_KEY;
    process.env.AWS_SECRET_ACCESS_KEY = 'aws-secret-value';
    try {
      const out = await bashTool.execute?.(
        { command: 'printf "aws:$AWS_SECRET_ACCESS_KEY"', cwd: '.', timeoutMs: 5_000 },
        toolCtx(cwd, true),
      );
      expect(out?.content).toBe('aws:');
    } finally {
      if (prevAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = prevAws;
    }

    // Timeout terminates process group (including child sleep holding stdout open) promptly
    const started = Date.now();
    const timed = await bashTool.execute?.(
      { command: 'sleep 30 & wait', cwd: '.', timeoutMs: 1_000 },
      toolCtx(cwd, true),
    );
    expect(timed?.isError).toBe(true);
    expect(timed?.content).toContain('timed out');
    expect(Date.now() - started).toBeLessThan(6_000);
  });
});
