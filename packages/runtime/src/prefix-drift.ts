import { createHash } from 'node:crypto';
import {
  activatedToolsOf,
  TOOL_SEARCH_TOOL_NAME,
  type ToolDef,
  toJsonSchema,
  type Usage,
} from '@wecle/ari-kernel';
import { isToolUIPart, type UIMessage } from 'ai';

/** Default bounded LRU capacity for per-thread KV-cache prefix tracking. */
export const MAX_TRACKED_THREADS = 1024;
/** Fixed hex length of SHA-256 prefix fingerprints (64 bits, zero content leakage). */
export const PREFIX_HASH_LENGTH = 16;
/** Default provider ephemeral KV-cache warmth TTL (5 minutes). */
export const DEFAULT_PREFIX_WARM_TTL_MS = 300_000;

export type PrefixDimension = 'system' | 'tools' | 'pinned';

export interface PrefixSnapshot {
  systemHash: string;
  toolsHash: string;
  pinnedHash: string;
}

/**
 * Zero-content sanitized KV-cache prefix drift summary.
 * Contains only 16-char SHA-256 digests, boolean flags, and closed-enum dimension names — never
 * prompt prose, message text, or tool arguments.
 */
export interface PrefixDriftReport extends PrefixSnapshot {
  withinTurnDrift: boolean;
  acrossTurnDrift: boolean;
  withinTurnChanged: PrefixDimension[];
  acrossTurnChanged: PrefixDimension[];
}

export interface ToolSummaryInput {
  name: string;
  description?: string;
  inputSchema?: unknown;
  /** Optional precomputed 16-char SHA-256 digest of the tool's definition (description + schema). */
  definitionDigest?: string;
}

export interface ObservePrefixInput {
  threadId: string;
  runId: string;
  system: string;
  tools: readonly ToolSummaryInput[];
  pinnedContexts: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
}

export interface StepTokenUsageInput {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface ThreadTokenTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface ThreadCacheSummary {
  threadId: string;
  stepsObserved: number;
  withinTurnDrifts: number;
  acrossTurnDrifts: number;
  lastDriftedComponents: readonly PrefixDimension[];
  currentHashes?: PrefixSnapshot;
  totals: ThreadTokenTotals;
  cacheHitRatio: number | null;
  lastUpdatedAtMs: number;
}

export interface PrefixDriftAggregateSummary {
  trackedThreads: number;
  stepsObserved: number;
  withinTurnDrifts: number;
  acrossTurnDrifts: number;
  totals: ThreadTokenTotals;
  cacheHitRatio: number | null;
}

interface PeekedThreadSnapshot {
  runId: string;
  snapshot: PrefixSnapshot;
}

interface TrackedThreadEntry {
  runId?: string;
  snapshot?: PrefixSnapshot;
  stepsObserved: number;
  withinTurnDrifts: number;
  acrossTurnDrifts: number;
  lastDriftedComponents: PrefixDimension[];
  totals: ThreadTokenTotals;
  lastUpdatedAtMs: number;
}

/** Computes a 16-char lowercase hex SHA-256 digest of `value`. */
export function sha256Short(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, PREFIX_HASH_LENGTH);
}

/** Deterministic JSON serialization with sorted object keys and cycle protection. */
function stableStringify(value: unknown, seen = new WeakSet<object>()): string {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'undefined') return 'undefined';
  if (typeof value === 'bigint') return JSON.stringify(`${value.toString()}n`);
  if (typeof value !== 'object') return JSON.stringify(typeof value);

  const obj = value as object;
  if (seen.has(obj)) return '"[Circular]"';
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      return `[${obj.map((item) => stableStringify(item, seen)).join(',')}]`;
    }
    if (obj instanceof Date) return JSON.stringify(obj.toISOString());
    if (obj instanceof RegExp) return JSON.stringify(obj.toString());
    const record = obj as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const child = record[key];
      if (child === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${stableStringify(child, seen)}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    seen.delete(obj);
  }
}

/** Computes the 16-char SHA-256 fingerprint of a frozen system prompt. */
export function hashSystemPrompt(system: string): string {
  return sha256Short(system);
}

/** Computes the 16-char SHA-256 digest of one tool's definition (name, description, and schema). */
export function hashToolDefinition(
  name: string,
  description?: string,
  inputSchema?: unknown,
): string {
  return sha256Short(
    stableStringify({
      name,
      description: description ?? '',
      inputSchema: inputSchema ?? null,
    }),
  );
}

/**
 * Precomputes compact, content-free definition digests for a profile's `ToolDef` list once per
 * Turn so per-step `toolsHash` computation stays O(tools) without repeating JSON-schema conversion.
 */
