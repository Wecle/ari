import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getBroadcastMetricsSnapshot,
  recordBroadcastCharsDelta,
  resetBroadcastMetrics,
} from './broadcast-metrics';
import {
  type BroadcastOverflowInfo,
  createBroadcastChannel,
  createEventChannel,
  DEFAULT_MAX_SUBSCRIBER_PENDING_CHARS,
  DEFAULT_MAX_SUBSCRIBER_PENDING_EVENTS,
  estimateEventChars,
  type SlowSubscriberDropInfo,
} from './event-channel';

async function drain<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

describe('createEventChannel', () => {
  it('hands events over in order and ends after close', async () => {
    const channel = createEventChannel<number>();
    channel.push(1);
    channel.push(2);
    channel.close();
    expect(await drain(channel.iterable)).toEqual([1, 2]);
  });

  it('never makes the producer wait: pushing with nobody reading does not block or throw', () => {
    const channel = createEventChannel<number>();
    for (let i = 0; i < 10_000; i += 1) channel.push(i);
    channel.close();
    expect(channel.buffered()).toBe(10_000);
  });

  it('gives a late reader everything pushed before it started', async () => {
    const channel = createEventChannel<string>();
    channel.push('a');
    const reading = drain(channel.iterable);
    channel.push('b');
    channel.close();
    expect(await reading).toEqual(['a', 'b']);
  });

  it('wakes a reader that is already waiting', async () => {
    const channel = createEventChannel<string>();
    const iterator = channel.iterable[Symbol.asyncIterator]();
    const next = iterator.next();
    channel.push('x');
    expect(await next).toEqual({ done: false, value: 'x' });
    const end = iterator.next();
    channel.close();
    expect(await end).toEqual({ done: true, value: undefined });
  });

  it('drops the buffer and ignores later pushes once the reader walks away', async () => {
    const channel = createEventChannel<number>();
    channel.push(1);
    const iterator = channel.iterable[Symbol.asyncIterator]();
    expect(await iterator.next()).toEqual({ done: false, value: 1 });
    channel.push(2);
    await iterator.return?.();
    channel.push(3);
    expect(channel.buffered()).toBe(0);
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
  });

  it('ends a waiting reader when it returns', async () => {
    const channel = createEventChannel<number>();
    const iterator = channel.iterable[Symbol.asyncIterator]();
    const next = iterator.next();
    await iterator.return?.();
    expect(await next).toEqual({ done: true, value: undefined });
  });

  it('allows one reader only', () => {
    const channel = createEventChannel<number>();
    channel.iterable[Symbol.asyncIterator]();
    expect(() => channel.iterable[Symbol.asyncIterator]()).toThrow(/one reader/);
  });

  it('ignores pushes after close', async () => {
    const channel = createEventChannel<number>();
    channel.close();
    channel.push(1);
    expect(await drain(channel.iterable)).toEqual([]);
  });
});

