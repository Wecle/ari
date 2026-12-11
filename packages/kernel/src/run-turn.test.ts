import type { UIMessage } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import { DANGLING_TOOL_RESULT } from './messages';
import { runTurn } from './run-turn';
import { type Ctx, echo, run, setup, stepEnds, text, transitions, types } from './testing/harness';
import { call, finish, hangingStream, say, thenHang, think, usage } from './testing/scripted-model';
import type { ToolDef } from './tools';

describe('completed', () => {
  it('ends a single text step', async () => {
    const { model, input } = setup([[say('Hel'), say('lo'), finish('stop', usage(12, 3))]]);
    const { events, result } = await run(input);

    expect(types(events)).toEqual([
      'run_start',
      'step_start',
      'text_delta',
      'text_delta',
      'step_end',
      'run_end',
    ]);
    expect(transitions(events)).toEqual([null]);
    expect(result).toEqual({ end: { reason: 'completed' }, usage: usage(12, 3), steps: 1 });
    expect(events.at(-1)).toMatchObject({ type: 'run_end', end: { reason: 'completed' } });

    const [message] = stepEnds(events)[0]?.messages ?? [];
    expect(message).toEqual({
      id: 'id-1',
      role: 'assistant',
      metadata: { turnId: 'run-1' },
      parts: [{ type: 'text', text: 'Hello', state: 'done' }],
    });
    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]).toMatchObject({
      system: 'You are a test agent.',
      maxOutputTokens: 4_000,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    });
    expect(model.requests[0]?.tools.map((t) => t.name)).toEqual(['echo', 'ask_user', 'present']);
  });

  it('runs the tool loop and records tool_results as the transition', async () => {
    const { model, input } = setup([
      [say('looking'), call('c1', 'echo', { q: 'a' }), finish('tool-calls', usage(10, 5))],
      [say('done'), finish('stop', usage(20, 6))],
    ]);
    const { events, result } = await run(input);

    expect(types(events)).toEqual([
      'run_start',
      'step_start',
      'text_delta',
      'tool_call',
      'tool_result',
      'step_end',
      'step_start',
      'text_delta',
      'step_end',
      'run_end',
    ]);
    expect(transitions(events)).toEqual([null, 'tool_results']);
    expect(result).toEqual({ end: { reason: 'completed' }, usage: usage(30, 11), steps: 2 });

    const first = stepEnds(events)[0]?.messages[0];
    expect(first?.parts).toEqual([
      { type: 'text', text: 'looking', state: 'done' },
      {
        type: 'tool-echo',
        toolCallId: 'c1',
        input: { q: 'a' },
        state: 'output-available',
        output: 'echo:{"q":"a"}',
      },
    ]);

    // The second request replays step one: assistant tool call, then its result.
    expect(model.requests[1]?.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
    expect(model.requests[1]?.messages[2]).toMatchObject({
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'c1',
          output: { type: 'text', value: 'echo:{"q":"a"}' },
        },
      ],
    });
  });

  it('passes the host context and an abort signal to tools', async () => {
    const execute = vi.fn(async () => ({ content: 'ok' }));
    const { input } = setup([[call('c1', 'spy', { q: 'x' }), finish('tool-calls')], [finish()]], {
      tools: [{ ...echo, name: 'spy', execute }],
    });
    await run(input);
    expect(execute).toHaveBeenCalledWith(
      { q: 'x' },
      {
        ctx: { tag: 'ctx' },
        signal: expect.any(AbortSignal),
        toolCallId: 'c1',
        report: expect.any(Function),
        view: expect.any(Function),
      },
    );
  });

  it('stores reasoning and replays it unchanged within the Turn', async () => {
    const { model, input } = setup([
      [think('hmm'), call('c1', 'echo', { q: 'x' }), finish('tool-calls')],
      [say('ok'), finish()],
    ]);
    const { events } = await run(input);

    expect(stepEnds(events)[0]?.messages[0]?.parts[0]).toEqual({
      type: 'reasoning',
      text: 'hmm',
      state: 'done',
    });
    const assistant = model.requests[1]?.messages[1];
    expect(assistant).toMatchObject({
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'hmm' },
        { type: 'tool-call', toolCallId: 'c1', toolName: 'echo' },
      ],
    });
  });

  it('does not persist a message that holds only reasoning, or nothing', async () => {
    const reasoningOnly = await run(setup([[think('thinking'), finish()]]).input);
    expect(stepEnds(reasoningOnly.events)[0]?.messages).toEqual([]);
    expect(reasoningOnly.result.end).toEqual({ reason: 'completed' });

    const empty = await run(setup([[finish()]]).input);
    expect(stepEnds(empty.events)[0]?.messages).toEqual([]);
    expect(empty.result.end).toEqual({ reason: 'completed' });
  });

  it('tags every event with runId and parentRunId', async () => {
    const { input } = setup([[say('hi'), finish()]], { parentRunId: 'parent-1' });
    const { events } = await run(input);
    for (const event of events)
      expect(event).toMatchObject({ runId: 'run-1', parentRunId: 'parent-1' });
    const plain = await run(setup([[finish()]]).input);
    expect(plain.events[0]).not.toHaveProperty('parentRunId');
  });

  it('turns unknown tools, malformed arguments and thrown errors into error results and goes on', async () => {
    const boom: ToolDef<Ctx> = {
      ...echo,
      name: 'boom',
      async execute() {
        throw new Error('disk on fire');
      },
    };
    const { model, input } = setup(
      [
        [
          call('c1', 'nope'),
          {
            type: 'tool-call',
            toolCallId: 'c2',
            toolName: 'echo',
            input: {},
            inputError: '参数不是合法的 JSON：{bad',
          },
          call('c3', 'boom', { q: 'x' }),
          finish('tool-calls'),
        ],
        [say('recovered'), finish()],
      ],
      { tools: [echo, boom] },
    );
    const { events, result } = await run(input);

    const results = events.filter((e) => e.type === 'tool_result');
    expect(results).toMatchObject([
      { toolCallId: 'c1', isError: true, content: '未知工具：nope' },
      { toolCallId: 'c2', isError: true, content: '参数不是合法的 JSON：{bad' },
      { toolCallId: 'c3', isError: true, content: '工具 boom 执行失败：disk on fire' },
    ]);
    expect(transitions(events)).toEqual([null, 'tool_results']);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(model.requests[1]?.messages[2]).toMatchObject({
      role: 'tool',
      content: [
        { toolCallId: 'c1', output: { type: 'error-text', value: '未知工具：nope' } },
        { toolCallId: 'c2', output: { type: 'error-text' } },
        { toolCallId: 'c3', output: { type: 'error-text' } },
      ],
    });
  });

  it('keeps deferred tools out of the request and refuses to run them', async () => {
    const deferred: ToolDef<Ctx> = { ...echo, name: 'later', exposure: 'deferred' };
    const { model, input } = setup([[call('c1', 'later'), finish('tool-calls')], [finish()]], {
      tools: [echo, deferred],
    });
    const { events } = await run(input);
    // With a deferred tool in the profile the kernel adds tool_search (design §5.3); the deferred
    // tool itself stays out.
    expect(model.requests[0]?.tools.map((t) => t.name)).toEqual(['echo', 'tool_search']);
    expect(events.find((e) => e.type === 'tool_result')).toMatchObject({ isError: true });
  });

  it('gives a repeated tool call id a fresh one so the history stays valid', async () => {
    const earlier: UIMessage = {
      id: 'a0',
      role: 'assistant',
      parts: [
        {
          type: 'tool-echo',
          toolCallId: 'call_0',
          state: 'output-available',
          input: {},
          output: 'old',
        },
      ],
    };
    const { input } = setup(
      [[call('call_0', 'echo', { q: 'again' }), finish('tool-calls')], [finish()]],
      {
        history: [text('u0', 'user', 'before'), earlier],
      },
    );
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(events.find((e) => e.type === 'tool_call')).toMatchObject({ toolCallId: 'call_0-id-1' });
  });
});

