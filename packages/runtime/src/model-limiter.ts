import type { ModelPort, ModelRequest, ModelStreamEvent } from '@wecle/ari-kernel';

export interface ModelLimiter {
  /** A port that sends through this limiter; every port wrapped by one limiter shares its cap. */
  wrap(port: ModelPort): ModelPort;
  /** Streams running now. */
  inFlight(): number;
  /** Streams waiting for a slot. */
  waiting(): number;
}

/**
 * Caps the requests this process has in flight to the model provider so concurrent Turns do not
 * burst into 429s. Requests over the cap wait FIFO; aborted waiters never start.
 */
export function createModelLimiter(max: number): ModelLimiter {
  if (!Number.isInteger(max) || max <= 0) {
    throw new Error('The provider concurrency cap must be a positive integer.');
  }
  let running = 0;
  const queue: { grant(): void }[] = [];

  const startNext = () => {
    while (running < max && queue.length > 0) {
      running += 1;
      queue.shift()?.grant();
    }
  };

  /** Resolves with a release function, or null if the signal aborted first. */
  const acquire = (signal: AbortSignal): Promise<(() => void) | null> => {
    if (signal.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      const waiter = {
        grant() {
          signal.removeEventListener('abort', onAbort);
          let released = false;
          const release = () => {
            if (released) return;
            released = true;
            signal.removeEventListener('abort', release);
            running -= 1;
            startNext();
          };
          signal.addEventListener('abort', release, { once: true });
          resolve(release);
        },
      };
      const onAbort = () => {
        const at = queue.indexOf(waiter);
        if (at >= 0) queue.splice(at, 1);
        resolve(null);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      queue.push(waiter);
      startNext();
    });
  };

  return {
    wrap(port) {
      return {
        stream(req: ModelRequest): AsyncIterable<ModelStreamEvent> {
          return (async function* () {
            const release = await acquire(req.signal);
            if (!release) return;
            try {
              yield* port.stream(req);
            } finally {
              release();
            }
          })();
        },
      };
    },
    inFlight: () => running,
    waiting: () => queue.length,
  };
}
