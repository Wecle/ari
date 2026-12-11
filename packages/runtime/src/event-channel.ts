import {
  type BroadcastMetricsSnapshot,
  getBroadcastMetricsSnapshot,
  recordBroadcastChannelClosed,
  recordBroadcastChannelOpened,
  recordBroadcastCharsDelta,
  recordBroadcastOverflow,
  recordBroadcastSlowSubscriberDrop,
} from './broadcast-metrics';

/**
 * A hand-off between the host, which must run a Turn to its end whether anyone watches or not, and the
 * caller that may stream the events to a browser. Pushing never waits and never throws: a caller that
 * never reads costs memory until the Turn's handle is dropped, and a caller that walks away (`return()`,
 * e.g. the browser closed) detaches the channel, which then drops everything.
 */
export interface EventChannel<T> {
  push(event: T): void;
  /** No more events; readers finish after the buffered ones. */
  close(): void;
  /** One reader only. */
  readonly iterable: AsyncIterable<T>;
  /** Events waiting for a reader. */
  buffered(): number;
}

export function createEventChannel<T>(): EventChannel<T> {
  const queue: T[] = [];
  let closed = false;
  let detached = false;
  let claimed = false;
  let waiting: ((result: IteratorResult<T>) => void) | null = null;
  const finished = (): IteratorResult<T> => ({ done: true, value: undefined });

  const flushWaiting = () => {
    if (!waiting) return;
    if (queue.length > 0) {
      const resolve = waiting;
      waiting = null;
      resolve({ done: false, value: queue.shift() as T });
    } else if (closed || detached) {
      const resolve = waiting;
      waiting = null;
      resolve(finished());
    }
  };

  return {
    push(event) {
      if (closed || detached) return;
      queue.push(event);
      flushWaiting();
    },
    close() {
      closed = true;
      flushWaiting();
    },
    buffered: () => queue.length,
    iterable: {
      [Symbol.asyncIterator]() {
        if (claimed) throw new Error('An event channel has one reader only.');
        claimed = true;
        return {
          next() {
            if (queue.length > 0) {
              return Promise.resolve({ done: false, value: queue.shift() as T });
            }
            if (closed || detached) return Promise.resolve(finished());
            return new Promise<IteratorResult<T>>((resolve) => {
              waiting = resolve;
            });
          },
          return() {
            detached = true;
            queue.length = 0;
            flushWaiting();
            return Promise.resolve(finished());
          },
        };
      },
    },
  };
}

/**
 * Fan-out replayable event channel for active Turns (P1-4): buffers events emitted while the run is
 * active so a primary consumer and late SSE subscribers (`GET /api/agent/runs/:runId/stream`, e.g.
 * attaching to a queued Turn 2 after Turn 1 hands off `nextRunId`) receive every event in order
 * without missing early chunks. One subscriber detaching never affects the producer or other readers.
 *
 * Dual-capped by event count and estimated character size: once either cap is exceeded, the replay
 * buffer is immediately cleared (`buffered() === 0`) and replay is disabled so late `subscribe()`
 * returns `null` (falling back to polling via 404 rather than silently dropping early events and
 * corrupting the SSE protocol), while already-connected live subscribers keep receiving all events.
 */
export interface BroadcastChannel<T> {
  push(event: T): void;
  close(): void;
  /**
   * Opens an independent reader starting from the beginning of the active run's buffer, or returns
   * `null` once the replay buffer has exceeded its cap and been disabled.
   */
  subscribe(): AsyncIterable<T> | null;
  /** Number of events currently retained in the replay buffer (`0` once replay is disabled). */
  buffered(): number;
  /** Estimated character count currently retained in the replay buffer (`0` once replay is disabled). */
  bufferedChars(): number;
  /** Peak estimated character count buffered in this channel before close or overflow. */
  peakBufferedChars(): number;
  /** Whether late subscribers can still attach and replay from the first event. */
  isReplayable(): boolean;
  /** Number of currently connected live subscribers. */
  subscriberCount(): number;
  /** Maximum unread pending events across all currently connected live subscribers. */
  maxPendingEvents(): number;
  /** Maximum estimated unread pending characters across all currently connected live subscribers. */
  maxPendingChars(): number;
}

export const MAX_BROADCAST_EVENTS = 50_000;
export const MAX_BROADCAST_CHARS = 4_000_000;
export const DEFAULT_MAX_SUBSCRIBER_PENDING_EVENTS = 2_000;
export const DEFAULT_MAX_SUBSCRIBER_PENDING_CHARS = 2_000_000;

