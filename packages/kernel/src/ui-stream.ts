import type { FinishReason, UIMessage, UIMessageChunk } from 'ai';
import { storedOutput } from './attachments';
import type { AgentEvent, TurnEnd } from './events';
import {
  type AgentDataParts,
  type AgentMessageMetadata,
  compactionDataSchema,
  INCOMPLETE_TOOL_CALL_ERROR_TEXT,
} from './parts';

export type AgentUiChunk = UIMessageChunk<AgentMessageMetadata, AgentDataParts>;

export interface UiMessageStreamOptions {
  /** Id of the assistant message the stream builds. Default: the Turn's `runId`. */
  messageId?: string;
  /**
   * The request this stream is for. Once it aborts (the browser went away) delivery stops: the event source is
   * released with `return()` and the stream closes. Nothing is reported to the reader, who is gone.
   */
  signal?: AbortSignal;
  /**
   * What the user reads when the Turn did not complete or yield: called once with the end, and its answer is the
   * `error` chunk's text. The host writes it, so the kernel's own wording and a provider's message never reach the
   * client. A source that stops without a `run_end` counts as `{ reason: 'aborted' }`, one that throws as
   * `{ reason: 'error', code: 'internal' }`.
   */
  errorText(end: TurnEnd): string | PromiseLike<string>;
}

const finishReasonOf = (end: TurnEnd): FinishReason => {
  switch (end.reason) {
    case 'completed':
      return 'stop';
    case 'yielded':
      return 'tool-calls';
    case 'output_truncated':
      return 'length';
    case 'aborted':
      return 'other';
    default:
      return 'error';
  }
};

const isFailure = (end: TurnEnd) => end.reason !== 'completed' && end.reason !== 'yielded';

/**
 * Turns a Turn's events into the AI SDK's UI message stream, so `useChat` needs no adapter (design §10.1).
 *
 * The whole Turn is one assistant message, its steps separated by `step-start` parts (design §10.4); the stored
 * messages are one per step. Shown: text and reasoning as they arrive, tool calls and their results, the summary
 * marker a step carries (`data-compaction`), a retry (a transient `data-retry`, and `reset-step` for what the failed
 * call had shown), and the end. Not shown, because they are for the model (design §10.1): the `data-notice` and
 * `data-context` parts, and the budget, loop and truncation warnings. The provider's metadata on reasoning is not in
 * the events, so a client's message lacks it; the stored message has it.
 */
export function toUiMessageStream(
  events: AsyncIterable<AgentEvent>,
  options: UiMessageStreamOptions,
): ReadableStream<AgentUiChunk> {
  const iterator = events[Symbol.asyncIterator]();
  const translator = createTranslator(options);
  let stopped = false;
  let release: (() => void) | undefined;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    void Promise.resolve(iterator.return?.()).catch(() => {});
  };

  return new ReadableStream<AgentUiChunk>({
    start(controller) {
      const { signal } = options;
      if (!signal) return;
      const onAbort = () => {
        const wasStopped = stopped;
        stop();
        if (!wasStopped) {
          try {
            controller.close();
          } catch {
            // Already closed or errored: nothing left to deliver.
          }
        }
      };
      if (signal.aborted) onAbort();
      else {
        signal.addEventListener('abort', onAbort, { once: true });
        release = () => signal.removeEventListener('abort', onAbort);
      }
    },

    async pull(controller) {
      // Enqueue at least one chunk (or finish): a pull that adds nothing is not called again.
      while (!stopped) {
        let chunks: AgentUiChunk[];
        let over = false;
        try {
          const next = await iterator.next();
          if (stopped) return;
          if (next.done) {
            chunks = await translator.sourceEnded();
            over = true;
          } else {
            chunks = await translator.accept(next.value);
            over = translator.finished;
          }
        } catch {
          if (stopped) return;
          chunks = await translator.sourceFailed();
          over = true;
        }
        if (stopped) return;
        for (const chunk of chunks) controller.enqueue(chunk);
        if (over) {
          stopped = true;
          release?.();
          // The Turn is over: let the source go (the host's channel drops what is left).
          void Promise.resolve(iterator.return?.()).catch(() => {});
          controller.close();
          return;
        }
        if (chunks.length > 0) return;
      }
    },

    cancel() {
      release?.();
      stop();
    },
  });
}