describe('createBroadcastChannel', () => {
  it('replays buffered events to late subscribers and fans out live events independently', async () => {
    const channel = createBroadcastChannel<string>();
    channel.push('e1');
    channel.push('e2');

    const sub1 = channel.subscribe();
    expect(sub1).not.toBeNull();
    const first = drain(sub1 as AsyncIterable<string>);
    channel.push('e3');
    // Late subscriber attaches after e3 was already emitted
    const sub2 = channel.subscribe();
    expect(sub2).not.toBeNull();
    const second = drain(sub2 as AsyncIterable<string>);
    channel.push('e4');
    channel.close();

    expect(await first).toEqual(['e1', 'e2', 'e3', 'e4']);
    expect(await second).toEqual(['e1', 'e2', 'e3', 'e4']);
  });

  it('isolates a subscriber that disconnects early from other live subscribers', async () => {
    const channel = createBroadcastChannel<number>();
    channel.push(1);
    const early = (channel.subscribe() as AsyncIterable<number>)[Symbol.asyncIterator]();
    const full = drain(channel.subscribe() as AsyncIterable<number>);

    expect(await early.next()).toEqual({ done: false, value: 1 });
    await early.return?.();

    channel.push(2);
    channel.push(3);
    channel.close();

    expect(await full).toEqual([1, 2, 3]);
    expect(await early.next()).toEqual({ done: true, value: undefined });
  });

  it('clears buffer and disables replay when event-count cap is exceeded while keeping live subscribers intact', async () => {
    const channel = createBroadcastChannel<number>({ maxEvents: 4 });
    const liveSub = channel.subscribe();
    const slowSub = channel.subscribe();
    expect(liveSub).not.toBeNull();
    expect(slowSub).not.toBeNull();
    const live = drain(liveSub as AsyncIterable<number>);
    const slow = (slowSub as AsyncIterable<number>)[Symbol.asyncIterator]();

    for (let i = 1; i <= 4; i += 1) channel.push(i);
    expect(channel.buffered()).toBe(4);
    expect(channel.bufferedChars()).toBeGreaterThan(0);
    expect(channel.isReplayable()).toBe(true);

    // Late subscriber attaching right at the cap still replays [1..4] and continues live
    const midSub = channel.subscribe();
    expect(midSub).not.toBeNull();
    const mid = drain(midSub as AsyncIterable<number>);

    // 5th event crosses maxEvents: buffer is wiped immediately and replay is permanently disabled
    channel.push(5);
    expect(channel.buffered()).toBe(0);
    expect(channel.bufferedChars()).toBe(0);
    expect(channel.isReplayable()).toBe(false);
    expect(channel.subscribe()).toBeNull();

    channel.push(6);
    channel.push(7);
    expect(channel.buffered()).toBe(0);
    expect(channel.subscribe()).toBeNull();
    channel.close();

    // Already-connected subscribers receive every event in order without silent drops
    expect(await live).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(await mid).toEqual([1, 2, 3, 4, 5, 6, 7]);
    const slowOut: number[] = [];
    for (;;) {
      const next = await slow.next();
      if (next.done) break;
      slowOut.push(next.value);
    }
    expect(slowOut).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it('clears buffer and disables replay when estimated character cap is exceeded while keeping live subscribers intact', async () => {
    const channel = createBroadcastChannel<{ type: string; text: string }>({
      maxEvents: 100,
      maxChars: 120,
    });
    const live = drain(channel.subscribe() as AsyncIterable<{ type: string; text: string }>);

    const e1 = { type: 'text_delta', text: 'a'.repeat(20) };
    const e2 = { type: 'text_delta', text: 'b'.repeat(20) };
    channel.push(e1);
    channel.push(e2);
    expect(channel.buffered()).toBe(2);
    expect(channel.bufferedChars()).toBeGreaterThan(40);
    expect(channel.bufferedChars()).toBeLessThanOrEqual(120);
    expect(channel.isReplayable()).toBe(true);

    // Oversized event crosses maxChars without approaching maxEvents
    const e3 = { type: 'step_end', text: 'x'.repeat(100) };
    channel.push(e3);
    expect(channel.buffered()).toBe(0);
    expect(channel.bufferedChars()).toBe(0);
    expect(channel.isReplayable()).toBe(false);
    expect(channel.subscribe()).toBeNull();

    const e4 = { type: 'run_end', text: 'done' };
    channel.push(e4);
    channel.close();

    expect(await live).toEqual([e1, e2, e3, e4]);
  });

  it('supports numeric maxEvents shorthand and handles circular objects safely in size estimation', async () => {
    const channel = createBroadcastChannel<string>(2);
    const live = drain(channel.subscribe() as AsyncIterable<string>);
    channel.push('one');
    channel.push('two');
    expect(channel.buffered()).toBe(2);
    channel.push('three');
    expect(channel.buffered()).toBe(0);
    expect(channel.subscribe()).toBeNull();
    channel.close();
    expect(await live).toEqual(['one', 'two', 'three']);

    const cyclic: Record<string, unknown> = { label: 'hello' };
    cyclic.self = cyclic;
    expect(estimateEventChars(cyclic)).toBeGreaterThan(5);
  });
});

describe('broadcast buffer process metrics (P2-3)', () => {
  beforeEach(() => resetBroadcastMetrics());
  afterEach(() => resetBroadcastMetrics());

  it('tracks activeChannels, activeBufferedChars, and peakBufferedChars across open, push, and idempotent close', () => {
    expect(getBroadcastMetricsSnapshot()).toEqual({
      activeChannels: 0,
      activeBufferedChars: 0,
      peakBufferedChars: 0,
      overflowCount: 0,
      slowSubscriberDropCount: 0,
    });

    const ch1 = createBroadcastChannel<string>({ estimateChars: (s) => s.length });
    const ch2 = createBroadcastChannel<string>({ estimateChars: (s) => s.length });
    expect(getBroadcastMetricsSnapshot().activeChannels).toBe(2);

    ch1.push('a'.repeat(100));
    ch2.push('b'.repeat(250));
    expect(getBroadcastMetricsSnapshot()).toEqual({
      activeChannels: 2,
      activeBufferedChars: 350,
      peakBufferedChars: 350,
      overflowCount: 0,
      slowSubscriberDropCount: 0,
    });
    expect(ch1.peakBufferedChars()).toBe(100);
    expect(ch2.peakBufferedChars()).toBe(250);

    // Closing ch1 releases its buffered chars while preserving historical peak
    ch1.close();
    ch1.close(); // idempotent: never double-decrements
    expect(getBroadcastMetricsSnapshot()).toEqual({
      activeChannels: 1,
      activeBufferedChars: 250,
      peakBufferedChars: 350,
      overflowCount: 0,
      slowSubscriberDropCount: 0,
    });

    ch2.push('c'.repeat(200));
    expect(getBroadcastMetricsSnapshot()).toEqual({
      activeChannels: 1,
      activeBufferedChars: 450,
      peakBufferedChars: 450,
      overflowCount: 0,
      slowSubscriberDropCount: 0,
    });

    ch2.close();
    expect(getBroadcastMetricsSnapshot()).toEqual({
      activeChannels: 0,
      activeBufferedChars: 0,
      peakBufferedChars: 450,
      overflowCount: 0,
      slowSubscriberDropCount: 0,
    });
  });

  it('releases buffered chars, increments overflowCount, and notifies onOverflow without double-decrementing on close', () => {
    const overflows: BroadcastOverflowInfo[] = [];
    const channel = createBroadcastChannel<string>({
      maxEvents: 10,
      maxChars: 100,
      estimateChars: (s) => s.length,
      onOverflow: (info) => overflows.push(info),
    });

    channel.push('x'.repeat(40));
    channel.push('y'.repeat(50));
    expect(getBroadcastMetricsSnapshot()).toEqual({
      activeChannels: 1,
      activeBufferedChars: 90,
      peakBufferedChars: 90,
      overflowCount: 0,
      slowSubscriberDropCount: 0,
    });

    // Pushing 30 chars exceeds maxChars=100 -> clears buffer, drops activeChannels to 0, bumps overflowCount
    channel.push('z'.repeat(30));
    expect(channel.buffered()).toBe(0);
    expect(channel.bufferedChars()).toBe(0);
    expect(channel.peakBufferedChars()).toBe(90);
    expect(channel.isReplayable()).toBe(false);
    expect(channel.subscribe()).toBeNull();
    expect(getBroadcastMetricsSnapshot()).toEqual({
      activeChannels: 0,
      activeBufferedChars: 0,
      peakBufferedChars: 90,
      overflowCount: 1,
      slowSubscriberDropCount: 0,
    });
    expect(overflows).toEqual([
      {
        reason: 'max_chars',
        droppedEvents: 2,
        droppedChars: 90,
        maxEvents: 10,
        maxChars: 100,
        metrics: {
          activeChannels: 0,
          activeBufferedChars: 0,
          peakBufferedChars: 90,
          overflowCount: 1,
          slowSubscriberDropCount: 0,
        },
      },
    ]);

    // Subsequent close does not underflow gauges or re-fire onOverflow
    channel.close();
    expect(getBroadcastMetricsSnapshot()).toEqual({
      activeChannels: 0,
      activeBufferedChars: 0,
      peakBufferedChars: 90,
      overflowCount: 1,
      slowSubscriberDropCount: 0,
    });
    expect(overflows).toHaveLength(1);
  });

  it('reports max_events overflow reason and guards recordBroadcastCharsDelta against negative/non-finite deltas', () => {
    const onOverflow = vi.fn();
    const ch = createBroadcastChannel<string>({
      maxEvents: 1,
      maxChars: 1000,
      estimateChars: (s) => s.length,
      onOverflow,
    });
    ch.push('hello');
    ch.push('world');
    expect(onOverflow).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'max_events',
        droppedEvents: 1,
        droppedChars: 5,
      }),
    );
    ch.close();

    resetBroadcastMetrics();
    recordBroadcastCharsDelta(50);
    recordBroadcastCharsDelta(Number.NaN);
    recordBroadcastCharsDelta(Number.POSITIVE_INFINITY);
    recordBroadcastCharsDelta(-999);
    expect(getBroadcastMetricsSnapshot()).toEqual({
      activeChannels: 0,
      activeBufferedChars: 0,
      peakBufferedChars: 50,
      overflowCount: 0,
      slowSubscriberDropCount: 0,
    });
  });
});