export interface BroadcastOverflowInfo {
  reason: 'max_events' | 'max_chars';
  droppedEvents: number;
  droppedChars: number;
  maxEvents: number;
  maxChars: number;
  metrics: BroadcastMetricsSnapshot;
}

export interface SlowSubscriberDropInfo {
  reason: 'max_events' | 'max_chars';
  droppedEvents: number;
  droppedChars: number;
  maxPendingEvents: number;
  maxPendingChars: number;
  metrics: BroadcastMetricsSnapshot;
}

export interface BroadcastChannelOptions<T = unknown> {
  /** Max buffered events before replay is disabled and cleared. Default `50_000`. */
  maxEvents?: number;
  /** Max estimated buffered characters before replay is disabled and cleared. Default `4_000_000`. */
  maxChars?: number;
  /** Max unread events queued for a single live subscriber before it is disconnected. Default `2_000`. */
  maxSubscriberPendingEvents?: number;
  /** Max estimated unread characters queued for a single live subscriber before it is disconnected. Default `2_000_000`. */
  maxSubscriberPendingChars?: number;
  /** Optional custom size estimator (in characters) per pushed event. */
  estimateChars?: (event: T) => number;
  /** Optional callback invoked once when the replay buffer exceeds its cap and degrades. */
  onOverflow?: (info: BroadcastOverflowInfo) => void;
  /** Optional callback invoked when a slow live subscriber is disconnected due to pending backpressure. */
  onSlowSubscriberDrop?: (info: SlowSubscriberDropInfo) => void;
  /** Whether this channel updates process-wide broadcast buffer metrics. Default `true`. */
  trackMetrics?: boolean;
}

const MAX_ESTIMATE_DEPTH = 16;

/**
 * Allocation-free approximate character-size estimator for buffered events. Short-circuits as soon
 * as the accumulated size exceeds `stopAbove` so oversized payloads do not waste CPU traversing the
 * rest of the object graph.
 */
export function estimateEventChars(value: unknown, stopAbove = Number.POSITIVE_INFINITY): number {
  let total = 0;
  const seen = new WeakSet<object>();

  const walk = (node: unknown, depth: number): void => {
    if (total > stopAbove) return;
    if (node === null || node === undefined) {
      total += 4;
      return;
    }
    switch (typeof node) {
      case 'string':
        total += node.length;
        return;
      case 'number':
      case 'boolean':
        total += 8;
        return;
      case 'bigint':
      case 'symbol':
      case 'function':
        total += 16;
        return;
      case 'object': {
        if (depth >= MAX_ESTIMATE_DEPTH) {
          total += 16;
          return;
        }
        if (node instanceof ArrayBuffer || ArrayBuffer.isView(node)) {
          total += node.byteLength;
          return;
        }
        if (seen.has(node)) {
          total += 8;
          return;
        }
        seen.add(node);
        if (Array.isArray(node)) {
          total += 2;
          for (let i = 0; i < node.length; i += 1) {
            walk(node[i], depth + 1);
            if (total > stopAbove) return;
          }
          return;
        }
        if (node instanceof Date) {
          total += 24;
          return;
        }
        total += 2;
        const record = node as Record<string, unknown>;
        for (const key of Object.keys(record)) {
          total += key.length + 2;
          if (total > stopAbove) return;
          walk(record[key], depth + 1);
          if (total > stopAbove) return;
        }
      }
    }
  };

  walk(value, 0);
  return total;
}

interface LiveSubscriber<T> {
  /** Initial replay snapshot copied at subscribe time; drained before live `pending` and exempt from live backpressure. */
  replay: T[];
  replayHead: number;
  /** Live events pushed after subscribe; bounded by `maxSubscriberPendingEvents` / `maxSubscriberPendingChars`. */
  pending: T[];
  pendingSizes: number[];
  pendingChars: number;
  head: number;
  closed: boolean;
  waiting: ((result: IteratorResult<T>) => void) | null;
}

