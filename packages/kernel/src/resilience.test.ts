import { type ModelMessage, TypeValidationError, type UIMessage } from 'ai';
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it, vi } from 'vitest';
import { fromAiSdk } from './ai-sdk';
import type { AgentEvent } from './events';
import { assertValidHistory } from './messages';
import type { ModelStreamEvent } from './model-port';
import { noticeDataSchema } from './parts';
import { runTurn } from './run-turn';
import { type FakeClock, fakeClock } from './testing/fake-clock';
import {
  type Ctx,
  echo,
  ROOMY_BUDGET,
  run,
  setup,
  stepEnds,
  text,
  transitions,
  types,
} from './testing/harness';
import { call, finish, hangingStream, say, thenHang, think, usage } from './testing/scripted-model';
import type { ToolDef } from './tools';

const only = <T extends AgentEvent['type']>(events: AgentEvent[], type: T) =>
  events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type);

const budget = (over: Partial<typeof ROOMY_BUDGET>) => ({ ...ROOMY_BUDGET, ...over });

/** A step that calls `echo` `perStep` times with arguments no other call shares. */
const toolStep = (i: number, perStep = 1, tokens = usage()) => [
  ...Array.from({ length: perStep }, (_, k) => call(`c${i}-${k}`, 'echo', { q: `${i}-${k}` })),
  finish('tool-calls', tokens),
];

const textOf = (message: ModelMessage | undefined) => {
  const content = message?.content;
  if (typeof content === 'string') return content;
  return (content ?? []).flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');
};

type Chunk =
  Awaited<ReturnType<MockLanguageModelV4['doStream']>>['stream'] extends ReadableStream<infer T>
    ? T
    : never;

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Lets every retry wait run out at once: the timer is set while the consumer handles the event. */
const advanceOnRetry = (clock: FakeClock) => (event: AgentEvent) => {
  if (event.type === 'retry') queueMicrotask(() => clock.advance(event.delayMs));
};

function controlledStream() {
  const queue: ModelStreamEvent[] = [];
  let wake: (() => void) | undefined;
  return {
    push(event: ModelStreamEvent) {
      queue.push(event);
      wake?.();
    },
    stream: {
      [Symbol.asyncIterator]: () => ({
        async next(): Promise<IteratorResult<ModelStreamEvent>> {
          while (queue.length === 0) await new Promise<void>((resolve) => (wake = resolve));
          return { done: false, value: queue.shift() as ModelStreamEvent };
        },
        return: async () => ({ done: true as const, value: undefined }),
      }),
    },
  };
}

const failure = (code: Extract<ModelStreamEvent, { type: 'error' }>['code'], message = 'nope') =>
  ({ type: 'error', code, message }) satisfies ModelStreamEvent;

describe('budget', () => {
  it('stops at maxSteps without another model call, and exactly then', async () => {
    const { model, input } = setup([toolStep(1), toolStep(2), toolStep(3), toolStep(4)], {
      profile: { budget: budget({ maxSteps: 3 }) },
    });
    const { events, result } = await run(input);

    expect(result.end).toEqual({ reason: 'max_steps' });
    expect(model.requests).toHaveLength(3);
    expect(result.steps).toBe(3);
    expect(transitions(events)).toEqual([null, 'tool_results', 'tool_results']);
    // The last step's output is kept, and the history it leaves is valid.
    expect(stepEnds(events)).toHaveLength(3);
    assertValidHistory([input.userMessage, ...stepEnds(events).flatMap((e) => e.messages)]);
    // 80% of 3 steps is 2.4: the limit is reached before a warning could be read.
    expect(only(events, 'budget_warning')).toEqual([]);
  });

  it('warns once at 80%, tells the next step to wrap up, and persists the reminder', async () => {
    const scripts = Array.from({ length: 10 }, (_, i) => toolStep(i + 1));
    const { model, input } = setup(scripts, { profile: { budget: budget({ maxSteps: 10 }) } });
    const { events, result } = await run(input);

    expect(only(events, 'budget_warning')).toMatchObject([{ metric: 'steps', used: 8, limit: 10 }]);
    expect(result.end).toEqual({ reason: 'max_steps' });
    expect(model.requests).toHaveLength(10);
    expect(transitions(events)).toEqual([
      null,
      ...Array(7).fill('tool_results'),
      'notice_injected',
      'tool_results',
    ]);

    // The step after the warning sees the reminder as the last, hidden user message...
    const reminded = model.requests[8]?.messages.at(-1);
    expect(reminded?.role).toBe('user');
    expect(textOf(reminded)).toContain('尽快收尾');
    expect(textOf(model.requests[7]?.messages.at(-1))).not.toContain('尽快收尾');
    // ...once: the step after that still carries the stored one and no second one is added.
    const mentions = (i: number) =>
      model.requests[i]?.messages.filter((m) => textOf(m).includes('预算提醒')).length;
    expect([mentions(8), mentions(9)]).toEqual([1, 1]);

    // It is written down with the next step's messages, before that step's own message.
    const [notice, assistant] = stepEnds(events)[8]?.messages ?? [];
    expect(notice).toEqual({
      id: expect.any(String),
      role: 'user',
      metadata: { turnId: 'run-1' },
      parts: [{ type: 'data-notice', data: { kind: 'budget', text: expect.any(String) } }],
    });
    const part = notice?.parts[0];
    expect(part?.type === 'data-notice' && noticeDataSchema.safeParse(part.data).success).toBe(
      true,
    );
    expect(assistant?.role).toBe('assistant');

    // system and tools never change within the session (design §13).
    expect(new Set(model.requests.map((r) => r.system)).size).toBe(1);
    expect(new Set(model.requests.map((r) => JSON.stringify(r.tools))).size).toBe(1);

    // Replaying the stored history gives the model exactly the prefix it saw (design §13).
    const lastSeen = model.requests[9]?.messages ?? [];
    const persisted = stepEnds(events).flatMap((e) => e.messages);
    const next = setup([[say('next'), finish()]], {
      history: [input.userMessage, ...persisted],
      userMessage: text('u2', 'user', 'and then?'),
    });
    await run(next.input);
    expect(next.model.requests[0]?.messages.slice(0, lastSeen.length)).toEqual(lastSeen);
  });

  it('stops at maxToolCalls, overshooting by less than one step', async () => {
    const { model, input } = setup(
      [toolStep(1, 2), toolStep(2, 2), toolStep(3, 2), toolStep(4, 2)],
      {
        profile: { budget: budget({ maxToolCalls: 5 }) },
      },
    );
    const { events, result } = await run(input);

    expect(only(events, 'budget_warning')).toMatchObject([
      { metric: 'tool_calls', used: 4, limit: 5 },
    ]);
    expect(result.end).toEqual({ reason: 'budget_exceeded', limit: 'tool_calls' });
    expect(model.requests).toHaveLength(3);
    const executed = only(events, 'tool_result').length;
    expect(executed).toBe(6);
    expect(executed).toBeLessThan(5 + 2);
  });

  it('stops at maxTotalTokens, overshooting by at most one step', async () => {
    const tokens = usage(30, 10);
    const { model, input } = setup(
      [
        toolStep(1, 1, tokens),
        toolStep(2, 1, tokens),
        toolStep(3, 1, tokens),
        toolStep(4, 1, tokens),
      ],
      {
        profile: { budget: budget({ maxTotalTokens: 100 }) },
      },
    );
    const { events, result } = await run(input);

    expect(only(events, 'budget_warning')).toMatchObject([
      { metric: 'total_tokens', used: 80, limit: 100 },
    ]);
    expect(result.end).toEqual({ reason: 'budget_exceeded', limit: 'total_tokens' });
    expect(model.requests).toHaveLength(3);
    const total = result.usage.inputTokens + result.usage.outputTokens;
    expect(total).toBe(120);
    // The limit is checked between steps, so only the last step may carry the Turn past it.
    const lastStep = 40;
    expect(total - lastStep).toBeLessThan(100);
    expect(total).toBeLessThanOrEqual(
      100 - 1 + lastStep + input.profile.limits.maxOutputTokensPerStep,
    );
  });

  it('stops at maxWallMs, counting from the start of the Turn', async () => {
    const clock = fakeClock(5_000);
    let advanced = false;
    const slow: ToolDef<Ctx> = {
      ...echo,
      name: 'echo',
      async execute() {
        clock.advance(200);
        return { content: 'ok' };
      },
    };
    const { model, input } = setup([toolStep(1), toolStep(2), toolStep(3)], {
      clock,
      tools: [slow],
      profile: {
        budget: budget({ maxWallMs: 1_000 }),
        resolveParts: (messages) => {
          // Time spent before the first model call counts.
          if (!advanced) clock.advance(700);
          advanced = true;
          return messages;
        },
      },
    });
    const { events, result } = await run(input);

    // 700 ms before the first call + 200 ms of tool = 900 ms: warned. Step 2 reaches 1100 ms.
    expect(only(events, 'budget_warning')).toMatchObject([
      { metric: 'wall_ms', used: 900, limit: 1_000 },
    ]);
    expect(result.end).toEqual({ reason: 'budget_exceeded', limit: 'wall_ms' });
    expect(model.requests).toHaveLength(2);
  });

  it('puts the warnings of several metrics into one reminder message', async () => {
    const { model, input } = setup(
      Array.from({ length: 5 }, (_, i) => toolStep(i + 1)),
      { profile: { budget: budget({ maxSteps: 5, maxToolCalls: 5 }) } },
    );
    const { events, result } = await run(input);

    expect(only(events, 'budget_warning').map((w) => w.metric)).toEqual(['steps', 'tool_calls']);
    const reminder = model.requests[4]?.messages.at(-1);
    expect(reminder?.role).toBe('user');
    expect(Array.isArray(reminder?.content) && reminder.content).toHaveLength(2);
    // Steps are named first when both limits are reached together.
    expect(result.end).toEqual({ reason: 'max_steps' });
  });

  it('lets a final answer or a yield on the last allowed step stand', async () => {
    const done = await run(
      setup([toolStep(1), [say('done'), finish()]], {
        profile: { budget: budget({ maxSteps: 2 }) },
      }).input,
    );
    expect(done.result.end).toEqual({ reason: 'completed' });

    const asked = await run(
      setup([[call('c1', 'ask_user', { question: '?' }), finish('tool-calls')]], {
        profile: { budget: budget({ maxSteps: 1 }) },
      }).input,
    );
    expect(asked.result.end).toEqual({ reason: 'yielded' });
  });

  it('still saves a reminder with a step whose output was discarded, but not the output', async () => {
    const scripts = [
      ...Array.from({ length: 4 }, (_, i) => toolStep(i + 1)),
      [say('x'), finish('content-filter')],
    ];
    const { events, result } = await run(
      setup(scripts, { profile: { budget: budget({ maxSteps: 5 }) } }).input,
    );
    expect(only(events, 'budget_warning')).toHaveLength(1);
    expect(result.end).toMatchObject({ reason: 'error' });
    // The reminder was in front of the step the model refused to answer; it is saved so that the
    // history the host replays matches what the model was shown. The discarded text is not.
    const last = stepEnds(events).at(-1);
    expect(last?.messages.map((m) => m.role)).toEqual(['user']);
    expect(last?.messages[0]?.parts[0]?.type).toBe('data-notice');
  });

  it.each([0, -1, Number.NaN])(
    'rejects a budget limit of %s before any model call',
    async (bad) => {
      const { model, input } = setup([[finish()]], {
        profile: { budget: budget({ maxSteps: bad }) },
      });
      const { result } = await run(input);
      expect(result.end).toMatchObject({ reason: 'error', code: 'invalid_config' });
      expect(result.end).toMatchObject({ message: expect.stringContaining('maxSteps') });
      expect(model.requests).toHaveLength(0);
    },
  );
});