describe('yielded', () => {
  it('yields on a client tool and leaves its call open', async () => {
    const { model, input } = setup([
      [say('one question'), call('c1', 'ask_user', { question: 'which?' }), finish('tool-calls')],
    ]);
    const { events, result } = await run(input);

    expect(types(events)).toEqual([
      'run_start',
      'step_start',
      'text_delta',
      'tool_call',
      'step_end',
      'run_end',
    ]);
    expect(transitions(events)).toEqual([null]);
    expect(result.end).toEqual({ reason: 'yielded' });
    expect(stepEnds(events)[0]?.messages[0]?.parts[1]).toMatchObject({
      type: 'tool-ask_user',
      state: 'input-available',
      input: { question: 'which?' },
    });
    expect(model.requests).toHaveLength(1);
  });

  it('runs server tools of the same step before yielding', async () => {
    const { events, result } = await run(
      setup([
        [
          call('c1', 'echo', { q: 'a' }),
          call('c2', 'ask_user', { question: '?' }),
          finish('tool-calls'),
        ],
      ]).input,
    );
    expect(events.filter((e) => e.type === 'tool_result')).toHaveLength(1);
    expect(result.end).toEqual({ reason: 'yielded' });
    expect(stepEnds(events)[0]?.messages[0]?.parts).toMatchObject([
      { type: 'tool-echo', state: 'output-available' },
      { type: 'tool-ask_user', state: 'input-available' },
    ]);
  });

  it('yields after a tool result that asks to end the Turn', async () => {
    const { events, result } = await run(
      setup([[call('c1', 'present', { title: 'Card' }), finish('tool-calls')]]).input,
    );
    expect(transitions(events)).toEqual([null]);
    expect(result.end).toEqual({ reason: 'yielded' });
    expect(stepEnds(events)[0]?.messages[0]?.parts[0]).toMatchObject({
      type: 'tool-present',
      state: 'output-available',
      output: 'presented',
    });
  });

  it('answers the dangling call with a placeholder when the next user message arrives', async () => {
    const first = setup([[call('c1', 'ask_user', { question: 'which?' }), finish('tool-calls')]]);
    const { events } = await run(first.input);
    const persisted = stepEnds(events).flatMap((e) => e.messages);

    const second = setup([[say('fine, moving on'), finish()]], {
      history: [first.input.userMessage, ...persisted],
      userMessage: text('u2', 'user', 'actually, never mind'),
    });
    const { result } = await run(second.input);

    expect(result.end).toEqual({ reason: 'completed' });
    expect(second.model.requests[0]?.messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'user',
    ]);
    expect(second.model.requests[0]?.messages[2]).toMatchObject({
      content: [{ toolCallId: 'c1', output: { type: 'text', value: DANGLING_TOOL_RESULT } }],
    });
    // The patch is applied to the model view only; the stored message is untouched.
    expect(persisted[0]?.parts[0]).toMatchObject({ state: 'input-available' });
  });
});

