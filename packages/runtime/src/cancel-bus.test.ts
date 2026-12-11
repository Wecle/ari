import { describe, expect, it } from 'vitest';
import { createPgRunCancelBus, type PgListenClient } from './cancel-bus';

function fakePgPubSub(): PgListenClient {
  const listeners = new Map<string, Set<(value: string) => void>>();
  return {
    async listen(channel, onnotify) {
      let set = listeners.get(channel);
      if (!set) {
        set = new Set();
        listeners.set(channel, set);
      }
      set.add(onnotify);
      return {
        async unlisten() {
          set.delete(onnotify);
        },
      };
    },
    async notify(channel, payload) {
      for (const fn of listeners.get(channel) ?? []) fn(payload);
    },
  };
}

describe('createPgRunCancelBus', () => {
  it('acks requestStop when another subscriber owns the run', async () => {
    const pg = fakePgPubSub();
    const owner = createPgRunCancelBus(pg);
    const caller = createPgRunCancelBus(pg);
    const received: string[] = [];

    owner.subscribe((msg) => {
      received.push(`${msg.runId}:${msg.cause}`);
      return msg.runId === 'run-42';
    });
    await owner.ready?.();

    expect(await caller.requestStop('run-42', 200)).toBe(true);
    expect(received).toEqual(['run-42:stopped']);

    expect(await caller.requestStop('run-missing', 30)).toBe(false);

    await owner.close();
    await caller.close();
  });

  it('broadcasts notifyAbort for multiple runs', async () => {
    const pg = fakePgPubSub();
    const bus = createPgRunCancelBus(pg);
    const seen: string[] = [];
    bus.subscribe((msg) => {
      seen.push(`${msg.runId}:${msg.cause}`);
      return true;
    });
    await bus.ready?.();

    await bus.notifyAbort(['r1', 'r2'], 'canceled');
    expect(seen).toEqual(['r1:canceled', 'r2:canceled']);
    await bus.close();
  });
});