export function summarizeToolDefs<TCtx>(
  tools: readonly Pick<ToolDef<TCtx>, 'name' | 'description' | 'inputSchema'>[],
): Map<string, ToolSummaryInput> {
  const map = new Map<string, ToolSummaryInput>();
  for (const tool of tools) {
    let schema: unknown = null;
    try {
      schema = toJsonSchema(tool.inputSchema);
    } catch {
      schema = null;
    }
    map.set(tool.name, {
      name: tool.name,
      definitionDigest: hashToolDefinition(tool.name, tool.description, schema),
    });
  }
  return map;
}

/**
 * Computes the 16-char SHA-256 fingerprint of the ordered visible tool list and definitions.
 * Preserves tool order because reordering tools invalidates upstream KV-cache prefixes.
 */
export function hashToolDefinitions(tools: readonly ToolSummaryInput[]): string {
  const entries = tools.map((tool) => [
    tool.name,
    tool.definitionDigest ?? hashToolDefinition(tool.name, tool.description, tool.inputSchema),
  ]);
  return sha256Short(JSON.stringify(entries));
}

/**
 * Computes the 16-char SHA-256 fingerprint of the visible pinned-context key/version set.
 * Keys are sorted deterministically; only key/version identifiers are hashed, never body text.
 */
export function hashPinnedContexts(
  pinnedContexts: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): string {
  const entries: [string, string][] =
    pinnedContexts instanceof Map ? [...pinnedContexts.entries()] : Object.entries(pinnedContexts);
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return sha256Short(JSON.stringify(entries));
}

/** Computes `cacheReadTokens / inputTokens` when `inputTokens > 0`, otherwise `null`. */
export function computeCacheHitRatio(
  usage: Pick<Usage, 'inputTokens' | 'cacheReadTokens'>,
): number | null {
  if (!Number.isFinite(usage.inputTokens) || usage.inputTokens <= 0) return null;
  const cached = Number.isFinite(usage.cacheReadTokens) ? Math.max(0, usage.cacheReadTokens) : 0;
  return cached / usage.inputTokens;
}

function diffSnapshots(prev: PrefixSnapshot, next: PrefixSnapshot): PrefixDimension[] {
  const changed: PrefixDimension[] = [];
  if (prev.systemHash !== next.systemHash) changed.push('system');
  if (prev.toolsHash !== next.toolsHash) changed.push('tools');
  if (prev.pinnedHash !== next.pinnedHash) changed.push('pinned');
  return changed;
}

function sanitizeTokenDelta(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function emptyTokenTotals(): ThreadTokenTotals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
}

/**
 * Bounded-LRU per-thread KV-cache prefix drift tracker.
 * Distinguishes within-Turn prefix drift (step-to-step changes within the same `runId`) from
 * across-Turn prefix drift (changes between consecutive `runId`s on the same `threadId`) and
 * accumulates per-thread token and cache-hit metrics.
 */
export class PrefixDriftTracker {
  private readonly maxThreads: number;
  private readonly clock: () => number;
  private readonly threads = new Map<string, TrackedThreadEntry>();

  constructor(maxThreads = MAX_TRACKED_THREADS, clock: () => number = Date.now) {
    this.maxThreads = Number.isFinite(maxThreads)
      ? Math.max(1, Math.floor(maxThreads))
      : MAX_TRACKED_THREADS;
    this.clock = clock;
  }

  private evictIfNeeded(): void {
    while (this.threads.size > this.maxThreads) {
      const oldest = this.threads.keys().next().value;
      if (oldest === undefined) break;
      this.threads.delete(oldest);
    }
  }

  observe(input: ObservePrefixInput): PrefixDriftReport {
    const snapshot: PrefixSnapshot = {
      systemHash: hashSystemPrompt(input.system),
      toolsHash: hashToolDefinitions(input.tools),
      pinnedHash: hashPinnedContexts(input.pinnedContexts),
    };

    const now = this.clock();
    const prev = this.threads.get(input.threadId);
    let withinTurnChanged: PrefixDimension[] = [];
    let acrossTurnChanged: PrefixDimension[] = [];

    if (prev) {
      if (prev.snapshot !== undefined && prev.runId !== undefined) {
        const changed = diffSnapshots(prev.snapshot, snapshot);
        if (prev.runId === input.runId) {
          withinTurnChanged = changed;
        } else {
          acrossTurnChanged = changed;
        }
      }
      const drifted = withinTurnChanged.length > 0 ? withinTurnChanged : acrossTurnChanged;
      this.threads.delete(input.threadId);
      this.threads.set(input.threadId, {
        runId: input.runId,
        snapshot,
        stepsObserved: prev.stepsObserved + 1,
        withinTurnDrifts: prev.withinTurnDrifts + (withinTurnChanged.length > 0 ? 1 : 0),
        acrossTurnDrifts: prev.acrossTurnDrifts + (acrossTurnChanged.length > 0 ? 1 : 0),
        lastDriftedComponents: drifted.length > 0 ? [...drifted] : prev.lastDriftedComponents,
        totals: prev.totals,
        lastUpdatedAtMs: now,
      });
    } else {
      this.threads.set(input.threadId, {
        runId: input.runId,
        snapshot,
        stepsObserved: 1,
        withinTurnDrifts: 0,
        acrossTurnDrifts: 0,
        lastDriftedComponents: [],
        totals: emptyTokenTotals(),
        lastUpdatedAtMs: now,
      });
      this.evictIfNeeded();
    }

    return {
      ...snapshot,
      withinTurnDrift: withinTurnChanged.length > 0,
      acrossTurnDrift: acrossTurnChanged.length > 0,
      withinTurnChanged,
      acrossTurnChanged,
    };
  }

