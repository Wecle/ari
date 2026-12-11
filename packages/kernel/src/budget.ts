import type { AgentEvent } from './events';
import type { NoticeData } from './parts';

/** Per-Turn limits, supplied by the host (design §8.1). Cross-Turn quotas live in the host. */
export interface Budget {
  /** Completed steps. A retried model call is not a step. */
  maxSteps: number;
  /** Tool calls the model made (executed or answered with an error); cut-off ones are not counted. */
  maxToolCalls: number;
  /** Per step `input + output` as the provider reports it, summed over the Turn. */
  maxTotalTokens: number;
  /**
   * From `run_start`, so retry waits count. Checked between steps and before every retry wait, so
   * one model call (up to the idle timeout) can still run past it.
   */
  maxWallMs: number;
}

/** Share of a limit at which the model is told to wrap up. */
export const BUDGET_WARNING_RATIO = 0.8;

export type BudgetMetric = Extract<AgentEvent, { type: 'budget_warning' }>['metric'];

export function assertValidBudget(budget: Budget): void {
  for (const [key, value] of Object.entries(budget)) {
    if (typeof value !== 'number' || Number.isNaN(value) || value <= 0) {
      throw new Error(`Invalid budget: ${key} must be a positive number`);
    }
  }
}

export interface BudgetUsage {
  steps: number;
  toolCalls: number;
  totalTokens: number;
  wallMs: number;
}

const METRICS: { metric: BudgetMetric; used: keyof BudgetUsage; limit: keyof Budget }[] = [
  { metric: 'steps', used: 'steps', limit: 'maxSteps' },
  { metric: 'tool_calls', used: 'toolCalls', limit: 'maxToolCalls' },
  { metric: 'total_tokens', used: 'totalTokens', limit: 'maxTotalTokens' },
  { metric: 'wall_ms', used: 'wallMs', limit: 'maxWallMs' },
];

export type BudgetVerdict =
  | { kind: 'exceeded'; metric: BudgetMetric }
  | { kind: 'ok'; warnings: { metric: BudgetMetric; used: number; limit: number }[] };

/**
 * Checked between two steps (design §8.1). Reaching a limit is a hard stop and wins over any
 * warning, since no further step is coming to read it. A metric warns once per Turn.
 */
export class BudgetMeter {
  private readonly warned = new Set<BudgetMetric>();

  constructor(private readonly budget: Budget) {}

  check(usage: BudgetUsage): BudgetVerdict {
    for (const { metric, used, limit } of METRICS) {
      if (usage[used] >= this.budget[limit]) return { kind: 'exceeded', metric };
    }
    const warnings: { metric: BudgetMetric; used: number; limit: number }[] = [];
    for (const { metric, used, limit } of METRICS) {
      if (this.warned.has(metric)) continue;
      if (usage[used] >= this.budget[limit] * BUDGET_WARNING_RATIO) {
        this.warned.add(metric);
        warnings.push({ metric, used: usage[used], limit: this.budget[limit] });
      }
    }
    return { kind: 'ok', warnings };
  }
}

const LABELS: Record<BudgetMetric, string> = {
  steps: '步数',
  tool_calls: '工具调用次数',
  total_tokens: 'token 用量',
  wall_ms: '耗时',
};

function amount(metric: BudgetMetric, value: number) {
  return metric === 'wall_ms' ? `${Math.round(value / 1000)} 秒` : String(Math.round(value));
}

export function budgetNotice(warning: {
  metric: BudgetMetric;
  used: number;
  limit: number;
}): NoticeData {
  const { metric, used, limit } = warning;
  return {
    kind: 'budget',
    text: `预算提醒：本轮的${LABELS[metric]}已用 ${amount(metric, used)} / ${amount(metric, limit)}，即将用尽。请尽快收尾：不要再做不必要的探索，直接给出最终回答。`,
  };
}
