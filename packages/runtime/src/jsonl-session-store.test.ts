import { appendFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createJsonlSessionStore } from './jsonl-session-store';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('createJsonlSessionStore', () => {
  it('persists, appends, reloads, derives titles, tolerates truncated trailing lines, and deletes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ari-jsonl-'));
    dirs.push(dir);
    const store = createJsonlSessionStore({ dir });

    expect(await store.list()).toEqual([]);
    expect(await store.get('s1')).toBeNull();

    await store.create('s1', 'Frozen system prompt');
    await store.append(
      's1',
      [
        { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Summarize my repo' }] },
        { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'Sure!' }] },
      ],
      { tokens: 120, afterMessageId: 'a1' },
    );

    // Simulate a crash leaving a half-written JSON line at EOF.
    await appendFile(store.pathOf('s1'), '{"type":"message","broken', 'utf8');

    const loaded = await store.get('s1');
    expect(loaded).not.toBeNull();
    expect(loaded?.systemPrompt).toBe('Frozen system prompt');
    expect(loaded?.messages).toHaveLength(2);
    expect(loaded?.anchor).toEqual({ tokens: 120, afterMessageId: 'a1' });
    expect(loaded?.title).toBe('Summarize my repo');

    await store.setTitle('s1', 'Repo overview');
    expect((await store.get('s1'))?.title).toBe('Repo overview');

    await store.create('s2', 'Second prompt');
    const listed = await store.list();
    expect(listed.map((s) => s.id)).toContain('s1');
    expect(listed.map((s) => s.id)).toContain('s2');

    await store.clear('s1');
    expect(await store.get('s1')).toBeNull();
    await expect(
      store.append('s1', [{ id: 'u2', role: 'user', parts: [{ type: 'text', text: 'orphan' }] }]),
    ).rejects.toThrow(/not found/i);
  });

  it('rejects unsafe session ids with path traversal characters', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ari-jsonl-'));
    dirs.push(dir);
    const store = createJsonlSessionStore({ dir });
    await expect(store.get('../escape')).rejects.toThrow(/Invalid session id/);
    await expect(store.create('a/b', 's')).rejects.toThrow(/Invalid session id/);
  });
});