describe('loop detection', () => {
  const same = (i: number) => [call(`c${i}`, 'echo', { q: 'same' }), finish('tool-calls')];

  it('reminds at 3, reminds harder at 5 and stops at 8 identical calls', async () => {
    const { model, input } = setup(Array.from({ length: 9 }, (_, i) => same(i + 1)));
    const { events, result } = await run(input);

    expect(result.end).toEqual({ reason: 'loop_detected' });
    expect(model.requests).toHaveLength(8);
    expect(stepEnds(events)).toHaveLength(8);
    expect(only(events, 'loop_warning')).toMatchObject([
      { level: 1, toolName: 'echo', count: 3 },
      { level: 2, toolName: 'echo', count: 5 },
    ]);
    expect(transitions(events)).toEqual([
      null,
      'tool_results',
      'tool_results',
      'notice_injected',
      'tool_results',
      'notice_injected',
      'tool_results',
      'tool_results',
    ]);
    expect(textOf(model.requests[3]?.messages.at(-1))).toContain('连续 3 次');
    expect(textOf(model.requests[5]?.messages.at(-1))).toContain('警告');
    const [notice] = stepEnds(events)[3]?.messages ?? [];
    expect(notice?.parts[0]).toMatchObject({ type: 'data-notice', data: { kind: 'loop' } });
    // The hard stop keeps the output of the last step and leaves a valid history.
    assertValidHistory([input.userMessage, ...stepEnds(events).flatMap((e) => e.messages)]);
  });

  it('does not count a call whose result keeps changing', async () => {
    let n = 0;
    const counter: ToolDef<Ctx> = {
      ...echo,
      name: 'counter',
      async execute() {
        return { content: `count ${++n}` };
      },
    };
    const scripts = [
      ...Array.from({ length: 12 }, (_, i) => [
        call(`c${i}`, 'counter', { q: 'same' }),
        finish('tool-calls'),
      ]),
      [say('done'), finish()],
    ];
    const { events, result } = await run(setup(scripts, { tools: [counter] }).input);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(only(events, 'loop_warning')).toEqual([]);
  });

  it('does not count different calls that happen to return the same result', async () => {
    const constant: ToolDef<Ctx> = {
      ...echo,
      name: 'constant',
      execute: async () => ({ content: 'ok' }),
    };
    const scripts = [
      ...Array.from({ length: 12 }, (_, i) => [
        call(`c${i}`, 'constant', { q: `${i}` }),
        finish('tool-calls'),
      ]),
      [say('done'), finish()],
    ];
    const { events, result } = await run(setup(scripts, { tools: [constant] }).input);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(only(events, 'loop_warning')).toEqual([]);
  });

  it('counts the same call failing the same way', async () => {
    const failing: ToolDef<Ctx> = {
      ...echo,
      name: 'failing',
      execute: async () => ({ content: 'nope', isError: true }),
    };
    const scripts = [
      ...Array.from({ length: 3 }, (_, i) => [
        call(`c${i}`, 'failing', { q: 'x' }),
        finish('tool-calls'),
      ]),
      [say('giving up'), finish()],
    ];
    const { events } = await run(setup(scripts, { tools: [failing] }).input);
    expect(only(events, 'loop_warning')).toMatchObject([{ level: 1, count: 3 }]);

    const unknown = await run(
      setup([
        ...Array.from({ length: 3 }, (_, i) => [call(`u${i}`, 'ghost', {}), finish('tool-calls')]),
        [say('giving up'), finish()],
      ]).input,
    );
    expect(only(unknown.events, 'loop_warning')).toMatchObject([{ toolName: 'ghost', count: 3 }]);
  });

  it('spots two calls alternating only after several rounds', async () => {
    const A = [call('a', 'echo', { q: 'a' }), finish('tool-calls')];
    const B = [call('b', 'echo', { q: 'b' }), finish('tool-calls')];
    const rounds = (n: number) => Array.from({ length: n }, () => [A, B]).flat();

    // Two rounds are not a loop.
    const brief = await run(setup([...rounds(2), [say('done'), finish()]]).input);
    expect(brief.result.end).toEqual({ reason: 'completed' });
    expect(only(brief.events, 'loop_warning')).toEqual([]);

    // Three are worth a reminder; eight stop the Turn.
    const { model, input } = setup([...rounds(9), [say('never'), finish()]]);
    const { events, result } = await run(input);
    expect(only(events, 'loop_warning')).toMatchObject([
      { level: 1, count: 3 },
      { level: 2, count: 5 },
    ]);
    expect(result.end).toEqual({ reason: 'loop_detected' });
    expect(model.requests).toHaveLength(16);
  });

  it('counts identical calls made together in one step once, so the model gets a step to react', async () => {
    const together = (i: number) => [
      call(`a${i}`, 'echo', { q: 'x' }),
      call(`b${i}`, 'echo', { q: 'x' }),
      call(`c${i}`, 'echo', { q: 'x' }),
      finish('tool-calls'),
    ];
    // One step of three identical calls is not yet a repeat.
    const once = await run(setup([together(1), [say('done'), finish()]]).input);
    expect(only(once.events, 'loop_warning')).toEqual([]);
    expect(once.result.end).toEqual({ reason: 'completed' });

    // The same step three times in a row is: one reminder after the third, a stop after the eighth.
    const { model, input } = setup(Array.from({ length: 9 }, (_, i) => together(i)));
    const { events, result } = await run(input);
    expect(only(events, 'loop_warning')).toMatchObject([
      { level: 1, count: 3 },
      { level: 2, count: 5 },
    ]);
    expect(result.end).toEqual({ reason: 'loop_detected' });
    expect(model.requests).toHaveLength(8);
  });

  it('takes the thresholds from the host', async () => {
    const { model, input } = setup(
      Array.from({ length: 6 }, (_, i) => same(i + 1)),
      {
        profile: { loopGuard: { warnAt: 2, strongWarnAt: 3, stopAt: 4 } },
      },
    );
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'loop_detected' });
    expect(model.requests).toHaveLength(4);
  });

  it('lets a budget limit reached on the same step win', async () => {
    const { result } = await run(
      setup(
        Array.from({ length: 9 }, (_, i) => same(i + 1)),
        {
          profile: { budget: budget({ maxSteps: 8 }) },
        },
      ).input,
    );
    expect(result.end).toEqual({ reason: 'max_steps' });
  });

  it('rejects invalid thresholds before any model call', async () => {
    const { model, input } = setup([[finish()]], {
      profile: { loopGuard: { warnAt: 5, strongWarnAt: 4 } },
    });
    const { result } = await run(input);
    expect(result.end).toMatchObject({ reason: 'error', code: 'invalid_config' });
    expect(model.requests).toHaveLength(0);
  });
});