export function createBroadcastChannel<T>(
  options?: number | BroadcastChannelOptions<T>,
): BroadcastChannel<T> {
  const opts: BroadcastChannelOptions<T> =
    typeof options === 'number' ? { maxEvents: options } : (options ?? {});
  const maxEvents =
    opts.maxEvents !== undefined && Number.isFinite(opts.maxEvents)
      ? Math.max(1, Math.floor(opts.maxEvents))
      : MAX_BROADCAST_EVENTS;
  const maxChars =
    opts.maxChars !== undefined && Number.isFinite(opts.maxChars)
      ? Math.max(1, Math.floor(opts.maxChars))
      : MAX_BROADCAST_CHARS;
  const maxSubscriberPendingEvents =
    opts.maxSubscriberPendingEvents !== undefined &&
    Number.isFinite(opts.maxSubscriberPendingEvents)
      ? Math.max(1, Math.floor(opts.maxSubscriberPendingEvents))
      : DEFAULT_MAX_SUBSCRIBER_PENDING_EVENTS;
  const maxSubscriberPendingChars =
    opts.maxSubscriberPendingChars !== undefined && Number.isFinite(opts.maxSubscriberPendingChars)
      ? Math.max(1, Math.floor(opts.maxSubscriberPendingChars))
      : DEFAULT_MAX_SUBSCRIBER_PENDING_CHARS;
  const customEstimate = opts.estimateChars;
  const sizeOf = customEstimate
    ? (event: T, _stopAbove: number) => Math.max(0, Math.floor(customEstimate(event)))
    : (event: T, stopAbove: number) => estimateEventChars(event, stopAbove);

  const replayBuffer: T[] = [];
  let replayChars = 0;
  let peakChars = 0;
  let replayable = true;
  let closed = false;
  const trackMetrics = opts.trackMetrics !== false;
  let activeInMetrics = trackMetrics;
  if (activeInMetrics) recordBroadcastChannelOpened();
  const subscribers = new Set<LiveSubscriber<T>>();
  const finish = (): IteratorResult<T> => ({ done: true, value: undefined });

  const dropSlowSubscriber = (sub: LiveSubscriber<T>, reason: 'max_events' | 'max_chars') => {
    if (sub.closed) return;
    const droppedEvents = sub.pending.length - sub.head;
    const droppedChars = sub.pendingChars;
    sub.closed = true;
    sub.replay.length = 0;
    sub.replayHead = 0;
    sub.pending.length = 0;
    sub.pendingSizes.length = 0;
    sub.head = 0;
    sub.pendingChars = 0;
    subscribers.delete(sub);
    if (sub.waiting) {
      const resolve = sub.waiting;
      sub.waiting = null;
      resolve(finish());
    }
    if (trackMetrics) {
      recordBroadcastSlowSubscriberDrop();
    }
    opts.onSlowSubscriberDrop?.({
      reason,
      droppedEvents,
      droppedChars,
      maxPendingEvents: maxSubscriberPendingEvents,
      maxPendingChars: maxSubscriberPendingChars,
      metrics: getBroadcastMetricsSnapshot(),
    });
  };

  const deliver = (
    sub: LiveSubscriber<T>,
    event: T,
    eventCharsFor: (stopAbove: number) => number,
  ) => {
    if (sub.closed) return;
    if (sub.waiting) {
      const resolve = sub.waiting;
      sub.waiting = null;
      resolve({ done: false, value: event });
      return;
    }
    const pendingCount = sub.pending.length - sub.head;
    if (pendingCount + 1 > maxSubscriberPendingEvents) {
      dropSlowSubscriber(sub, 'max_events');
      return;
    }
    const remainingChars = maxSubscriberPendingChars - sub.pendingChars;
    const eventChars = eventCharsFor(remainingChars);
    if (sub.pendingChars + eventChars > maxSubscriberPendingChars) {
      dropSlowSubscriber(sub, 'max_chars');
      return;
    }
    sub.pending.push(event);
    sub.pendingSizes.push(eventChars);
    sub.pendingChars += eventChars;
  };

  return {
    push(event) {
      if (closed) return;
      let cachedEventChars: number | undefined;
      let cachedStopAbove = -1;
      const eventCharsFor = (stopAbove: number): number => {
        if (cachedEventChars !== undefined) {
          if (cachedEventChars <= cachedStopAbove || stopAbove <= cachedStopAbove) {
            return cachedEventChars;
          }
        }
        const estimated = sizeOf(event, stopAbove);
        cachedEventChars = estimated;
        cachedStopAbove = customEstimate ? Number.POSITIVE_INFINITY : stopAbove;
        return estimated;
      };

      if (replayable) {
        const eventCapExceeded = replayBuffer.length + 1 > maxEvents;
        const remainingChars = maxChars - replayChars;
        const eventChars = eventCapExceeded ? 0 : eventCharsFor(remainingChars);
        if (eventCapExceeded || replayChars + eventChars > maxChars) {
          const droppedEvents = replayBuffer.length;
          const droppedChars = replayChars;
          replayable = false;
          replayBuffer.length = 0;
          replayChars = 0;
          if (activeInMetrics) {
            activeInMetrics = false;
            recordBroadcastOverflow(droppedChars);
          }
          opts.onOverflow?.({
            reason: eventCapExceeded ? 'max_events' : 'max_chars',
            droppedEvents,
            droppedChars,
            maxEvents,
            maxChars,
            metrics: getBroadcastMetricsSnapshot(),
          });
        } else {
          replayBuffer.push(event);
          replayChars += eventChars;
          if (replayChars > peakChars) peakChars = replayChars;
          if (activeInMetrics && eventChars > 0) recordBroadcastCharsDelta(eventChars);
        }
      }
      for (const sub of [...subscribers]) {
        deliver(sub, event, eventCharsFor);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      if (activeInMetrics) {
        activeInMetrics = false;
        recordBroadcastChannelClosed(replayChars);
      }
      for (const sub of [...subscribers]) {
        if (sub.waiting) {
          const resolve = sub.waiting;
          sub.waiting = null;
          sub.closed = true;
          resolve(finish());
        }
      }
      subscribers.clear();
    },
    buffered: () => replayBuffer.length,
    bufferedChars: () => replayChars,
    peakBufferedChars: () => peakChars,
    isReplayable: () => replayable,
    subscriberCount: () => subscribers.size,
    maxPendingEvents: () => {
      let max = 0;
      for (const sub of subscribers) {
        const pending = sub.pending.length - sub.head;
        if (pending > max) max = pending;
      }
      return max;
    },
    maxPendingChars: () => {
      let max = 0;
      for (const sub of subscribers) {
        if (sub.pendingChars > max) max = sub.pendingChars;
      }
      return max;
    },
    subscribe(): AsyncIterable<T> | null {
      if (!replayable) return null;
      return {
        [Symbol.asyncIterator]() {
          if (!replayable) {
            return {
              next: () => Promise.resolve(finish()),
              return: () => Promise.resolve(finish()),
            };
          }
          const sub: LiveSubscriber<T> = {
            replay: replayBuffer.slice(),
            replayHead: 0,
            pending: [],
            pendingSizes: [],
            pendingChars: 0,
            head: 0,
            closed: false,
            waiting: null,
          };
          if (!closed) subscribers.add(sub);
          return {
            next(): Promise<IteratorResult<T>> {
              if (sub.closed) return Promise.resolve(finish());
              if (sub.replayHead < sub.replay.length) {
                const value = sub.replay[sub.replayHead] as T;
                sub.replay[sub.replayHead] = undefined as unknown as T;
                sub.replayHead += 1;
                if (sub.replayHead === sub.replay.length) {
                  sub.replay.length = 0;
                  sub.replayHead = 0;
                } else if (sub.replayHead >= 64 && sub.replayHead * 2 >= sub.replay.length) {
                  sub.replay = sub.replay.slice(sub.replayHead);
                  sub.replayHead = 0;
                }
                return Promise.resolve({ done: false, value });
              }
              if (sub.head < sub.pending.length) {
                const value = sub.pending[sub.head] as T;
                const chars = sub.pendingSizes[sub.head] ?? 0;
                sub.pending[sub.head] = undefined as unknown as T;
                sub.pendingSizes[sub.head] = 0;
                sub.head += 1;
                sub.pendingChars = sub.pendingChars > chars ? sub.pendingChars - chars : 0;
                if (sub.head === sub.pending.length) {
                  sub.pending.length = 0;
                  sub.pendingSizes.length = 0;
                  sub.head = 0;
                  sub.pendingChars = 0;
                } else if (sub.head >= 64 && sub.head * 2 >= sub.pending.length) {
                  sub.pending = sub.pending.slice(sub.head);
                  sub.pendingSizes = sub.pendingSizes.slice(sub.head);
                  sub.head = 0;
                }
                return Promise.resolve({ done: false, value });
              }
              if (closed) {
                sub.closed = true;
                sub.replay.length = 0;
                sub.replayHead = 0;
                sub.pendingChars = 0;
                subscribers.delete(sub);
                return Promise.resolve(finish());
              }
              return new Promise<IteratorResult<T>>((resolve) => {
                sub.waiting = resolve;
              });
            },
            return(): Promise<IteratorResult<T>> {
              sub.closed = true;
              sub.replay.length = 0;
              sub.replayHead = 0;
              sub.pending.length = 0;
              sub.pendingSizes.length = 0;
              sub.head = 0;
              sub.pendingChars = 0;
              subscribers.delete(sub);
              if (sub.waiting) {
                const resolve = sub.waiting;
                sub.waiting = null;
                resolve(finish());
              }
              return Promise.resolve(finish());
            },
          };
        },
      };
    },
  };
}
