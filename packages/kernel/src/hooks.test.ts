import type { UIMessage } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AgentEvent } from './events';
import type { Hooks } from './hooks';
import { runTurn } from './run-turn';
import { type FakeClock, fakeClock } from './testing/fake-clock';
import { type Ctx, echo, run, setup, stepEnds, text, transitions, types } from './testing/harness';
import { step as storedStep, tokens, user } from './testing/histories';
import { recordingTelemetry } from './testing/recording-telemetry';
import { call, finish, type Script, say, scriptedModel, usage } from './testing/scripted-model';
import type { ToolDef } from './tools';

type Options = Parameters<typeof setup>[1];

/** A Turn with `hooks` on the profile; telemetry is recorded so failures can be seen. */
function withHooks(hooks: Hooks<Ctx>, scripts: Script[], options: Options = {}) {
  const telemetry = recordingTelemetry();
  const built = setup(scripts, {
    ...options,
    profile: { ...options?.profile, hooks, telemetry },
  });
  return { ...built, telemetry };
}

const toolStep = (id: string, input: unknown = { q: 'a' }) => [
  call(id, 'echo', input),
  finish('tool-calls'),
];
const done = (word = 'done') => [say(word), finish()];

const only = <T extends AgentEvent['type']>(events: AgentEvent[], type: T) =>
  events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type);

const advanceOnRetry = (clock: FakeClock) => (event: AgentEvent) => {
  if (event.type === 'retry') queueMicrotask(() => clock.advance(event.delayMs));
};

/** The model-visible text of the last message of a request. */
const lastText = (request: { messages: { content: unknown }[] } | undefined) => {
  const content = request?.messages.at(-1)?.content;
  return JSON.stringify(content);
};

/** `tool` with an `execute` that only counts its calls. */
const counting = (tool: ToolDef<Ctx>, executed: () => void): ToolDef<Ctx> => ({
  ...tool,
  execute: async () => {
    executed();
    return { content: 'ran' };
  },
});

const hookErrors = (telemetry: ReturnType<typeof recordingTelemetry>) =>
  telemetry.events.filter((e) => e.name === 'hook_error').map((e) => e.attrs.hook);

describe('beforeTurn', () => {
  it('is handed the Turn input; returning nothing or allow runs the Turn', async () => {
    const seen: unknown[] = [];
    for (const result of [undefined, { type: 'allow' as const }]) {
      const { input } = withHooks(
        {
          beforeTurn: (turn) => {
            seen.push(turn);
            return result;
          },
        },
        [done()],
        { history: [text('h1', 'user', 'earlier')] },
      );
      const { result: turn } = await run(input);
      expect(turn.end).toEqual({ reason: 'completed' });
    }
    expect(seen[0]).toMatchObject({
      ctx: { tag: 'ctx' },
      runId: 'run-1',
      history: [{ id: 'h1' }],
      userMessage: { id: 'u1' },
    });
    expect((seen[0] as { signal: AbortSignal }).signal).toBeInstanceOf(AbortSignal);
  });

  it('ends the Turn as hook_blocked with the hook’s reason, before any model call', async () => {
    const { model, input } = withHooks(
      { beforeTurn: () => ({ type: 'block', message: '内容不合规' }) },
      [done()],
    );
    const { events, result } = await run(input);
    expect(result).toEqual({
      end: { reason: 'hook_blocked', message: '内容不合规' },
      usage: usage(0, 0),
      steps: 0,
    });
    expect(types(events)).toEqual(['run_start', 'run_end']);
    expect(model.requests).toHaveLength(0);
  });

  it('says something when a block gives no reason', async () => {
    const { input } = withHooks({ beforeTurn: () => ({ type: 'block' }) }, [done()]);
    const { result } = await run(input);
    expect(result.end).toMatchObject({ reason: 'hook_blocked', message: expect.any(String) });
  });

  it('rewrites the user message the model sees, keeping what the host passed untouched', async () => {
    const original = text('u1', 'user', 'secret 123');
    const { model, input } = withHooks(
      {
        beforeTurn: () => ({
          type: 'rewrite',
          parts: [{ type: 'text', text: 'secret ***' }],
        }),
      },
      [done()],
      { userMessage: original },
    );
    await run(input);
    expect(model.requests[0]?.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'secret ***' }] },
    ]);
    expect(original.parts).toEqual([{ type: 'text', text: 'secret 123' }]);
  });

  it.each([
    ['an empty list', []],
    ['a list holding null', [null]],
    ['a list holding a number', [1]],
    ['a text part without text', [{ type: 'text' }]],
    ['a text part whose text is not a string', [{ type: 'text', text: 5 }]],
    ['a part without a type', [{ text: 'hi' }]],
    ['a part whose type is not a string', [{ type: 7 }]],
    ['a file part without url and mediaType', [{ type: 'file' }]],
    ['only blank text', [{ type: 'text', text: '  ' }]],
    ['a tool part, which a user message cannot hold', [{ type: 'tool-echo', toolCallId: 'x' }]],
  ])(
    'a rewrite with %s is an unusable result: hook_blocked, no model call, no JS error text',
    async (_what, parts) => {
      const { model, input, telemetry } = withHooks(
        { beforeTurn: () => ({ type: 'rewrite', parts: parts as never }) },
        [done()],
      );
      const { result } = await run(input);
      expect(result.end).toMatchObject({ reason: 'hook_blocked' });
      const message = (result.end as { message?: string }).message ?? '';
      expect(message).toContain('beforeTurn');
      expect(message).not.toMatch(/TypeError|Cannot read|undefined|null/);
      expect(model.requests).toHaveLength(0);
      expect(hookErrors(telemetry)).toEqual(['beforeTurn']);
    },
  );

  it('a rewrite to a text part, a file part or kernel data parts is usable', async () => {
    const partsList = [
      [{ type: 'text', text: 'hi' }],
      [{ type: 'file', url: 'https://example.com/a.png', mediaType: 'image/png' }],
      [
        { type: 'data-context', data: { text: 'ctx' } },
        { type: 'text', text: 'hi' },
      ],
    ];
    for (const parts of partsList) {
      const { model, input } = withHooks(
        { beforeTurn: () => ({ type: 'rewrite', parts: parts as never }) },
        [done()],
      );
      const { result } = await run(input);
      expect(result.end).toEqual({ reason: 'completed' });
      expect(model.requests).toHaveLength(1);
    }
  });

  it.each([
    ['an empty string', ''],
    ['only whitespace', '  \n\t '],
  ])('says something when a block gives %s as its reason', async (_what, message) => {
    const { input } = withHooks({ beforeTurn: () => ({ type: 'block', message }) }, [done()]);
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'hook_blocked', message: '本轮被 Hook 拒绝' });
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('boom');
      },
    ],
    ['rejects', () => Promise.reject(new Error('boom'))],
    ['returns something unknown', () => ({ type: 'maybe' }) as never],
  ])('fails closed when it %s: hook_blocked, no model call', async (_how, beforeTurn) => {
    const { model, input, telemetry } = withHooks({ beforeTurn }, [done()]);
    const { result } = await run(input);
    expect(result.end).toMatchObject({ reason: 'hook_blocked' });
    expect(model.requests).toHaveLength(0);
    expect(hookErrors(telemetry)).toEqual(['beforeTurn']);
  });

  it('does not leak the error message of a failed hook into the Turn end', async () => {
    const { input } = withHooks(
      {
        beforeTurn: () => {
          throw new Error('db password is hunter2');
        },
      },
      [done()],
    );
    const { result } = await run(input);
    expect(JSON.stringify(result.end)).not.toContain('hunter2');
  });

  it('stops waiting when the Turn is aborted', async () => {
    const controller = new AbortController();
    const { model, input } = withHooks(
      {
        beforeTurn: () => {
          controller.abort();
          return new Promise(() => {});
        },
      },
      [done()],
      { signal: controller.signal },
    );
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'aborted' });
    expect(model.requests).toHaveLength(0);
  });
});