describe('retry', () => {
  it('runs the same step again, tells the consumer, and marks the step as a retry', async () => {
    const clock = fakeClock();
    const { model, input } = setup([[failure('server', 'overloaded')], [say('ok'), finish()]], {
      clock,
    });
    const { events, result } = await run(input, advanceOnRetry(clock));

    expect(types(events)).toEqual([
      'run_start',
      'step_start',
      'retry',
      'step_start',
      'text_delta',
      'step_end',
      'run_end',
    ]);
    expect(only(events, 'retry')).toMatchObject([
      { attempt: 1, maxAttempts: 5, delayMs: 1_000, code: 'server', message: 'overloaded' },
    ]);
    expect(only(events, 'step_start').map((e) => e.step)).toEqual([1, 1]);
    expect(transitions(events)).toEqual([null, 'retry']);
    expect(result).toMatchObject({ end: { reason: 'completed' }, steps: 1 });
    expect(model.requests).toHaveLength(2);
    expect(model.requests[1]?.messages).toEqual(model.requests[0]?.messages);
    expect(clock.now()).toBe(1_000);
  });

  it('does not spend a step of the budget', async () => {
    const clock = fakeClock();
    const { events, result } = await run(
      setup([[failure('server')], toolStep(1), [say('done'), finish()]], {
        clock,
        profile: { budget: budget({ maxSteps: 2 }) },
      }).input,
      advanceOnRetry(clock),
    );
    expect(result).toMatchObject({ end: { reason: 'completed' }, steps: 2 });
    expect(transitions(events)).toEqual([null, 'retry', 'tool_results']);
  });

  it.each(['rate_limit', 'server', 'timeout', 'transport'] as const)('retries %s', async (code) => {
    const clock = fakeClock();
    const { model, input } = setup([[failure(code)], [say('ok'), finish()]], { clock });
    const { events, result } = await run(input, advanceOnRetry(clock));
    expect(result.end).toEqual({ reason: 'completed' });
    expect(only(events, 'retry')).toMatchObject([{ code }]);
    expect(model.requests).toHaveLength(2);
  });

  it.each(['invalid_request', 'auth', 'context_overflow', 'unknown'] as const)(
    'does not retry %s',
    async (code) => {
      const { model, input } = setup([[failure(code, 'fatal')], [say('ok'), finish()]]);
      const { events, result } = await run(input);
      expect(result.end).toEqual({ reason: 'error', code, message: 'fatal' });
      expect(only(events, 'retry')).toEqual([]);
      expect(model.requests).toHaveLength(1);
    },
  );

  describe('when the provider says whether to retry', () => {
    const said = (code: Extract<ModelStreamEvent, { type: 'error' }>['code'], retryable: boolean) =>
      ({ type: 'error', code, message: 'said so', retryable }) as const;

    it.each(['rate_limit', 'server', 'timeout', 'transport'] as const)(
      'does not retry %s when it says retryable: false',
      async (code) => {
        const { model, input } = setup([[said(code, false)], [say('ok'), finish()]]);
        const { events, result } = await run(input);
        expect(result.end).toEqual({ reason: 'error', code, message: 'said so' });
        expect(only(events, 'retry')).toEqual([]);
        expect(model.requests).toHaveLength(1);
      },
    );

    it.each(['invalid_request', 'auth', 'unknown'] as const)(
      'retries %s when it says retryable: true',
      async (code) => {
        const clock = fakeClock();
        const { model, input } = setup([[said(code, true)], [say('ok'), finish()]], { clock });
        const { events, result } = await run(input, advanceOnRetry(clock));
        expect(result.end).toEqual({ reason: 'completed' });
        expect(only(events, 'retry')).toMatchObject([{ code, message: 'said so' }]);
        expect(model.requests).toHaveLength(2);
      },
    );

    it('still never retries after output went out, whatever it says', async () => {
      const { model, input } = setup([
        [say('par'), said('server', true)],
        [say('ok'), finish()],
      ]);
      const { result } = await run(input);
      expect(result.end).toMatchObject({ reason: 'error', code: 'server' });
      expect(model.requests).toHaveLength(1);
    });

    it('goes by the code alone when it says nothing', async () => {
      const clock = fakeClock();
      const { model, input } = setup([[failure('server')], [say('ok'), finish()]], { clock });
      await run(input, advanceOnRetry(clock));
      expect(model.requests).toHaveLength(2);
    });

    it('waits the retry_after of a real SDK error payload, and honours its retryable', async () => {
      const clock = fakeClock();
      let calls = 0;
      const refused: Chunk[] = [
        { type: 'stream-start', warnings: [] },
        {
          type: 'error',
          error: {
            message: 'busy',
            type: 'invalid_request_error',
            code: 'rate_limit_exceeded',
            retryable: true,
            retry_after: 3,
          },
        },
      ];
      const answered: Chunk[] = [
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't0' },
        { type: 'text-delta', id: 't0', delta: 'ok' },
        { type: 'text-end', id: 't0' },
        {
          type: 'finish',
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 },
          },
          finishReason: { unified: 'stop', raw: 'stop' },
        },
      ];
      const model = fromAiSdk(
        new MockLanguageModelV4({
          doStream: async () => ({
            stream: convertArrayToReadableStream(calls++ === 0 ? refused : answered),
          }),
        }),
      );
      const { input } = setup([], { clock, profile: { model } });
      const { events, result } = await run(input, advanceOnRetry(clock));
      expect(only(events, 'retry')).toMatchObject([
        { code: 'rate_limit', delayMs: 3_000, message: 'busy' },
      ]);
      expect(result.end).toEqual({ reason: 'completed' });
    });
  });

  it('runs the step again when the stream carries an event the SDK refuses', async () => {
    const clock = fakeClock();
    let calls = 0;
    const refused: Chunk[] = [
      { type: 'stream-start', warnings: [] },
      {
        type: 'error',
        error: new TypeValidationError({ value: { type: 'response.created' }, cause: 'no model' }),
      },
    ];
    const answered: Chunk[] = [
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 't0' },
      { type: 'text-delta', id: 't0', delta: 'ok' },
      { type: 'text-end', id: 't0' },
      {
        type: 'finish',
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
        finishReason: { unified: 'stop', raw: 'stop' },
      },
    ];
    const model = fromAiSdk(
      new MockLanguageModelV4({
        doStream: async () => ({
          stream: convertArrayToReadableStream(calls++ === 0 ? refused : answered),
        }),
      }),
    );
    const { input } = setup([], { clock, profile: { model } });
    const { events, result } = await run(input, advanceOnRetry(clock));
    expect(only(events, 'retry')).toMatchObject([{ attempt: 1, code: 'transport' }]);
    expect(result.end).toEqual({ reason: 'completed' });
  });

  it('backs off 1, 2, 4, 8, 16 seconds, then gives up with the last error', async () => {
    const clock = fakeClock();
    const { model, input } = setup(
      Array.from({ length: 7 }, (_, i) => [failure('server', `e${i + 1}`)]),
      { clock },
    );
    const { events, result } = await run(input, advanceOnRetry(clock));

    expect(only(events, 'retry').map((e) => [e.attempt, e.delayMs])).toEqual([
      [1, 1_000],
      [2, 2_000],
      [3, 4_000],
      [4, 8_000],
      [5, 16_000],
    ]);
    expect(only(events, 'retry').every((e) => e.maxAttempts === 5)).toBe(true);
    expect(result.end).toEqual({ reason: 'error', code: 'server', message: 'e6' });
    expect(model.requests).toHaveLength(6);
    expect(transitions(events)).toEqual([null, 'retry', 'retry', 'retry', 'retry', 'retry']);
  });

  it('caps the wait at the configured ceiling', async () => {
    const clock = fakeClock();
    const { input } = setup(
      Array.from({ length: 5 }, () => [failure('transport')]),
      { clock, profile: { retry: { baseDelayMs: 10_000, maxRetries: 4 } } },
    );
    const { events } = await run(input, advanceOnRetry(clock));
    expect(only(events, 'retry').map((e) => e.delayMs)).toEqual([10_000, 20_000, 30_000, 30_000]);
  });

  it('varies each wait by up to 20% and never passes the ceiling', async () => {
    const clock = fakeClock();
    clock.queueRandom(0, 0.999999);
    const { input } = setup([[failure('server')], [failure('server')], [say('ok'), finish()]], {
      clock,
    });
    const { events } = await run(input, advanceOnRetry(clock));
    const [first, second] = only(events, 'retry').map((e) => e.delayMs);
    expect(first).toBe(800);
    expect(second).toBeCloseTo(2_400, 1);

    const capped = fakeClock();
    capped.queueRandom(0.999999);
    const again = setup([[failure('server')], [say('ok'), finish()]], {
      clock: capped,
      profile: { retry: { baseDelayMs: 30_000 } },
    });
    const { events: cappedEvents } = await run(again.input, advanceOnRetry(capped));
    expect(only(cappedEvents, 'retry')[0]?.delayMs).toBe(30_000);
  });

  describe('wall-clock budget', () => {
    const slow = (maxWallMs: number, clock = fakeClock()) => ({
      clock,
      ...setup([[failure('server')], [say('ok'), finish()]], {
        clock,
        profile: { budget: budget({ maxWallMs }) },
      }),
    });

    it('ends the Turn instead of waiting for a retry that would run into it', async () => {
      const { clock, model, input } = slow(1_000);
      const { events, result } = await run(input, advanceOnRetry(clock));
      expect(result.end).toEqual({ reason: 'budget_exceeded', limit: 'wall_ms' });
      expect(only(events, 'retry')).toEqual([]);
      expect(model.requests).toHaveLength(1);
      expect(clock.now()).toBe(0);
      expect(clock.pending()).toBe(0);
    });

    it('still retries when the wait ends just inside the budget', async () => {
      const { clock, model, input } = slow(1_001);
      const { events, result } = await run(input, advanceOnRetry(clock));
      expect(only(events, 'retry')).toHaveLength(1);
      expect(result.end).toEqual({ reason: 'completed' });
      expect(model.requests).toHaveLength(2);
    });

    it('applies to a Retry-After wait as well', async () => {
      const clock = fakeClock();
      const { model, input } = setup(
        [
          [{ type: 'error', code: 'rate_limit', message: 'slow', retryAfterMs: 30_000 }],
          [say('ok'), finish()],
        ],
        { clock, profile: { budget: budget({ maxWallMs: 20_000 }) } },
      );
      const { result } = await run(input);
      expect(result.end).toEqual({ reason: 'budget_exceeded', limit: 'wall_ms' });
      expect(model.requests).toHaveLength(1);
    });
  });

  describe('Retry-After', () => {
    const limited = (retryAfterMs: number) =>
      ({ type: 'error', code: 'rate_limit', message: 'slow down', retryAfterMs }) as const;

    it('is waited for as asked, without jitter', async () => {
      const clock = fakeClock();
      clock.queueRandom(0);
      const { input } = setup([[limited(5_000)], [say('ok'), finish()]], { clock });
      const { events } = await run(input, advanceOnRetry(clock));
      expect(only(events, 'retry')[0]?.delayMs).toBe(5_000);
      expect(clock.now()).toBe(5_000);
    });

    it('is still waited for at exactly the limit', async () => {
      const clock = fakeClock();
      const { input } = setup([[limited(60_000)], [say('ok'), finish()]], { clock });
      const { events, result } = await run(input, advanceOnRetry(clock));
      expect(only(events, 'retry')[0]?.delayMs).toBe(60_000);
      expect(result.end).toEqual({ reason: 'completed' });
    });

    it('beyond the limit fails the step at once and says why', async () => {
      const clock = fakeClock();
      const { model, input } = setup([[limited(60_001)], [say('ok'), finish()]], { clock });
      const { events, result } = await run(input);
      expect(only(events, 'retry')).toEqual([]);
      expect(model.requests).toHaveLength(1);
      expect(result.end).toMatchObject({
        reason: 'error',
        code: 'rate_limit',
        message: expect.stringContaining('61 秒'),
      });
      expect(clock.delays.filter((ms) => ms > 1_000)).toEqual([90_000]);
    });
  });

  describe('only before the step has produced output', () => {
    it.each([
      ['text', [say('par')]],
      ['a tool call', [call('c1', 'echo', { q: 'x' })]],
    ])('does not retry after %s went out', async (name, partial) => {
      const { model, input } = setup([
        [...partial, failure('server', 'cut')],
        [say('ok'), finish()],
      ]);
      const { events, result } = await run(input);
      expect(result.end).toEqual({ reason: 'error', code: 'server', message: 'cut' });
      expect(only(events, 'retry')).toEqual([]);
      // The text that went out is kept as an interrupted message; a tool call never is.
      expect(stepEnds(events)).toHaveLength(name === 'text' ? 1 : 0);
      expect(model.requests).toHaveLength(1);
    });

    it('retries after reasoning only, and keeps that reasoning out of the result', async () => {
      const clock = fakeClock();
      const { model, input } = setup(
        [
          [think('hmm'), failure('server')],
          [say('ok'), finish()],
        ],
        { clock },
      );
      const { events } = await run(input, advanceOnRetry(clock));
      expect(types(events).slice(0, 5)).toEqual([
        'run_start',
        'step_start',
        'reasoning_delta',
        'retry',
        'step_start',
      ]);
      expect(stepEnds(events)[0]?.messages[0]?.parts).toEqual([
        { type: 'text', text: 'ok', state: 'done' },
      ]);
      expect(model.requests[1]?.messages).toEqual(model.requests[0]?.messages);
    });

    it('retries a stream that ended with nothing, but not one that was cut after text', async () => {
      const clock = fakeClock();
      const empty = setup([[], [say('ok'), finish()]], { clock });
      const first = await run(empty.input, advanceOnRetry(clock));
      expect(only(first.events, 'retry')).toMatchObject([{ code: 'transport' }]);
      expect(first.result.end).toEqual({ reason: 'completed' });

      const cut = setup([[say('half')], [say('ok'), finish()]]);
      const second = await run(cut.input);
      expect(second.result.end).toMatchObject({ reason: 'error', code: 'transport' });
    });
  });

  it('gives every step its own retries', async () => {
    const clock = fakeClock();
    const { events, result } = await run(
      setup([[failure('server')], toolStep(1), [failure('server')], [say('done'), finish()]], {
        clock,
        profile: { retry: { maxRetries: 1 } },
      }).input,
      advanceOnRetry(clock),
    );
    expect(result.end).toEqual({ reason: 'completed' });
    expect(transitions(events)).toEqual([null, 'retry', 'tool_results', 'retry']);
  });

  it('does not retry when maxRetries is 0', async () => {
    const { model, input } = setup([[failure('server')], [say('ok'), finish()]], {
      profile: { retry: { maxRetries: 0 } },
    });
    const { result } = await run(input);
    expect(result.end).toMatchObject({ reason: 'error', code: 'server' });
    expect(model.requests).toHaveLength(1);
  });

  it('counts the waiting towards the wall-clock budget', async () => {
    const clock = fakeClock();
    const { events } = await run(
      setup([[failure('server')], toolStep(1), [say('done'), finish()]], {
        clock,
        profile: { budget: budget({ maxWallMs: 1_200 }) },
      }).input,
      advanceOnRetry(clock),
    );
    expect(only(events, 'budget_warning')).toMatchObject([
      { metric: 'wall_ms', used: 1_000, limit: 1_200 },
    ]);
  });

  it.each([
    { maxRetries: -1 },
    { jitterRatio: 2 },
    { firstEventTimeoutMs: 0 },
    { firstOutputTimeoutMs: 0 },
    { idleTimeoutMs: 0 },
  ])('rejects the invalid config %j before any model call', async (retry) => {
    const { model, input } = setup([[finish()]], { profile: { retry } });
    const { result } = await run(input);
    expect(result.end).toMatchObject({ reason: 'error', code: 'invalid_config' });
    expect(model.requests).toHaveLength(0);
  });

  describe('idle timeout', () => {
    it('turns a stream silent for 90 seconds before the first event into a timeout and cancels the request', async () => {
      const clock = fakeClock();
      const { model, input } = setup([() => hangingStream()], {
        clock,
        profile: { retry: { maxRetries: 0 } },
      });
      const done = run(input);
      await clock.untilPending(1);
      clock.advance(89_999);
      expect(clock.pending()).toBe(1);
      clock.advance(1);
      const { result } = await done;

      expect(result.end).toEqual({
        reason: 'error',
        code: 'timeout',
        message: '等待模型首包超过 90 秒没有任何数据',
      });
      expect(model.requests[0]?.signal.reason).toMatchObject({ name: 'TimeoutError' });
      expect(input.signal.aborted).toBe(false);
    });

    it('is measured between events, not from the start of the step', async () => {
      const clock = fakeClock();
      const stream = controlledStream();
      const { input } = setup([() => stream.stream], { clock });
      const done = run(input);
      await clock.untilPending(1);
      clock.advance(80_000);
      stream.push(say('a'));
      await flush();
      expect(clock.pending()).toBe(1);
      clock.advance(50_000);
      expect(clock.pending()).toBe(1);
      stream.push(finish());
      const { result } = await done;
      expect(result.end).toEqual({ reason: 'completed' });
      expect(clock.pending()).toBe(0);
    });

    it('counts activity as liveness within firstOutputTimeoutMs, then times out and retries when only heartbeats arrive', async () => {
      const clock = fakeClock();
      const stream = controlledStream();
      const { input } = setup([() => stream.stream], {
        clock,
        profile: {
          retry: {
            maxRetries: 0,
            firstEventTimeoutMs: 30_000,
            firstOutputTimeoutMs: 120_000,
            idleTimeoutMs: 60_000,
          },
        },
      });
      const done = run(input);
      await clock.untilPending(1);
      // 25s, 50s, 75s, 100s: each heartbeat extends past the 30s firstEventTimeoutMs while under 120s.
      for (let i = 0; i < 4; i++) {
        clock.advance(25_000);
        stream.push({ type: 'activity' });
        await flush();
        expect(clock.pending()).toBe(1);
      }
      stream.push(say('done'));
      stream.push(finish());
      const { result } = await done;
      expect(result.end).toEqual({ reason: 'completed' });
      expect(clock.pending()).toBe(0);

      // Continuous 20s heartbeats with no real output cannot keep a stalled proxy alive past firstOutputTimeoutMs.
      const clock2 = fakeClock();
      const stalled = controlledStream();
      const { model: model2, input: input2 } = setup(
        [() => stalled.stream, [say('ok'), finish()]],
        {
          clock: clock2,
          profile: {
            retry: {
              maxRetries: 1,
              firstEventTimeoutMs: 90_000,
              firstOutputTimeoutMs: 120_000,
              idleTimeoutMs: 180_000,
            },
          },
        },
      );
      const done2 = run(input2, advanceOnRetry(clock2));
      await clock2.untilPending(1);
      for (let i = 0; i < 5; i++) {
        clock2.advance(20_000);
        stalled.push({ type: 'activity' });
        await flush();
        expect(clock2.pending()).toBe(1);
      }
      clock2.advance(19_999);
      expect(clock2.pending()).toBe(1);
      clock2.advance(1);
      const { events: events2, result: result2 } = await done2;
      expect(only(events2, 'retry')).toMatchObject([
        {
          code: 'timeout',
          message: '等待模型首个输出超过 120 秒没有任何有效内容',
        },
      ]);
      expect(model2.requests[0]?.signal.reason).toMatchObject({ name: 'TimeoutError' });
      expect(result2.end).toEqual({ reason: 'completed' });
    });

    it('caps mid-stream activity-only heartbeats at idleTimeoutMs after substantive output', async () => {
      const clock = fakeClock();
      const stream = controlledStream();
      const { model, input } = setup([() => stream.stream], {
        clock,
        profile: {
          retry: {
            maxRetries: 0,
            firstEventTimeoutMs: 90_000,
            firstOutputTimeoutMs: 120_000,
            idleTimeoutMs: 60_000,
          },
        },
      });
      const done = run(input);
      await clock.untilPending(1);
      clock.advance(10_000);
      stream.push(say('part'));
      await flush();
      // 20s and 40s after the last real delta: keep-alives arrive, but the 60s substantive cap still fires at +60s.
      clock.advance(20_000);
      stream.push({ type: 'activity' });
      await flush();
      clock.advance(20_000);
      stream.push({ type: 'activity' });
      await flush();
      clock.advance(19_999);
      expect(clock.pending()).toBe(1);
      clock.advance(1);
      const { result } = await done;
      expect(result.end).toEqual({
        reason: 'error',
        code: 'timeout',
        message: '模型流空闲超过 60 秒没有任何有效输出',
      });
      expect(model.requests[0]?.signal.reason).toMatchObject({ name: 'TimeoutError' });
    });

    it('does not show activity to the consumer or count as output', async () => {
      const clock = fakeClock();
      const { events, result } = await run(
        setup(
          [
            [{ type: 'activity' }, { type: 'activity' }, failure('server')],
            [say('ok'), finish()],
          ],
          {
            clock,
          },
        ).input,
        advanceOnRetry(clock),
      );
      expect(types(events)).toEqual([
        'run_start',
        'step_start',
        'retry',
        'step_start',
        'text_delta',
        'step_end',
        'run_end',
      ]);
      // Nothing was produced yet, so the step may still be retried.
      expect(result.end).toEqual({ reason: 'completed' });
    });

    it('still times out when the heartbeats stop', async () => {
      const clock = fakeClock();
      const stream = controlledStream();
      const { input } = setup([() => stream.stream], {
        clock,
        profile: { retry: { maxRetries: 0, idleTimeoutMs: 60_000 } },
      });
      const done = run(input);
      await clock.untilPending(1);
      clock.advance(30_000);
      stream.push({ type: 'activity' });
      await flush();
      clock.advance(59_999);
      expect(clock.pending()).toBe(1);
      clock.advance(1);
      expect((await done).result.end).toMatchObject({ reason: 'error', code: 'timeout' });
    });

    it('does not treat empty reasoning deltas as substantive output that shrinks first-event wait', async () => {
      const clock = fakeClock();
      const stream = controlledStream();
      const { input } = setup([() => stream.stream], {
        clock,
        profile: {
          retry: {
            maxRetries: 0,
            firstEventTimeoutMs: 90_000,
            firstOutputTimeoutMs: 120_000,
            idleTimeoutMs: 60_000,
          },
        },
      });
      const done = run(input);
      await clock.untilPending(1);
      clock.advance(3_000);
      stream.push({ type: 'reasoning-delta', id: 'r0', text: '' });
      await flush();
      // Still waiting under firstEventTimeoutMs (90s), not collapsed to 3s + 60s = 63s.
      clock.advance(70_000);
      expect(clock.pending()).toBe(1);
      stream.push(say('real output'));
      stream.push(finish());
      expect((await done).result.end).toEqual({ reason: 'completed' });
    });

    it('can configure first-event and mid-stream idle timeouts independently', async () => {
      const clock = fakeClock();
      const { input } = setup([() => hangingStream()], {
        clock,
        profile: { retry: { maxRetries: 0, firstEventTimeoutMs: 5_000, idleTimeoutMs: 2_000 } },
      });
      const done = run(input);
      await clock.untilPending(1);
      clock.advance(4_999);
      expect(clock.pending()).toBe(1);
      clock.advance(1);
      expect((await done).result.end).toEqual({
        reason: 'error',
        code: 'timeout',
        message: '等待模型首包超过 5 秒没有任何数据',
      });

      const clock2 = fakeClock();
      const stream = controlledStream();
      const { input: input2 } = setup([() => stream.stream], {
        clock: clock2,
        profile: { retry: { maxRetries: 0, firstEventTimeoutMs: 5_000, idleTimeoutMs: 2_000 } },
      });
      const done2 = run(input2);
      await clock2.untilPending(1);
      clock2.advance(4_000);
      stream.push(say('hi'));
      await flush();
      clock2.advance(1_999);
      expect(clock2.pending()).toBe(1);
      clock2.advance(1);
      expect((await done2).result.end).toEqual({
        reason: 'error',
        code: 'timeout',
        message: '模型流空闲超过 2 秒没有任何数据',
      });
    });

    it('is retried like any timeout while nothing has been produced', async () => {
      const clock = fakeClock();
      const { model, input } = setup([() => hangingStream(), [say('ok'), finish()]], { clock });
      const done = run(input, advanceOnRetry(clock));
      await clock.untilPending(1);
      clock.advance(90_000);
      const { events, result } = await done;
      expect(only(events, 'retry')).toMatchObject([{ code: 'timeout', delayMs: 1_000 }]);
      expect(transitions(events)).toEqual([null, 'retry']);
      expect(result.end).toEqual({ reason: 'completed' });
      expect(model.requests[0]?.signal.aborted).toBe(true);
      expect(model.requests[1]?.signal.aborted).toBe(false);
    });

    it('ends the step as an error when it fell silent after producing text', async () => {
      const clock = fakeClock();
      const { model, input } = setup([() => thenHang([say('half')]), [say('ok'), finish()]], {
        clock,
      });
      const done = run(input);
      await flush();
      clock.advance(179_999);
      expect(clock.pending()).toBe(1);
      clock.advance(1);
      const { events, result } = await done;
      expect(result.end).toEqual({
        reason: 'error',
        code: 'timeout',
        message: '模型流空闲超过 180 秒没有任何数据',
      });
      expect(model.requests[0]?.signal.reason).toMatchObject({ name: 'TimeoutError' });
      expect(only(events, 'retry')).toEqual([]);
      expect(model.requests).toHaveLength(1);
    });
  });

  describe('abort', () => {
    it('ends at once while waiting to retry', async () => {
      const clock = fakeClock();
      const controller = new AbortController();
      const { model, input } = setup([[failure('server')], [say('ok'), finish()]], {
        clock,
        signal: controller.signal,
      });
      const { events, result } = await run(input, (event) => {
        if (event.type === 'retry') controller.abort();
      });
      expect(result.end).toEqual({ reason: 'aborted' });
      expect(types(events).at(-2)).toBe('retry');
      expect(model.requests).toHaveLength(1);
      expect(clock.pending()).toBe(0);
    });

    it('ends at once while waiting on a silent stream', async () => {
      const clock = fakeClock();
      const controller = new AbortController();
      const { model, input } = setup([() => hangingStream()], {
        clock,
        signal: controller.signal,
      });
      const done = run(input);
      await clock.untilPending(1);
      controller.abort();
      const { result } = await done;
      expect(result.end).toEqual({ reason: 'aborted' });
      expect(model.requests[0]?.signal.aborted).toBe(true);
      expect(clock.pending()).toBe(0);
    });
  });
});

