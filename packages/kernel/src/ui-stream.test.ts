import { readUIMessageStream, type UIMessage, type UIMessageChunk } from 'ai';
import { describe, expect, it } from 'vitest';
import type { AgentEvent, TurnEnd } from './events';
import { toolProgressDataSchema } from './parts';
import { type FakeClock, fakeClock } from './testing/fake-clock';
import { run, setup, stepEnds } from './testing/harness';
import { call, finish, say, think, usage } from './testing/scripted-model';
import { toUiMessageStream, type UiMessageStreamOptions } from './ui-stream';

const errorText: UiMessageStreamOptions['errorText'] = (end) => `host says: ${end.reason}`;

async function* fromEvents(events: AgentEvent[]): AsyncGenerator<AgentEvent> {
  for (const event of events) yield event;
}

function streamOf<T>(items: T[]): ReadableStream<T> {
  return new ReadableStream({
    start(controller) {
      for (const item of items) controller.enqueue(item);
      controller.close();
    },
  });
}

async function readAll<T>(stream: ReadableStream<T>): Promise<T[]> {
  const out: T[] = [];
  const reader = stream.getReader();
  for (;;) {
    const next = await reader.read();
    if (next.done) return out;
    out.push(next.value);
  }
}

const chunksOf = (events: AgentEvent[], options: Partial<UiMessageStreamOptions> = {}) =>
  readAll(toUiMessageStream(fromEvents(events), { errorText, ...options }));

/** What a client builds from the chunks (`useChat` uses the same processing), and the errors it was told of. */
async function assemble(chunks: UIMessageChunk[]) {
  const errors: string[] = [];
  let message: UIMessage | undefined;
  for await (const snapshot of readUIMessageStream({
    stream: streamOf(chunks),
    onError: (error) => errors.push((error as Error).message),
  })) {
    message = snapshot;
  }
  return { message: message as UIMessage, errors };
}

/**
 * The provider's metadata is not in the event stream, and the client gives a reasoning part an id of its own;
 * everything else must match what the host stores.
 */
function withoutMetadata(parts: UIMessage['parts']) {
  return parts.map((part) => {
    const { providerMetadata, callProviderMetadata, ...rest } = part as Record<string, unknown>;
    void providerMetadata;
    void callProviderMetadata;
    if (rest.type === 'reasoning') delete rest.id;
    return rest;
  });
}

/** Persisted steps as the one message the stream builds: a step-start before each step's parts. */
const mergedSteps = (events: AgentEvent[]) =>
  stepEnds(events).flatMap((end) =>
    end.messages
      .filter((message) => message.role === 'assistant')
      .flatMap((message) => [{ type: 'step-start' }, ...withoutMetadata(message.parts)]),
  );

const types = (chunks: UIMessageChunk[]) => chunks.map((chunk) => chunk.type);

function retryAfterWait(clock: FakeClock) {
  return (event: AgentEvent) => {
    if (event.type === 'retry') queueMicrotask(() => clock.advance(event.delayMs));
  };
}