describe('prepareStep', () => {
  it('runs once per step with the step, transition and visible tools', async () => {
    const states: unknown[] = [];
    const { input } = withHooks(
      {
        prepareStep: (state) => {
          states.push({
            step: state.step,
            transition: state.transition,
            tools: state.tools,
            runId: state.runId,
            messages: state.messages.length,
          });
        },
      },
      [toolStep('c1'), done()],
    );
    await run(input);
    expect(states).toEqual([
      {
        step: 1,
        transition: null,
        tools: ['echo', 'ask_user', 'present'],
        runId: 'run-1',
        messages: 1,
      },
      {
        step: 2,
        transition: 'tool_results',
        tools: ['echo', 'ask_user', 'present'],
        runId: 'run-1',
        messages: 2,
      },
    ]);
  });

  it('is not run again when a step is retried', async () => {
    const clock = fakeClock();
    const prepareStep = vi.fn();
    const { model, input } = withHooks(
      { prepareStep },
      [[{ type: 'error', code: 'server', message: 'oops' }], done()],
      { clock },
    );
    const { events } = await run(input, advanceOnRetry(clock));
    expect(transitions(events)).toEqual([null, 'retry']);
    expect(model.requests).toHaveLength(2);
    expect(prepareStep).toHaveBeenCalledTimes(1);
  });

  it('narrows the visible tools for that step only, and a hidden tool cannot be run', async () => {
    const executed = vi.fn();
    const spy: ToolDef<Ctx> = counting(echo, executed);
    const { model, input } = withHooks(
      {
        prepareStep: (state) => (state.step === 1 ? { tools: ['ask_user'] } : undefined),
      },
      [
        // The model calls a tool it was not shown.
        [call('c1', 'echo', { q: 'a' }), finish('tool-calls')],
        done(),
      ],
      { tools: [spy, { ...echo, name: 'other' }, { ...echo, name: 'ask_user' }] },
    );
    const { events } = await run(input);
    expect(model.requests[0]?.tools.map((t) => t.name)).toEqual(['ask_user']);
    expect(model.requests[1]?.tools.map((t) => t.name)).toEqual(['echo', 'other', 'ask_user']);
    expect(executed).not.toHaveBeenCalled();
    expect(only(events, 'tool_result')).toMatchObject([
      { isError: true, content: '未知工具：echo' },
    ]);
  });

  it('keeps the profile’s tool order, whatever order the patch names them in', async () => {
    const { model, input } = withHooks({ prepareStep: () => ({ tools: ['present', 'echo'] }) }, [
      done(),
    ]);
    await run(input);
    expect(model.requests[0]?.tools.map((t) => t.name)).toEqual(['echo', 'present']);
  });

  it('can hide every tool', async () => {
    const { model, input } = withHooks({ prepareStep: () => ({ tools: [] }) }, [done()]);
    await run(input);
    expect(model.requests[0]?.tools).toEqual([]);
  });

  it('appends messages as one hidden notice, saved with the step and shown to the model', async () => {
    const { model, input } = withHooks(
      {
        prepareStep: (state) =>
          state.step === 2 ? { messages: ['先说结论', '再给证据'] } : undefined,
      },
      [toolStep('c1'), done()],
    );
    const { events } = await run(input);

    expect(transitions(events)).toEqual([null, 'tool_results']);
    expect(lastText(model.requests[1])).toContain('先说结论');
    expect(lastText(model.requests[1])).toContain('再给证据');
    const second = stepEnds(events)[1]?.messages ?? [];
    expect(second.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(second[0]).toMatchObject({
      role: 'user',
      metadata: { turnId: 'run-1' },
      parts: [
        { type: 'data-notice', data: { kind: 'hook', text: '先说结论' } },
        { type: 'data-notice', data: { kind: 'hook', text: '再给证据' } },
      ],
    });
    // The first request is untouched.
    expect(JSON.stringify(model.requests[0]?.messages)).not.toContain('先说结论');
  });

  it('puts a budget reminder and its own message into the same hidden message', async () => {
    const four = [1, 2, 3, 4].map((n) => call(`c${n}`, 'echo', { q: `${n}` }));
    const { input } = withHooks(
      { prepareStep: (state) => (state.step === 2 ? { messages: ['hook says hi'] } : undefined) },
      [[...four, finish('tool-calls')], done()],
      {
        // Four of five tool calls is 80%: the reminder follows the first step.
        profile: { budget: { maxSteps: 9, maxToolCalls: 5, maxTotalTokens: 1e9, maxWallMs: 1e9 } },
      },
    );
    const { events } = await run(input);
    expect(transitions(events)).toEqual([null, 'notice_injected']);
    const [notice, ...rest] = stepEnds(events)[1]?.messages ?? [];
    expect(rest.map((m) => m.role)).toEqual(['assistant']);
    expect(notice?.parts.map((p) => (p as { data: { kind: string } }).data.kind)).toEqual([
      'budget',
      'hook',
    ]);
  });

  it('switches the model for that step only', async () => {
    const other = scriptedModel([toolStep('c1')]);
    const { model, input } = withHooks(
      { prepareStep: (state) => (state.step === 1 ? { model: other } : undefined) },
      [done()],
    );
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(other.requests).toHaveLength(1);
    expect(model.requests).toHaveLength(1);
  });

  it('passes providerOptions through the model request, on a retry of the step too', async () => {
    const clock = fakeClock();
    const providerOptions = { 'openai-compatible': { reasoning_effort: 'high' } };
    const { model, input } = withHooks(
      { prepareStep: (state) => (state.step === 1 ? { providerOptions } : undefined) },
      [[{ type: 'error', code: 'server', message: 'oops' }], toolStep('c1'), done()],
      { clock },
    );
    await run(input, advanceOnRetry(clock));
    expect(model.requests.map((r) => r.providerOptions)).toEqual([
      providerOptions,
      providerOptions,
      undefined,
    ]);
  });

  it('cannot touch the system prompt: every request carries the frozen one', async () => {
    const { model, input } = withHooks(
      { prepareStep: () => ({ messages: ['x'], tools: ['echo'] }) },
      [toolStep('c1'), done()],
    );
    await run(input);
    expect(new Set(model.requests.map((r) => r.system))).toEqual(new Set([input.system]));
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('boom');
      },
    ],
    ['rejects', () => Promise.reject(new Error('boom'))],
    ['returns a patch that is not an object', () => 'nope' as never],
    ['names a tool that is not visible', () => ({ tools: ['nope'] })],
    ['appends a blank message', () => ({ messages: ['  '] })],
    ['appends a non-string message', () => ({ messages: [1 as never] })],
    ['offers a model that is not a ModelPort', () => ({ model: {} as never })],
    ['gives a model label that is not a string', () => ({ modelLabel: 1 as never })],
    ['sends malformed providerOptions', () => ({ providerOptions: { a: 'b' } as never })],
  ])(
    'fails closed when it %s: hook_blocked before the model is called',
    async (_how, prepareStep) => {
      const { model, input, telemetry } = withHooks({ prepareStep }, [done()]);
      const { events, result } = await run(input);
      expect(result.end).toMatchObject({ reason: 'hook_blocked' });
      expect(model.requests).toHaveLength(0);
      expect(types(events)).toEqual(['run_start', 'run_end']);
      expect(hookErrors(telemetry)).toEqual(['prepareStep']);
    },
  );

  it('keeps the earlier steps when it fails later', async () => {
    const { events, result } = await run(
      withHooks(
        {
          prepareStep: (state) => {
            if (state.step === 2) throw new Error('boom');
          },
        },
        [toolStep('c1'), done()],
      ).input,
    );
    expect(result.end).toMatchObject({ reason: 'hook_blocked' });
    expect(stepEnds(events)).toHaveLength(1);
    expect(result.steps).toBe(1);
  });

  it('stops waiting when the Turn is aborted', async () => {
    const controller = new AbortController();
    const { model, input } = withHooks(
      {
        prepareStep: () => {
          controller.abort();
          return new Promise(() => {});
        },
      },
      [done()],
      { signal: controller.signal },
    );
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'aborted' });
    expect(model.requests).toHaveLength(0);
  });

  it('sizes the context with the tools the step shows', async () => {
    // A huge tool pushes an otherwise small history over the level 2 threshold; hiding it must not.
    const huge: ToolDef<Ctx> = { ...echo, name: 'huge', description: tokens(6_000) };
    const history: UIMessage[] = [1, 2, 3, 4, 5, 6, 7].flatMap((n) => [
      user(`u${n}`, `q${n}`),
      storedStep(`a${n}`, `t${n}`, {
        tools: [
          { id: `c${n}a`, output: tokens(900) },
          { id: `c${n}b`, output: tokens(900) },
        ],
      }),
    ]);
    const limits = { contextWindowTokens: 24_000, maxOutputTokensPerStep: 1_000 };
    const cleared = async (hooks: Hooks<Ctx>) => {
      const { input } = withHooks(hooks, [done()], {
        history,
        tools: [echo, huge],
        profile: { limits, compaction: { summary: false } },
      });
      const { events } = await run(input);
      return events.filter((e) => e.type === 'compaction' && e.level === 'clear_old_results');
    };
    expect(await cleared({})).toHaveLength(1);
    expect(await cleared({ prepareStep: () => ({ tools: ['echo'] }) })).toHaveLength(0);
  });
});