describe('input recovery', () => {
  const recovering = (answer: () => boolean | Promise<boolean>) => {
    const recoverInvalidRequest = vi.fn(answer);
    return { recoverInvalidRequest, profile: { recoverInvalidRequest } };
  };

  it('sends the step once more when the host recovers, with no retry event and no wait', async () => {
    const clock = fakeClock();
    const { recoverInvalidRequest, profile } = recovering(() => true);
    const { model, input } = setup([[failure('invalid_request')], [say('ok'), finish()]], {
      clock,
      profile,
    });
    const { events, result } = await run(input);

    expect(result).toMatchObject({ end: { reason: 'completed' }, steps: 1 });
    expect(model.requests).toHaveLength(2);
    expect(recoverInvalidRequest).toHaveBeenCalledTimes(1);
    expect(recoverInvalidRequest).toHaveBeenCalledWith({ tag: 'ctx' }, { step: 1 });
    expect(only(events, 'retry')).toEqual([]);
    expect(transitions(events)).toEqual([null, 'input_recovery']);
    expect(only(events, 'step_start').map((e) => e.step)).toEqual([1, 1]);
    expect(clock.now()).toBe(0);
  });

  it('does not use up the retries of the step', async () => {
    const clock = fakeClock();
    const { profile } = recovering(() => true);
    const { model, input } = setup(
      [[failure('invalid_request')], [failure('server')], [say('ok'), finish()]],
      { clock, profile: { ...profile, retry: { maxRetries: 1 } } },
    );
    const { events, result } = await run(input, advanceOnRetry(clock));
    expect(result.end).toEqual({ reason: 'completed' });
    expect(model.requests).toHaveLength(3);
    expect(transitions(events)).toEqual([null, 'input_recovery', 'retry']);
  });

  it('ends the step when the resent request is refused again, and asks the host once', async () => {
    const { recoverInvalidRequest, profile } = recovering(() => true);
    const { model, input } = setup(
      [[failure('invalid_request', 'first')], [failure('invalid_request', 'second')], [finish()]],
      { profile },
    );
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'error', code: 'invalid_request', message: 'second' });
    expect(model.requests).toHaveLength(2);
    expect(recoverInvalidRequest).toHaveBeenCalledTimes(1);
    expect(only(events, 'retry')).toEqual([]);
  });

  it('gives every step its own recovery', async () => {
    const { recoverInvalidRequest, profile } = recovering(() => true);
    const { model, input } = setup(
      [
        [failure('invalid_request')],
        toolStep(1),
        [failure('invalid_request')],
        [say('done'), finish()],
      ],
      { profile },
    );
    const { events, result } = await run(input);
    expect(result).toMatchObject({ end: { reason: 'completed' }, steps: 2 });
    expect(model.requests).toHaveLength(4);
    expect(recoverInvalidRequest).toHaveBeenCalledTimes(2);
    expect(transitions(events)).toEqual([null, 'input_recovery', 'tool_results', 'input_recovery']);
  });

  it('is not asked once the step has produced content', async () => {
    const { recoverInvalidRequest, profile } = recovering(() => true);
    const { model, input } = setup(
      [
        [say('partial'), failure('invalid_request', 'late')],
        [say('ok'), finish()],
      ],
      { profile },
    );
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'error', code: 'invalid_request', message: 'late' });
    expect(model.requests).toHaveLength(1);
    expect(recoverInvalidRequest).not.toHaveBeenCalled();
  });

  it('leaves the failure as it is when the host declines', async () => {
    const { recoverInvalidRequest, profile } = recovering(() => false);
    const { model, input } = setup([[failure('invalid_request', 'fatal')], [say('ok'), finish()]], {
      profile,
    });
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'error', code: 'invalid_request', message: 'fatal' });
    expect(model.requests).toHaveLength(1);
    expect(recoverInvalidRequest).toHaveBeenCalledTimes(1);
    expect(only(events, 'retry')).toEqual([]);
  });

  it('leaves the failure as it is without a callback', async () => {
    const { model, input } = setup([[failure('invalid_request', 'fatal')], [say('ok'), finish()]]);
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'error', code: 'invalid_request', message: 'fatal' });
    expect(model.requests).toHaveLength(1);
  });

  it('treats a callback that throws as a decline, and does not crash the Turn', async () => {
    const { recoverInvalidRequest, profile } = recovering(() => {
      throw new Error('host bug');
    });
    const { model, input } = setup([[failure('invalid_request', 'fatal')], [say('ok'), finish()]], {
      profile,
    });
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'error', code: 'invalid_request', message: 'fatal' });
    expect(model.requests).toHaveLength(1);
    expect(recoverInvalidRequest).toHaveBeenCalledTimes(1);
  });

  it('treats a callback whose promise rejects as a decline', async () => {
    const { profile } = recovering(() => Promise.reject(new Error('host bug')));
    const { model, input } = setup([[failure('invalid_request', 'fatal')], [say('ok'), finish()]], {
      profile,
    });
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'error', code: 'invalid_request', message: 'fatal' });
    expect(model.requests).toHaveLength(1);
  });

  it.each([
    'server',
    'rate_limit',
    'timeout',
    'transport',
    'auth',
    'context_overflow',
    'unknown',
  ] as const)('is not asked about %s', async (code) => {
    const { recoverInvalidRequest, profile } = recovering(() => true);
    const { input } = setup([[failure(code, 'fatal')], [say('ok'), finish()]], {
      profile: { ...profile, retry: { maxRetries: 0 } },
    });
    const { result } = await run(input);
    expect(result.end).toMatchObject({ reason: 'error', code });
    expect(recoverInvalidRequest).not.toHaveBeenCalled();
  });

  it('ends the Turn on the wall-clock budget instead of resending past it', async () => {
    const clock = fakeClock();
    const { profile } = recovering(() => {
      clock.advance(2_000);
      return true;
    });
    const { model, input } = setup([[failure('invalid_request')], [say('ok'), finish()]], {
      clock,
      profile: { ...profile, budget: budget({ maxWallMs: 1_000 }) },
    });
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'budget_exceeded', limit: 'wall_ms' });
    expect(model.requests).toHaveLength(1);
  });
});

