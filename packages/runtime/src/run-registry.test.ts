import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetBroadcastMetrics } from './broadcast-metrics';
import { createBroadcastChannel } from './event-channel';
import { createRunRegistry } from './run-registry';

interface TestStream {
  runId: string;
  threadId: string;
  events: AsyncIterable<{ type: 'text_delta'; step: number; text: string }>;
}

describe('createRunRegistry', () => {
  it('aborts a registered run with the reason it is given', () => {
    const registry = createRunRegistry<TestStream>();
    const controller = new AbortController();
    registry.register('r1', controller);
    const reason = new Error('stop');
    expect(registry.abort('r1', reason)).toBe(true);
    expect(controller.signal.aborted).toBe(true);
    expect(controller.signal.reason).toBe(reason);
  });

  it('reports false for unknown or unregistered runs and rejects duplicates', () => {
    const registry = createRunRegistry<TestStream>();
    expect(registry.abort('nope', new Error('x'))).toBe(false);
    const controller = new AbortController();
    registry.register('r1', controller);
    expect(() => registry.register('r1', new AbortController())).toThrow(/already/);
    registry.unregister('r1');
    expect(registry.abort('r1', new Error('x'))).toBe(false);
  });

  it('attaches subscribers to a live run stream and distinguishes ok, degraded, and not_found', async () => {
    const registry = createRunRegistry<TestStream>();
    expect(registry.attachResult?.('missing')).toEqual({ status: 'not_found' });

    const events = createBroadcastChannel<{ type: 'text_delta'; step: number; text: string }>({
      maxEvents: 2,
    });
    registry.register('r-live', new AbortController());
    expect(registry.attachResult?.('r-live')).toEqual({ status: 'not_found' });

    registry.setStream?.('r-live', {
      subscribe: () => {
        const sub = events.subscribe();
        return sub ? { runId: 'r-live', threadId: 'th-1', events: sub } : null;
      },
    });

    const ok = registry.attachResult?.('r-live');
    expect(ok?.status).toBe('ok');
    const received: unknown[] = [];
    const reading = (async () => {
      if (ok?.status === 'ok') {
        for await (const chunk of ok.stream.events) received.push(chunk);
      }
    })();

    events.push({ type: 'text_delta', step: 1, text: 'a' });
    events.push({ type: 'text_delta', step: 1, text: 'b' });
    expect(registry.attach?.('r-live')).not.toBeNull();

    // 3rd push overflows replay cap -> degraded for late joiners, primary keeps streaming
    events.push({ type: 'text_delta', step: 1, text: 'c' });
    expect(registry.attach?.('r-live')).toBeNull();
    expect(registry.attachResult?.('r-live')).toEqual({ status: 'degraded' });

    events.close();
    await reading;
    expect(received).toHaveLength(3);

    registry.unregister('r-live');
    expect(registry.attachResult?.('r-live')).toEqual({ status: 'not_found' });
  });
});

describe('RunRegistry broadcast metrics & logging', () => {
  beforeEach(() => resetBroadcastMetrics());
  afterEach(() => resetBroadcastMetrics());

  it('emits sanitized metrics logs on degraded attach and unregister', () => {
    const infoLogs: Array<{ message: string; meta: Record<string, unknown> | undefined }> = [];
    const registry = createRunRegistry<TestStream>({
      logger: {
        info: (message, meta) => infoLogs.push({ message, meta }),
        warn() {},
        error() {},
      },
    });
    const events = createBroadcastChannel<{ type: 'text_delta'; step: number; text: string }>({
      maxEvents: 1,
      estimateChars: (e) => e.text.length,
    });
    registry.register('r-metrics', new AbortController());
    registry.setStream?.('r-metrics', {
      subscribe: () => {
        const sub = events.subscribe();
        return sub ? { runId: 'r-metrics', threadId: 'th-m', events: sub } : null;
      },
      metrics: () => ({
        bufferedChars: events.bufferedChars(),
        peakBufferedChars: events.peakBufferedChars(),
        replayable: events.isReplayable(),
      }),
    });

    events.push({ type: 'text_delta', step: 1, text: 'SECRET_STREAM_CONTENT' });
    events.push({ type: 'text_delta', step: 1, text: 'OVERFLOW_SECRET' });
    expect(registry.attach?.('r-metrics')).toBeNull();

    events.close();
    registry.unregister('r-metrics');

    expect(infoLogs.map((e) => e.message)).toEqual([
      '[ari.runtime.broadcast] attach_degraded',
      '[ari.runtime.broadcast] run_unregistered',
    ]);
    expect(JSON.stringify(infoLogs)).not.toContain('SECRET_STREAM_CONTENT');
  });
});
