import type { ModelPort, ModelRequest, ModelStreamEvent } from '@wecle/ari-kernel';
import { describe, expect, it } from 'vitest';
import { createModelLimiter } from './model-limiter';

function gatedPort() {
  const open: { release(): void; req: ModelRequest }[] = [];
  let started = 0;
  const port: ModelPort = {
    stream(req) {
      started += 1;
      return (async function* () {
        await new Promise<void>((resolve) => open.push({ release: resolve, req }));
        yield { type: 'text-delta', id: 't', text: 'x' } satisfies ModelStreamEvent;
      })();
    },
  };
  return { port, open, started: () => started };
}

const request = (signal = new AbortController().signal): ModelRequest => ({
  system: 's',
  messages: [],
  tools: [],
  maxOutputTokens: 10,
  signal,
});
const flush = () => new Promise((resolve) => setImmediate(resolve));
async function drain(stream: AsyncIterable<ModelStreamEvent>) {
  const out: ModelStreamEvent[] = [];
  for await (const event of stream) out.push(event);
  return out;
}

describe('createModelLimiter', () => {
  it('lets at most `max` streams run and starts the next one FIFO', async () => {
    const limiter = createModelLimiter(2);
    const gated = gatedPort();
    const port = limiter.wrap(gated.port);
    const runs = [1, 2, 3, 4].map(() => drain(port.stream(request())));
    await flush();
    expect(gated.started()).toBe(2);
    expect(limiter.inFlight()).toBe(2);
    expect(limiter.waiting()).toBe(2);
    gated.open[0]?.release();
    await flush();
    expect(gated.started()).toBe(3);
    gated.open[1]?.release();
    await flush();
    expect(gated.started()).toBe(4);
    gated.open[2]?.release();
    gated.open[3]?.release();
    await Promise.all(runs);
    expect(limiter.inFlight()).toBe(0);
    expect(limiter.waiting()).toBe(0);
  });

  it('shares the cap between ports wrapped by the same limiter', async () => {
    const limiter = createModelLimiter(1);
    const a = gatedPort();
    const b = gatedPort();
    const first = drain(limiter.wrap(a.port).stream(request()));
    const second = drain(limiter.wrap(b.port).stream(request()));
    await flush();
    expect([a.started(), b.started()]).toEqual([1, 0]);
    a.open[0]?.release();
    await flush();
    expect(b.started()).toBe(1);
    b.open[0]?.release();
    await Promise.all([first, second]);
  });

  it('drops a waiter whose signal aborts and frees slots on early return/throw', async () => {
    const limiter = createModelLimiter(1);
    const gated = gatedPort();
    const port = limiter.wrap(gated.port);
    const holder = drain(port.stream(request()));
    const controller = new AbortController();
    const waiter = drain(port.stream(request(controller.signal)));
    await flush();
    expect(limiter.waiting()).toBe(1);
    controller.abort();
    expect(await waiter).toEqual([]);
    expect(limiter.waiting()).toBe(0);
    gated.open[0]?.release();
    await holder;

    const throwing = limiter.wrap({
      stream: () =>
        (async function* (): AsyncGenerator<ModelStreamEvent> {
          yield { type: 'activity' };
          throw new Error('boom');
        })(),
    });
    await expect(drain(throwing.stream(request()))).rejects.toThrow('boom');
    expect(limiter.inFlight()).toBe(0);
  });

  it('rejects a cap that is not a positive integer', () => {
    expect(() => createModelLimiter(0)).toThrow();
    expect(() => createModelLimiter(1.5)).toThrow();
  });
});
