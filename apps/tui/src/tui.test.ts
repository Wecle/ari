import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { call, finish, say, scriptedModel } from '@wecle/ari-kernel/testing';
import { createMemorySessionStore } from '@wecle/ari-runtime';
import { afterEach, describe, expect, it } from 'vitest';
import { createTuiProfile, runTuiTurn } from './index';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('@wecle/ari-tui', () => {
  it('runs a tool call and persists session history across turns', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ari-tui-'));
    dirs.push(cwd);
    await writeFile(join(cwd, 'hello.txt'), 'hello from workspace');

    const model = scriptedModel([
      [call('c1', 'read_file', { path: 'hello.txt' }), finish('tool-calls')],
      [say('Read complete: hello from workspace'), finish('stop')],
    ]);
    const store = createMemorySessionStore();
    const profile = createTuiProfile({ model, modelLabel: 'scripted' });

    const seen: string[] = [];
    const result = await runTuiTurn({
      profile,
      store,
      sessionId: 's1',
      ctx: { cwd },
      text: 'Read hello.txt',
      signal: new AbortController().signal,
      onEvent: (event) => seen.push(event.type),
    });

    expect(result.end).toEqual({ reason: 'completed' });
    expect(seen).toContain('tool_call');
    expect(seen).toContain('tool_result');
    const saved = await store.get('s1');
    expect(saved?.messages.length).toBeGreaterThanOrEqual(3);
  });
});
