import type { NoticeData } from './parts';

/**
 * Thresholds count how many times in a row the same cycle of tool calls came back unchanged (design
 * §8.2). A call is its tool, its arguments and its result, so a poll that makes progress never counts.
 * Hook-denied calls (`denied: true`) are observed by tool name and denial reason so hammering a
 * forbidden tool with slightly varied inputs is still caught (P1-5).
 */
export interface LoopGuardConfig {
  /** First reminder. */
  warnAt?: number;
  /** Stronger reminder. */
  strongWarnAt?: number;
  /** Hard stop with `loop_detected`. */
  stopAt?: number;
  /** Longest cycle of calls looked for: 1 is the same call again and again, 2 is A, B, A, B. */
  maxCycleLength?: number;
  /**
   * Optional bookkeeping tool names ignored by loop detection (unless denied by `beforeToolCall`).
   * Ignored calls neither extend nor reset the observed signature window.
   */
  ignoreTools?: readonly string[];
  /**
   * Optional tool names whose successful execution resets the observed loop window (e.g. wait or
   * progress-advancing tools). Failed or denied calls never reset the window.
   */
  resetTools?: readonly string[];
}

export interface ResolvedLoopGuard {
  warnAt: number;
  strongWarnAt: number;
  stopAt: number;
  maxCycleLength: number;
  ignoreTools?: readonly string[];
  resetTools?: readonly string[];
}

export const DEFAULT_LOOP_GUARD: {
  warnAt: number;
  strongWarnAt: number;
  stopAt: number;
  maxCycleLength: number;
} = {
  warnAt: 3,
  strongWarnAt: 5,
  stopAt: 8,
  maxCycleLength: 4,
};

function validateToolNames(value: unknown, label: string): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    !value.every((name): name is string => typeof name === 'string' && name.length > 0)
  ) {
    throw new Error(`Invalid loopGuard: ${label} must be an array of non-empty strings`);
  }
  return [...new Set(value)];
}

export function resolveLoopGuard(config: LoopGuardConfig | undefined): ResolvedLoopGuard {
  const warnAt = config?.warnAt ?? DEFAULT_LOOP_GUARD.warnAt;
  const strongWarnAt = config?.strongWarnAt ?? DEFAULT_LOOP_GUARD.strongWarnAt;
  const stopAt = config?.stopAt ?? DEFAULT_LOOP_GUARD.stopAt;
  const maxCycleLength = config?.maxCycleLength ?? DEFAULT_LOOP_GUARD.maxCycleLength;
  const whole = [warnAt, strongWarnAt, stopAt, maxCycleLength].every(Number.isInteger);
  if (
    !whole ||
    warnAt < 2 ||
    !(warnAt < strongWarnAt && strongWarnAt < stopAt) ||
    maxCycleLength < 1
  ) {
    throw new Error(
      'Invalid loopGuard: need integers 2 <= warnAt < strongWarnAt < stopAt and maxCycleLength >= 1',
    );
  }
  const ignoreTools = validateToolNames(config?.ignoreTools, 'ignoreTools');
  const resetTools = validateToolNames(config?.resetTools, 'resetTools');
  return {
    warnAt,
    strongWarnAt,
    stopAt,
    maxCycleLength,
    ...(ignoreTools === undefined ? {} : { ignoreTools }),
    ...(resetTools === undefined ? {} : { resetTools }),
  };
}

export interface RecordedCall {
  toolName: string;
  input: unknown;
  result: { content: string; isError?: boolean };
  /** True when `beforeToolCall` denied this call before execution. */
  denied?: boolean;
}

export type LoopVerdict =
  | { kind: 'ok' }
  | { kind: 'warn'; level: 1 | 2; toolName: string; count: number; period: number }
  | { kind: 'stop'; toolName: string; count: number; period: number };

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return v;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(v).sort()) sorted[key] = (v as Record<string, unknown>)[key];
    return sorted;
  });
}

