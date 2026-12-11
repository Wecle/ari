import { createHash } from 'node:crypto';
import { type ToolDef, toJsonSchema, type Usage } from '@wecle/ari-kernel';

/** Default bounded LRU capacity for per-thread KV-cache prefix tracking. */
export const MAX_TRACKED_THREADS = 1024;
/** Fixed hex length of SHA-256 prefix fingerprints (64 bits, zero content leakage). */
export const PREFIX_HASH_LENGTH = 16;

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

interface TrackedThreadEntry {
  runId: string;
  snapshot: PrefixSnapshot;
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

/**
 * Bounded-LRU per-thread KV-cache prefix drift tracker.
 * Distinguishes within-Turn prefix drift (step-to-step changes within the same `runId`) from
 * across-Turn prefix drift (changes between consecutive `runId`s on the same `threadId`).
 */
export class PrefixDriftTracker {
  private readonly maxThreads: number;
  private readonly threads = new Map<string, TrackedThreadEntry>();

  constructor(maxThreads = MAX_TRACKED_THREADS) {
    this.maxThreads = Number.isFinite(maxThreads)
      ? Math.max(1, Math.floor(maxThreads))
      : MAX_TRACKED_THREADS;
  }

  observe(input: ObservePrefixInput): PrefixDriftReport {
    const snapshot: PrefixSnapshot = {
      systemHash: hashSystemPrompt(input.system),
      toolsHash: hashToolDefinitions(input.tools),
      pinnedHash: hashPinnedContexts(input.pinnedContexts),
    };

    const prev = this.threads.get(input.threadId);
    let withinTurnChanged: PrefixDimension[] = [];
    let acrossTurnChanged: PrefixDimension[] = [];

    if (prev) {
      const changed = diffSnapshots(prev.snapshot, snapshot);
      if (prev.runId === input.runId) {
        withinTurnChanged = changed;
      } else {
        acrossTurnChanged = changed;
      }
      this.threads.delete(input.threadId);
      this.threads.set(input.threadId, { runId: input.runId, snapshot });
    } else {
      this.threads.set(input.threadId, { runId: input.runId, snapshot });
      if (this.threads.size > this.maxThreads) {
        const oldest = this.threads.keys().next().value;
        if (oldest !== undefined) this.threads.delete(oldest);
      }
    }

    return {
      ...snapshot,
      withinTurnDrift: withinTurnChanged.length > 0,
      acrossTurnDrift: acrossTurnChanged.length > 0,
      withinTurnChanged,
      acrossTurnChanged,
    };
  }

  /** Number of threads currently retained in the LRU cache. */
  size(): number {
    return this.threads.size;
  }

  /** Returns the last recorded snapshot for `threadId` without modifying LRU order. */
  peek(threadId: string): Readonly<TrackedThreadEntry> | undefined {
    return this.threads.get(threadId);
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
