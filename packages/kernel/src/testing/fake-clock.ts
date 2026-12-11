import type { KernelClock } from '../clock';

export interface FakeClock extends KernelClock {
  /** Moves time forward and fires every timer that falls due, in order. */
  advance(ms: number): void;
  /** Timers that are waiting. */
  pending(): number;
  /** Delays of every timer ever set, in the order they were set. */
  delays: number[];
  /** Resolves once `count` timers are waiting; the kernel sets its timers a few ticks after the event that precedes them. */
  untilPending(count?: number): Promise<void>;
  /** Values `random()` returns next; 0.5 (no jitter) once they run out. */
  queueRandom(...values: number[]): void;
}

/** A clock whose time only moves when a test calls `advance`; no real timer is involved. */
export function fakeClock(start = 0): FakeClock {
  let current = start;
  let nextId = 0;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const randoms: number[] = [];
  const waiters: { count: number; resolve: () => void }[] = [];
  const delays: number[] = [];

  const settleWaiters = () => {
    for (const waiter of [...waiters]) {
      if (timers.size >= waiter.count) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve();
      }
    }
  };

  return {
    delays,
    now: () => current,
    random: () => randoms.shift() ?? 0.5,
    after(ms, callback) {
      const id = nextId++;
      delays.push(ms);
      timers.set(id, { at: current + ms, callback });
      settleWaiters();
      return () => {
        timers.delete(id);
      };
    },
    advance(ms) {
      const target = current + ms;
      while (true) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        timers.delete(due[0]);
        current = Math.max(current, due[1].at);
        due[1].callback();
      }
      current = target;
    },
    pending: () => timers.size,
    untilPending(count = 1) {
      if (timers.size >= count) return Promise.resolve();
      return new Promise((resolve) => waiters.push({ count, resolve }));
    },
    queueRandom: (...values) => {
      randoms.push(...values);
    },
  };
}