// cyrb53: a 53-bit string hash, plenty for telling a few dozen recent calls apart.
function hash(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

export function callSignature(call: RecordedCall): string {
  // Hook-denied calls are keyed by tool name and denial text (ignoring argument tweaks), so
  // hammering a forbidden tool with slightly varied arguments still triggers loop detection.
  if (call.denied) {
    return hash(canonical(['__denied__', call.toolName, call.result.content]));
  }
  return hash(
    canonical([call.toolName, call.input, call.result.isError === true, call.result.content]),
  );
}

/** How many times in a row the last `period` signatures repeat, counting the last block itself. */
function trailingRepeats(signatures: string[], period: number): number {
  if (signatures.length < period) return 0;
  const block = signatures.slice(-period);
  let repeats = 1;
  let end = signatures.length - period;
  while (end - period >= 0 && block.every((sig, i) => signatures[end - period + i] === sig)) {
    repeats += 1;
    end -= period;
  }
  return repeats;
}

/**
 * Tracks the tool calls of one Turn. The kernel keeps no state between Turns, so a new user
 * message starts a fresh guard.
 */
export class LoopGuard {
  private readonly signatures: string[] = [];
  private lastToolName = '';
  private level: 0 | 1 | 2 = 0;
  private readonly window: number;
  private readonly ignored: ReadonlySet<string>;
  private readonly resetOn: ReadonlySet<string>;
  private recordedLast = false;

  constructor(private readonly config: ResolvedLoopGuard) {
    this.window = config.maxCycleLength * config.stopAt;
    this.ignored = new Set(config.ignoreTools ?? []);
    this.resetOn = new Set(config.resetTools ?? []);
  }

  /** Clears the observed call history and warning level. */
  reset(): void {
    this.signatures.length = 0;
    this.lastToolName = '';
    this.level = 0;
    this.recordedLast = false;
  }

  /**
   * The calls of one step. A call repeated within the same step counts once: the model made them
   * together, before it could see any result, so only a later step can repeat it.
   */
  record(calls: RecordedCall[]): void {
    const seen = new Set<string>();
    this.recordedLast = false;
    for (const call of calls) {
      if (!call.denied) {
        if (this.ignored.has(call.toolName)) continue;
        if (call.result.isError !== true && this.resetOn.has(call.toolName)) {
          this.reset();
          continue;
        }
      }
      const signature = callSignature(call);
      this.lastToolName = call.toolName;
      this.recordedLast = true;
      if (seen.has(signature)) continue;
      seen.add(signature);
      this.signatures.push(signature);
    }
    if (this.signatures.length > this.window) {
      this.signatures.splice(0, this.signatures.length - this.window);
    }
  }

  /** Call once per step, after `record`. Each level warns once per run of repeats. */
  evaluate(): LoopVerdict {
    if (!this.recordedLast) return { kind: 'ok' };
    let count = 0;
    let period = 1;
    for (let p = 1; p <= this.config.maxCycleLength; p++) {
      const repeats = trailingRepeats(this.signatures, p);
      if (repeats > count) {
        count = repeats;
        period = p;
      }
    }
    const { warnAt, strongWarnAt, stopAt } = this.config;
    const toolName = this.lastToolName;
    if (count < warnAt) {
      this.level = 0;
      return { kind: 'ok' };
    }
    if (count >= stopAt) return { kind: 'stop', toolName, count, period };
    if (count >= strongWarnAt) {
      if (this.level >= 2) return { kind: 'ok' };
      this.level = 2;
      return { kind: 'warn', level: 2, toolName, count, period };
    }
    if (this.level >= 1) return { kind: 'ok' };
    this.level = 1;
    return { kind: 'warn', level: 1, toolName, count, period };
  }
}

function describeRepeat(count: number, period: number) {
  return period === 1
    ? `你已连续 ${count} 次用相同的参数调用同一个工具，并且每次得到的结果都一样`
    : `你已连续 ${count} 轮重复同一组 ${period} 个工具调用，并且每次得到的结果都一样`;
}

export function loopNotice(verdict: Extract<LoopVerdict, { kind: 'warn' }>): NoticeData {
  const seen = describeRepeat(verdict.count, verdict.period);
  return {
    kind: 'loop',
    text:
      verdict.level === 1
        ? `${seen}。请换一种做法，或者直接根据已有信息回答。`
        : `警告：${seen}，没有任何进展。不要再重复这个做法；请换一种方法，或者停止调用工具，直接向用户说明情况。继续重复将强制终止本轮。`,
  };
}