function createTranslator(options: UiMessageStreamOptions) {
  let started = false;
  let ended = false;
  let stepOpen = false;
  /** Parts were added to the current step since it started or was last reset. */
  let dirty = false;
  const open: { text: string | null; reasoning: string | null; order: ('text' | 'reasoning')[] } = {
    text: null,
    reasoning: null,
    order: [],
  };
  let counter = 0;
  /** Tool calls shown and not yet answered. */
  const unanswered = new Set<string>();
  const streamingInputs = new Set<string>();
  /** Tool names indexed by `toolCallId`, used when a `tool_progress` event omits `toolName`. */
  const toolNames = new Map<string, string>();

  const begin = (runId: string | undefined, out: AgentUiChunk[]) => {
    if (started) return;
    started = true;
    const messageId = options.messageId ?? runId;
    out.push({
      type: 'start',
      ...(messageId === undefined ? {} : { messageId }),
      ...(runId === undefined ? {} : { messageMetadata: { turnId: runId } }),
    });
  };

  const closeOpen = (out: AgentUiChunk[]) => {
    for (const kind of open.order) {
      const id = open[kind];
      if (id !== null) {
        out.push({ type: kind === 'text' ? 'text-end' : 'reasoning-end', id });
      }
    }
    open.text = null;
    open.reasoning = null;
    open.order.length = 0;
  };

  const delta = (kind: 'text' | 'reasoning', text: string, out: AgentUiChunk[]) => {
    let id = open[kind];
    if (id === null) {
      counter += 1;
      id = `${kind}-${counter}`;
      open[kind] = id;
      open.order.push(kind);
      out.push({ type: kind === 'text' ? 'text-start' : 'reasoning-start', id });
    }
    out.push({
      type: kind === 'text' ? 'text-delta' : 'reasoning-delta',
      id,
      delta: text,
    });
    dirty = true;
  };

  /** What the client shows of the step so far is wrong: the parts it holds are dropped, the step stays open. */
  const resetStep = (out: AgentUiChunk[]) => {
    open.text = null;
    open.reasoning = null;
    open.order.length = 0;
    unanswered.clear();
    streamingInputs.clear();
    toolNames.clear();
    if (stepOpen && dirty) out.push({ type: 'reset-step' });
    dirty = false;
  };

  const closeStep = (out: AgentUiChunk[]) => {
    closeOpen(out);
    if (!stepOpen) return;
    stepOpen = false;
    dirty = false;
    unanswered.clear();
    streamingInputs.clear();
    toolNames.clear();
    out.push({ type: 'finish-step' });
  };

  const finishWith = async (end: TurnEnd, out: AgentUiChunk[]) => {
    for (const toolCallId of streamingInputs) {
      out.push({
        type: 'tool-output-error',
        toolCallId,
        errorText: INCOMPLETE_TOOL_CALL_ERROR_TEXT,
      });
    }
    closeStep(out);
    if (isFailure(end)) out.push({ type: 'error', errorText: await options.errorText(end) });
    out.push({ type: 'finish', finishReason: finishReasonOf(end) });
    ended = true;
  };

  return {
    get finished() {
      return ended;
    },

    async accept(event: AgentEvent): Promise<AgentUiChunk[]> {
      const out: AgentUiChunk[] = [];
      begin(event.runId, out);
      switch (event.type) {
        case 'step_start':
          if (stepOpen) {
            // The same step again: a retry or a reactive compaction. What the earlier attempt showed goes.
            resetStep(out);
          } else {
            stepOpen = true;
            dirty = false;
            out.push({ type: 'start-step' });
          }
          break;
        case 'text_delta':
          delta('text', event.text, out);
          break;
        case 'reasoning_delta':
          delta('reasoning', event.text, out);
          break;
        case 'tool_input_start':
          closeOpen(out);
          dirty = true;
          streamingInputs.add(event.toolCallId);
          toolNames.set(event.toolCallId, event.toolName);
          out.push({
            type: 'tool-input-start',
            toolCallId: event.toolCallId,
            toolName: event.toolName,
          });
          break;
        case 'tool_input_delta':
          if (streamingInputs.has(event.toolCallId))
            out.push({
              type: 'tool-input-delta',
              toolCallId: event.toolCallId,
              inputTextDelta: event.delta,
            });
          break;
        case 'tool_input_end':
          // AI SDK completes the input with tool-input-available, not a separate end chunk.
          break;
        case 'tool_call':
          closeOpen(out);
          streamingInputs.delete(event.toolCallId);
          unanswered.add(event.toolCallId);
          toolNames.set(event.toolCallId, event.toolName);
          dirty = true;
          out.push({
            type: 'tool-input-available',
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            input: event.input,
          });
          break;
        case 'tool_progress':
          out.push({
            type: 'data-tool-progress',
            data: {
              toolCallId: event.toolCallId,
              toolName: event.toolName ?? toolNames.get(event.toolCallId) ?? '',
              message: event.message,
              ...(event.progress !== undefined ? { progress: event.progress } : {}),
            },
            transient: true,
          });
          break;
        case 'tool_result':
          // A result for a call this stream never showed would make the client's processing throw.
          if (!unanswered.delete(event.toolCallId)) break;
          closeOpen(out);
          out.push(
            event.isError
              ? {
                  type: 'tool-output-error',
                  toolCallId: event.toolCallId,
                  errorText: event.content,
                }
              : {
                  type: 'tool-output-available',
                  toolCallId: event.toolCallId,
                  output: storedOutput(event.content, event.attachments ?? [], event.details),
                },
          );
          // Not transient: it is stored with the step, so a reloaded list shows the same sources.
          if (!event.isError && event.sources) {
            out.push({
              type: 'data-sources',
              id: event.toolCallId,
              data: { items: event.sources },
            });
          }
          break;
        case 'step_end':
          if (event.finishReason === 'content-filter') resetStep(out);
          // A partial call is display-only. Mark it failed without manufacturing executable input.
          for (const toolCallId of streamingInputs) {
            out.push({
              type: 'tool-output-error',
              toolCallId,
              errorText: INCOMPLETE_TOOL_CALL_ERROR_TEXT,
            });
          }
          closeOpen(out);
          for (const marker of compactionMarkers(event.messages)) out.push(marker);
          closeStep(out);
          break;
        case 'compaction_start':
          out.push({
            type: 'data-compaction-status',
            data: { state: 'running' },
            transient: true,
          });
          break;
        case 'compaction':
          if (event.level === 'summary') {
            out.push({
              type: 'data-compaction-status',
              data: { state: 'done' },
              transient: true,
            });
          }
          break;
        case 'retry':
          resetStep(out);
          out.push({
            type: 'data-retry',
            data: {
              attempt: event.attempt,
              maxAttempts: event.maxAttempts,
              delayMs: event.delayMs,
            },
            transient: true,
          });
          break;
        case 'run_end':
          await finishWith(event.end, out);
          break;
        default:
          // run_start, budget, loop and truncation warnings.
          break;
      }
      return out;
    },

    async sourceEnded(): Promise<AgentUiChunk[]> {
      const out: AgentUiChunk[] = [];
      begin(undefined, out);
      await finishWith({ reason: 'aborted' }, out);
      return out;
    },

    async sourceFailed(): Promise<AgentUiChunk[]> {
      const out: AgentUiChunk[] = [];
      begin(undefined, out);
      await finishWith({ reason: 'error', code: 'internal', message: '' }, out);
      return out;
    },
  };
}

/** The summary markers in a step's messages, as parts of the message the user sees. */
function compactionMarkers(messages: UIMessage[]): AgentUiChunk[] {
  const out: AgentUiChunk[] = [];
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type !== 'data-compaction') continue;
      const data = compactionDataSchema.safeParse((part as { data?: unknown }).data);
      if (data.success) out.push({ type: 'data-compaction', id: message.id, data: data.data });
    }
  }
  return out;
}
