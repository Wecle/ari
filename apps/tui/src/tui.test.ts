import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { call, finish, say, scriptedModel } from '@wecle/ari-kernel/testing';
import { createJsonlSessionStore } from '@wecle/ari-runtime';
import { afterEach, describe, expect, it } from 'vitest';
import { createTuiProfile, runTuiTurn } from './index';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('@wecle/ari-tui', () => {
  it('runs read_file and edit_file tools and persists session history in JSONL', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ari-tui-'));
    const sessionDir = await mkdtemp(join(tmpdir(), 'ari-tui-sessions-'));
    dirs.push(cwd, sessionDir);
    await writeFile(join(cwd, 'hello.txt'), 'hello from workspace');

    const model = scriptedModel([
      [call('c1', 'read_file', { path: 'hello.txt' }), finish('tool-calls')],
      [
        call('c2', 'edit_file', {
          path: 'hello.txt',
          oldText: 'workspace',
          newText: 'ari',
        }),
        finish('tool-calls'),
      ],
      [say('Updated hello.txt to "hello from ari".'), finish('stop')],
    ]);
    const store = createJsonlSessionStore({ dir: sessionDir });
    const profile = createTuiProfile({
      model,
      modelLabel: 'scripted',
      confirmTool: async () => true,
    });

    const seen: string[] = [];
    const result = await runTuiTurn({
      profile,
      store,
      sessionId: 's1',
      ctx: { cwd },
      text: 'Update hello.txt',
      signal: new AbortController().signal,
      onEvent: (event) => seen.push(event.type),
    });

    expect(result.end).toEqual({ reason: 'completed' });
    expect(seen).toContain('tool_call');
    expect(seen).toContain('tool_result');
    expect(await readFile(join(cwd, 'hello.txt'), 'utf8')).toBe('hello from ari');

    const saved = await store.get('s1');
    expect(saved?.messages.length).toBeGreaterThanOrEqual(4);
  });
});
