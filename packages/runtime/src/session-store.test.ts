import { describe, expect, it } from 'vitest';
import { createMemorySessionStore } from './session-store';

describe('createMemorySessionStore', () => {
  it('creates, appends, isolates copies, and clears sessions', async () => {
    const store = createMemorySessionStore();
    expect(await store.get('s1')).toBeNull();

    const created = await store.create('s1', 'system prompt');
    expect(created.systemPrompt).toBe('system prompt');
    expect(created.messages).toEqual([]);

    await store.append('s1', [{ id: 'm1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }], {
      tokens: 42,
      afterMessageId: 'm1',
    });

    const loaded = await store.get('s1');
    expect(loaded?.messages).toHaveLength(1);
    expect(loaded?.anchor).toEqual({ tokens: 42, afterMessageId: 'm1' });

    // Mutating returned messages does not mutate stored history
    loaded?.messages.push({ id: 'mut', role: 'user', parts: [] });
    expect((await store.get('s1'))?.messages).toHaveLength(1);

    expect(await store.list()).toHaveLength(1);
    await store.clear('s1');
    expect(await store.get('s1')).toBeNull();
  });
});