describe('beforeToolCall', () => {
  const coerced: ToolDef<Ctx> = {
    name: 'echo',
    description: 'Echo',
    inputSchema: z.object({ n: z.coerce.number() }),
    exposure: 'always',
    execute: async (input) => ({ content: `ran:${JSON.stringify(input)}` }),
  };

  it('sees the validated input and the call; nothing returned allows it', async () => {
    const seen: unknown[] = [];
    const { input } = withHooks(
      {
        beforeToolCall: (c) => {
          seen.push({ ...c, signal: undefined });
        },
      },
      [toolStep('c1', { n: '3' }), done()],
      { tools: [coerced] },
    );
    const { events } = await run(input);
    expect(seen).toMatchObject([
      {
        step: 1,
        toolCallId: 'c1',
        toolName: 'echo',
        input: { n: 3 },
        runId: 'run-1',
        ctx: { tag: 'ctx' },
      },
    ]);
    expect(only(events, 'tool_result')[0]).toMatchObject({
      content: 'ran:{"n":3}',
      isError: false,
    });
  });

  it('deny answers the model with an error carrying the reason; the tool does not run', async () => {
    const executed = vi.fn();
    const { input, model } = withHooks(
      { beforeToolCall: () => ({ type: 'deny', reason: '不允许读取该资源' }) },
      [toolStep('c1'), done()],
      { tools: [counting(echo, executed)] },
    );
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(executed).not.toHaveBeenCalled();
    const [toolResult] = only(events, 'tool_result');
    expect(toolResult).toMatchObject({ isError: true });
    expect(toolResult?.content).toContain('不允许读取该资源');
    expect(stepEnds(events)[0]?.messages[0]?.parts[0]).toMatchObject({
      type: 'tool-echo',
      state: 'output-error',
    });
    expect(JSON.stringify(model.requests[1]?.messages)).toContain('不允许读取该资源');
  });

  it('modify runs the tool with the new input, validated again; the stored call keeps the model’s input', async () => {
    const { input } = withHooks(
      { beforeToolCall: () => ({ type: 'modify', input: { n: '7' } }) },
      [toolStep('c1', { n: 1 }), done()],
      { tools: [coerced] },
    );
    const { events } = await run(input);
    expect(only(events, 'tool_result')[0]?.content).toBe('ran:{"n":7}');
    expect(only(events, 'tool_call')[0]?.input).toEqual({ n: 1 });
    expect(stepEnds(events)[0]?.messages[0]?.parts[0]).toMatchObject({
      type: 'tool-echo',
      input: { n: 1 },
      output: 'ran:{"n":7}',
    });
  });

  it('modify to an input the schema rejects is an error result, and the tool does not run', async () => {
    const executed = vi.fn();
    const { input } = withHooks(
      { beforeToolCall: () => ({ type: 'modify', input: { n: 'abc' } }) },
      [toolStep('c1', { n: 1 }), done()],
      { tools: [counting(coerced, executed)] },
    );
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(executed).not.toHaveBeenCalled();
    expect(only(events, 'tool_result')[0]).toMatchObject({ isError: true });
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('boom');
      },
    ],
    ['rejects', () => Promise.reject(new Error('boom'))],
    ['returns something unknown', () => ({ type: 'maybe' }) as never],
  ])('denies the call when it %s, and the Turn goes on', async (_how, beforeToolCall) => {
    const executed = vi.fn();
    const { input, telemetry } = withHooks({ beforeToolCall }, [toolStep('c1'), done()], {
      tools: [counting(echo, executed)],
    });
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(executed).not.toHaveBeenCalled();
    expect(only(events, 'tool_result')[0]).toMatchObject({ isError: true });
    expect(hookErrors(telemetry)).toEqual(['beforeToolCall']);
  });

  it('is not asked about calls that never run: unknown tools, bad arguments, client-side tools', async () => {
    const beforeToolCall = vi.fn();
    const { input } = withHooks({ beforeToolCall }, [
      [
        call('c1', 'nope', {}),
        call('c2', 'echo', { wrong: 1 }),
        call('c3', 'ask_user', { question: 'q' }),
        finish('tool-calls'),
      ],
    ]);
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'yielded' });
    expect(beforeToolCall).not.toHaveBeenCalled();
  });

  it('is asked once per call that runs, parallel ones included', async () => {
    const names: string[] = [];
    const parallel: ToolDef<Ctx> = { ...echo, concurrency: 'parallel' };
    const { input } = withHooks(
      {
        beforeToolCall: async (c) => {
          names.push(c.toolCallId);
        },
      },
      [
        [call('c1', 'echo', { q: 'a' }), call('c2', 'echo', { q: 'b' }), finish('tool-calls')],
        done(),
      ],
      { tools: [parallel] },
    );
    await run(input);
    expect(names.sort()).toEqual(['c1', 'c2']);
  });

  it('stops waiting when the Turn is aborted, leaving the call unanswered', async () => {
    const controller = new AbortController();
    const { input } = withHooks(
      {
        beforeToolCall: () => {
          controller.abort();
          return new Promise(() => {});
        },
      },
      [toolStep('c1'), done()],
      { signal: controller.signal },
    );
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'aborted' });
    expect(only(events, 'tool_result')).toEqual([]);
  });
});

