import { type BroadcastMetricsSnapshot, getBroadcastMetricsSnapshot } from './broadcast-metrics';
import type { HostLogger } from './logger';

/** Per-run replay buffer telemetry exposed by an active `LiveRunStream`. */
export interface LiveRunStreamStats {
  bufferedChars: number;
  peakBufferedChars: number;
  replayable: boolean;
}

/** Subscribable live-stream factory registered alongside an in-process Turn. */
export interface LiveRunStream<TStream = unknown> {
  /** Returns a replayable subscriber handle, or `null` when the stream can no longer replay from the start. */
  subscribe(): TStream | null;
  /** Optional zero-allocation snapshot of this run's replay buffer gauges. */
  metrics?(): LiveRunStreamStats;
}

/**
 * Outcome of attaching a live subscriber to a run in this process:
 * - `ok`: attached to the active run's replayable stream;
 * - `degraded`: the run is still active in this process, but its broadcast replay buffer exceeded
 *   caps and disabled late replay (callers should fall back to polling rather than treating it as ended);
 * - `not_found`: the run is not registered in this process, has already ended, or has no live stream.
 */
export type RunAttachResult<TStream = unknown> =
  | { status: 'ok'; stream: TStream }
  | { status: 'degraded' }
  | { status: 'not_found' };

export interface RunRegistryOptions {
  /** Optional safe structured logger for degraded-attach and run-unregister buffer summaries. */
  logger?: HostLogger;
  /** Optional diagnostic log prefix. Default `'[ari.runtime.broadcast]'`. */
  logPrefix?: string;
}

/**
 * Process-local registry of active runs for aborting them or attaching late live subscribers
 * (e.g. SSE reconnect or queued Turn hand-off).
 */
export interface RunRegistry<TStream = unknown> {
  register(runId: string, controller: AbortController, stream?: LiveRunStream<TStream>): void;
  /** Attaches a live stream handle to an already-registered run. */
  setStream?(runId: string, stream: LiveRunStream<TStream>): void;
  /** Opens a fresh subscriber to an active run's stream; null when not active or no longer replayable. */
  attach?(runId: string): TStream | null;
  /** Opens a fresh subscriber and distinguishes replay-buffer degradation from an absent/ended run. */
  attachResult?(runId: string): RunAttachResult<TStream>;
  unregister(runId: string): void;
  /** Aborts the run's controller with `reason`; false when this process does not own it. */
  abort(runId: string, reason: unknown): boolean;
  size(): number;
  /** Current process-wide `BroadcastChannel` replay buffer metrics snapshot. */
  broadcastMetrics?(): BroadcastMetricsSnapshot;
}

export function createRunRegistry<TStream = unknown>(
  options?: RunRegistryOptions,
): RunRegistry<TStream> {
  const runs = new Map<string, { controller: AbortController; stream?: LiveRunStream<TStream> }>();
  const logger = options?.logger;
  const prefix = options?.logPrefix ?? '[ari.runtime.broadcast]';

  const attachResult = (runId: string): RunAttachResult<TStream> => {
    const entry = runs.get(runId);
    if (!entry?.stream) return { status: 'not_found' };
    const attached = entry.stream.subscribe();
    if (!attached) {
      if (logger) {
        logger.info(`${prefix} attach_degraded`, {
          code: 'BROADCAST_ATTACH_DEGRADED',
          runId,
          ...getBroadcastMetricsSnapshot(),
        });
      }
      return { status: 'degraded' };
    }
    return { status: 'ok', stream: attached };
  };

  return {
    register(runId, controller, stream) {
      if (runs.has(runId)) throw new Error(`Run ${runId} is already registered.`);
      runs.set(runId, { controller, ...(stream ? { stream } : {}) });
    },
    setStream(runId, stream) {
      const entry = runs.get(runId);
      if (entry) entry.stream = stream;
    },
    attach(runId) {
      const result = attachResult(runId);
      return result.status === 'ok' ? result.stream : null;
    },
    attachResult,
    unregister(runId) {
      const entry = runs.get(runId);
      runs.delete(runId);
      if (entry?.stream && logger) {
        const runStats = entry.stream.metrics?.();
        logger.info(`${prefix} run_unregistered`, {
          code: 'BROADCAST_METRICS',
          runId,
          ...(runStats
            ? {
                runBufferedChars: runStats.bufferedChars,
                runPeakBufferedChars: runStats.peakBufferedChars,
                replayable: runStats.replayable,
              }
            : {}),
          ...getBroadcastMetricsSnapshot(),
        });
      }
    },
    abort(runId, reason) {
      const entry = runs.get(runId);
      if (!entry) return false;
      entry.controller.abort(reason);
      return true;
    },
    size: () => runs.size,
    broadcastMetrics: () => getBroadcastMetricsSnapshot(),
  };
}