  recordStepUsage(threadId: string, usage: StepTokenUsageInput): void {
    const inputDelta = sanitizeTokenDelta(usage.inputTokens);
    const outputDelta = sanitizeTokenDelta(usage.outputTokens);
    const cacheReadDelta = sanitizeTokenDelta(usage.cacheReadTokens);
    const cacheWriteDelta = sanitizeTokenDelta(usage.cacheWriteTokens);
    const now = this.clock();

    const prev = this.threads.get(threadId);
    if (prev) {
      this.threads.delete(threadId);
      this.threads.set(threadId, {
        ...prev,
        totals: {
          inputTokens: prev.totals.inputTokens + inputDelta,
          outputTokens: prev.totals.outputTokens + outputDelta,
          cacheReadTokens: prev.totals.cacheReadTokens + cacheReadDelta,
          cacheWriteTokens: prev.totals.cacheWriteTokens + cacheWriteDelta,
        },
        lastUpdatedAtMs: now,
      });
    } else {
      this.threads.set(threadId, {
        stepsObserved: 0,
        withinTurnDrifts: 0,
        acrossTurnDrifts: 0,
        lastDriftedComponents: [],
        totals: {
          inputTokens: inputDelta,
          outputTokens: outputDelta,
          cacheReadTokens: cacheReadDelta,
          cacheWriteTokens: cacheWriteDelta,
        },
        lastUpdatedAtMs: now,
      });
      this.evictIfNeeded();
    }
  }

  /**
   * Returns a zero-PII cumulative KV-cache and prefix-drift summary for `threadId` without
   * mutating LRU eviction order.
   */
  getThreadSummary(threadId: string): ThreadCacheSummary | undefined {
    const entry = this.threads.get(threadId);
    if (!entry) return undefined;
    return {
      threadId,
      stepsObserved: entry.stepsObserved,
      withinTurnDrifts: entry.withinTurnDrifts,
      acrossTurnDrifts: entry.acrossTurnDrifts,
      lastDriftedComponents: [...entry.lastDriftedComponents],
      ...(entry.snapshot ? { currentHashes: { ...entry.snapshot } } : {}),
      totals: { ...entry.totals },
      cacheHitRatio: computeCacheHitRatio(entry.totals),
      lastUpdatedAtMs: entry.lastUpdatedAtMs,
    };
  }

  /** Aggregates cumulative drift and token/cache metrics across all currently retained threads. */
  getAggregateSummary(): PrefixDriftAggregateSummary {
    let stepsObserved = 0;
    let withinTurnDrifts = 0;
    let acrossTurnDrifts = 0;
    const totals = emptyTokenTotals();
    for (const entry of this.threads.values()) {
      stepsObserved += entry.stepsObserved;
      withinTurnDrifts += entry.withinTurnDrifts;
      acrossTurnDrifts += entry.acrossTurnDrifts;
      totals.inputTokens += entry.totals.inputTokens;
      totals.outputTokens += entry.totals.outputTokens;
      totals.cacheReadTokens += entry.totals.cacheReadTokens;
      totals.cacheWriteTokens += entry.totals.cacheWriteTokens;
    }
    return {
      trackedThreads: this.threads.size,
      stepsObserved,
      withinTurnDrifts,
      acrossTurnDrifts,
      totals,
      cacheHitRatio: computeCacheHitRatio(totals),
    };
  }

  /** Number of threads currently retained in the LRU cache. */
  size(): number {
    return this.threads.size;
  }

  /** Returns the last recorded snapshot for `threadId` without modifying LRU order. */
  peek(threadId: string): Readonly<PeekedThreadSnapshot> | undefined {
    const entry = this.threads.get(threadId);
    if (!entry || entry.runId === undefined || entry.snapshot === undefined) return undefined;
    return {
      runId: entry.runId,
      snapshot: { ...entry.snapshot },
    };
  }