describe('truncation recovery', () => {
  it('asks a cut-off text to carry on, and persists that request with the next step', async () => {
    const { model, input } = setup([
      [say('first half'), finish('length')],
      [say(' and the rest'), finish()],
    ]);
    const { events, result } = await run(input);

    expect(result.end).toEqual({ reason: 'completed' });
    expect(only(events, 'truncation_recovery')).toMatchObject([{ attempt: 1, maxAttempts: 2 }]);
    expect(transitions(events)).toEqual([null, 'truncation_resume']);
    expect(model.requests[1]?.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(textOf(model.requests[1]?.messages[1])).toBe('first half');
    expect(textOf(model.requests[1]?.messages[2])).toContain('接着上文');

    const [notice, assistant] = stepEnds(events)[1]?.messages ?? [];
    expect(notice?.parts[0]).toMatchObject({ type: 'data-notice', data: { kind: 'truncation' } });
    expect(assistant?.parts).toEqual([{ type: 'text', text: ' and the rest', state: 'done' }]);
  });

  it('gives up after two consecutive resumes, keeping what it has', async () => {
    const { model, input } = setup([
      [say('one'), finish('length')],
      [say('two'), finish('length')],
      [say('three'), finish('length')],
      [say('never'), finish()],
    ]);
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'output_truncated' });
    expect(model.requests).toHaveLength(3);
    expect(only(events, 'truncation_recovery').map((e) => e.attempt)).toEqual([1, 2]);
    expect(transitions(events)).toEqual([null, 'truncation_resume', 'truncation_resume']);
    expect(stepEnds(events)).toHaveLength(3);
  });

  it('counts only consecutive truncations', async () => {
    const { events, result } = await run(
      setup([
        [say('a'), finish('length')],
        toolStep(1),
        [say('b'), finish('length')],
        [say('c'), finish('length')],
        [say('d'), finish()],
      ]).input,
    );
    expect(result.end).toEqual({ reason: 'completed' });
    expect(only(events, 'truncation_recovery').map((e) => e.attempt)).toEqual([1, 1, 2]);
    expect(transitions(events)).toEqual([
      null,
      'truncation_resume',
      'tool_results',
      'truncation_resume',
      'truncation_resume',
    ]);
  });

  describe('when only reasoning came out before the cut', () => {
    it('ends at once with output_truncated and calls the model once', async () => {
      const { model, input } = setup([
        [think('thinking for ever'), finish('length', usage(100, 4_000))],
        [say('never'), finish()],
      ]);
      const { events, result } = await run(input);

      expect(result.end).toEqual({ reason: 'output_truncated' });
      expect(model.requests).toHaveLength(1);
      expect(only(events, 'truncation_recovery')).toEqual([]);
      expect(stepEnds(events)).toMatchObject([
        { finishReason: 'length', usage: usage(100, 4_000), messages: [] },
      ]);
      expect(result.usage).toEqual(usage(100, 4_000));
    });

    it('treats whitespace-only text like no text', async () => {
      const { model, input } = setup([
        [think('hmm'), say('  \n'), finish('length')],
        [say('never'), finish()],
      ]);
      const { result } = await run(input);
      expect(result.end).toEqual({ reason: 'output_truncated' });
      expect(model.requests).toHaveLength(1);
    });

    it('still resumes a cut-off with visible text after the reasoning', async () => {
      const { model, input } = setup([
        [think('hmm'), say('half'), finish('length')],
        [say(' rest'), finish()],
      ]);
      const { result } = await run(input);
      expect(result.end).toEqual({ reason: 'completed' });
      expect(model.requests).toHaveLength(2);
    });

    it('still lets the model retry a cut-off tool call', async () => {
      const { model, input } = setup([
        [think('hmm'), call('c1', 'echo', { q: 'tru' }), finish('length')],
        [say('smaller'), finish()],
      ]);
      const { result } = await run(input);
      expect(result.end).toEqual({ reason: 'completed' });
      expect(model.requests).toHaveLength(2);
    });

    it('still shows the step to afterStep first', async () => {
      const seen: string[] = [];
      const { input } = setup([[think('hmm'), finish('length')]], {
        profile: { hooks: { afterStep: (step) => void seen.push(step.finishReason) } },
      });
      const { result } = await run(input);
      expect(result.end).toEqual({ reason: 'output_truncated' });
      expect(seen).toEqual(['length']);
    });
  });

  describe('with tool calls in the cut-off message', () => {
    it('never runs them, answers each with an error and lets the model try again', async () => {
      const execute = vi.fn(async () => ({ content: 'ran' }));
      const { model, input } = setup(
        [
          [
            say('half a sent'),
            call('c1', 'spy', { q: 'tru' }),
            call('c2', 'ghost', {}),
            finish('length'),
          ],
          [say('smaller now'), finish()],
        ],
        { tools: [{ ...echo, name: 'spy', execute }] },
      );
      const { events, result } = await run(input);

      expect(execute).not.toHaveBeenCalled();
      expect(only(events, 'tool_result')).toMatchObject([
        { toolCallId: 'c1', isError: true, content: expect.stringContaining('截断') },
        { toolCallId: 'c2', isError: true, content: expect.stringContaining('截断') },
      ]);
      expect(stepEnds(events)[0]?.messages[0]?.parts).toMatchObject([
        { type: 'text', text: 'half a sent' },
        { type: 'tool-spy', toolCallId: 'c1', state: 'output-error' },
        { type: 'tool-ghost', toolCallId: 'c2', state: 'output-error' },
      ]);
      // The errors are the message to the model; no extra "carry on" is added.
      expect(model.requests[1]?.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
      expect(transitions(events)).toEqual([null, 'truncation_resume']);
      expect(only(events, 'truncation_recovery')).toHaveLength(1);
      expect(result.end).toEqual({ reason: 'completed' });
    });

    it('shares the cap with cut-off text', async () => {
      const cutOff = (i: number) => [call(`c${i}`, 'echo', { q: `${i}` }), finish('length')];
      const { model, input } = setup([cutOff(1), cutOff(2), cutOff(3), cutOff(4)]);
      const { events, result } = await run(input);
      expect(result.end).toEqual({ reason: 'output_truncated' });
      expect(model.requests).toHaveLength(3);
      expect(only(events, 'tool_result')).toHaveLength(3);
      expect(only(events, 'tool_result').every((e) => e.isError)).toBe(true);
      assertValidHistory([
        text('u1', 'user', 'hello'),
        ...stepEnds(events).flatMap((e) => e.messages),
      ]);
    });

    it('does not use up the tool-call budget or the loop guard', async () => {
      const same = (id: string) => call(id, 'echo', { q: 'same' });
      const { events, result } = await run(
        setup(
          [
            [same('a'), same('b'), same('c'), finish('length')],
            toolStep(2),
            [say('done'), finish()],
          ],
          { profile: { budget: budget({ maxToolCalls: 3 }) } },
        ).input,
      );
      expect(result.end).toEqual({ reason: 'completed' });
      // Three identical, identically answered calls would be a loop had they run.
      expect(only(events, 'loop_warning')).toEqual([]);
    });
  });

  it('lets a budget limit win over a recovery', async () => {
    const { events, result } = await run(
      setup(
        [
          [say('half'), finish('length')],
          [say('never'), finish()],
        ],
        {
          profile: { budget: budget({ maxSteps: 1 }) },
        },
      ).input,
    );
    expect(result.end).toEqual({ reason: 'max_steps' });
    expect(only(events, 'truncation_recovery')).toEqual([]);
  });

  it('puts a budget reminder and the carry-on request into one message, labelled as a truncation resume', async () => {
    const { model, input } = setup(
      [
        toolStep(1),
        toolStep(2),
        toolStep(3),
        [say('half'), finish('length')],
        [say('end'), finish()],
      ],
      { profile: { budget: budget({ maxSteps: 5 }) } },
    );
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(transitions(events).at(-1)).toBe('truncation_resume');
    const message = model.requests[4]?.messages.at(-1);
    expect(Array.isArray(message?.content) && message.content).toHaveLength(2);
    expect(textOf(message)).toContain('预算提醒');
    expect(textOf(message)).toContain('接着上文');
  });
});