describe('aborted', () => {
  it('ends without calling the model when the signal is already aborted', async () => {
    const { model, input } = setup([[finish()]], { signal: AbortSignal.abort() });
    const { events, result } = await run(input);
    expect(types(events)).toEqual(['run_start', 'run_end']);
    expect(result).toEqual({ end: { reason: 'aborted' }, usage: usage(0, 0), steps: 0 });
    expect(model.requests).toHaveLength(0);
  });

  it('drops the step in flight and keeps the finished ones', async () => {
    const controller = new AbortController();
    const { input } = setup(
      [
        [call('c1', 'echo', { q: 'a' }), finish('tool-calls')],
        () => {
          queueMicrotask(() => controller.abort());
          return thenHang([say('partial')]);
        },
      ],
      { signal: controller.signal },
    );
    const { events, result } = await run(input);

    expect(result.end).toEqual({ reason: 'aborted' });
    expect(transitions(events)).toEqual([null, 'tool_results']);
    expect(stepEnds(events)).toHaveLength(1);
    expect(result.usage).toEqual(usage(10, 5));
    expect(events.at(-1)).toMatchObject({ type: 'run_end', end: { reason: 'aborted' } });
  });

  it('aborts a model stream that ignores the signal', async () => {
    const controller = new AbortController();
    const { input } = setup([() => hangingStream()], { signal: controller.signal });
    setTimeout(() => controller.abort(), 5);
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'aborted' });
    expect(stepEnds(events)).toHaveLength(0);
  });

  it('aborts while a tool is running', async () => {
    const controller = new AbortController();
    const slow: ToolDef<Ctx> = {
      ...echo,
      name: 'slow',
      async execute() {
        controller.abort();
        return new Promise(() => {});
      },
    };
    const { events, result } = await run(
      setup([[call('c1', 'slow', { q: 'x' }), finish('tool-calls')]], {
        tools: [slow],
        signal: controller.signal,
      }).input,
    );
    expect(result.end).toEqual({ reason: 'aborted' });
    // The call finished and was billed: its step is discarded, but the usage is reported.
    expect(stepEnds(events)).toMatchObject([{ messages: [], usage: usage(10, 5) }]);
    expect(result.usage).toEqual(usage(10, 5));
    expect(result.estimatedUsage).toBeUndefined();
  });

  it('treats an empty stream returned as the signal fires as aborted, not as a transport error', async () => {
    const controller = new AbortController();
    const { input } = setup(
      [
        () => {
          controller.abort();
          return [];
        },
      ],
      { signal: controller.signal },
    );
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'aborted' });
  });
});

