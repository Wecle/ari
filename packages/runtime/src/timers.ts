/**
 * Timers a host uses for heartbeats and watchdogs. Injected so tests can drive them
 * deterministically instead of sleeping.
 */
export interface HostTimers {
  /** Calls `fn` every `ms` until the returned function cancels it. */
  every(ms: number, fn: () => void): () => void;
  /** Calls `fn` once after `ms`; the returned function cancels it. */
  after(ms: number, fn: () => void): () => void;
}

/** Real timers, unref'd: a pending heartbeat never keeps the process alive. */
export const systemTimers: HostTimers = {
  every(ms, fn) {
    const timer = setInterval(fn, ms);
    timer.unref?.();
    return () => clearInterval(timer);
  },
  after(ms, fn) {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
};