describe('usage', () => {
  it('adds up to the Turn total across completed and discarded steps', async () => {
    const { events, result } = await run(
      setup([toolStep(1, 1, usage(10, 5)), [say('x'), finish('content-filter', usage(7, 3))]])
        .input,
    );
    const sum = stepEnds(events).reduce(
      (n, e) => n + e.usage.inputTokens + e.usage.outputTokens,
      0,
    );
    expect(sum).toBe(25);
    expect(result.usage).toEqual(usage(17, 8));
  });

  it('survives a user message with a stored reminder in the history', async () => {
    const stored: UIMessage = {
      id: 'n1',
      role: 'user',
      parts: [{ type: 'data-notice', data: { kind: 'loop', text: '换个做法' } }],
    };
    const { model, input } = setup([[say('ok'), finish()]], {
      history: [
        text('u0', 'user', 'q'),
        stored,
        { id: 'a0', role: 'assistant', parts: [{ type: 'text', text: 'a' }] },
      ],
    });
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(textOf(model.requests[0]?.messages[1])).toContain('换个做法');
  });
});

describe('replaying stored reminders', () => {
  const replays = async (
    scripts: Parameters<typeof setup>[0],
    over: Parameters<typeof setup>[1],
  ) => {
    const { model, input } = setup(scripts, over);
    const { events } = await run(input);
    const persisted = stepEnds(events).flatMap((e) => e.messages);
    const seen = model.requests.at(-1)?.messages ?? [];
    const next = setup([[say('next'), finish()]], {
      history: [input.userMessage, ...persisted],
      userMessage: text('u2', 'user', 'and then?'),
    });
    await run(next.input);
    return { seen, replayed: next.model.requests[0]?.messages ?? [] };
  };

  it.each([
    [
      'loop',
      Array.from({ length: 4 }, (_, i) => [
        call(`c${i}`, 'echo', { q: 'same' }),
        finish('tool-calls'),
      ]),
      {},
    ],
    [
      'truncation',
      [
        [say('half'), finish('length')],
        [say('rest'), finish('stop')],
      ],
      {},
    ],
  ] as const)('gives the model the same prefix for a %s reminder', async (_kind, scripts, over) => {
    const { seen, replayed } = await replays([...scripts] as never, over);
    expect(seen.some((m) => m.role === 'user' && textOf(m).length > 0)).toBe(true);
    expect(replayed.slice(0, seen.length)).toEqual(seen);
  });

  it('keeps a reminder and a retried step in the right order', async () => {
    const clock = fakeClock();
    const { events } = await run(
      setup(
        [
          toolStep(1),
          toolStep(2),
          toolStep(3),
          toolStep(4),
          [failure('server')],
          [say('done'), finish()],
        ],
        { clock, profile: { budget: budget({ maxSteps: 5 }) } },
      ).input,
      advanceOnRetry(clock),
    );
    const last = stepEnds(events).at(-1)?.messages ?? [];
    expect(last.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(transitions(events).at(-1)).toBe('retry');
  });
});

describe('robustness', () => {
  it('stops the model request when the consumer stops iterating', async () => {
    const { model, input } = setup([() => thenHang([say('hi')])]);
    const generator = runTurn(input);
    let next = await generator.next();
    while (!next.done && next.value.type !== 'text_delta') next = await generator.next();
    await generator.return(undefined as never);
    expect(model.requests[0]?.signal.aborted).toBe(true);
    expect(input.signal.aborted).toBe(false);
  });

  it('does not leave a listener on the Turn signal when the port throws at once', async () => {
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, 'addEventListener');
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const { input } = setup([], { signal: controller.signal });
    const { result } = await run(input);
    expect(result.end).toMatchObject({ reason: 'error', code: 'internal' });
    expect(add.mock.calls.length).toBeGreaterThan(0);
    expect(remove.mock.calls.length).toBe(add.mock.calls.length);
  });

  it('does not abort the request of a call that finished', async () => {
    const { model, input } = setup([[say('ok'), finish()]]);
    await run(input);
    expect(model.requests[0]?.signal.aborted).toBe(false);
  });

  it('retries after whitespace-only text, which nobody saw', async () => {
    const clock = fakeClock();
    const { events, result } = await run(
      setup(
        [
          [say('\n'), failure('server')],
          [say('ok'), finish()],
        ],
        { clock },
      ).input,
      advanceOnRetry(clock),
    );
    expect(only(events, 'retry')).toHaveLength(1);
    expect(result.end).toEqual({ reason: 'completed' });
  });

  it.each([Number.NaN, -5, Number.POSITIVE_INFINITY])(
    'ignores a Retry-After of %s and backs off normally',
    async (retryAfterMs) => {
      const clock = fakeClock();
      const { events } = await run(
        setup(
          [
            [{ type: 'error', code: 'rate_limit', message: 'slow', retryAfterMs }],
            [say('ok'), finish()],
          ],
          { clock },
        ).input,
        advanceOnRetry(clock),
      );
      expect(only(events, 'retry')[0]?.delayMs).toBe(1_000);
    },
  );
});