describe('error', () => {
  it.each([
    'rate_limit',
    'server',
    'timeout',
    'transport',
    'context_overflow',
    'invalid_request',
    'auth',
  ] as const)(
    'ends with the model error code %s, without retrying or compacting yet',
    async (code) => {
      const { model, input } = setup([[say('par'), { type: 'error', code, message: 'nope' }]]);
      const { events, result } = await run(input);
      expect(result.end).toEqual({ reason: 'error', code, message: 'nope' });
      expect(transitions(events)).toEqual([null]);
      // What the step had shown is kept, marked as interrupted, with no usage to report.
      expect(stepEnds(events)).toMatchObject([
        {
          usage: usage(0, 0),
          messages: [{ role: 'assistant', metadata: { interrupted: 'error' } }],
        },
      ]);
      expect(model.requests).toHaveLength(1);
    },
  );

  it('keeps earlier steps when a later step fails', async () => {
    const { events, result } = await run(
      setup([
        [call('c1', 'echo', { q: 'a' }), finish('tool-calls')],
        // Text went out before the failure, so the step cannot be retried.
        [say('par'), { type: 'error', code: 'server', message: 'overloaded' }],
      ]).input,
    );
    expect(transitions(events)).toEqual([null, 'tool_results']);
    expect(stepEnds(events).map((e) => e.messages.map((m) => m.metadata))).toEqual([
      [{ turnId: 'run-1' }],
      [{ turnId: 'run-1', interrupted: 'error' }],
    ]);
    expect(result).toMatchObject({
      end: { reason: 'error', code: 'server' },
      steps: 2,
      usage: usage(10, 5),
    });
  });

  it('reports a stream that ends without finish as a transport error', async () => {
    const { result } = await run(setup([[say('cut off')]]).input);
    expect(result.end).toMatchObject({ reason: 'error', code: 'transport' });
  });

  it('survives a port that throws', async () => {
    const { result } = await run(
      setup([
        () => ({
          [Symbol.asyncIterator]: () => ({
            next: () => Promise.reject(new Error('port exploded')),
          }),
        }),
      ]).input,
    );
    expect(result.end).toEqual({ reason: 'error', code: 'unknown', message: 'port exploded' });
  });

  it.each([
    ['content-filter', '模型输出被内容过滤拦截'],
    ['error', '模型以错误状态结束'],
  ] as const)('ends with an error for finish reason %s', async (finishReason, message) => {
    const { events, result } = await run(
      setup([[say('x'), finish(finishReason, usage(7, 3))]]).input,
    );
    expect(result.end).toEqual({
      reason: 'error',
      code: finishReason === 'content-filter' ? 'content_filter' : 'unknown',
      message,
    });
    // The output is discarded, but the call was billed: the host learns the usage from a step_end
    // that carries no messages (design §11.3 step 9).
    expect(stepEnds(events)).toMatchObject([{ finishReason, usage: usage(7, 3), messages: [] }]);
  });

  it('rejects a history with a repeated tool call id', async () => {
    const part = {
      type: 'tool-echo' as const,
      toolCallId: 'c1',
      state: 'output-available' as const,
      input: {},
      output: 'x',
    };
    const { model, input } = setup([[finish()]], {
      history: [
        text('u0', 'user', 'a'),
        { id: 'a1', role: 'assistant', parts: [part] },
        { id: 'a2', role: 'assistant', parts: [part] },
      ],
    });
    const { result } = await run(input);
    expect(result.end).toMatchObject({ reason: 'error', code: 'invalid_history' });
    expect(model.requests).toHaveLength(0);
  });

  it('rejects a user message that is not from the user', async () => {
    const { result } = await run(
      setup([[finish()]], { userMessage: text('x', 'assistant', 'hi') }).input,
    );
    expect(result.end).toMatchObject({ reason: 'error', code: 'invalid_history' });
  });

  it('ends with resolve_parts_failed when the host hook throws', async () => {
    const { model, input } = setup([[finish()]], {
      profile: {
        resolveParts: () => {
          throw new Error('storage down');
        },
      },
    });
    const { result } = await run(input);
    expect(result.end).toEqual({
      reason: 'error',
      code: 'resolve_parts_failed',
      message: 'storage down',
    });
    expect(model.requests).toHaveLength(0);
  });

  it('ends with internal for a profile with duplicate tool names', async () => {
    const duplicated = await run(setup([[finish()]], { tools: [echo, echo] }).input);
    expect(duplicated.result.end).toMatchObject({ reason: 'error', code: 'internal' });
  });
});