describe('slow subscriber backpressure (R4)', () => {
  beforeEach(() => resetBroadcastMetrics());
  afterEach(() => resetBroadcastMetrics());

  it('disconnects only a slow subscriber that exceeds maxSubscriberPendingEvents while healthy subscribers receive every event', async () => {
    expect(DEFAULT_MAX_SUBSCRIBER_PENDING_EVENTS).toBe(2_000);
    expect(DEFAULT_MAX_SUBSCRIBER_PENDING_CHARS).toBe(2_000_000);

    const drops: SlowSubscriberDropInfo[] = [];
    const channel = createBroadcastChannel<string>({
      maxEvents: 100,
      maxChars: 100_000,
      maxSubscriberPendingEvents: 3,
      maxSubscriberPendingChars: 10_000,
      estimateChars: (s) => s.length,
      onSlowSubscriberDrop: (info) => drops.push(info),
    });

    const healthySub = channel.subscribe() as AsyncIterable<string>;
    const slowSub = channel.subscribe() as AsyncIterable<string>;
    const healthyReceived: string[] = [];
    const healthyDrain = (async () => {
      for await (const item of healthySub) healthyReceived.push(item);
    })();
    // Open the slow subscriber iterator but never read from it.
    const slowIter = slowSub[Symbol.asyncIterator]();
    expect(channel.subscriberCount()).toBe(2);

    const expected: string[] = [];
    for (let i = 1; i <= 10; i += 1) {
      const event = `ev-${i}`;
      expected.push(event);
      channel.push(event);
      // Pending queue never exceeds the configured event cap.
      expect(channel.maxPendingEvents()).toBeLessThanOrEqual(3);
      // Let the healthy subscriber process each chunk on its microtask.
      await Promise.resolve();
      await Promise.resolve();
    }

    expect(channel.subscriberCount()).toBe(1);
    expect(channel.maxPendingEvents()).toBe(0);
    expect(channel.maxPendingChars()).toBe(0);
    expect(getBroadcastMetricsSnapshot().slowSubscriberDropCount).toBe(1);
    expect(drops).toHaveLength(1);
    expect(drops[0]).toEqual({
      reason: 'max_events',
      droppedEvents: 3,
      droppedChars: 'ev-1'.length + 'ev-2'.length + 'ev-3'.length,
      maxPendingEvents: 3,
      maxPendingChars: 10_000,
      metrics: expect.objectContaining({ slowSubscriberDropCount: 1 }),
    });

    // Dropped slow subscriber terminates cleanly on next() and return() without leaking or double-counting.
    expect(await slowIter.next()).toEqual({ done: true, value: undefined });
    expect(await slowIter.return?.()).toEqual({ done: true, value: undefined });
    expect(getBroadcastMetricsSnapshot().slowSubscriberDropCount).toBe(1);

    channel.close();
    await healthyDrain;
    expect(healthyReceived).toEqual(expected);
    expect(channel.subscriberCount()).toBe(0);
    expect(getBroadcastMetricsSnapshot()).toEqual({
      activeChannels: 0,
      activeBufferedChars: 0,
      peakBufferedChars: expected.reduce((sum, s) => sum + s.length, 0),
      overflowCount: 0,
      slowSubscriberDropCount: 1,
    });
  });

  it('disconnects only a slow subscriber that exceeds maxSubscriberPendingChars even after replay buffer has overflowed', async () => {
    const drops: SlowSubscriberDropInfo[] = [];
    const channel = createBroadcastChannel<{ id: number; a: string; b: string }>({
      maxEvents: 50,
      // Intentionally smaller than subscriber char cap so replay overflows first with short-circuited estimation.
      maxChars: 50,
      maxSubscriberPendingEvents: 50,
      maxSubscriberPendingChars: 150,
      onSlowSubscriberDrop: (info) => drops.push(info),
    });

    const healthySub = channel.subscribe() as AsyncIterable<{ id: number; a: string; b: string }>;
    const slowSub = channel.subscribe() as AsyncIterable<{ id: number; a: string; b: string }>;
    const healthyIter = healthySub[Symbol.asyncIterator]();
    const slowIter = slowSub[Symbol.asyncIterator]();

    const healthyReceived: Array<{ id: number; a: string; b: string }> = [];
    const pushAndReadHealthy = async (event: { id: number; a: string; b: string }) => {
      const nextHealthy = healthyIter.next();
      channel.push(event);
      const res = await nextHealthy;
      expect(res.done).toBe(false);
      healthyReceived.push(res.value);
    };

    const e1 = { id: 1, a: 'x'.repeat(30), b: 'y'.repeat(30) }; // > 50 (triggers replay overflow), < 150
    const e2 = { id: 2, a: 'x'.repeat(30), b: 'y'.repeat(30) }; // cumulative > 150 -> drops slow subscriber
    const e3 = { id: 3, a: 'x'.repeat(90), b: 'y'.repeat(90) }; // > 150 single event -> healthy waiting reader still receives it

    await pushAndReadHealthy(e1);
    expect(channel.isReplayable()).toBe(false);
    expect(getBroadcastMetricsSnapshot().overflowCount).toBe(1);
    expect(channel.subscriberCount()).toBe(2);
    expect(channel.maxPendingChars()).toBeGreaterThan(60);
    expect(channel.maxPendingChars()).toBeLessThanOrEqual(150);

    await pushAndReadHealthy(e2);
    expect(channel.subscriberCount()).toBe(1);
    expect(channel.maxPendingChars()).toBe(0);
    expect(getBroadcastMetricsSnapshot().slowSubscriberDropCount).toBe(1);
    expect(drops).toEqual([
      {
        reason: 'max_chars',
        droppedEvents: 1,
        droppedChars: expect.any(Number),
        maxPendingEvents: 50,
        maxPendingChars: 150,
        metrics: expect.objectContaining({
          overflowCount: 1,
          slowSubscriberDropCount: 1,
        }),
      },
    ]);
    expect(await slowIter.next()).toEqual({ done: true, value: undefined });

    // Healthy waiting subscriber still receives an event larger than maxSubscriberPendingChars without queueing.
    await pushAndReadHealthy(e3);
    channel.close();
    expect(await healthyIter.next()).toEqual({ done: true, value: undefined });
    expect(healthyReceived).toEqual([e1, e2, e3]);
    expect(getBroadcastMetricsSnapshot()).toEqual({
      activeChannels: 0,
      activeBufferedChars: 0,
      peakBufferedChars: 0,
      overflowCount: 1,
      slowSubscriberDropCount: 1,
    });
  });

  it('accurately decrements pendingChars as events are consumed and accounts for head offset before disconnecting', async () => {
    const drops: SlowSubscriberDropInfo[] = [];
    const channel = createBroadcastChannel<string>({
      maxEvents: 100,
      maxChars: 10_000,
      maxSubscriberPendingEvents: 3,
      maxSubscriberPendingChars: 25,
      estimateChars: (s) => s.length,
      onSlowSubscriberDrop: (info) => drops.push(info),
    });

    const iter = (channel.subscribe() as AsyncIterable<string>)[Symbol.asyncIterator]();
    channel.push('1234567890'); // 10 chars
    channel.push('1234567890'); // 20 chars
    expect(channel.maxPendingEvents()).toBe(2);
    expect(channel.maxPendingChars()).toBe(20);

    // Consume first event (head advances 0 -> 1, pendingChars drops 20 -> 10).
    expect(await iter.next()).toEqual({ done: false, value: '1234567890' });
    expect(channel.maxPendingEvents()).toBe(1);
    expect(channel.maxPendingChars()).toBe(10);

    // Now pushing 15 chars fits within maxSubscriberPendingChars=25 (10 + 15 = 25) and maxPendingEvents=3 (1 + 1 = 2).
    channel.push('a'.repeat(15));
    expect(channel.maxPendingEvents()).toBe(2);
    expect(channel.maxPendingChars()).toBe(25);
    expect(getBroadcastMetricsSnapshot().slowSubscriberDropCount).toBe(0);

    // Pushing 1 more char exceeds 25 -> drops subscriber with exact remaining droppedEvents=2, droppedChars=25.
    channel.push('z');
    expect(channel.subscriberCount()).toBe(0);
    expect(channel.maxPendingEvents()).toBe(0);
    expect(channel.maxPendingChars()).toBe(0);
    expect(drops).toEqual([
      {
        reason: 'max_chars',
        droppedEvents: 2,
        droppedChars: 25,
        maxPendingEvents: 3,
        maxPendingChars: 25,
        metrics: expect.objectContaining({ slowSubscriberDropCount: 1 }),
      },
    ]);
    expect(await iter.next()).toEqual({ done: true, value: undefined });

    channel.close();
  });

  it('respects trackMetrics: false for slowSubscriberDropCount and cleans up pendingChars on return()', async () => {
    const channel = createBroadcastChannel<string>({
      maxSubscriberPendingEvents: 1,
      estimateChars: (s) => s.length,
      trackMetrics: false,
    });
    const iter1 = (channel.subscribe() as AsyncIterable<string>)[Symbol.asyncIterator]();
    const iter2 = (channel.subscribe() as AsyncIterable<string>)[Symbol.asyncIterator]();

    channel.push('hello');
    expect(channel.maxPendingChars()).toBe(5);
    await iter1.return?.();
    expect(channel.subscriberCount()).toBe(1);

    // Push a second event: iter2 exceeds maxSubscriberPendingEvents=1 and drops without mutating global metrics.
    channel.push('world');
    expect(channel.subscriberCount()).toBe(0);
    expect(channel.maxPendingChars()).toBe(0);
    expect(await iter2.next()).toEqual({ done: true, value: undefined });
    expect(getBroadcastMetricsSnapshot()).toEqual({
      activeChannels: 0,
      activeBufferedChars: 0,
      peakBufferedChars: 0,
      overflowCount: 0,
      slowSubscriberDropCount: 0,
    });

    channel.close();
  });

  it('does not falsely disconnect a healthy late subscriber when replay exceeds subscriber pending caps, while still dropping a stalled late subscriber on live backlog (R4)', async () => {
    const drops: SlowSubscriberDropInfo[] = [];
    const channel = createBroadcastChannel<string>({
      maxEvents: 50,
      maxChars: 10_000,
      maxSubscriberPendingEvents: 3,
      maxSubscriberPendingChars: 25,
      estimateChars: (s) => s.length,
      onSlowSubscriberDrop: (info) => drops.push(info),
    });

    // Pre-fill replay buffer beyond BOTH maxSubscriberPendingEvents (5 > 3) and maxSubscriberPendingChars (50 > 25)
    // while still well within replay caps (50 events / 10_000 chars).
    const replayEvents = ['r1-0000000', 'r2-0000000', 'r3-0000000', 'r4-0000000', 'r5-0000000'];
    for (const ev of replayEvents) channel.push(ev);
    expect(channel.isReplayable()).toBe(true);
    expect(channel.buffered()).toBe(5);
    expect(channel.bufferedChars()).toBe(50);

    // Attach a healthy late subscriber and a stalled late subscriber.
    const healthySub = channel.subscribe() as AsyncIterable<string>;
    const stalledSub = channel.subscribe() as AsyncIterable<string>;
    const healthyIter = healthySub[Symbol.asyncIterator]();
    const stalledIter = stalledSub[Symbol.asyncIterator]();
    expect(channel.subscriberCount()).toBe(2);
    // Initial replay snapshot is not counted as live pending backlog.
    expect(channel.maxPendingEvents()).toBe(0);
    expect(channel.maxPendingChars()).toBe(0);

    // Push 2 live events (10 chars total, within live caps 3 events / 25 chars) BEFORE either subscriber starts reading.
    channel.push('live1');
    channel.push('live2');
    expect(channel.subscriberCount()).toBe(2);
    expect(getBroadcastMetricsSnapshot().slowSubscriberDropCount).toBe(0);
    expect(channel.maxPendingEvents()).toBe(2);
    expect(channel.maxPendingChars()).toBe(10);

    // Healthy late subscriber drains all 5 replay + 2 live events asynchronously while more live events arrive.
    const healthyReceived: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      const next = await healthyIter.next();
      expect(next.done).toBe(false);
      healthyReceived.push(next.value);
    }
    expect(healthyReceived).toEqual([...replayEvents, 'live1', 'live2']);

    // Push 2 more live events: healthy subscriber reads them immediately, while stalled subscriber's live pending
    // crosses maxSubscriberPendingEvents (3 -> 4) and gets dropped cleanly (freeing both replay & pending).
    const readLive3 = healthyIter.next();
    channel.push('live3'); // stalled pending = 3 (live1..live3)
    expect((await readLive3).value).toBe('live3');
    expect(channel.subscriberCount()).toBe(2);

    const readLive4 = healthyIter.next();
    channel.push('live4'); // stalled pending = 4 > 3 -> dropped!
    expect((await readLive4).value).toBe('live4');

    expect(channel.subscriberCount()).toBe(1);
    expect(channel.maxPendingEvents()).toBe(0);
    expect(channel.maxPendingChars()).toBe(0);
    expect(getBroadcastMetricsSnapshot().slowSubscriberDropCount).toBe(1);
    expect(drops).toEqual([
      {
        reason: 'max_events',
        droppedEvents: 3,
        droppedChars: 15,
        maxPendingEvents: 3,
        maxPendingChars: 25,
        metrics: expect.objectContaining({ slowSubscriberDropCount: 1 }),
      },
    ]);
    expect(await stalledIter.next()).toEqual({ done: true, value: undefined });

    // Also verify char-cap backpressure on a stalled late subscriber whose replay already exceeded maxSubscriberPendingChars.
    const charStalledIter = (channel.subscribe() as AsyncIterable<string>)[Symbol.asyncIterator]();
    expect(channel.subscriberCount()).toBe(2);
    const readBig1 = healthyIter.next();
    channel.push('a'.repeat(20)); // stalled live pending = 20 <= 25
    expect((await readBig1).value).toBe('a'.repeat(20));
    expect(channel.subscriberCount()).toBe(2);

    const readBig2 = healthyIter.next();
    channel.push('b'.repeat(10)); // stalled live pending = 30 > 25 -> dropped by max_chars
    expect((await readBig2).value).toBe('b'.repeat(10));
    expect(channel.subscriberCount()).toBe(1);
    expect(getBroadcastMetricsSnapshot().slowSubscriberDropCount).toBe(2);
    expect(drops[1]?.reason).toBe('max_chars');
    expect(await charStalledIter.next()).toEqual({ done: true, value: undefined });

    channel.close();
    expect(await healthyIter.next()).toEqual({ done: true, value: undefined });
  });
});