describe('reasoning providerMetadata & replay end-to-end (P0-5)', () => {
  it('persists reasoning-end providerMetadata and honours RunTurnInput.reasoningReplay over AgentProfile', async () => {
    const encryptedMeta = { openai: { itemId: 'rs_1', reasoningEncryptedContent: 'enc-xyz' } };
    const first = setup(
      [
        [
          { type: 'reasoning-delta', id: 'r1', text: 'encrypted thought' },
          { type: 'reasoning-end', id: 'r1', providerMetadata: encryptedMeta },
          { type: 'reasoning-delta', id: 'r2', text: 'plain thought' },
          { type: 'reasoning-end', id: 'r2' },
          say('step 1 done'),
          finish(),
        ],
      ],
      { profile: { reasoningReplay: 'preserve' } },
    );
    const r1 = await run(first.input);
    const storedAssistant = stepEnds(r1.events)[0]?.messages[0];
    expect(storedAssistant?.parts[0]).toMatchObject({
      type: 'reasoning',
      text: 'encrypted thought',
      providerMetadata: encryptedMeta,
    });
    expect(storedAssistant?.parts[1]).toEqual({
      type: 'reasoning',
      text: 'plain thought',
      state: 'done',
    });

    // Next Turn overrides profile's 'preserve' with 'encrypted_only': only the encrypted block replays.
    const history = [first.input.userMessage, ...(storedAssistant ? [storedAssistant] : [])];
    const second = setup([[say('turn 2'), finish()]], {
      history,
      userMessage: text('u2', 'user', 'next'),
      profile: { reasoningReplay: 'preserve' },
    });
    await run({ ...second.input, reasoningReplay: 'encrypted_only' });
    const sent2 = JSON.stringify(second.model.requests[0]?.messages ?? []);
    expect(sent2).toContain('encrypted thought');
    expect(sent2).toContain('enc-xyz');
    expect(sent2).not.toContain('plain thought');

    // With 'current_turn', earlier Turn's reasoning is stripped completely.
    const third = setup([[say('turn 3'), finish()]], {
      history,
      userMessage: text('u3', 'user', 'again'),
      profile: { reasoningReplay: 'current_turn' },
    });
    await run(third.input);
    const sent3 = JSON.stringify(third.model.requests[0]?.messages ?? []);
    expect(sent3).not.toContain('encrypted thought');
    expect(sent3).not.toContain('plain thought');
  });
});

