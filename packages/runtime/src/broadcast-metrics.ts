/**
 * Lightweight process-wide observability counters for in-memory `BroadcastChannel` replay buffers.
 * Stored on `globalThis` so split route bundles and instrumentation share one gauge set with zero
 * per-event allocations.
 */
export interface BroadcastMetricsSnapshot {
  /** Number of currently open, replayable broadcast channels in this process. */
  activeChannels: number;
  /** Current total estimated buffered characters across all active replayable channels. */
  activeBufferedChars: number;
  /** Historical process-wide peak of `activeBufferedChars` since startup or last reset. */
  peakBufferedChars: number;
  /** Total number of replay buffer overflow degradations since startup or last reset. */
  overflowCount: number;
  /** Total number of slow live subscribers disconnected due to pending backpressure limits. */
  slowSubscriberDropCount: number;
}

const METRICS_KEY = Symbol.for('ari.runtime.broadcast-metrics');

function state(): BroadcastMetricsSnapshot {
  const holder = globalThis as unknown as Record<symbol, BroadcastMetricsSnapshot | undefined>;
  holder[METRICS_KEY] ??= {
    activeChannels: 0,
    activeBufferedChars: 0,
    peakBufferedChars: 0,
    overflowCount: 0,
    slowSubscriberDropCount: 0,
  };
  if (holder[METRICS_KEY].slowSubscriberDropCount === undefined) {
    holder[METRICS_KEY].slowSubscriberDropCount = 0;
  }
  return holder[METRICS_KEY];
}

/** Adjusts the live total buffered character gauge by `delta` and updates the historical peak. */
export function recordBroadcastCharsDelta(delta: number): void {
  if (!Number.isFinite(delta) || delta === 0) return;
  const s = state();
  const next = s.activeBufferedChars + Math.trunc(delta);
  s.activeBufferedChars = Math.max(next, 0);
  if (s.activeBufferedChars > s.peakBufferedChars) {
    s.peakBufferedChars = s.activeBufferedChars;
  }
}

/** Records a new open replayable broadcast channel. */
export function recordBroadcastChannelOpened(): void {
  state().activeChannels += 1;
}

/** Releases an open replayable broadcast channel and its remaining buffered characters. */
export function recordBroadcastChannelClosed(releasedChars = 0): void {
  const s = state();
  s.activeChannels = s.activeChannels > 0 ? s.activeChannels - 1 : 0;
  if (releasedChars > 0) recordBroadcastCharsDelta(-releasedChars);
}

/** Records a replay buffer overflow degradation, releasing its buffer and removing it from active replay channels. */
export function recordBroadcastOverflow(releasedChars = 0): void {
  const s = state();
  s.overflowCount += 1;
  s.activeChannels = s.activeChannels > 0 ? s.activeChannels - 1 : 0;
  if (releasedChars > 0) recordBroadcastCharsDelta(-releasedChars);
}

/** Records a slow live subscriber disconnected because its pending queue exceeded backpressure caps. */
export function recordBroadcastSlowSubscriberDrop(): void {
  state().slowSubscriberDropCount += 1;
}

/** Returns a snapshot of the process-wide broadcast buffer gauges and counters. */
export function getBroadcastMetricsSnapshot(): BroadcastMetricsSnapshot {
  const s = state();
  return {
    activeChannels: s.activeChannels,
    activeBufferedChars: s.activeBufferedChars,
    peakBufferedChars: s.peakBufferedChars,
    overflowCount: s.overflowCount,
    slowSubscriberDropCount: s.slowSubscriberDropCount,
  };
}

/** Resets all process-wide broadcast buffer gauges and counters (intended for unit tests). */
export function resetBroadcastMetrics(): void {
  const s = state();
  s.activeChannels = 0;
  s.activeBufferedChars = 0;
  s.peakBufferedChars = 0;
  s.overflowCount = 0;
  s.slowSubscriberDropCount = 0;
}
