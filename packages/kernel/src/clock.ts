import { type ABORTED, raceAbort } from './abort';

/**
 * Time and randomness as the kernel sees them. The host never has to pass one; tests inject a fake
 * so retry waits, idle timeouts and wall-clock budgets run without real delays.
 */
export interface KernelClock {
  /** Milliseconds, comparable only with other `now()` readings of the same clock. */
  now(): number;
  /** In [0, 1). */
  random(): number;
  /** Calls `callback` once after `ms`; the returned function cancels it. */
  after(ms: number, callback: () => void): () => void;
}

// setTimeout fires at once for anything above this (or non-finite, or not positive).
const MAX_TIMER_MS = 2 ** 31 - 1;

export const systemClock: KernelClock = {
  now: () => Date.now(),
  random: () => Math.random(),
  after(ms, callback) {
    const timer = setTimeout(callback, Math.min(Math.max(ms, 0), MAX_TIMER_MS));
    return () => clearTimeout(timer);
  },
};

/** Waits `ms` on `clock`; resolves with ABORTED as soon as `signal` fires. */
export async function sleep(
  clock: KernelClock,
  ms: number,
  signal: AbortSignal,
): Promise<undefined | typeof ABORTED> {
  let cancel: (() => void) | undefined;
  const waited = new Promise<undefined>((resolve) => {
    cancel = clock.after(ms, () => resolve(undefined));
  });
  try {
    return await raceAbort(waited, signal);
  } finally {
    cancel?.();
  }
}
