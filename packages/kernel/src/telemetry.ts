import type { UIMessage } from 'ai';
import type { KernelClock } from './clock';
import type { AgentEvent } from './events';
import type { HookName } from './hooks';
import type { Usage } from './model-port';

/**
 * Telemetry never carries prompts, message text or tool arguments (design §9.1). The type says so:
 * an attribute is a number, a boolean or an `Identifier`, and an `Identifier` can only be made
 * with `identifier()`, which keeps short ASCII single-token names (run ids, tool names, error
 * codes: letters, digits and `_ . : -`, at most 64 characters) and turns anything else into a
 * placeholder. A `string`, an object or an array does not compile.
 * This is a guard against accidents, not a proof. Anything with a space, a newline, quotes or a
 * non-ASCII character comes out as the placeholder, so natural-language text (a Chinese prompt
 * has no spaces, but it is not ASCII) cannot get through, and neither can a non-ASCII tool name.
 * ASCII text of 64 characters or fewer without spaces would pass, so never wrap a prompt, a
 * message or an argument in `identifier()` on purpose.
 */
declare const identifierBrand: unique symbol;
export type Identifier = string & { readonly [identifierBrand]: true };

export const MAX_IDENTIFIER_CHARS = 64;
export const INVALID_IDENTIFIER = 'invalid_identifier';
const IDENTIFIER = new RegExp(`^[A-Za-z0-9_.:-]{1,${MAX_IDENTIFIER_CHARS}}$`);

export function identifier(value: string): Identifier {
  return (IDENTIFIER.test(value) ? value : INVALID_IDENTIFIER) as Identifier;
}

export type AttrValue = number | boolean | Identifier;
export type Attrs = { readonly [key: string]: AttrValue };

/** The three layers the kernel reports spans for. */
export type SpanName = 'turn' | 'step' | 'tool_call';
export type EventName =
  | 'retry'
  | 'compaction'
  | 'budget_warning'
  | 'loop_warning'
  | 'truncation_recovery'
  | 'hook_error';

export interface TelemetrySpan {
  end(attrs?: Attrs): void;
}

/**
 * Where the kernel reports timings and counts. A sink that throws is ignored (design §3.3): it can
 * never fail a Turn. Every span the kernel opens is ended, also when the Turn aborts.
 */
export interface TelemetrySink {
  span(name: SpanName, attrs: Attrs): TelemetrySpan;
  event(name: EventName, attrs: Attrs): void;
}

const NOOP_SPAN: TelemetrySpan = { end() {} };

/** The default: reports nothing. */
export const nullTelemetry: TelemetrySink = {
  span: () => NOOP_SPAN,
  event() {},
};

type Base = { runId: string; parentRunId?: string };

const discardedSteps = new WeakSet<object>();

/**
 * Marks a `step_end` as the report of a step whose output was thrown away, even though its model
 * call finished and was billed (an abort during its tools, an exception after it). Telemetry then
 * records the Step as discarded. The mark is on the event object, not in the event: the events
 * hosts receive keep their shape.
 */
export function markDiscarded<T extends AgentEvent>(event: T): T {
  discardedSteps.add(event);
  return event;
}

/** What a tool call ended as, as far as telemetry is concerned. */
export type ToolOutcome = 'ok' | 'error' | 'yielded' | 'aborted';

export interface ToolCallTelemetry {
  start(call: { step: number; toolCallId: string; toolName: string }): {
    end(result: { outcome: ToolOutcome; resultChars: number; capped: boolean }): void;
  };
}

const usageAttrs = (prefix: string, usage: Usage): Attrs => ({
  [`${prefix}input_tokens`]: usage.inputTokens,
  [`${prefix}output_tokens`]: usage.outputTokens,
  [`${prefix}cache_read_tokens`]: usage.cacheReadTokens,
  [`${prefix}cache_write_tokens`]: usage.cacheWriteTokens,
  [`${prefix}reasoning_tokens`]: usage.reasoningTokens,
});