describe('toUiMessageStream', () => {
  it('turns a text answer into one message: start, a step, the text, finish', async () => {
    const { input } = setup([[say('你'), say('好'), finish('stop', usage(3, 2))]]);
    const { events } = await run(input);
    const chunks = await chunksOf(events);

    expect(chunks).toEqual([
      { type: 'start', messageId: 'run-1', messageMetadata: { turnId: 'run-1' } },
      { type: 'start-step' },
      { type: 'text-start', id: 'text-1' },
      { type: 'text-delta', id: 'text-1', delta: '你' },
      { type: 'text-delta', id: 'text-1', delta: '好' },
      { type: 'text-end', id: 'text-1' },
      { type: 'finish-step' },
      { type: 'finish', finishReason: 'stop' },
    ]);
  });

  it('uses the message id the caller asks for', async () => {
    const { input } = setup([[say('a'), finish()]]);
    const { events } = await run(input);
    const chunks = await chunksOf(events, { messageId: 'chosen' });
    expect(chunks[0]).toMatchObject({ type: 'start', messageId: 'chosen' });
  });

  it('rebuilds the stored steps: reasoning, text, a tool call with its result, and a second step', async () => {
    const { input } = setup([
      [
        think('先想一想'),
        say('我来查一下'),
        call('c1', 'echo', { q: 'x' }),
        finish('tool-calls', usage(10, 5)),
      ],
      [think('结果有了', 'r1'), say('完成', 't1'), finish('stop', usage(20, 8))],
    ]);
    const { events } = await run(input);
    const { message, errors } = await assemble(await chunksOf(events));

    expect(errors).toEqual([]);
    expect(message.id).toBe('run-1');
    expect(message.role).toBe('assistant');
    expect(withoutMetadata(message.parts)).toEqual(mergedSteps(events));
    expect(message.parts.map((part) => part.type)).toEqual([
      'step-start',
      'reasoning',
      'text',
      'tool-echo',
      'step-start',
      'reasoning',
      'text',
    ]);
  });

  it('keeps an active sentence intact when asynchronous reasoning summary deltas arrive mid-sentence', async () => {
    const { input } = setup([
      [
        say('原节点现在查', 'msg-1'),
        think('**Using card**', 'rs-1'),
        say('不到了，我把这段的生成卡补在这里。', 'msg-1'),
        call('c1', 'echo', { q: '1-03' }),
        finish('tool-calls', usage(10, 5)),
      ],
      [say('补上了！', 'msg-2'), finish('stop', usage(15, 4))],
    ]);
    const { events } = await run(input);
    const { message, errors } = await assemble(await chunksOf(events));

    expect(errors).toEqual([]);
    expect(withoutMetadata(message.parts)).toEqual(mergedSteps(events));
    const textParts = message.parts.filter(
      (part): part is Extract<UIMessage['parts'][number], { type: 'text' }> => part.type === 'text',
    );
    expect(textParts.map((part) => part.text)).toEqual([
      '原节点现在查不到了，我把这段的生成卡补在这里。',
      '补上了！',
    ]);
  });

  it('carries a failed tool call as an error result', async () => {
    const { input } = setup([
      [call('c1', 'no_such_tool', {}), finish('tool-calls')],
      [say('ok'), finish()],
    ]);
    const { events } = await run(input);
    const chunks = await chunksOf(events);

    expect(chunks.find((chunk) => chunk.type === 'tool-output-error')).toMatchObject({
      toolCallId: 'c1',
    });
    const { message } = await assemble(chunks);
    expect(withoutMetadata(message.parts)).toEqual(mergedSteps(events));
    expect(message.parts[1]).toMatchObject({ type: 'tool-no_such_tool', state: 'output-error' });
  });

  it('leaves a call the user has to answer open, and ends without an error', async () => {
    const { input } = setup([
      [call('q1', 'ask_user', { question: '要哪种？' }), finish('tool-calls')],
    ]);
    const { events } = await run(input);
    const chunks = await chunksOf(events);

    expect(types(chunks)).not.toContain('error');
    expect(chunks.at(-1)).toEqual({ type: 'finish', finishReason: 'tool-calls' });
    const { message } = await assemble(chunks);
    expect(withoutMetadata(message.parts)).toEqual(mergedSteps(events));
    expect(message.parts[1]).toMatchObject({ type: 'tool-ask_user', state: 'input-available' });
  });

  it('drops what a retried call had shown, keeps the step, and tells the client about the retry', async () => {
    const clock = fakeClock();
    const { input } = setup(
      [
        [think('  '), { type: 'error', code: 'rate_limit', message: 'slow down' }],
        [say('好的'), finish()],
      ],
      { clock },
    );
    const { events } = await run(input, retryAfterWait(clock));
    const chunks = await chunksOf(events);

    expect(chunks.filter((chunk) => chunk.type === 'start-step')).toHaveLength(1);
    expect(chunks.filter((chunk) => chunk.type === 'reset-step')).toHaveLength(1);
    // The client drops what it shows when it is told of the retry, not only when the next attempt starts.
    expect(types(chunks).indexOf('reset-step')).toBeLessThan(types(chunks).indexOf('data-retry'));
    expect(chunks.find((chunk) => chunk.type === 'data-retry')).toEqual({
      type: 'data-retry',
      data: { attempt: 1, maxAttempts: 5, delayMs: expect.any(Number) },
      transient: true,
    });
    const { message } = await assemble(chunks);
    expect(withoutMetadata(message.parts)).toEqual(mergedSteps(events));
    expect(message.parts.map((part) => part.type)).toEqual(['step-start', 'text']);
  });

  it('keeps the error text of a retry out of the browser stream', async () => {
    const clock = fakeClock();
    const { input } = setup(
      [
        [{ type: 'error', code: 'rate_limit', message: 'PROVIDER-SECRET quota detail' }],
        [say('好的'), finish()],
      ],
      { clock },
    );
    const { events } = await run(input, retryAfterWait(clock));
    expect(events.find((e) => e.type === 'retry')).toMatchObject({
      message: 'PROVIDER-SECRET quota detail',
    });
    const chunks = await chunksOf(events);
    expect(JSON.stringify(chunks)).not.toContain('PROVIDER-SECRET');
    const retry = chunks.find((chunk) => chunk.type === 'data-retry');
    expect(retry && 'data' in retry ? Object.keys(retry.data as object).sort() : []).toEqual([
      'attempt',
      'delayMs',
      'maxAttempts',
    ]);
  });

  it('drops what an attempt showed when the same step starts again without a retry (a reactive compaction)', async () => {
    const base = { runId: 'run-1' };
    const chunks = await chunksOf([
      { type: 'step_start', ...base, step: 1, transition: null },
      { type: 'text_delta', ...base, step: 1, text: '写到一半' },
      { type: 'step_start', ...base, step: 1, transition: 'reactive_compaction' },
      { type: 'text_delta', ...base, step: 1, text: '重新写' },
      { type: 'run_end', ...base, end: { reason: 'completed' }, usage: usage(0, 0), steps: 1 },
    ]);
    expect(types(chunks).filter((type) => type === 'start-step')).toHaveLength(1);
    expect(types(chunks).filter((type) => type === 'reset-step')).toHaveLength(1);
    const { message, errors } = await assemble(chunks);
    expect(errors).toEqual([]);
    expect(withoutMetadata(message.parts)).toEqual([
      { type: 'step-start' },
      { type: 'text', text: '重新写', state: 'done' },
    ]);
  });

  it('shows nothing of an input recovery: no retry data, no reset of a step that had shown nothing', async () => {
    const base = { runId: 'run-1' };
    const chunks = await chunksOf([
      { type: 'step_start', ...base, step: 1, transition: null },
      { type: 'step_start', ...base, step: 1, transition: 'input_recovery' },
      { type: 'text_delta', ...base, step: 1, text: '好' },
      { type: 'run_end', ...base, end: { reason: 'completed' }, usage: usage(0, 0), steps: 1 },
    ]);
    expect(types(chunks).filter((type) => type === 'start-step')).toHaveLength(1);
    expect(types(chunks)).not.toContain('reset-step');
    expect(types(chunks)).not.toContain('data-retry');
  });

  it('does not reset a step that has shown nothing', async () => {
    const base = { runId: 'run-1' };
    const chunks = await chunksOf([
      { type: 'step_start', ...base, step: 1, transition: null },
      { type: 'step_start', ...base, step: 1, transition: 'retry' },
      { type: 'run_end', ...base, end: { reason: 'completed' }, usage: usage(0, 0), steps: 1 },
    ]);
    expect(types(chunks)).toEqual(['start', 'start-step', 'finish-step', 'finish']);
  });

  it('ends a text part before the tool call that follows it, and before a marker', async () => {
    const base = { runId: 'run-1' };
    const chunks = await chunksOf([
      { type: 'step_start', ...base, step: 1, transition: null },
      { type: 'text_delta', ...base, step: 1, text: '我来查' },
      { type: 'tool_call', ...base, step: 1, toolCallId: 'c', toolName: 'echo', input: {} },
      { type: 'text_delta', ...base, step: 1, text: '好了' },
      {
        type: 'step_end',
        ...base,
        step: 1,
        usage: usage(1, 1),
        finishReason: 'stop',
        messages: [
          {
            id: 'marker-1',
            role: 'user',
            parts: [
              {
                type: 'data-compaction',
                data: { summary: '摘要', firstKeptMessageId: 'm3', activatedTools: [] },
              },
            ],
          },
        ],
      },
      { type: 'run_end', ...base, end: { reason: 'completed' }, usage: usage(1, 1), steps: 1 },
    ]);
    expect(types(chunks)).toEqual([
      'start',
      'start-step',
      'text-start',
      'text-delta',
      'text-end',
      'tool-input-available',
      'text-start',
      'text-delta',
      'text-end',
      'data-compaction',
      'finish-step',
      'finish',
    ]);
  });

  it('never lets a transient part into the message', async () => {
    const clock = fakeClock();
    const { input } = setup(
      [[{ type: 'error', code: 'server', message: 'x' }], [say('ok'), finish()]],
      {
        clock,
      },
    );
    const { events } = await run(input, retryAfterWait(clock));
    const { message } = await assemble(await chunksOf(events));
    expect(message.parts.some((part) => part.type === 'data-retry')).toBe(false);
  });

  it('ignores events that are not for the user', async () => {
    const base = { runId: 'run-1' };
    const chunks = await chunksOf([
      { type: 'run_start', ...base, profile: 'p' },
      { type: 'compaction', ...base, level: 'tool_result_cap', step: 1, toolCallId: 'c' },
      { type: 'compaction', ...base, level: 'clear_old_results', step: 1, cleared: 2 },
      { type: 'budget_warning', ...base, metric: 'steps', used: 8, limit: 10 },
      { type: 'loop_warning', ...base, level: 1, toolName: 'echo', count: 3 },
      { type: 'truncation_recovery', ...base, attempt: 1, maxAttempts: 2 },
      { type: 'run_end', ...base, end: { reason: 'completed' }, usage: usage(0, 0), steps: 0 },
    ]);
    expect(types(chunks)).toEqual(['start', 'finish']);
  });

  it('ignores a result for a call it never showed, and a second result for one it did', async () => {
    const base = { runId: 'run-1' };
    const result = (toolCallId: string): AgentEvent => ({
      type: 'tool_result',
      ...base,
      step: 1,
      toolCallId,
      toolName: 'echo',
      content: 'out',
      isError: false,
    });
    const chunks = await chunksOf([
      { type: 'step_start', ...base, step: 1, transition: null },
      result('unknown'),
      { type: 'tool_call', ...base, step: 1, toolCallId: 'c', toolName: 'echo', input: {} },
      result('c'),
      result('c'),
      { type: 'run_end', ...base, end: { reason: 'completed' }, usage: usage(0, 0), steps: 1 },
    ]);
    expect(chunks.filter((chunk) => chunk.type === 'tool-output-available')).toEqual([
      { type: 'tool-output-available', toolCallId: 'c', output: 'out' },
    ]);
    const { errors } = await assemble(chunks);
    expect(errors).toEqual([]);
  });

  it('streams tool_progress as a transient data-tool-progress chunk and keeps it out of the message', async () => {
    const base = { runId: 'run-1' };
    const chunks = await chunksOf([
      { type: 'step_start', ...base, step: 1, transition: null },
      { type: 'tool_call', ...base, step: 1, toolCallId: 'c', toolName: 'slow', input: {} },
      { type: 'tool_progress', ...base, step: 1, toolCallId: 'c', message: '50%', progress: 0.5 },
      { type: 'run_end', ...base, end: { reason: 'completed' }, usage: usage(0, 0), steps: 1 },
    ]);
    expect(chunks).toContainEqual({
      type: 'data-tool-progress',
      data: { toolCallId: 'c', toolName: 'slow', message: '50%', progress: 0.5 },
      transient: true,
    });
    const { message } = await assemble(chunks);
    expect(message.parts.some((part) => part.type === 'data-tool-progress')).toBe(false);
  });

  it('enforces normalized 0..1 progress bounds in toolProgressDataSchema', () => {
    const base = { toolCallId: 'c1', toolName: 'analyze_video', message: '处理中…' };
    expect(toolProgressDataSchema.safeParse(base).success).toBe(true);
    for (const progress of [0, 0.5, 1]) {
      expect(toolProgressDataSchema.safeParse({ ...base, progress }).success).toBe(true);
    }
    for (const progress of [
      -0.1,
      1.01,
      50,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      expect(toolProgressDataSchema.safeParse({ ...base, progress }).success).toBe(false);
    }
  });

  it('streams compaction_start and summary compaction end as transient data-compaction-status chunks', async () => {
    const base = { runId: 'run-1' };
    const chunks = await chunksOf([
      { type: 'compaction_start', ...base, level: 'summary', step: 1, trigger: 'threshold' },
      {
        type: 'compaction',
        ...base,
        level: 'summary',
        step: 1,
        trigger: 'threshold',
        status: 'applied',
        chunks: 1,
        usage: usage(10, 5),
      },
      { type: 'step_start', ...base, step: 1, transition: null },
      { type: 'text_delta', ...base, step: 1, text: 'ok' },
      { type: 'run_end', ...base, end: { reason: 'completed' }, usage: usage(10, 5), steps: 1 },
    ]);
    expect(chunks.filter((chunk) => chunk.type === 'data-compaction-status')).toEqual([
      { type: 'data-compaction-status', data: { state: 'running' }, transient: true },
      { type: 'data-compaction-status', data: { state: 'done' }, transient: true },
    ]);
    const { message } = await assemble(chunks);
    expect(message.parts.some((part) => part.type === 'data-compaction-status')).toBe(false);
  });

  describe('the hidden and the compacted parts (design §10.1)', () => {
    const base = { runId: 'run-1' };
    const marker: UIMessage = {
      id: 'marker-1',
      role: 'user',
      parts: [
        {
          type: 'data-compaction',
          data: { summary: '摘要', firstKeptMessageId: 'm3', activatedTools: ['t1'] },
        },
      ],
    };
    const notice: UIMessage = {
      id: 'notice-1',
      role: 'user',
      parts: [{ type: 'data-notice', data: { kind: 'budget', text: '请尽快收尾' } }],
    };
    const withContext: UIMessage = {
      id: 'u-1',
      role: 'user',
      parts: [
        { type: 'data-context', data: { text: '协作区概要' } },
        { type: 'text', text: '你好' },
      ],
    };
    const events = (messages: UIMessage[]): AgentEvent[] => [
      { type: 'step_start', ...base, step: 1, transition: null },
      {
        type: 'step_end',
        ...base,
        step: 1,
        usage: usage(1, 1),
        finishReason: 'stop',
        messages,
      },
      { type: 'run_end', ...base, end: { reason: 'completed' }, usage: usage(1, 1), steps: 1 },
    ];

    it('shows the compaction marker with its stored data', async () => {
      const chunks = await chunksOf(events([marker]));
      expect(chunks).toContainEqual({
        type: 'data-compaction',
        id: 'marker-1',
        data: { summary: '摘要', firstKeptMessageId: 'm3', activatedTools: ['t1'] },
      });
      const { message } = await assemble(chunks);
      expect(message.parts).toContainEqual({
        type: 'data-compaction',
        id: 'marker-1',
        data: { summary: '摘要', firstKeptMessageId: 'm3', activatedTools: ['t1'] },
      });
    });

    it('never sends the notices or the turn context the model was given', async () => {
      const chunks = await chunksOf(events([notice, withContext]));
      const text = JSON.stringify(chunks);
      expect(text).not.toContain('请尽快收尾');
      expect(text).not.toContain('协作区概要');
      expect(types(chunks).some((type) => type === 'data-notice' || type === 'data-context')).toBe(
        false,
      );
    });

    it('shows a marker that rides a step_end with no step open (a discarded step)', async () => {
      const chunks = await chunksOf([
        {
          type: 'step_end',
          ...base,
          step: 1,
          usage: usage(1, 1),
          finishReason: 'error',
          messages: [marker],
        },
        { type: 'run_end', ...base, end: { reason: 'aborted' }, usage: usage(1, 1), steps: 1 },
      ]);
      expect(types(chunks)).toEqual(['start', 'data-compaction', 'error', 'finish']);
    });
  });

  describe('how a Turn ends', () => {
    const base = { runId: 'run-1' };
    const ended = (end: TurnEnd): AgentEvent[] => [
      { type: 'step_start', ...base, step: 1, transition: null },
      { type: 'text_delta', ...base, step: 1, text: '写到一半' },
      { type: 'run_end', ...base, end, usage: usage(0, 0), steps: 1 },
    ];

    it.each<TurnEnd>([
      { reason: 'aborted' },
      { reason: 'error', code: 'auth', message: 'sk-secret rejected by api.provider.example' },
      { reason: 'max_steps' },
      { reason: 'budget_exceeded', limit: 'total_tokens' },
      { reason: 'loop_detected' },
      { reason: 'output_truncated' },
      { reason: 'hook_blocked', message: 'blocked by moderation' },
    ])('says so with the host’s words, not the kernel’s: $reason', async (end) => {
      const chunks = await chunksOf(ended(end));

      expect(chunks.filter((chunk) => chunk.type === 'error')).toEqual([
        { type: 'error', errorText: `host says: ${end.reason}` },
      ]);
      expect(chunks.at(-1)).toEqual({
        type: 'finish',
        finishReason:
          end.reason === 'output_truncated'
            ? 'length'
            : end.reason === 'aborted'
              ? 'other'
              : 'error',
      });
      // The step the text was in is closed before the error, so the message is well formed.
      expect(types(chunks).slice(-4)).toEqual(['text-end', 'finish-step', 'error', 'finish']);
      const text = JSON.stringify(chunks);
      expect(text).not.toContain('sk-secret');
      expect(text).not.toContain('moderation');
      const { message, errors } = await assemble(chunks);
      expect(errors).toEqual([`host says: ${end.reason}`]);
      expect(message.parts.map((part) => part.type)).toEqual(['step-start', 'text']);
    });

    it('hands the host the end it is asked about, and waits for its answer', async () => {
      const seen: TurnEnd[] = [];
      const chunks = await chunksOf(ended({ reason: 'max_steps' }), {
        errorText: async (end) => {
          seen.push(end);
          await Promise.resolve();
          return '已达步数上限';
        },
      });
      expect(seen).toEqual([{ reason: 'max_steps' }]);
      expect(chunks).toContainEqual({ type: 'error', errorText: '已达步数上限' });
    });

    it.each<[TurnEnd, string]>([
      [{ reason: 'completed' }, 'stop'],
      [{ reason: 'yielded' }, 'tool-calls'],
    ])('ends %j without an error', async (end, finishReason) => {
      const chunks = await chunksOf(ended(end));
      expect(types(chunks)).not.toContain('error');
      expect(chunks.at(-1)).toEqual({ type: 'finish', finishReason });
    });

    it('reports a stream that stops without run_end as an abnormal end', async () => {
      const chunks = await chunksOf(ended({ reason: 'completed' }).slice(0, 2));
      expect(chunks.filter((chunk) => chunk.type === 'error')).toEqual([
        { type: 'error', errorText: 'host says: aborted' },
      ]);
      expect(types(chunks).slice(-4)).toEqual(['text-end', 'finish-step', 'error', 'finish']);
    });

    it('reports an event source that throws without passing its message on', async () => {
      async function* broken(): AsyncGenerator<AgentEvent> {
        yield { type: 'run_start', ...base, profile: 'p' };
        throw new Error('connection string postgres://secret');
      }
      const chunks = await readAll(toUiMessageStream(broken(), { errorText }));
      expect(chunks.filter((chunk) => chunk.type === 'error')).toEqual([
        { type: 'error', errorText: 'host says: error' },
      ]);
      expect(JSON.stringify(chunks)).not.toContain('postgres');
    });

    it('is a well formed, empty message when there were no events at all', async () => {
      const chunks = await chunksOf([]);
      expect(types(chunks)).toEqual(['start', 'error', 'finish']);
    });
  });

  describe('stopping delivery', () => {
    /** An event source the test feeds by hand, that records whether it was released. */
    function source() {
      const queue: AgentEvent[] = [];
      let wake: (() => void) | undefined;
      let released = 0;
      let nexts = 0;
      const iterable: AsyncIterable<AgentEvent> = {
        [Symbol.asyncIterator]: () => ({
          async next() {
            nexts += 1;
            while (queue.length === 0 && released === 0) {
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
            }
            const value = queue.shift();
            return value ? { done: false, value } : { done: true, value: undefined };
          },
          async return() {
            released += 1;
            wake?.();
            return { done: true, value: undefined };
          },
        }),
      };
      return {
        iterable,
        push(event: AgentEvent) {
          queue.push(event);
          wake?.();
        },
        released: () => released,
        nexts: () => nexts,
      };
    }
    const runStart: AgentEvent = { type: 'run_start', runId: 'run-1', profile: 'p' };
    const delta = (text: string): AgentEvent => ({
      type: 'text_delta',
      runId: 'run-1',
      step: 1,
      text,
    });

    it('releases the events and closes when the request goes away', async () => {
      const src = source();
      const controller = new AbortController();
      const reader = toUiMessageStream(src.iterable, {
        errorText,
        signal: controller.signal,
      }).getReader();
      src.push(runStart);
      src.push(delta('hi'));
      expect((await reader.read()).value).toMatchObject({ type: 'start' });

      controller.abort();
      const rest: UIMessageChunk[] = [];
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        rest.push(next.value);
      }

      expect(src.released()).toBe(1);
      expect(types(rest)).not.toContain('error');
      const reads = src.nexts();
      src.push(delta('late'));
      for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
      expect(src.nexts()).toBe(reads);
    });

    it('stops at once when the signal is already aborted', async () => {
      const src = source();
      const controller = new AbortController();
      controller.abort();
      const chunks = await readAll(
        toUiMessageStream(src.iterable, { errorText, signal: controller.signal }),
      );
      expect(chunks).toEqual([]);
      expect(src.released()).toBe(1);
    });

    it('releases the events when the reader cancels', async () => {
      const src = source();
      const reader = toUiMessageStream(src.iterable, { errorText }).getReader();
      src.push(runStart);
      await reader.read();
      await reader.cancel();
      expect(src.released()).toBe(1);
    });

    it('releases the events once the Turn has ended', async () => {
      const src = source();
      src.push({
        type: 'run_end',
        runId: 'run-1',
        end: { reason: 'completed' },
        usage: usage(0, 0),
        steps: 0,
      });
      await readAll(toUiMessageStream(src.iterable, { errorText }));
      expect(src.released()).toBe(1);
    });
  });
});

