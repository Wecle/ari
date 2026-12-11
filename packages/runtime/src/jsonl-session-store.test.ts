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

  it('forks sessions with upToMessageId and clears invalidated anchors, and rewinds append-only skipping synthetic user messages', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ari-jsonl-fork-'));
    dirs.push(dir);
    const store = createJsonlSessionStore({ dir });

    await store.create('orig', 'Frozen KV prompt', 'Original session');
    await store.append(
      'orig',
      [
        { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Turn 1' }] },
        { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'Reply 1' }] },
      ],
      { tokens: 100, afterMessageId: 'a1' },
    );
    await store.append(
      'orig',
      [
        { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'Turn 2' }] },
        // Kernel-injected synthetic `role: 'user'` notice mid-turn — MUST NOT count as a user turn boundary!
        {
          id: 'n2',
          role: 'user',
          parts: [
            { type: 'data-notice', data: { kind: 'budget', text: 'budget warning' } },
          ] as never,
        },
        { id: 'a2', role: 'assistant', parts: [{ type: 'text', text: 'Reply 2' }] },
      ],
      { tokens: 240, afterMessageId: 'a2' },
    );

    // Fork at `a1` -> preserves frozen systemPrompt, drops stale `a2` anchor
    const forked = await store.fork('orig', 'branch-1', {
      upToMessageId: 'a1',
      title: 'Branch from Turn 1',
    });
    expect(forked.systemPrompt).toBe('Frozen KV prompt');
    expect(forked.messages.map((m) => m.id)).toEqual(['u1', 'a1']);
    expect(forked.anchor).toBeUndefined();
    expect(forked.parentSessionId).toBe('orig');
    expect(forked.forkedFromMessageId).toBe('a1');

    // Full fork keeps valid `a2` anchor
    const fullFork = await store.fork('orig', 'branch-full');
    expect(fullFork.anchor).toEqual({ tokens: 240, afterMessageId: 'a2' });
    await expect(store.fork('orig', 'branch-full')).rejects.toThrow(/already exists/i);

    // Append-only rewind(1) must remove Turn 2 (`u2`, `n2`, `a2`) as ONE turn and restore anchor `a1`!
    const rw = await store.rewind('orig', 1);
    expect(rw).toEqual({
      rewoundTurns: 1,
      removedUserMessageIds: ['u2'],
      remainingMessages: 2,
    });

    // Tolerates trailing crash fragment after rewind record
    await appendFile(store.pathOf('orig'), '{"type":"message","partial', 'utf8');
    const afterRewind = await store.get('orig');
    expect(afterRewind?.messages.map((m) => m.id)).toEqual(['u1', 'a1']);
    expect(afterRewind?.anchor).toEqual({ tokens: 100, afterMessageId: 'a1' });
  });
});