  clear(): void {
    this.threads.clear();
  }
}

const DEFAULT_TRACKER_KEY = Symbol.for('ari.runtime.prefix-drift-tracker');

/** Process-scoped default `PrefixDriftTracker` shared across Turns on `globalThis`. */
export function getDefaultPrefixDriftTracker(): PrefixDriftTracker {
  const holder = globalThis as unknown as Record<symbol, PrefixDriftTracker | undefined>;
  holder[DEFAULT_TRACKER_KEY] ??= new PrefixDriftTracker(MAX_TRACKED_THREADS);
  return holder[DEFAULT_TRACKER_KEY];
}

export function resetDefaultPrefixDriftTracker(): void {
  getDefaultPrefixDriftTracker().clear();
}

interface WarmThreadEntry {
  modelKey: string;
  lastStepAtMs: number;
}

/**
 * Tracks per-session / per-model ephemeral KV-cache prefix warmth so L3 `sharedPrefix`
 * summarization reuses the live prompt prefix only while the provider cache is still warm.
 */
export class PrefixWarmthTracker {
  private readonly maxThreads: number;
  private readonly clock: () => number;
  private readonly entries = new Map<string, WarmThreadEntry>();

  constructor(maxThreads = MAX_TRACKED_THREADS, clock: () => number = Date.now) {
    this.maxThreads = Number.isFinite(maxThreads)
      ? Math.max(1, Math.floor(maxThreads))
      : MAX_TRACKED_THREADS;
    this.clock = clock;
  }

  markWarm(threadId: string, modelKey: string): void {
    const now = this.clock();
    this.entries.delete(threadId);
    this.entries.set(threadId, { modelKey, lastStepAtMs: now });
    while (this.entries.size > this.maxThreads) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  isWarm(threadId: string, modelKey: string, ttlMs = DEFAULT_PREFIX_WARM_TTL_MS): boolean {
    const entry = this.entries.get(threadId);
    if (!entry || entry.modelKey !== modelKey) return false;
    const effectiveTtl =
      typeof ttlMs === 'number' && Number.isFinite(ttlMs) ? ttlMs : DEFAULT_PREFIX_WARM_TTL_MS;
    if (effectiveTtl <= 0) return false;
    const elapsed = this.clock() - entry.lastStepAtMs;
    return elapsed >= 0 && elapsed <= effectiveTtl;
  }

  size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}

const DEFAULT_WARMTH_TRACKER_KEY = Symbol.for('ari.runtime.prefix-warmth-tracker');

export function getDefaultPrefixWarmthTracker(): PrefixWarmthTracker {
  const holder = globalThis as unknown as Record<symbol, PrefixWarmthTracker | undefined>;
  holder[DEFAULT_WARMTH_TRACKER_KEY] ??= new PrefixWarmthTracker(MAX_TRACKED_THREADS);
  return holder[DEFAULT_WARMTH_TRACKER_KEY];
}

export function resetDefaultPrefixWarmthTracker(): void {
  getDefaultPrefixWarmthTracker().clear();
}

/**
 * Computes the ordered visible tool summaries for a completed step given the profile's tools and
 * active compacted message view (accounting for `headless` interactive filtering and `tool_search`
 * deferred tool activations).
 */
export function resolveVisibleStepTools<TCtx>(
  profileTools: readonly Pick<ToolDef<TCtx>, 'name' | 'exposure' | 'interactive'>[],
  toolSummaries: ReadonlyMap<string, ToolSummaryInput>,
  activeView: readonly UIMessage[],
  headless = false,
): ToolSummaryInput[] {
  const activated = new Set<string>();
  for (const msg of activeView) {
    for (const part of msg.parts) {
      if (part.type === 'data-compaction' && typeof part.data === 'object' && part.data !== null) {
        const list = (part.data as { activatedTools?: unknown }).activatedTools;
        if (Array.isArray(list)) {
          for (const name of list) {
            if (typeof name === 'string') activated.add(name);
          }
        }
      } else if (isToolUIPart(part) && part.state === 'output-available') {
        const toolName =
          part.type === 'dynamic-tool' ? part.toolName : part.type.slice('tool-'.length);
        if (toolName === TOOL_SEARCH_TOOL_NAME) {
          for (const name of activatedToolsOf(part.output)) {
            activated.add(name);
          }
        }
      }
    }
  }

  const visible: ToolSummaryInput[] = [];
  for (const tool of profileTools) {
    if (headless && tool.interactive) continue;
    const exposure = tool.exposure ?? 'always';
    if (exposure === 'always' || (exposure === 'deferred' && activated.has(tool.name))) {
      visible.push(toolSummaries.get(tool.name) ?? { name: tool.name });
    }
  }
  return visible;
}