describe('resolveParts', () => {
  it('runs before every model call and its output is what the model sees', async () => {
    const seen: number[] = [];
    const { model, input } = setup(
      [[call('c1', 'echo', { q: 'a' }), finish('tool-calls')], [finish()]],
      {
        profile: {
          resolveParts: (messages, ctx) => {
            seen.push(messages.length);
            expect(ctx).toEqual({ tag: 'ctx' });
            return messages.map((m) =>
              m.role === 'user'
                ? { ...m, parts: [{ type: 'text' as const, text: 'resolved' }] }
                : m,
            );
          },
        },
      },
    );
    await run(input);
    expect(seen).toEqual([1, 2]);
    expect(model.requests[0]?.messages[0]).toMatchObject({
      content: [{ type: 'text', text: 'resolved' }],
    });
  });

  it('is applied to a history that was patched for dangling calls', async () => {
    const dangling: UIMessage = {
      id: 'a1',
      role: 'assistant',
      parts: [{ type: 'tool-ask_user', toolCallId: 'c1', state: 'input-available', input: {} }],
    };
    const resolveParts = vi.fn((messages: UIMessage[]) => messages);
    await run(
      setup([[finish()]], {
        history: [text('u0', 'user', 'q'), dangling],
        profile: { resolveParts },
      }).input,
    );
    expect(resolveParts.mock.calls[0]?.[0][1]?.parts[0]).toMatchObject({
      state: 'output-available',
    });
  });
});

describe('message content', () => {
  it('keeps reasoning, text and tool calls in the order the model produced them', async () => {
    const { events } = await run(
      setup([
        [think('first'), say('then speaks'), call('c1', 'echo', { q: 'a' }), finish('tool-calls')],
        [finish()],
      ]).input,
    );
    expect(stepEnds(events)[0]?.messages[0]?.parts.map((p) => p.type)).toEqual([
      'reasoning',
      'text',
      'tool-echo',
    ]);
  });

  it('drops whitespace-only text, which providers reject once it is no longer the last block', async () => {
    const { events } = await run(
      setup([[say('\n\n'), call('c1', 'echo', { q: 'a' }), finish('tool-calls')], [finish()]])
        .input,
    );
    expect(stepEnds(events)[0]?.messages[0]?.parts.map((p) => p.type)).toEqual(['tool-echo']);
  });

  it('reports an unknown tool before complaining about its arguments', async () => {
    const { events } = await run(
      setup([
        [
          {
            type: 'tool-call',
            toolCallId: 'c1',
            toolName: 'nope',
            input: {},
            inputError: '参数不是合法的 JSON：{x',
          },
          finish('tool-calls'),
        ],
        [finish()],
      ]).input,
    );
    expect(events.find((e) => e.type === 'tool_result')).toMatchObject({
      content: '未知工具：nope',
    });
  });

  it('counts the usage of a step whose output was discarded', async () => {
    const { result } = await run(setup([[say('x'), finish('content-filter', usage(7, 3))]]).input);
    expect(result.end).toMatchObject({ reason: 'error' });
    expect(result.usage).toEqual(usage(7, 3));
  });
});

describe('aborting from the consumer side', () => {
  it('does not start the next tool once the signal fired', async () => {
    const controller = new AbortController();
    const second = vi.fn(async () => ({ content: 'ran' }));
    const first: ToolDef<Ctx> = {
      ...echo,
      name: 'first',
      async execute() {
        controller.abort();
        return { content: 'done, but the Turn was stopped' };
      },
    };
    const { events, result } = await run(
      setup(
        [[call('c1', 'first', { q: 'a' }), call('c2', 'second', { q: 'a' }), finish('tool-calls')]],
        {
          tools: [first, { ...echo, name: 'second', execute: second }],
          signal: controller.signal,
        },
      ).input,
    );
    expect(second).not.toHaveBeenCalled();
    expect(result.end).toEqual({ reason: 'aborted' });
    // The call finished and was billed: its step is discarded, but the usage is reported.
    expect(stepEnds(events)).toMatchObject([{ messages: [], usage: usage(10, 5) }]);
    expect(result.usage).toEqual(usage(10, 5));
    expect(result.estimatedUsage).toBeUndefined();
  });

  it('aborts while the host hook is still resolving parts', async () => {
    const controller = new AbortController();
    const { model, input } = setup([[finish()]], {
      signal: controller.signal,
      profile: { resolveParts: () => new Promise(() => {}) },
    });
    setTimeout(() => controller.abort(), 5);
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'aborted' });
    expect(model.requests).toHaveLength(0);
  });

  it('releases the model stream when the consumer stops iterating', async () => {
    const release = vi.fn(async () => ({ done: true as const, value: undefined }));
    const { input } = setup([
      () => ({
        [Symbol.asyncIterator]: () => {
          let sent = false;
          return {
            next: async () => {
              if (sent) return new Promise<IteratorResult<never>>(() => {});
              sent = true;
              return { done: false as const, value: say('hi') };
            },
            return: release,
          };
        },
      }),
    ]);
    const generator = runTurn(input);
    let next = await generator.next();
    while (!next.done && next.value.type !== 'text_delta') next = await generator.next();
    await generator.return(undefined as never);
    expect(release).toHaveBeenCalledTimes(1);
  });
});