describe('afterToolCall', () => {
  it('rewrites the result the model gets, and the kernel caps the rewritten result', async () => {
    const { input, model } = withHooks(
      {
        afterToolCall: (c, result) => ({
          content: `${c.toolName}/${c.input && JSON.stringify(c.input)}/${result.content}/${'x'.repeat(20_000)}`,
        }),
      },
      [toolStep('c1'), done()],
    );
    const { events } = await run(input);
    const [toolResult] = only(events, 'tool_result');
    expect(toolResult?.content.startsWith('echo/{"q":"a"}/echo:{"q":"a"}/')).toBe(true);
    expect(toolResult?.content).toContain('已省略中间');
    expect(toolResult?.content.length).toBeLessThan(8_100);
    expect(only(events, 'compaction')).toMatchObject([
      { level: 'tool_result_cap', toolCallId: 'c1' },
    ]);
    expect(JSON.stringify(model.requests[1]?.messages)).toContain('echo/');
  });

  it('can turn a result into an error or end the Turn', async () => {
    const { input } = withHooks(
      { afterToolCall: () => ({ content: 'blocked by policy', isError: true, endTurn: true }) },
      [toolStep('c1'), done()],
    );
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'yielded' });
    expect(only(events, 'tool_result')[0]).toMatchObject({
      isError: true,
      content: 'blocked by policy',
    });
  });

  it('nothing returned keeps the result; it sees errors a tool threw', async () => {
    const seen: unknown[] = [];
    const bad: ToolDef<Ctx> = {
      ...echo,
      execute: async () => {
        throw new Error('tool broke');
      },
    };
    const { input } = withHooks(
      {
        afterToolCall: (_c, result) => {
          seen.push(result);
        },
      },
      [toolStep('c1'), done()],
      { tools: [bad] },
    );
    const { events } = await run(input);
    expect(seen).toEqual([{ content: '工具 echo 执行失败：tool broke', isError: true }]);
    expect(only(events, 'tool_result')[0]?.content).toBe('工具 echo 执行失败：tool broke');
  });

  it('is not run for a call that was denied or never ran', async () => {
    const afterToolCall = vi.fn();
    const { input } = withHooks({ beforeToolCall: () => ({ type: 'deny' }), afterToolCall }, [
      [call('c1', 'nope', {}), call('c2', 'echo', { q: 'a' }), finish('tool-calls')],
      done(),
    ]);
    await run(input);
    expect(afterToolCall).not.toHaveBeenCalled();
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('secret reason');
      },
    ],
    ['rejects', () => Promise.reject(new Error('secret reason'))],
    ['returns a result without content', () => ({ isError: true }) as never],
  ])(
    'replaces the result with an error when it %s, without the original',
    async (_how, afterToolCall) => {
      const { input, telemetry } = withHooks({ afterToolCall }, [toolStep('c1'), done()]);
      const { events, result } = await run(input);
      expect(result.end).toEqual({ reason: 'completed' });
      const [toolResult] = only(events, 'tool_result');
      expect(toolResult?.isError).toBe(true);
      expect(toolResult?.content).not.toContain('echo:');
      expect(toolResult?.content).not.toContain('secret reason');
      expect(hookErrors(telemetry)).toEqual(['afterToolCall']);
    },
  );

  it('stops waiting when the Turn is aborted', async () => {
    const controller = new AbortController();
    const { input } = withHooks(
      {
        afterToolCall: () => {
          controller.abort();
          return new Promise(() => {});
        },
      },
      [toolStep('c1'), done()],
      { signal: controller.signal },
    );
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'aborted' });
    expect(only(events, 'tool_result')).toEqual([]);
  });
});

describe('afterStep', () => {
  it('sees every completed step, the last one included, with what it added', async () => {
    const steps: unknown[] = [];
    const { input } = withHooks(
      {
        afterStep: (s) => {
          steps.push({
            step: s.step,
            reason: s.finishReason,
            usage: s.usage,
            messages: s.messages.length,
          });
        },
      },
      [[...toolStep('c1').slice(0, 1), finish('tool-calls', usage(11, 3))], done()],
    );
    await run(input);
    expect(steps).toEqual([
      { step: 1, reason: 'tool-calls', usage: usage(11, 3), messages: 1 },
      { step: 2, reason: 'stop', usage: usage(10, 5), messages: 1 },
    ]);
  });

  it('block ends the Turn as hook_blocked; the step was already reported and is kept', async () => {
    const { model, input } = withHooks(
      { afterStep: () => ({ type: 'block', message: '输出不合规' }) },
      [toolStep('c1'), done()],
    );
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'hook_blocked', message: '输出不合规' });
    expect(types(events)).toContain('step_end');
    expect(stepEnds(events)).toHaveLength(1);
    expect(model.requests).toHaveLength(1);
    expect(result.steps).toBe(1);
  });

  it.each([
    ['an empty string', ''],
    ['only whitespace', '  \n\t '],
  ])('says something when a block gives %s as its reason', async (_what, message) => {
    const { input } = withHooks({ afterStep: () => ({ type: 'block', message }) }, [done()]);
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'hook_blocked', message: '本轮被 Hook 拒绝' });
  });

  it('block wins over the Turn completing, yielding or running out of budget on that step', async () => {
    const cases: [string, Script[], Options][] = [
      ['completed', [done()], {}],
      ['yielded', [[call('c1', 'ask_user', { question: 'q' }), finish('tool-calls')]], {}],
      [
        'budget',
        [toolStep('c1')],
        {
          profile: {
            budget: { maxSteps: 1, maxToolCalls: 9, maxTotalTokens: 1e9, maxWallMs: 1e9 },
          },
        },
      ],
    ];
    for (const [, scripts, options] of cases) {
      const { input } = withHooks({ afterStep: () => ({ type: 'block' }) }, scripts, options);
      const { result } = await run(input);
      expect(result.end).toMatchObject({ reason: 'hook_blocked' });
    }
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('boom');
      },
    ],
    ['rejects', () => Promise.reject(new Error('boom'))],
    ['returns something unknown', () => ({ type: 'pass' }) as never],
  ])('fails closed when it %s: hook_blocked', async (_how, afterStep) => {
    const { input, telemetry } = withHooks({ afterStep }, [toolStep('c1'), done()]);
    const { result } = await run(input);
    expect(result.end).toMatchObject({ reason: 'hook_blocked' });
    expect(result.steps).toBe(1);
    expect(hookErrors(telemetry)).toEqual(['afterStep']);
  });

  it('is not run for a step whose output was discarded', async () => {
    const afterStep = vi.fn();
    const { input } = withHooks({ afterStep }, [[say('x'), finish('content-filter')]]);
    const { result } = await run(input);
    expect(result.end).toMatchObject({ reason: 'error' });
    expect(afterStep).not.toHaveBeenCalled();
  });

  it('stops waiting when the Turn is aborted', async () => {
    const controller = new AbortController();
    const { input } = withHooks(
      {
        afterStep: () => {
          controller.abort();
          return new Promise(() => {});
        },
      },
      [toolStep('c1'), done()],
      { signal: controller.signal },
    );
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'aborted' });
  });
});

