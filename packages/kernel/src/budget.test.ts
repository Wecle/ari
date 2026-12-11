import { describe, expect, it } from 'vitest';
import { assertValidBudget, BudgetMeter, budgetNotice } from './budget';

const budget = { maxSteps: 10, maxToolCalls: 50, maxTotalTokens: 1_000, maxWallMs: 100_000 };
const usage = (
  over: Partial<Record<'steps' | 'toolCalls' | 'totalTokens' | 'wallMs', number>>,
) => ({
  steps: 0,
  toolCalls: 0,
  totalTokens: 0,
  wallMs: 0,
  ...over,
});

describe('BudgetMeter', () => {
  it('stays quiet below 80%', () => {
    const meter = new BudgetMeter(budget);
    expect(
      meter.check(usage({ steps: 7, toolCalls: 39, totalTokens: 799, wallMs: 79_999 })),
    ).toEqual({
      kind: 'ok',
      warnings: [],
    });
  });

  it.each([
    ['steps', { steps: 8 }, 8, 10],
    ['tool_calls', { toolCalls: 40 }, 40, 50],
    ['total_tokens', { totalTokens: 800 }, 800, 1_000],
    ['wall_ms', { wallMs: 80_000 }, 80_000, 100_000],
  ] as const)('warns at 80%% of %s, once', (metric, over, used, limit) => {
    const meter = new BudgetMeter(budget);
    expect(meter.check(usage(over))).toEqual({
      kind: 'ok',
      warnings: [{ metric, used, limit }],
    });
    expect(meter.check(usage(over))).toEqual({ kind: 'ok', warnings: [] });
  });

  it('warns about several metrics that cross in the same check', () => {
    const verdict = new BudgetMeter(budget).check(usage({ steps: 8, totalTokens: 900 }));
    expect(verdict.kind === 'ok' && verdict.warnings.map((w) => w.metric)).toEqual([
      'steps',
      'total_tokens',
    ]);
  });

  it.each([
    ['steps', { steps: 10 }],
    ['tool_calls', { toolCalls: 50 }],
    ['total_tokens', { totalTokens: 1_000 }],
    ['wall_ms', { wallMs: 100_000 }],
  ] as const)('is exceeded exactly at the limit of %s, with no warning', (metric, over) => {
    expect(new BudgetMeter(budget).check(usage(over))).toEqual({ kind: 'exceeded', metric });
  });

  it('names steps first when several limits are reached together', () => {
    const all = usage({ steps: 10, toolCalls: 50, totalTokens: 1_000, wallMs: 100_000 });
    expect(new BudgetMeter(budget).check(all)).toEqual({ kind: 'exceeded', metric: 'steps' });
  });

  it('never trips on an unlimited metric', () => {
    const meter = new BudgetMeter({ ...budget, maxWallMs: Number.POSITIVE_INFINITY });
    expect(meter.check(usage({ wallMs: 1e12 }))).toEqual({ kind: 'ok', warnings: [] });
  });
});

describe('assertValidBudget', () => {
  it('accepts positive limits, infinity included', () => {
    expect(() =>
      assertValidBudget({ ...budget, maxWallMs: Number.POSITIVE_INFINITY }),
    ).not.toThrow();
  });

  it.each([0, -1, Number.NaN])('rejects %s', (bad) => {
    expect(() => assertValidBudget({ ...budget, maxSteps: bad })).toThrow('maxSteps');
    expect(() => assertValidBudget({ ...budget, maxWallMs: bad })).toThrow('maxWallMs');
  });
});

describe('budgetNotice', () => {
  it('asks the model to wrap up and says what ran short', () => {
    const steps = budgetNotice({ metric: 'steps', used: 8, limit: 10 });
    expect(steps.kind).toBe('budget');
    expect(steps.text).toContain('尽快收尾');
    expect(steps.text).toContain('8 / 10');
    expect(budgetNotice({ metric: 'wall_ms', used: 240_000, limit: 300_000 }).text).toContain(
      '240 秒 / 300 秒',
    );
  });
});