describe('streamed tool arguments', () => {
  it('exposes partial JSON before validation and uses one id through result and history, including reused provider ids', async () => {
    const inputText = '{"q":"雨夜\\n街口"}';
    const { input } = setup([
      [call('c1', 'echo', { q: 'old' }), finish('tool-calls')],
      [
        { type: 'tool-input-start', toolCallId: 'c1', toolName: 'echo' },
        { type: 'tool-input-delta', toolCallId: 'c1', delta: inputText.slice(0, 9) },
        { type: 'tool-input-delta', toolCallId: 'c1', delta: inputText.slice(9) },
        { type: 'tool-input-end', toolCallId: 'c1' },
        call('c1', 'echo', { q: '雨夜\n街口' }),
        finish('tool-calls'),
      ],
      [say('done'), finish()],
    ]);
    const { events } = await run(input);
    const chunks = await chunksOf(events);
    const start = chunks.find((chunk) => chunk.type === 'tool-input-start');
    expect(start).toBeDefined();
    expect(start?.toolCallId).not.toBe('c1');
    expect(
      chunks.filter((chunk) => chunk.type === 'tool-input-delta').map((chunk) => chunk.toolCallId),
    ).toEqual([start?.toolCallId, start?.toolCallId]);
    const snapshots: UIMessage[] = [];
    for await (const message of readUIMessageStream({ stream: streamOf(chunks) }))
      snapshots.push(structuredClone(message));
    expect(
      snapshots.some((message) =>
        message.parts.some(
          (part) => 'state' in part && part.state === 'input-streaming' && part.input !== undefined,
        ),
      ),
    ).toBe(true);
    const { message, errors } = await assemble(chunks);
    expect(errors).toEqual([]);
    expect(withoutMetadata(message.parts)).toEqual(mergedSteps(events));
  });

  it('keeps an interrupted partial input readable but never executes or persists it', async () => {
    const { input } = setup([
      [
        { type: 'tool-input-start', toolCallId: 'c1', toolName: 'echo' },
        { type: 'tool-input-delta', toolCallId: 'c1', delta: '{"q":"写到一半' },
        { type: 'error', code: 'transport', message: 'lost connection' },
      ],
    ]);
    const { events } = await run(input);
    expect(events.some((event) => event.type === 'tool_call' || event.type === 'tool_result')).toBe(
      false,
    );
    const { message } = await assemble(await chunksOf(events));
    expect(message.parts).toContainEqual(
      expect.objectContaining({
        type: 'tool-echo',
        state: 'output-error',
        input: { q: '写到一半' },
      }),
    );
    expect(JSON.stringify(mergedSteps(events))).not.toContain('写到一半');
  });

  it('withdraws previews when the provider filters the step', async () => {
    const { input } = setup([
      [
        { type: 'tool-input-start', toolCallId: 'c1', toolName: 'echo' },
        { type: 'tool-input-delta', toolCallId: 'c1', delta: '{"q":"filtered' },
        finish('content-filter'),
      ],
    ]);
    const { events } = await run(input);
    const { message } = await assemble(await chunksOf(events));
    expect(message.parts.some((part) => part.type === 'tool-echo')).toBe(false);
  });
});