describe('beforeStop', () => {
  it('nothing returned lets the Turn complete', async () => {
    const beforeStop = vi.fn();
    const { input } = withHooks({ beforeStop }, [done()]);
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(beforeStop).toHaveBeenCalledTimes(1);
    expect(beforeStop.mock.calls[0]?.[0]).toMatchObject({ step: 1, finishReason: 'stop' });
  });

  it('continue appends a message and runs another step, as hook_continue', async () => {
    let asked = 0;
    const { model, input } = withHooks(
      {
        beforeStop: () => {
          asked += 1;
          return asked === 1 ? { type: 'continue', message: '请再核对一遍数字' } : undefined;
        },
      },
      [done('first'), done('second')],
    );
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(result.steps).toBe(2);
    expect(transitions(events)).toEqual([null, 'hook_continue']);
    expect(lastText(model.requests[1])).toContain('请再核对一遍数字');
    // The message is saved ahead of the second step's own message, so a replay gives the same prefix.
    const second = stepEnds(events)[1]?.messages ?? [];
    expect(second.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(second[0]?.parts).toEqual([
      { type: 'data-notice', data: { kind: 'hook', text: '请再核对一遍数字' } },
    ]);
  });

  it('cannot get the Turn past its budget, and is not asked once the budget is used up', async () => {
    const beforeStop = vi.fn(() => ({ type: 'continue' as const, message: '再来一次' }));
    const { model, input } = withHooks({ beforeStop }, [done('1'), done('2'), done('3')], {
      profile: { budget: { maxSteps: 3, maxToolCalls: 9, maxTotalTokens: 1e9, maxWallMs: 1e9 } },
    });
    const { result } = await run(input);
    // The third answer used the last step: nothing could read what the hook would hand over, so it is not asked.
    expect(result.end).toEqual({ reason: 'completed' });
    expect(model.requests).toHaveLength(3);
    expect(beforeStop).toHaveBeenCalledTimes(2);
  });

  it('is not asked on a final answer that used the last step, so nothing is claimed for a step that cannot run', async () => {
    const beforeStop = vi.fn();
    const { input } = withHooks({ beforeStop }, [done('only')], {
      profile: { budget: { maxSteps: 1, maxToolCalls: 9, maxTotalTokens: 1e9, maxWallMs: 1e9 } },
    });
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(beforeStop).not.toHaveBeenCalled();
  });

  it('hook_continue is the reason even when a budget reminder came along', async () => {
    const { input } = withHooks(
      { beforeStop: (s) => (s.step === 4 ? { type: 'continue', message: '检查' } : undefined) },
      [
        toolStep('c1'),
        toolStep('c2', { q: 'b' }),
        toolStep('c3', { q: 'c' }),
        done('4'),
        done('5'),
      ],
      // The fourth completed step is 80% of five.
      {
        profile: { budget: { maxSteps: 5, maxToolCalls: 99, maxTotalTokens: 1e9, maxWallMs: 1e9 } },
      },
    );
    const { events } = await run(input);
    expect(transitions(events)).toEqual([
      null,
      'tool_results',
      'tool_results',
      'tool_results',
      'hook_continue',
    ]);
    const notice = stepEnds(events)[4]?.messages[0];
    expect(notice?.parts.map((p) => (p as { data: { kind: string } }).data.kind)).toEqual([
      'budget',
      'hook',
    ]);
  });

  it('is not asked while the model is calling tools, yielding or was cut off', async () => {
    const beforeStop = vi.fn();
    const { input } = withHooks({ beforeStop }, [
      toolStep('c1'),
      [call('c2', 'ask_user', { question: 'q' }), finish('tool-calls')],
    ]);
    await run(input);
    const truncated = withHooks({ beforeStop }, [[say('cut'), finish('length')], done()]);
    await run(truncated.input);
    expect(beforeStop).toHaveBeenCalledTimes(1); // only the last, natural stop of the truncation run
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('boom');
      },
    ],
    ['rejects', () => Promise.reject(new Error('boom'))],
    ['returns a continue without a message', () => ({ type: 'continue', message: ' ' }) as never],
    ['returns something unknown', () => ({ type: 'stop' }) as never],
  ])(
    'fails closed when it %s: hook_blocked, the finished step stays saved',
    async (_how, beforeStop) => {
      const { input, telemetry } = withHooks({ beforeStop }, [done()]);
      const { events } = await run(input);
      expect(events.at(-1)).toMatchObject({ type: 'run_end', end: { reason: 'hook_blocked' } });
      expect(stepEnds(events)).toHaveLength(1);
      expect(hookErrors(telemetry)).toEqual(['beforeStop']);
    },
  );

  it('stops waiting when the Turn is aborted', async () => {
    const controller = new AbortController();
    const { input } = withHooks(
      {
        beforeStop: () => {
          controller.abort();
          return new Promise(() => {});
        },
      },
      [done()],
      { signal: controller.signal },
    );
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'aborted' });
  });
});

describe('onEvent', () => {
  it('sees every event in order, run_start and run_end included', async () => {
    const seen: AgentEvent[] = [];
    const { input } = withHooks({ onEvent: (event) => void seen.push(event) }, [
      toolStep('c1'),
      done(),
    ]);
    const { events } = await run(input);
    expect(seen).toEqual(events);
    expect(types(seen)[0]).toBe('run_start');
    expect(types(seen).at(-1)).toBe('run_end');
  });

  it('is awaited before the next event is produced', async () => {
    const log: string[] = [];
    const { input } = withHooks(
      {
        onEvent: async (event) => {
          log.push(`start:${event.type}`);
          await Promise.resolve();
          await Promise.resolve();
          log.push(`end:${event.type}`);
        },
      },
      [done()],
    );
    await run(input);
    // Never two in flight at once.
    for (let i = 0; i < log.length; i += 2) {
      expect(log[i]?.startsWith('start:')).toBe(true);
      expect(log[i + 1]).toBe(log[i]?.replace('start:', 'end:'));
    }
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('boom');
      },
    ],
    ['rejects', () => Promise.reject(new Error('boom'))],
  ])('is swallowed when it %s: the Turn and its events are unaffected', async (_how, onEvent) => {
    const plain = await run(setup([toolStep('c1'), done()]).input);
    const { input, telemetry } = withHooks({ onEvent }, [toolStep('c1'), done()]);
    const { events, result } = await run(input);
    expect(events).toEqual(plain.events);
    expect(result).toEqual(plain.result);
    expect(hookErrors(telemetry).length).toBe(events.length);
    expect(new Set(hookErrors(telemetry))).toEqual(new Set(['onEvent']));
  });

  it('cannot hold up an abort, and still hears run_end', async () => {
    const controller = new AbortController();
    const seen: string[] = [];
    const { input } = withHooks(
      {
        onEvent: (event) => {
          seen.push(event.type);
          if (event.type === 'step_start') controller.abort();
          // Never finishes, once the Turn has started.
          return event.type === 'run_start' ? undefined : new Promise(() => {});
        },
      },
      [done()],
      { signal: controller.signal },
    );
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'aborted' });
    expect(seen.at(-1)).toBe('run_end');
  });
});

