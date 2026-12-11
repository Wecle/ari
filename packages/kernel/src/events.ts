import type { UIMessage } from 'ai';
import type { ModelErrorCode, ModelFinishReason, Usage } from './model-port';
import type { Source, ToolAttachment } from './parts';

/** Why the previous step continued; `null` for the first step. */
export type Transition =
  | 'tool_results'
  | 'truncation_resume'
  | 'retry'
  | 'reactive_compaction'
  | 'input_recovery'
  | 'hook_continue'
  | 'notice_injected';

export type AgentErrorCode =
  | 'content_filter'
  | ModelErrorCode
  | 'invalid_history'
  /** A budget, retry, loopGuard or compaction setting is invalid. Nothing was sent to a model. */
  | 'invalid_config'
  | 'resolve_parts_failed'
  /** `explicitSkills` names a skill the profile does not have. Nothing was sent to a model. */
  | 'skill_not_found'
  | 'internal';

/** Closed set of reasons a Turn ends. */
export type TurnEnd =
  | { reason: 'completed' }
  | { reason: 'yielded' }
  | { reason: 'max_steps' }
  | { reason: 'budget_exceeded'; limit: 'tool_calls' | 'total_tokens' | 'wall_ms' }
  | { reason: 'aborted' }
  | { reason: 'error'; code: AgentErrorCode; message: string }
  | { reason: 'loop_detected' }
  | { reason: 'output_truncated' }
  | { reason: 'hook_blocked'; message?: string };

export interface TurnResult {
  end: TurnEnd;
  /**
   * What the provider reported. It is exactly the sum of every `step_end` usage and every
   * `compaction` event's `usage` (a summary call that finished, even if its text was unusable).
   * Never includes an estimate.
   */
  usage: Usage;
  /**
   * ESTIMATED usage of model calls that may have been billed but reported no usage (design §13):
   * a stream that failed after producing something, dropped, went idle or was aborted (also the
   * attempts of a retried step), and a summary call that did the same, `compaction.estimatedUsage`
   * included. A call refused before it streamed anything (rate limit, auth, invalid request,
   * context overflow) is not counted. Absent when there were none. Never part of `usage`.
   * The host records only this field for estimates, as a separate `usage_record`.
   */
  estimatedUsage?: Usage;
  /** Number of steps started. */
  steps: number;
}

export interface EventBase {
  runId: string;
  parentRunId?: string;
}

export type AgentEvent =
  | (EventBase & { type: 'run_start'; profile: string })
  | (EventBase & { type: 'step_start'; step: number; transition: Transition | null })
  | (EventBase & { type: 'text_delta'; step: number; text: string })
  | (EventBase & { type: 'reasoning_delta'; step: number; text: string })
  | (EventBase & { type: 'tool_input_start'; step: number; toolCallId: string; toolName: string })
  | (EventBase & { type: 'tool_input_delta'; step: number; toolCallId: string; delta: string })
  | (EventBase & { type: 'tool_input_end'; step: number; toolCallId: string })
  | (EventBase & {
      type: 'tool_call';
      step: number;
      toolCallId: string;
      toolName: string;
      input: unknown;
    })
  | (EventBase & {
      type: 'tool_progress';
      step: number;
      toolCallId: string;
      toolName?: string;
      message: string;
      progress?: number;
    })
  | (EventBase & {
      type: 'tool_result';
      step: number;
      toolCallId: string;
      toolName: string;
      content: string;
      isError: boolean;
      /** Validated; present only on a successful result that listed sources. For the user, never the model. */
      sources?: Source[];
      /** Validated; present only on a successful result that had some. Stored with the result and sent to the client as they are. */
      attachments?: ToolAttachment[];
      /** Present only on a successful result that returned `details`. Stored with the result for host/UI, never sent to the model. */
      details?: unknown;
    })
  | (EventBase & {
      type: 'step_end';
      step: number;
      usage: Usage;
      finishReason: ModelFinishReason;
      /**
       * Messages this step added to the history, complete. The host persists them. A summary
       * marker and reminders that came before the step ride along first. They are present even
       * when the step's own output is discarded (a content-filtered step, a step that failed, was
       * aborted, or ended on an unexpected exception): the summary was paid for, and a reminder the
       * model was shown is part of the prefix it answered. A reminder is dropped when no request
       * carrying it was ever sent (the Turn ended before the model call was built), since the
       * model never saw it; the summary marker is kept regardless. A step cut short by a model
       * error, an idle timeout or an abort carries, last, one assistant message with the visible
       * text and reasoning it had shown (`metadata.interrupted`: `error` or `stopped`), and none of
       * its tool parts; with no visible text it carries nothing of its own output. Not guaranteed when the consumer stops early with
       * `return()`: a generator cannot yield after that.
       */
      messages: UIMessage[];
    })
  /** Summary compaction is starting (design §7.3). Followed by a `compaction` (`level: 'summary'`) event or abort. */
  | (EventBase & {
      type: 'compaction_start';
      level: 'summary';
      /** The step about to start (or being retried, for `reactive`). */
      step: number;
      trigger: 'threshold' | 'reactive';
    })
  /** A compaction level did something (design §7). Level 1 and 2 are free; level 3 calls a model. */
  | (EventBase & {
      type: 'compaction';
      level: 'tool_result_cap';
      step: number;
      toolCallId: string;
    })
  | (EventBase & {
      type: 'compaction';
      level: 'clear_old_results';
      /** The step about to start. */
      step: number;
      /** Results (and earlier Turns' contexts) the model's view now has replaced by a placeholder. */
      cleared: number;
    })
  | (EventBase & {
      type: 'compaction';
      level: 'summary';
      /** The step about to start (or being retried, for `reactive`). */
      step: number;
      trigger: 'threshold' | 'reactive';
      /** `failed` also covers an abort after some chunks had finished (their usage is in `usage`). */
      status: 'applied' | 'failed';
      /**
       * Model calls the summary took: the part of the history being compacted that does not fit the
       * summary model's input at once goes through it a chunk at a time, in order.
       */
      chunks: number;
      /**
       * Provider usage of the summary calls (the sum over the chunks), when they reported any. The
       * host records it.
       */
      usage?: Usage;
      /**
       * Estimated usage, when a call ended without reporting any and may have been billed. For
       * information only: it is already part of `run_end.estimatedUsage`, which is what the host
       * records, so adding it again would count it twice.
       */
      estimatedUsage?: Usage;
      /** Why a summary failed. */
      reason?: string;
    })
  | (EventBase & {
      type: 'retry';
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      code: ModelErrorCode;
      /** The failed attempt's model error text. For the host's records, never for the client. */
      message: string;
    })
  | (EventBase & {
      type: 'budget_warning';
      metric: 'steps' | 'tool_calls' | 'total_tokens' | 'wall_ms';
      used: number;
      limit: number;
    })
  | (EventBase & { type: 'loop_warning'; level: 1 | 2; toolName: string; count: number })
  | (EventBase & { type: 'truncation_recovery'; attempt: number; maxAttempts: number })
  | (EventBase & {
      type: 'run_end';
      end: TurnEnd;
      usage: Usage;
      /** See `TurnResult.estimatedUsage`. */
      estimatedUsage?: Usage;
      steps: number;
    });
