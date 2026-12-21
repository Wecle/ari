import type { ModelErrorCode } from './model-port';

/** Retry policy for model calls (design §8.3). Every field has the default below. */
export interface RetryConfig {
  /** Retries after the first call, so a step makes at most `maxRetries + 1` calls. */
  maxRetries?: number;
  /** Wait before the first retry; it doubles each time. */
  baseDelayMs?: number;
  /** Ceiling of the computed wait, jitter included. */
  maxDelayMs?: number;
  /** The wait varies by up to this share either way. */
  jitterRatio?: number;
  /** A `Retry-After` above this is not waited for: the step fails at once. */
  maxRetryAfterMs?: number;
  /** Wait for the first stream event before timing out (`timeout`, retryable). */
  firstEventTimeoutMs?: number;
  /**
   * Hard ceiling waiting for the first substantive model event (text, reasoning, tool call, or
   * finish), even while keep-alive `activity` heartbeats keep arriving (`timeout`, retryable).
   */
  firstOutputTimeoutMs?: number;
  /** A model stream silent for this long after the first event counts as a `timeout`. */
  idleTimeoutMs?: number;
}

export const DEFAULT_RETRY: Required<RetryConfig> = {
  maxRetries: 5,
  baseDelayMs: 1_000,
  maxDelayMs: 30_000,
  jitterRatio: 0.2,
  maxRetryAfterMs: 60_000,
  firstEventTimeoutMs: 90_000,
  firstOutputTimeoutMs: 120_000,
  /** 180s covers long reasoning pauses and gateways that buffer large tool-call JSON before flushing. */
  idleTimeoutMs: 180_000,
};

export function resolveRetry(config: RetryConfig | undefined): Required<RetryConfig> {
  const firstEventTimeoutMs = config?.firstEventTimeoutMs ?? DEFAULT_RETRY.firstEventTimeoutMs;
  const resolved: Required<RetryConfig> = {
    ...DEFAULT_RETRY,
    ...config,
    firstOutputTimeoutMs:
      config?.firstOutputTimeoutMs ??
      Math.max(DEFAULT_RETRY.firstOutputTimeoutMs, firstEventTimeoutMs),
  };
  const { maxRetries, jitterRatio } = resolved;
  const finite = [resolved.baseDelayMs, resolved.maxDelayMs, resolved.maxRetryAfterMs].every(
    (value) => Number.isFinite(value) && value >= 0,
  );
  if (
    !Number.isInteger(maxRetries) ||
    maxRetries < 0 ||
    !finite ||
    !(jitterRatio >= 0 && jitterRatio <= 1) ||
    !(Number.isFinite(resolved.firstEventTimeoutMs) && resolved.firstEventTimeoutMs > 0) ||
    !(Number.isFinite(resolved.firstOutputTimeoutMs) && resolved.firstOutputTimeoutMs > 0) ||
    !(Number.isFinite(resolved.idleTimeoutMs) && resolved.idleTimeoutMs > 0)
  ) {
    throw new Error('Invalid retry config');
  }
  return resolved;
}

const RETRYABLE: ReadonlySet<ModelErrorCode> = new Set([
  'rate_limit',
  'server',
  'timeout',
  'transport',
]);

/**
 * `context_overflow` is for reactive compaction (task 4), and `invalid_request`, `auth` and
 * `unknown` would fail the same way again.
 */
export function isRetryable(code: ModelErrorCode): boolean {
  return RETRYABLE.has(code);
}

/** Wait before retry number `attempt` (1-based): doubling, jittered either way, capped. */
export function backoffDelayMs(
  config: Required<RetryConfig>,
  attempt: number,
  random: () => number,
): number {
  const exponential = config.baseDelayMs * 2 ** (attempt - 1);
  const jitter = 1 + (random() * 2 - 1) * config.jitterRatio;
  return Math.min(exponential * jitter, config.maxDelayMs);
}