describe('hook inputs are copies', () => {
  /** Vandalizes `value` in place, so anything shared with the kernel, the host or a consumer shows it. */
  function scribble(value: unknown, depth = 0): void {
    if (typeof value !== 'object' || value === null || depth > 20) return;
    if (Array.isArray(value)) {
      for (const item of value) scribble(item, depth + 1);
      value.push('HACKED');
      return;
    }
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      scribble(record[key], depth + 1);
      if (typeof record[key] === 'string') record[key] = 'HACKED';
      else if (typeof record[key] === 'number') record[key] = -1;
    }
    record.hacked = true;
  }

  const passthrough: ToolDef<Ctx> = {
    ...echo,
    // Parsing with z.unknown() returns the very object it was given.
    inputSchema: z.unknown(),
    execute: async (input) => ({ content: `ran:${JSON.stringify(input)}` }),
  };
  const nested = { q: 'a', deep: { list: [1, 2, { k: 'v' }] } };
  const earlier = (): UIMessage[] => [
    text('h1', 'user', 'earlier question'),
    { id: 'h2', role: 'assistant', parts: [{ type: 'text', text: 'earlier answer' }] },
  ];
  const scripts = (): Script[] => [
    [call('c1', 'echo', structuredClone(nested)), finish('tool-calls')],
    done('first'),
    done('second'),
  ];

  /**
   * Runs the Turn with `hooks` (which scribble on whatever they are given) and again without, and
   * checks that nothing of the Turn differs: the events, what the model was sent, the usage, and
   * what the host handed in.
   */
  async function expectUnaffected(hooks: Hooks<Ctx>, options: Options = {}) {
    const history = earlier();
    const userMessage = text('u1', 'user', 'the question');
    const common = { tools: [passthrough], ...options };
    const plain = setup(scripts(), { ...common, history: earlier(), userMessage });
    const baseline = await run(plain.input);
    const hooked = withHooks(hooks, scripts(), { ...common, history, userMessage });
    const actual = await run(hooked.input);

    expect(actual.events).toEqual(baseline.events);
    expect(actual.result).toEqual(baseline.result);
    expect(hooked.model.requests.map((r) => r.messages)).toEqual(
      plain.model.requests.map((r) => r.messages),
    );
    expect(history).toEqual(earlier());
    expect(userMessage).toEqual(text('u1', 'user', 'the question'));
    expect(hookErrors(hooked.telemetry)).toEqual([]);
    return actual;
  }

  it('beforeTurn can not change the history array, its messages or the user message', async () => {
    await expectUnaffected({
      beforeTurn: (turn) => {
        scribble(turn.history);
        scribble(turn.userMessage);
        (turn.history as UIMessage[]).length = 0;
        return undefined;
      },
    });
  });

  it('prepareStep can not change the messages the model is shown, or the tools the kernel checks against', async () => {
    await expectUnaffected({
      prepareStep: (state) => {
        scribble(state.messages);
        (state.messages as UIMessage[]).length = 0;
        scribble(state.tools);
        return undefined;
      },
    });
    // Adding a name to `tools` does not make it a tool the step can name.
    const { input, telemetry } = withHooks(
      {
        prepareStep: (state) => {
          (state.tools as string[]).push('ghost');
          return { tools: ['ghost'] };
        },
      },
      scripts(),
      { tools: [passthrough] },
    );
    const { result } = await run(input);
    expect(result.end).toMatchObject({ reason: 'hook_blocked' });
    expect(hookErrors(telemetry)).toEqual(['prepareStep']);
  });

  it('beforeToolCall can not change the input the tool runs with or the one that is saved', async () => {
    const actual = await expectUnaffected({
      beforeToolCall: (c) => {
        scribble(c.input);
        return undefined;
      },
    });
    expect(only(actual.events, 'tool_result')[0]?.content).toBe(`ran:${JSON.stringify(nested)}`);
    expect(stepEnds(actual.events)[0]?.messages[0]?.parts[0]).toMatchObject({ input: nested });
  });

  it('afterToolCall can not change the input, or the result it is shown unless it returns one', async () => {
    const actual = await expectUnaffected({
      afterToolCall: (c, result) => {
        scribble(c.input);
        scribble(result);
        return undefined;
      },
    });
    expect(only(actual.events, 'tool_result')[0]).toMatchObject({
      content: `ran:${JSON.stringify(nested)}`,
      isError: false,
    });
  });

  it('afterStep can not change the step’s messages, which are the ones the host stores, or its usage', async () => {
    await expectUnaffected({
      afterStep: (step) => {
        scribble(step.messages);
        scribble(step.usage);
        (step.messages as UIMessage[]).length = 0;
        return undefined;
      },
    });
  });

  it('beforeStop can not change the step’s messages or usage either', async () => {
    await expectUnaffected({
      beforeStop: (step) => {
        scribble(step.messages);
        scribble(step.usage);
        (step.messages as UIMessage[]).length = 0;
        return undefined;
      },
    });
  });

  it('onEvent can not change the events the consumer gets, or what they refer to', async () => {
    await expectUnaffected({
      onEvent: (event) => {
        scribble(event);
      },
    });
  });

  it('every hook gets its own copy: one hook’s changes are not seen by the next', async () => {
    const afterStepSaw: unknown[] = [];
    const beforeStopSaw: unknown[] = [];
    const { input } = withHooks(
      {
        afterStep: (step) => {
          afterStepSaw.push(structuredClone(step.messages));
          scribble(step.messages);
        },
        beforeStop: (step) => {
          beforeStopSaw.push(structuredClone(step.messages));
        },
      },
      [done()],
    );
    await run(input);
    expect(beforeStopSaw).toEqual(afterStepSaw);
  });
});

describe('what a hook is told about the run', () => {
  /** Every hook records the base fields it was given. */
  const recording = () => {
    const seen: Record<string, { runId: unknown; parentRunId: unknown; has: boolean }> = {};
    const note = (name: string, base: { runId?: unknown; parentRunId?: unknown }) => {
      seen[name] = {
        runId: base.runId,
        parentRunId: base.parentRunId,
        has: 'parentRunId' in base,
      };
    };
    const hooks: Hooks<Ctx> = {
      beforeTurn: (b) => void note('beforeTurn', b),
      prepareStep: (b) => void note('prepareStep', b),
      beforeToolCall: (b) => void note('beforeToolCall', b),
      afterToolCall: (b) => void note('afterToolCall', b),
      afterStep: (b) => void note('afterStep', b),
      beforeStop: (b) => void note('beforeStop', b),
      onEvent: (event) => void note('onEvent', event),
    };
    return { seen, hooks };
  };
  const all = [
    'beforeTurn',
    'prepareStep',
    'beforeToolCall',
    'afterToolCall',
    'afterStep',
    'beforeStop',
    'onEvent',
  ];

  it('hands the parent run id to every hook when the Turn has one', async () => {
    const { seen, hooks } = recording();
    const { input } = withHooks(hooks, [toolStep('c1'), done()], { parentRunId: 'parent-9' });
    await run(input);
    expect(Object.keys(seen).sort()).toEqual([...all].sort());
    for (const name of all) {
      expect(seen[name], name).toMatchObject({ runId: 'run-1', parentRunId: 'parent-9' });
    }
  });

  it('has no parent run id on any hook when the Turn has none', async () => {
    const { seen, hooks } = recording();
    const { input } = withHooks(hooks, [toolStep('c1'), done()]);
    await run(input);
    for (const name of all) expect(seen[name], name).toMatchObject({ has: false });
  });
});