describe('streaming ReplyLoopGuard & beforeToolCall loop guard integration (P1-5)', () => {
  it('aborts and retries when reasoning enters a repetition loop before visible output', async () => {
    const clock = fakeClock();
    const loopingReasoning = Array.from({ length: 260 }, () => ({
      type: 'reasoning-delta' as const,
      id: 'r0',
      text: '我需要再检查一下。',
    }));
    const { model, input } = setup(
      [
        [...loopingReasoning, say('never'), finish()],
        [say('恢复正常'), finish()],
      ],
      { clock },
    );
    const { events, result } = await run(input, advanceOnRetry(clock));
    expect(result.end).toEqual({ reason: 'completed' });
    expect(only(events, 'retry')).toHaveLength(1);
    expect(model.requests[0]?.signal.aborted).toBe(true);
    expect(result.estimatedUsage?.inputTokens).toBeGreaterThan(0);
  });

  it('aborts without retrying when visible text enters a repetition loop, keeping interrupted text', async () => {
    const loopingText = Array.from({ length: 260 }, () => say('这是一句复读。'));
    const { model, input } = setup([[...loopingText, finish()]]);
    const { events, result } = await run(input);
    expect(result.end).toMatchObject({
      reason: 'error',
      code: 'server',
      message: expect.stringContaining('复读循环'),
    });
    expect(only(events, 'retry')).toHaveLength(0);
    expect(model.requests[0]?.signal.aborted).toBe(true);
    expect(stepEnds(events)[0]?.messages[0]?.metadata).toMatchObject({ interrupted: 'error' });
  });

  it('stops a model that keeps hammering a beforeToolCall-denied tool with varying inputs', async () => {
    const scripts = Array.from({ length: 10 }, (_, i) => [
      call(`c${i}`, 'echo', { q: `try-${i}` }),
      finish('tool-calls'),
    ]);
    const { input } = setup(scripts, {
      profile: {
        hooks: {
          beforeToolCall: () => ({ type: 'deny', reason: '此工具当前不可用' }),
        },
      },
    });
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'loop_detected' });
    expect(only(events, 'loop_warning').map((w) => [w.level, w.count])).toEqual([
      [1, 3],
      [2, 5],
    ]);
  });
});