describe('interleaved tool input', () => {
  it('keeps separate partial inputs and clears all of them on reset-step', async () => {
    const base = { runId: 'run-interleaved', step: 1 };
    const chunks = await chunksOf([
      { type: 'step_start', ...base, transition: null },
      { type: 'tool_input_start', ...base, toolCallId: 'a', toolName: 'first' },
      { type: 'tool_input_start', ...base, toolCallId: 'b', toolName: 'second' },
      { type: 'tool_input_delta', ...base, toolCallId: 'a', delta: '{"text":"甲' },
      { type: 'tool_input_delta', ...base, toolCallId: 'b', delta: '{"text":"乙' },
      { type: 'step_start', ...base, transition: 'retry' },
      { type: 'tool_input_start', ...base, toolCallId: 'c', toolName: 'first' },
      { type: 'tool_input_delta', ...base, toolCallId: 'c', delta: '{"text":"重写"}' },
      { type: 'tool_call', ...base, toolCallId: 'c', toolName: 'first', input: { text: '重写' } },
      {
        type: 'tool_result',
        ...base,
        toolCallId: 'c',
        toolName: 'first',
        content: 'ok',
        isError: false,
      },
      {
        type: 'run_end',
        runId: base.runId,
        end: { reason: 'completed' },
        usage: usage(0, 0),
        steps: 1,
      },
    ]);
    const snapshots: UIMessage[] = [];
    for await (const message of readUIMessageStream({ stream: streamOf(chunks) }))
      snapshots.push(structuredClone(message));
    expect(
      snapshots.some(
        (message) =>
          message.parts.some(
            (part) =>
              'toolCallId' in part &&
              part.toolCallId === 'a' &&
              'input' in part &&
              (part.input as { text?: string })?.text === '甲',
          ) &&
          message.parts.some(
            (part) =>
              'toolCallId' in part &&
              part.toolCallId === 'b' &&
              'input' in part &&
              (part.input as { text?: string })?.text === '乙',
          ),
      ),
    ).toBe(true);
    expect(
      snapshots
        .at(-1)
        ?.parts.filter((part) => 'toolCallId' in part)
        .map((part) => 'toolCallId' in part && part.toolCallId),
    ).toEqual(['c']);
  });
});