describe('tool call hooks, default reasons', () => {
  it.each([
    ['no reason', undefined],
    ['an empty reason', ''],
    ['a blank reason', '  \n '],
  ])('deny with %s tells the model the call was refused by a hook', async (_what, reason) => {
    const { input } = withHooks(
      { beforeToolCall: () => ({ type: 'deny', ...(reason === undefined ? {} : { reason }) }) },
      [toolStep('c1'), done()],
    );
    const { events } = await run(input);
    expect(only(events, 'tool_result')[0]).toMatchObject({
      isError: true,
      content: '工具 echo 的调用被拒绝：该调用被 Hook 拒绝',
    });
  });
});

describe('afterStep on truncated steps', () => {
  it('is called for a step that was cut off at the output limit, with that finish reason', async () => {
    const seen: [number, string][] = [];
    const { input } = withHooks({ afterStep: (s) => void seen.push([s.step, s.finishReason]) }, [
      [say('cut'), finish('length')],
      done(),
    ]);
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(seen).toEqual([
      [1, 'length'],
      [2, 'stop'],
    ]);
  });

  it('block on a truncated step ends the Turn before the recovery step', async () => {
    const { model, input } = withHooks(
      {
        afterStep: (s) =>
          s.finishReason === 'length' ? { type: 'block', message: '停' } : undefined,
      },
      [[say('cut'), finish('length')], done()],
    );
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'hook_blocked', message: '停' });
    expect(model.requests).toHaveLength(1);
  });
});

describe('hooks and the tool timeout', () => {
  const slowTool = (timeoutMs: number, execute: ToolDef<Ctx>['execute']): ToolDef<Ctx> => ({
    ...echo,
    timeoutMs,
    execute,
  });

  /** Runs `body` with fake timers, so no test waits for real time. */
  const withFakeTimers = async (body: () => Promise<void>) => {
    vi.useFakeTimers();
    try {
      await body();
    } finally {
      vi.useRealTimers();
    }
  };

  it('afterToolCall hanging past the tool’s timeout is not reported as the tool timing out; only an abort ends the wait', async () => {
    await withFakeTimers(async () => {
      const controller = new AbortController();
      let hookCalled!: () => void;
      const called = new Promise<void>((resolve) => {
        hookCalled = resolve;
      });
      const executed = vi.fn();
      const { input } = withHooks(
        {
          afterToolCall: () => {
            hookCalled();
            return new Promise(() => {});
          },
        },
        [toolStep('c1'), done()],
        {
          signal: controller.signal,
          tools: [
            slowTool(1_000, async () => {
              executed();
              return { content: 'side effect done' };
            }),
          ],
        },
      );
      const seen: AgentEvent[] = [];
      const running = run(input, (event) => seen.push(event));
      await called;
      // Far past the tool's own timeout: it ran and finished long before.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(only(seen, 'tool_result')).toEqual([]);
      controller.abort();
      const { events, result } = await running;
      expect(result.end).toEqual({ reason: 'aborted' });
      expect(executed).toHaveBeenCalledTimes(1);
      expect(only(events, 'tool_result')).toEqual([]);
      expect(JSON.stringify(events)).not.toContain('执行超时');
    });
  });

  it('a slow beforeToolCall (an approval, say) does not eat into the tool’s own timeout', async () => {
    await withFakeTimers(async () => {
      let hookCalled!: () => void;
      const called = new Promise<void>((resolve) => {
        hookCalled = resolve;
      });
      let approve!: () => void;
      const approval = new Promise<void>((resolve) => {
        approve = resolve;
      });
      let toolStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        toolStarted = resolve;
      });
      const { input } = withHooks(
        {
          beforeToolCall: async () => {
            hookCalled();
            await approval;
            return { type: 'allow' };
          },
        },
        [toolStep('c1'), done()],
        {
          tools: [
            slowTool(1_000, async () => {
              toolStarted();
              await new Promise(() => {});
              return { content: 'never' };
            }),
          ],
        },
      );
      const seen: AgentEvent[] = [];
      const running = run(input, (event) => seen.push(event));
      await called;
      // Waiting for the approval takes five times the tool's timeout.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(only(seen, 'tool_result')).toEqual([]);
      approve();
      await started;
      // The tool still has its whole budget from here.
      await vi.advanceTimersByTimeAsync(999);
      expect(only(seen, 'tool_result')).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      const { events, result } = await running;
      expect(result.end).toEqual({ reason: 'completed' });
      expect(only(events, 'tool_result')[0]).toMatchObject({
        isError: true,
        content: '工具 echo 执行超时（1 秒），已中止',
      });
    });
  });

  it('a tool that takes less than its timeout after a slow beforeToolCall still finishes', async () => {
    await withFakeTimers(async () => {
      let approve!: () => void;
      const approval = new Promise<void>((resolve) => {
        approve = resolve;
      });
      const { input } = withHooks(
        {
          beforeToolCall: async () => {
            await approval;
            return { type: 'allow' };
          },
        },
        [toolStep('c1'), done()],
        {
          tools: [
            slowTool(1_000, async () => {
              await new Promise((resolve) => setTimeout(resolve, 600));
              return { content: 'finished' };
            }),
          ],
        },
      );
      const running = run(input);
      await vi.advanceTimersByTimeAsync(5_000);
      approve();
      await vi.advanceTimersByTimeAsync(600);
      const { events } = await running;
      expect(only(events, 'tool_result')[0]).toMatchObject({ content: 'finished', isError: false });
    });
  });

  it('a call whose beforeToolCall allows only after the consumer has stopped is not run', async () => {
    let approve!: () => void;
    const approval = new Promise<void>((resolve) => {
      approve = resolve;
    });
    const executed = vi.fn();
    const tool: ToolDef<Ctx> = {
      ...echo,
      concurrency: 'parallel',
      execute: async (toolInput) => {
        executed((toolInput as { q: string }).q);
        return { content: 'ran' };
      },
    };
    const { input } = withHooks(
      {
        beforeToolCall: async (c) => {
          if ((c.input as { q: string }).q === 'slow') await approval;
          return { type: 'allow' };
        },
      },
      [
        [
          call('c1', 'echo', { q: 'fast' }),
          call('c2', 'echo', { q: 'slow' }),
          finish('tool-calls'),
        ],
        done(),
      ],
      { tools: [tool] },
    );
    const generator = runTurn(input);
    for (let next = await generator.next(); !next.done; next = await generator.next()) {
      // c1 is answered while c2 still waits for its approval: stop here.
      if (next.value.type === 'tool_result') break;
    }
    await generator.return(undefined as never);
    approve();
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    expect(executed.mock.calls).toEqual([['fast']]);
  });
});

describe('hook_error telemetry', () => {
  const errorNames = (telemetry: ReturnType<typeof recordingTelemetry>) =>
    telemetry.events.filter((e) => e.name === 'hook_error').map((e) => e.attrs.error_name);

  it('tells an unusable return from a throw: the first is InvalidHookResult, the second the error’s own name', async () => {
    const invalid = withHooks({ beforeToolCall: () => ({ type: 'maybe' }) as never }, [
      toolStep('c1'),
      done(),
    ]);
    await run(invalid.input);
    expect(errorNames(invalid.telemetry)).toEqual(['InvalidHookResult']);

    const thrown = withHooks(
      {
        beforeToolCall: () => {
          throw new Error('boom');
        },
      },
      [toolStep('c1'), done()],
    );
    await run(thrown.input);
    expect(errorNames(thrown.telemetry)).toEqual(['Error']);

    const typed = withHooks(
      {
        beforeToolCall: () => {
          throw new TypeError('boom');
        },
      },
      [toolStep('c1'), done()],
    );
    await run(typed.input);
    expect(errorNames(typed.telemetry)).toEqual(['TypeError']);
  });

  it.each([
    ['beforeTurn', { beforeTurn: () => ({ type: 'maybe' }) as never }],
    ['prepareStep', { prepareStep: () => 5 as never }],
    ['afterToolCall', { afterToolCall: () => ({ isError: true }) as never }],
    ['afterStep', { afterStep: () => ({ type: 'pass' }) as never }],
    ['beforeStop', { beforeStop: () => ({ type: 'stop' }) as never }],
  ] as [string, Hooks<Ctx>][])(
    '%s: an unusable return is recorded as InvalidHookResult',
    async (_name, hooks) => {
      const { input, telemetry } = withHooks(hooks, [toolStep('c1'), done()]);
      await run(input);
      expect(errorNames(telemetry)).toEqual(['InvalidHookResult']);
    },
  );
});

