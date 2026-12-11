import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolCallCtx } from '@wecle/ari-kernel';
import { afterEach, describe, expect, it } from 'vitest';
import {
  bashTool,
  computeUnifiedDiff,
  createFileCheckpointStore,
  createLocalTools,
  editFileTool,
  globFilesTool,
  grepSearchTool,
  isFileDiffDetails,
  isMutatingLocalTool,
  type LocalToolsContext,
  listDirTool,
  previewToolFileDiff,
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

  it('computes bounded unified diffs and populates ToolResult.details & pre-approval previews', async () => {
    const cwd = await makeWorkspace();
    const ctx = toolCtx(cwd);

    // Multi-hunk diff with context collapsing
    const oldLines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n');
    const newLines = Array.from({ length: 20 }, (_, i) => {
      if (i === 1) return 'line 2 edited';
      if (i === 17) return 'line 18 edited';
      return `line ${i + 1}`;
    }).join('\n');
    const multi = computeUnifiedDiff(oldLines, newLines, {
      path: 'demo.ts',
      operation: 'update',
      contextLines: 2,
    });
    expect(multi.additions).toBe(2);
    expect(multi.deletions).toBe(2);
    expect(multi.hunks).toHaveLength(2);
    expect(multi.hunks[0]?.header).toMatch(/^@@ -1,\d+ \+1,\d+ @@$/);
    expect(isFileDiffDetails(multi)).toBe(true);

    // Bounded truncation on large change
    const bigOld = Array.from({ length: 120 }, (_, i) => `old ${i}`).join('\n');
    const bigNew = Array.from({ length: 120 }, (_, i) => `new ${i}`).join('\n');
    const bounded = computeUnifiedDiff(bigOld, bigNew, {
      path: 'big.ts',
      operation: 'update',
      maxDiffLines: 25,
    });
    expect(bounded.additions).toBe(120);
    expect(bounded.deletions).toBe(120);
    expect(bounded.omittedLines).toBeGreaterThan(0);

    // write_file & edit_file return details + previewToolFileDiff matches before disk write
    const preCreate = await previewToolFileDiff(cwd, 'write_file', {
      path: 'hello.ts',
      content: 'const a = 1;\nconst b = 2;\n',
    });
    expect(preCreate).toMatchObject({
      kind: 'file_diff',
      operation: 'create',
      path: 'hello.ts',
      additions: 2,
      deletions: 0,
    });

    const wRes = await writeFileTool.execute?.(
      { path: 'hello.ts', content: 'const a = 1;\nconst b = 2;\n' },
      ctx,
    );
    expect(isFileDiffDetails(wRes?.details)).toBe(true);
    expect(wRes?.details).toMatchObject({ operation: 'create', additions: 2, deletions: 0 });

    const preEdit = await previewToolFileDiff(cwd, 'edit_file', {
      path: 'hello.ts',
      oldText: 'const b = 2;',
      newText: 'const b = 42;\nconst c = 3;',
      replaceAll: false,
    });
    expect(preEdit).toMatchObject({
      kind: 'file_diff',
      operation: 'update',
      additions: 2,
      deletions: 1,
    });

    const eRes = await editFileTool.execute?.(
      {
        path: 'hello.ts',
        oldText: 'const b = 2;',
        newText: 'const b = 42;\nconst c = 3;',
        replaceAll: false,
      },
      ctx,
    );
    expect(eRes?.details).toEqual(preEdit);

    // Workspace-escaping preview returns null cleanly
    expect(
      await previewToolFileDiff(cwd, 'write_file', { path: '../escape.ts', content: 'nope' }),
    ).toBeNull();
  });

  it('captures First-Write-Wins file checkpoints, rolls back multi-turn creates/edits, skips failed edits, and defeats symlink swap attacks', async () => {
    const cwd = await makeWorkspace();
    const cpDir = await makeWorkspace();
    const outsideDir = await makeWorkspace();
    const outsideVictim = join(outsideDir, 'victim.txt');
    await writeFile(outsideVictim, 'DO_NOT_TOUCH', 'utf8');

    const store = createFileCheckpointStore({ dir: cpDir });

    // Pre-existing file
    await writeFile(join(cwd, 'existing.txt'), 'original\r\nline2\r\n', 'utf8');

    // Turn 1: edits existing.txt TWICE + creates created.txt + fails one edit on untouched.txt
    await writeFile(join(cwd, 'untouched.txt'), 'keep me\n', 'utf8');
    const rec1 = store.beginTurn('s1', 'u1', cwd);
    const ctx1: ToolCallCtx<LocalToolsContext> = {
      ctx: { cwd, checkpoint: rec1 },
      signal: new AbortController().signal,
      toolCallId: 't1',
      report() {},
    };
    await editFileTool.execute?.(
      { path: 'existing.txt', oldText: 'original', newText: 'v1', replaceAll: false },
      ctx1,
    );
    await editFileTool.execute?.(
      { path: 'existing.txt', oldText: 'v1', newText: 'v2', replaceAll: false },
      ctx1,
    );
    await writeFileTool.execute?.({ path: 'created.txt', content: 'brand new\n' }, ctx1);
    const failedEdit = await editFileTool.execute?.(
      { path: 'untouched.txt', oldText: 'NONEXISTENT', newText: 'nope', replaceAll: false },
      ctx1,
    );
    expect(failedEdit?.isError).toBe(true);

    // Failed edit must NOT snapshot untouched.txt
    const turns = await store.listTurns('s1');
    expect(turns).toHaveLength(1);
    expect(turns[0]?.files.map((f) => f.relPath).sort()).toEqual(['created.txt', 'existing.txt']);

    // Turn 2: edits created.txt AND swaps existing.txt to a symlink pointing outside!
    const rec2 = store.beginTurn('s1', 'u2', cwd);
    const ctx2: ToolCallCtx<LocalToolsContext> = {
      ctx: { cwd, checkpoint: rec2 },
      signal: new AbortController().signal,
      toolCallId: 't2',
      report() {},
    };
    await editFileTool.execute?.(
      { path: 'created.txt', oldText: 'brand new', newText: 'edited in turn 2', replaceAll: false },
      ctx2,
    );

    // Simulate hostile bash replacing existing.txt with a symlink to outsideVictim before /rewind
    await rm(join(cwd, 'existing.txt'));
    await symlink(outsideVictim, join(cwd, 'existing.txt'));

    // Multi-turn rollback [u1, u2] must delete created.txt and safely restore existing.txt WITHOUT touching outsideVictim!
    const restored = await store.restoreTurns('s1', ['u1', 'u2'], cwd);
    expect(restored.deletedFiles).toEqual(['created.txt']);
    expect(restored.restoredFiles).toEqual(['existing.txt']);
    expect(await readFile(join(cwd, 'existing.txt'), 'utf8')).toBe('original\r\nline2\r\n');
    expect(await readFile(outsideVictim, 'utf8')).toBe('DO_NOT_TOUCH');
    await expect(readFile(join(cwd, 'created.txt'), 'utf8')).rejects.toThrow();
  });
});
