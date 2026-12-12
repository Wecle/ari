import type { ContextUsageSnapshot } from '@wecle/ari-kernel';
import type { ProjectRulesBundle } from '@wecle/ari-runtime';
import { formatTokens } from './width';

export type TuiPrefixDriftComponent = 'system' | 'tools' | 'pinned';

/**
 * Sanitized per-session KV-cache economics & prefix-stability HUD snapshot rendered by `/context`
 * and the TUI status bar. Structurally compatible with `@wecle/ari-runtime`'s `ThreadCacheSummary`.
 */
export interface TuiCacheHudMetrics {
  stepsObserved: number;
  withinTurnDrifts: number;
  acrossTurnDrifts: number;
  lastDriftedComponents: readonly (TuiPrefixDriftComponent | (string & {}))[];
  currentHashes?: {
    systemHash: string;
    toolsHash: string;
    pinnedHash: string;
  };
  totals: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  };
  cacheHitRatio: number | null;
  reasoningReplay?: string;
  sharedPrefixWarm?: boolean;
}

/** Formats a `0..1` cache hit ratio into a crisp percentage string (e.g. `80%`, `84.5%`, `n/a`). */
export function formatCacheHitPercent(cacheHitRatio: number | null): string {
  if (cacheHitRatio === null || !Number.isFinite(cacheHitRatio)) {
    return 'n/a';
  }
  const clamped = Math.max(0, Math.min(1, cacheHitRatio)) * 100;
  const rounded = Math.round(clamped * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
}

/**
 * Returns a compact plain-text status-bar summary when cache/prefix telemetry has observed at least
 * one step or token (e.g. `cache 85%` or `cache 85% ⚠drift`), or `null` before the first step.
 */
export function formatCacheStatusBadgePlain(metrics: TuiCacheHudMetrics): string | null {
  const hasActivity =
    metrics.stepsObserved > 0 ||
    metrics.totals.inputTokens > 0 ||
    metrics.totals.cacheReadTokens > 0 ||
    metrics.cacheHitRatio !== null;
  if (!hasActivity) return null;

  const driftFlag = metrics.withinTurnDrifts > 0 ? ' ⚠drift' : '';
  if (metrics.cacheHitRatio !== null && Number.isFinite(metrics.cacheHitRatio)) {
    const pct = Math.round(Math.max(0, Math.min(1, metrics.cacheHitRatio)) * 100);
    return `cache ${pct}%${driftFlag}`;
  }
  return metrics.withinTurnDrifts > 0 ? 'prefix ⚠drift' : 'prefix ✓';
}

/** Formats the multi-line **KV-Cache & Prefix Stability** section inside `/context` output. */
export function formatCacheHudSection(metrics: TuiCacheHudMetrics): string {
  const hitLabel = formatCacheHitPercent(metrics.cacheHitRatio);
  const readTokens = formatTokens(Math.max(0, metrics.totals.cacheReadTokens));
  const inTokens = formatTokens(Math.max(0, metrics.totals.inputTokens));
  const writeTokens = formatTokens(Math.max(0, metrics.totals.cacheWriteTokens));

  const cacheLine =
    metrics.cacheHitRatio !== null && Number.isFinite(metrics.cacheHitRatio)
      ? `  Cache Hit: ${hitLabel}  ·  Cached Read: ${readTokens} / ${inTokens} in  ·  Cache Write: ${writeTokens}`
      : `  Cache Hit: ${hitLabel}  ·  Cached Read: ${readTokens}  ·  Input: ${inTokens}`;

  const hashLine = metrics.currentHashes
    ? `  Prefix Lock [sys/tools/pin]: [${metrics.currentHashes.systemHash}/${metrics.currentHashes.toolsHash}/${metrics.currentHashes.pinnedHash}]`
    : '  Prefix Lock [sys/tools/pin]: [pending first step]';

  const stepLabel = `${metrics.stepsObserved} step${metrics.stepsObserved === 1 ? '' : 's'}`;
  const uniqueDrifted = [...new Set(metrics.lastDriftedComponents)];
  let driftSuffix: string;
  if (metrics.withinTurnDrifts === 0 && metrics.acrossTurnDrifts === 0) {
    driftSuffix = ` (locked · ${stepLabel})`;
  } else if (uniqueDrifted.length > 0) {
    driftSuffix = ` (${stepLabel}) — warning: drifted [${uniqueDrifted.join(', ')}]`;
  } else {
    driftSuffix = ` (${stepLabel}) — warning: prefix drift detected`;
  }
  const driftLine = `  Prefix Drift: ${metrics.withinTurnDrifts} within-turn / ${metrics.acrossTurnDrifts} across-turn${driftSuffix}`;

  const replayLabel = metrics.reasoningReplay?.trim() || 'default';
  const warmLabel =
    metrics.sharedPrefixWarm === true
      ? 'warm (L3 shared-prefix active)'
      : metrics.sharedPrefixWarm === false
        ? 'cold'
        : 'n/a';
  const protocolLine = `  Reasoning Replay: ${replayLabel}  ·  Shared-Prefix Cache: ${warmLabel}`;

  return ['KV-Cache & Prefix Stability:', cacheLine, hashLine, driftLine, protocolLine].join('\n');
}

/** Formats the full `/context` (`/ctx`, `/usage`) system card text and severity tone. */
export function formatContextUsageReport(input: {
  usage: ContextUsageSnapshot;
  rules: ProjectRulesBundle;
  cacheMetrics?: TuiCacheHudMetrics | null;
}): { tone: 'info' | 'warn'; title: string; text: string } {
  const { usage: u, rules, cacheMetrics } = input;
  const barCells = 24;
  const filled = Math.min(barCells, Math.round((Math.min(100, u.percent) / 100) * barCells));
  const bar = `[${'█'.repeat(filled)}${'░'.repeat(barCells - filled)}]`;
  const rulesSummary =
    rules.files.length > 0 ? rules.files.map((f) => f.displayPath).join(', ') : 'none';

  const lines: string[] = [
    `${bar} ${u.percent}%  (${formatTokens(u.usedTokens)} / ${formatTokens(u.windowTokens)} tokens)`,
    `Active model view: ${u.activeMessages} message(s)  ·  Persisted total: ${u.totalMessages}`,
    `Compactions in session: ${u.compactionCount}  ·  Source: ${u.source === 'provider' ? 'provider-reported anchor' : 'local estimate'}`,
    `Loaded project rules (${rules.files.length}): ${rulesSummary}`,
  ];

  if (cacheMetrics) {
    lines.push('', formatCacheHudSection(cacheMetrics));
  }

  lines.push(
    '',
    'Tip: run `/compact` (or `/compact <focus>`) anytime to summarize history and free context space.',
  );

  const hasIntraTurnDrift = (cacheMetrics?.withinTurnDrifts ?? 0) > 0;
  return {
    tone: u.percent >= 85 || hasIntraTurnDrift ? 'warn' : 'info',
    title: 'Context Window Usage',
    text: lines.join('\n'),
  };
}