describe('hooks that rely on `this`', () => {
  const names = [
    'beforeTurn',
    'prepareStep',
    'beforeToolCall',
    'afterToolCall',
    'afterStep',
    'beforeStop',
    'onEvent',
  ] as const;

  /** Every hook reads `this`, as a class that keeps its dependencies in fields would. */
  class Policy implements Hooks<Ctx> {
    readonly called: string[] = [];
    readonly tag = 'policy';
    private note(name: string) {
      this.called.push(`${name}:${this.tag}`);
    }
    beforeTurn() {
      this.note('beforeTurn');
      return undefined;
    }
    prepareStep() {
      this.note('prepareStep');
      return undefined;
    }
    beforeToolCall() {
      this.note('beforeToolCall');
      return undefined;
    }
    afterToolCall() {
      this.note('afterToolCall');
      return undefined;
    }
    afterStep() {
      this.note('afterStep');
      return undefined;
    }
    beforeStop() {
      this.note('beforeStop');
      return undefined;
    }
    onEvent() {
      this.note('onEvent');
    }
  }

  it.each(names)('%s keeps its receiver: a class instance works as the hooks', async (name) => {
    const policy = new Policy();
    const { input, telemetry } = withHooks(policy, [toolStep('c1'), done()]);
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(policy.called).toContain(`${name}:policy`);
    expect(hookErrors(telemetry)).toEqual([]);
  });

  it('works for an object literal whose hooks use this', async () => {
    const seen: string[] = [];
    const hooks = {
      mark: 'literal',
      beforeToolCall(this: { mark: string }) {
        seen.push(this.mark);
        return undefined;
      },
    };
    const { input } = withHooks(hooks, [toolStep('c1'), done()]);
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(seen).toEqual(['literal']);
  });
});

describe('without hooks', () => {
  it('a profile with an empty hooks object behaves exactly like one without', async () => {
    const scripts = (): Script[] => [toolStep('c1'), done()];
    const plain = await run(setup(scripts()).input);
    const empty = await run(withHooks({}, scripts()).input);
    expect(empty.events).toEqual(plain.events);
    expect(empty.result).toEqual(plain.result);
  });
});

describe('userMessages', () => {
  const inbox = (id: string, body: string) => ({ id, text: body });

  it('prepareStep appends them after the hidden reminders and step_end carries them', async () => {
    const { model, input } = withHooks(
      {
        prepareStep: (state) =>
          state.step === 2
            ? {
                messages: ['提醒'],
                userMessages: [inbox('s1', '换个方向'), inbox('s2', '再短一点')],
              }
            : undefined,
      },
      [toolStep('c1'), done()],
    );
    const { events } = await run(input);
    const second = stepEnds(events)[1]?.messages ?? [];
    expect(second.map((m) => m.id)).toEqual([expect.any(String), 's1', 's2', expect.any(String)]);
    expect(second.map((m) => m.role)).toEqual(['user', 'user', 'user', 'assistant']);
    expect(second[0]?.parts[0]).toMatchObject({ type: 'data-notice' });
    expect(second[1]?.parts).toEqual([{ type: 'text', text: '换个方向' }]);
    // The model sees them, ahead of its second answer, after the tool result.
    const sent = JSON.stringify(model.requests[1]?.messages);
    expect(sent.indexOf('换个方向')).toBeGreaterThan(sent.indexOf('echo'));
    expect(sent.indexOf('再短一点')).toBeGreaterThan(sent.indexOf('换个方向'));
  });

  it("stores a hook message's metadata next to the turn id, which it cannot replace", async () => {
    const { input } = withHooks(
      {
        prepareStep: (state) =>
          state.step === 1
            ? { userMessages: [{ ...inbox('s1', 'x'), metadata: { tag: 1, turnId: 'forged' } }] }
            : undefined,
      },
      [done()],
    );
    const { events } = await run(input);
    expect(stepEnds(events)[0]?.messages[0]?.metadata).toEqual({ tag: 1, turnId: 'run-1' });
  });

  it('beforeStop continue_with_users runs another step instead of completing', async () => {
    let asked = 0;
    const { model, input } = withHooks(
      {
        beforeStop: () => {
          asked += 1;
          return asked === 1
            ? { type: 'continue_with_users', messages: [inbox('s1', '还要加一条')] }
            : undefined;
        },
      },
      [done('first'), done('second')],
    );
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(result.steps).toBe(2);
    expect(transitions(events)).toEqual([null, 'hook_continue']);
    expect(lastText(model.requests[1])).toContain('还要加一条');
    const second = stepEnds(events)[1]?.messages ?? [];
    expect(second.map((m) => [m.id, m.role])).toEqual([
      ['s1', 'user'],
      [expect.any(String), 'assistant'],
    ]);
  });

  it('continue_with_users cannot get the Turn past its budget: the hook is not asked on the last step', async () => {
    const asked: number[] = [];
    const { model, input } = withHooks(
      {
        beforeStop: (s) => {
          asked.push(s.step);
          return { type: 'continue_with_users', messages: [inbox(`s${s.step}`, '再来')] };
        },
      },
      [done('1'), done('2'), done('3')],
      {
        profile: { budget: { maxSteps: 3, maxToolCalls: 9, maxTotalTokens: 1e9, maxWallMs: 1e9 } },
      },
    );
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(model.requests).toHaveLength(3);
    // Steps 1 and 2 were asked; step 3 used the budget up, so nothing was claimed for a step that cannot run.
    expect(asked).toEqual([1, 2]);
  });

  it.each([
    ['an id already in the history', [inbox('h1', 'x')]],
    ['the same id twice', [inbox('s1', 'x'), inbox('s1', 'y')]],
    ['a blank id', [inbox(' ', 'x')]],
    ['blank text', [inbox('s1', ' ')]],
  ])('rejects %s and ends the Turn as hook_blocked', async (_how, messages) => {
    const { model, input } = withHooks(
      { prepareStep: () => ({ userMessages: messages }) },
      [done()],
      { history: [text('h1', 'user', 'earlier')] },
    );
    const { result } = await run(input);
    expect(result.end).toMatchObject({ reason: 'hook_blocked' });
    expect(model.requests).toHaveLength(0);
  });

  it('beforeStop rejects an id already in the history', async () => {
    const { input } = withHooks(
      { beforeStop: () => ({ type: 'continue_with_users', messages: [inbox('u1', 'x')] }) },
      [done(), done()],
    );
    const { result } = await run(input);
    expect(result.end).toMatchObject({ reason: 'hook_blocked' });
  });
});