/** Characters of text and reasoning in assistant messages: a size, never the content. */
function outputChars(messages: UIMessage[]): number {
  let chars = 0;
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    for (const part of message.parts) {
      if (part.type === 'text' || part.type === 'reasoning') chars += part.text.length;
    }
  }
  return chars;
}

interface OpenStep {
  span: TelemetrySpan;
  step: number;
  startedAt: number;
  attempts: number;
  lastTransition: Identifier;
}

/**
 * Turns the event stream of one Turn into spans (Turn, Step) and events, and hands out the tool
 * call spans. Every sink call is guarded, so a broken sink changes nothing about the Turn.
 */
export class TurnTelemetry implements ToolCallTelemetry {
  private turn: { span: TelemetrySpan; startedAt: number } | null = null;
  private current: OpenStep | null = null;
  private readonly runId: Identifier;
  private readonly parentRunId: Identifier | undefined;
  private nextModel: Identifier | undefined;

  constructor(
    private readonly sink: TelemetrySink,
    private readonly clock: KernelClock,
    base: Base,
  ) {
    this.runId = identifier(base.runId);
    this.parentRunId = base.parentRunId === undefined ? undefined : identifier(base.parentRunId);
  }

  private guarded(work: () => void) {
    try {
      work();
    } catch {
      // A sink must not be able to fail a Turn (design §3.3).
    }
  }

  private open(name: SpanName, attrs: Attrs): TelemetrySpan {
    let span: TelemetrySpan = NOOP_SPAN;
    this.guarded(() => {
      span = this.sink.span(name, attrs);
    });
    return span;
  }

  private close(span: TelemetrySpan, attrs: Attrs) {
    this.guarded(() => span.end(attrs));
  }

  private emit(name: EventName, attrs: Attrs) {
    this.guarded(() => this.sink.event(name, attrs));
  }

  private get ids(): Attrs {
    return {
      run_id: this.runId,
      ...(this.parentRunId === undefined ? {} : { parent_run_id: this.parentRunId }),
    };
  }

  /**
   * The model label of the step that starts next (design §9.1). It is not an event field, so the
   * events hosts receive keep their shape. `undefined` means the step is reported without a model.
   */
  nextStepModel(label: string | undefined) {
    this.nextModel = label === undefined ? undefined : identifier(label);
  }

  observe(event: AgentEvent) {
    switch (event.type) {
      case 'run_start':
        this.turn = {
          span: this.open('turn', { ...this.ids, profile: identifier(event.profile) }),
          startedAt: this.clock.now(),
        };
        break;
      case 'step_start':
        if (this.current?.step === event.step) {
          // The same step starting again: a retry, or a retry after a reactive summary.
          this.current.attempts += 1;
          this.current.lastTransition = identifier(event.transition ?? 'none');
          break;
        }
        this.endStep('discarded');
        this.current = {
          span: this.open('step', {
            ...this.ids,
            step: event.step,
            transition: identifier(event.transition ?? 'none'),
            ...(this.nextModel === undefined ? {} : { model: this.nextModel }),
          }),
          step: event.step,
          startedAt: this.clock.now(),
          attempts: 1,
          lastTransition: identifier(event.transition ?? 'none'),
        };
        break;
      case 'step_end':
        this.endStep(
          event.finishReason === 'error' ||
            event.finishReason === 'content-filter' ||
            discardedSteps.has(event)
            ? 'discarded'
            : 'finished',
          {
            finish_reason: identifier(event.finishReason),
            messages: event.messages.length,
            output_chars: outputChars(event.messages),
            ...usageAttrs('', event.usage),
          },
        );
        break;
      case 'compaction':
        this.emit('compaction', {
          ...this.ids,
          level: identifier(event.level),
          step: event.step,
          ...(event.level === 'tool_result_cap'
            ? { tool_call_id: identifier(event.toolCallId) }
            : {}),
          ...(event.level === 'clear_old_results' ? { cleared: event.cleared } : {}),
          ...(event.level === 'summary'
            ? {
                trigger: identifier(event.trigger),
                status: identifier(event.status),
                chunks: event.chunks,
                ...(event.usage ? usageAttrs('', event.usage) : {}),
                ...(event.estimatedUsage ? usageAttrs('estimated_', event.estimatedUsage) : {}),
              }
            : {}),
        });
        break;
      case 'retry':
        this.emit('retry', {
          ...this.ids,
          step: this.current?.step ?? 0,
          attempt: event.attempt,
          max_attempts: event.maxAttempts,
          delay_ms: event.delayMs,
          code: identifier(event.code),
        });
        break;
      case 'budget_warning':
        this.emit('budget_warning', {
          ...this.ids,
          metric: identifier(event.metric),
          used: event.used,
          limit: event.limit,
        });
        break;
      case 'loop_warning':
        this.emit('loop_warning', {
          ...this.ids,
          level: event.level,
          tool_name: identifier(event.toolName),
          count: event.count,
        });
        break;
      case 'truncation_recovery':
        this.emit('truncation_recovery', {
          ...this.ids,
          attempt: event.attempt,
          max_attempts: event.maxAttempts,
        });
        break;
      case 'run_end':
        this.endStep('discarded');
        this.endTurn(event);
        break;
      default:
        break;
    }
  }

