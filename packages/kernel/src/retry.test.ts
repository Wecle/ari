import { describe, expect, it } from 'vitest';
import { backoffDelayMs, DEFAULT_RETRY, isRetryable, resolveRetry } from './retry';

describe('isRetryable', () => {
  it.each(['rate_limit', 'server', 'timeout', 'transport'] as const)('retries %s', (code) => {
    expect(isRetryable(code)).toBe(true);
  });

  it.each(['context_overflow', 'invalid_request', 'auth', 'unknown'] as const)(
    'does not retry %s',
    (code) => {
      expect(isRetryable(code)).toBe(false);
    },
  );
});

describe('backoffDelayMs', () => {
  const config = resolveRetry(undefined);

  it('doubles from one second', () => {
    const delays = [1, 2, 3, 4, 5].map((attempt) => backoffDelayMs(config, attempt, () => 0.5));
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 16_000]);
  });

  it('varies by 20% either way', () => {
    expect(backoffDelayMs(config, 1, () => 0)).toBe(800);
    expect(backoffDelayMs(config, 1, () => 0.999999)).toBeCloseTo(1_200, 1);
    expect(backoffDelayMs(config, 3, () => 0)).toBe(3_200);
  });

  it('never exceeds the ceiling, jitter included', () => {
    expect(backoffDelayMs(config, 6, () => 0.5)).toBe(30_000);
    expect(backoffDelayMs(config, 6, () => 0.999999)).toBe(30_000);
    expect(backoffDelayMs(config, 5, () => 0.999999)).toBeCloseTo(19_200, 0);
  });
});

describe('resolveRetry', () => {
  it('defaults to the values of the design', () => {
    expect(DEFAULT_RETRY).toEqual({
      maxRetries: 5,
      baseDelayMs: 1_000,
      maxDelayMs: 30_000,
      jitterRatio: 0.2,
      maxRetryAfterMs: 60_000,
      firstEventTimeoutMs: 90_000,
      firstOutputTimeoutMs: 120_000,
      idleTimeoutMs: 180_000,
    });
    expect(resolveRetry({ maxRetries: 0 }).maxRetries).toBe(0);
    expect(resolveRetry({ firstEventTimeoutMs: 150_000 }).firstOutputTimeoutMs).toBe(150_000);
    expect(
      resolveRetry({ firstEventTimeoutMs: 150_000, firstOutputTimeoutMs: 100_000 })
        .firstOutputTimeoutMs,
    ).toBe(100_000);
  });

  it.each([
    { maxRetries: -1 },
    { maxRetries: 1.5 },
    { baseDelayMs: -1 },
    { maxDelayMs: Number.NaN },
    { jitterRatio: 1.5 },
    { firstEventTimeoutMs: 0 },
    { firstOutputTimeoutMs: 0 },
    { idleTimeoutMs: 0 },
  ])('rejects %j', (config) => {
    expect(() => resolveRetry(config)).toThrow('Invalid retry config');
  });
});