describe('frozen system prompt', () => {
  const frozen = '冻结的系统提示\n\n规则 1\n\n当前用户：alice';

  it('sends input.system to every step and never evaluates the profile pipes itself', async () => {
    const render = vi.fn(() => 'from a pipe');
    const { model, input } = setup(
      [[call('c1', 'echo', { q: 'a' }), finish('tool-calls')], [finish()]],
      {
        profile: {
          prompt: {
            system: { static: [{ id: 's', render }], session: [{ id: 'x', render }] },
            turnContext: [{ id: 't', render }],
          },
        },
      },
    );
    await run({ ...input, system: frozen });
    expect(model.requests.map((r) => r.system)).toEqual([frozen, frozen]);
    expect(render).not.toHaveBeenCalled();
  });

  it('is byte for byte the same across the steps and Turns of a session', async () => {
    const first = setup([
      [call('c1', 'echo', { q: 'a' }), finish('tool-calls')],
      [say('one'), finish()],
    ]);
    const turn1 = await run({ ...first.input, system: frozen });
    const persisted = stepEnds(turn1.events).flatMap((e) => e.messages);

    const second = setup([[say('two'), finish()]], {
      history: [first.input.userMessage, ...persisted],
      userMessage: text('u2', 'user', 'next'),
    });
    await run({ ...second.input, system: frozen });

    const seen = [...first.model.requests, ...second.model.requests].map((r) => r.system);
    expect(seen).toHaveLength(3);
    expect(new Set(seen)).toEqual(new Set([frozen]));
  });

  it('puts the stored data-context of the user message ahead of the user words, and replays it', async () => {
    const contextual = (id: string, ctx: string, body: string): UIMessage => ({
      id,
      role: 'user',
      parts: [
        { type: 'data-context', data: { text: ctx } },
        { type: 'text', text: body },
      ],
    });
    const first = setup([[say('one'), finish()]], {
      userMessage: contextual('u1', '日期：周五', 'hello'),
    });
    const turn1 = await run(first.input);
    const persisted = stepEnds(turn1.events).flatMap((e) => e.messages);

    const second = setup([[say('two'), finish()]], {
      history: [first.input.userMessage, ...persisted],
      userMessage: contextual('u2', '日期：周六', 'again'),
    });
    await run(second.input);

    const wrapped = (ctx: string) => `<system-context>\n${ctx}\n</system-context>`;
    expect(first.model.requests[0]?.messages[0]).toMatchObject({
      role: 'user',
      content: [{ text: wrapped('日期：周五') }, { text: 'hello' }],
    });
    // Turn 2 replays turn 1's context exactly as stored, not re-evaluated, and adds its own.
    const replay = second.model.requests[0]?.messages ?? [];
    expect(replay[0]).toEqual(first.model.requests[0]?.messages[0]);
    expect(replay.at(-1)).toMatchObject({
      role: 'user',
      content: [{ text: wrapped('日期：周六') }, { text: 'again' }],
    });
  });

  it('rejects a user message whose data-context is malformed before calling the model', async () => {
    const { model, input } = setup([[finish()]], {
      userMessage: {
        id: 'u1',
        role: 'user',
        parts: [
          { type: 'data-context', data: { text: '' } },
          { type: 'text', text: 'hi' },
        ],
      },
    });
    const { result } = await run(input);
    expect(result.end).toMatchObject({ reason: 'error', code: 'invalid_history' });
    expect(model.requests).toHaveLength(0);
  });
});