  /** A hook failed. Only the hook and the kind of error are recorded, never its message. */
  hookError(hook: HookName, error: unknown) {
    this.emit('hook_error', {
      ...this.ids,
      hook: identifier(hook),
      error_name: identifier(error instanceof Error ? error.name : typeof error),
    });
  }

  start(call: { step: number; toolCallId: string; toolName: string }) {
    const startedAt = this.clock.now();
    const span = this.open('tool_call', {
      ...this.ids,
      step: call.step,
      tool_call_id: identifier(call.toolCallId),
      tool_name: identifier(call.toolName),
    });
    let ended = false;
    return {
      end: (result: { outcome: ToolOutcome; resultChars: number; capped: boolean }) => {
        if (ended) return;
        ended = true;
        this.close(span, {
          outcome: identifier(result.outcome),
          result_chars: result.resultChars,
          capped: result.capped,
          duration_ms: this.clock.now() - startedAt,
        });
      },
    };
  }

  /** The consumer stopped early: nothing may be left open. */
  abandon() {
    this.endStep('abandoned');
    if (this.turn) {
      const { span, startedAt } = this.turn;
      this.turn = null;
      this.close(span, {
        end_reason: identifier('abandoned'),
        duration_ms: this.clock.now() - startedAt,
      });
    }
  }

  private endStep(outcome: 'finished' | 'discarded' | 'abandoned', attrs: Attrs = {}) {
    const open = this.current;
    if (!open) return;
    this.current = null;
    this.close(open.span, {
      outcome: identifier(outcome),
      attempts: open.attempts,
      last_transition: open.lastTransition,
      duration_ms: this.clock.now() - open.startedAt,
      ...attrs,
    });
  }

  private endTurn(event: Extract<AgentEvent, { type: 'run_end' }>) {
    if (!this.turn) return;
    const { span, startedAt } = this.turn;
    this.turn = null;
    const { end } = event;
    this.close(span, {
      end_reason: identifier(end.reason),
      ...(end.reason === 'error' ? { error_code: identifier(end.code) } : {}),
      ...(end.reason === 'budget_exceeded' ? { budget_limit: identifier(end.limit) } : {}),
      steps: event.steps,
      duration_ms: this.clock.now() - startedAt,
      ...usageAttrs('', event.usage),
      ...(event.estimatedUsage ? usageAttrs('estimated_', event.estimatedUsage) : {}),
    });
  }
}
