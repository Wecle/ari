import type { UIMessage } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AgentEvent } from './events';
import { runTurn } from './run-turn';
import { fakeClock } from './testing/fake-clock';
import { type Ctx, echo, run, setup, stepEnds, transitions, types } from './testing/harness';
import { call, finish, usage } from './testing/scripted-model';
import {
  capResult,
  DEFAULT_MAX_RESULT_CHARS,
  DEFAULT_TOOL_TIMEOUT_MS,
  MAX_PARALLEL_TOOLS,
  MAX_REPAIR_DEPTH,
  repairToolInput,
  TOOL_PROGRESS_THROTTLE_MS,
} from './tool-exec';
import type { ToolDef } from './tools';

const results = (events: AgentEvent[]) =>
  events.flatMap((e) => (e.type === 'tool_result' ? [e] : []));

/** A promise settled from the outside, to order tool completions by hand. */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

describe('argument validation', () => {
  const add: ToolDef<Ctx> = {
    name: 'add',
    description: 'Add two numbers',
    inputSchema: z.object({ a: z.number(), b: z.number().default(10) }),
    exposure: 'always',
    execute: vi.fn(async (input) => {
      const { a, b } = input as { a: number; b: number };
      return { content: String(a + b) };
    }),
  };

  it('answers invalid arguments with an error result, skips the tool and keeps the Turn going', async () => {
    const execute = vi.fn(async () => ({ content: 'ran' }));
    const { model, input } = setup(
      [
        [call('c1', 'add', { a: 'two' }), finish('tool-calls')],
        [call('c2', 'add', { a: 2 }), finish('tool-calls')],
        [finish()],
      ],
      { tools: [{ ...add, execute }] },
    );
    const { events, result } = await run(input);

    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith({ a: 2, b: 10 }, expect.anything());
    const [bad] = results(events);
    expect(bad).toMatchObject({ toolCallId: 'c1', isError: true });
    expect(bad?.content).toContain('工具 add 的参数不合法');
    expect(bad?.content).toContain('a：');
    expect(transitions(events)).toEqual([null, 'tool_results', 'tool_results']);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(model.requests[1]?.messages[2]).toMatchObject({
      role: 'tool',
      content: [{ toolCallId: 'c1', output: { type: 'error-text' } }],
    });
    // The persisted call keeps what the model sent, so replaying it never changes the request.
    expect(stepEnds(events)[0]?.messages[0]?.parts[0]).toMatchObject({
      type: 'tool-add',
      state: 'output-error',
      input: { a: 'two' },
    });
  });

  it('lists at most five issues, with their paths', async () => {
    const wide: ToolDef<Ctx> = {
      ...add,
      name: 'wide',
      inputSchema: z.object({
        a: z.string(),
        b: z.string(),
        c: z.string(),
        d: z.string(),
        e: z.string(),
        f: z.string(),
        nested: z.object({ deep: z.number() }),
      }),
    };
    const { events } = await run(
      setup([[call('c1', 'wide', {}), finish('tool-calls')], [finish()]], { tools: [wide] }).input,
    );
    const content = results(events)[0]?.content ?? '';
    expect(content.split('；')).toHaveLength(5);
    expect(content).toContain('a：');
  });

  it('runs prepareArguments before the schema', async () => {
    const execute = vi.fn(async () => ({ content: 'ok' }));
    const tool: ToolDef<Ctx> = {
      ...add,
      name: 'lenient',
      prepareArguments: (raw) => {
        const r = raw as { a?: unknown; first?: unknown };
        return { a: Number(r.a ?? r.first) };
      },
      execute,
    };
    const { events } = await run(
      setup([[call('c1', 'lenient', { first: '7' }), finish('tool-calls')], [finish()]], {
        tools: [tool],
      }).input,
    );
    expect(execute).toHaveBeenCalledWith({ a: 7, b: 10 }, expect.anything());
    expect(results(events)[0]).toMatchObject({ isError: false });
    expect(stepEnds(events)[0]?.messages[0]?.parts[0]).toMatchObject({ input: { first: '7' } });
  });

  it('answers a throwing prepareArguments with an error result', async () => {
    const tool: ToolDef<Ctx> = {
      ...add,
      name: 'fragile',
      prepareArguments: () => {
        throw new Error('cannot reshape');
      },
    };
    const { events, result } = await run(
      setup([[call('c1', 'fragile', {}), finish('tool-calls')], [finish()]], { tools: [tool] })
        .input,
    );
    expect(results(events)[0]).toMatchObject({
      isError: true,
      content: '工具 fragile 的参数整形失败：cannot reshape',
    });
    expect(result.end).toEqual({ reason: 'completed' });
  });

  it('answers a schema that cannot be checked synchronously with an error result', async () => {
    const tool: ToolDef<Ctx> = {
      ...add,
      name: 'async_schema',
      inputSchema: z.object({}).refine(async () => true),
    };
    const { events, result } = await run(
      setup([[call('c1', 'async_schema', {}), finish('tool-calls')], [finish()]], { tools: [tool] })
        .input,
    );
    expect(results(events)[0]).toMatchObject({ isError: true });
    expect(result.end).toEqual({ reason: 'completed' });
  });

  it('validates client-side tools too, instead of yielding with garbage arguments', async () => {
    const ask: ToolDef<Ctx> = {
      name: 'ask_user',
      description: 'ask',
      inputSchema: z.object({ question: z.string() }),
      exposure: 'always',
    };
    const bad = await run(
      setup([[call('c1', 'ask_user', { question: 3 }), finish('tool-calls')], [finish()]], {
        tools: [ask],
      }).input,
    );
    expect(results(bad.events)[0]).toMatchObject({ isError: true });
    expect(bad.result.end).toEqual({ reason: 'completed' });

    const good = await run(
      setup([[call('c1', 'ask_user', { question: 'which?' }), finish('tool-calls')]], {
        tools: [ask],
      }).input,
    );
    expect(good.result.end).toEqual({ reason: 'yielded' });
  });
});

describe('timeouts', () => {
  it('turns a timeout into an error result, aborts the tool and keeps the Turn going', async () => {
    let toolSignal: AbortSignal | undefined;
    const slow: ToolDef<Ctx> = {
      ...echo,
      name: 'slow',
      timeoutMs: 20,
      async execute(_input, c) {
        toolSignal = c.signal;
        await new Promise(() => {});
        return { content: 'never' };
      },
    };
    const { model, input } = setup(
      [[call('c1', 'slow', { q: 'a' }), finish('tool-calls')], [finish()]],
      { tools: [slow] },
    );
    const { events, result } = await run(input);

    expect(results(events)[0]).toMatchObject({
      isError: true,
      content: '工具 slow 执行超时（0.02 秒），已中止',
    });
    expect(toolSignal?.aborted).toBe(true);
    expect(input.signal.aborted).toBe(false);
    expect(transitions(events)).toEqual([null, 'tool_results']);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(model.requests[1]?.messages[2]).toMatchObject({
      content: [{ toolCallId: 'c1', output: { type: 'error-text' } }],
    });
  });

  it('applies the profile default when the tool sets none, and the tool wins when it does', async () => {
    const hang = async () => new Promise<never>(() => {});
    const { events } = await run(
      setup(
        [
          [
            call('c1', 'defaulted', { q: 'a' }),
            call('c2', 'own', { q: 'a' }),
            finish('tool-calls'),
          ],
          [finish()],
        ],
        {
          tools: [
            { ...echo, name: 'defaulted', execute: hang },
            { ...echo, name: 'own', timeoutMs: 40, execute: hang },
          ],
          profile: { toolDefaults: { timeoutMs: 10 } },
        },
      ).input,
    );
    const byId = Object.fromEntries(results(events).map((r) => [r.toolCallId, r.content]));
    expect(byId.c1).toContain('0.01 秒');
    expect(byId.c2).toContain('0.04 秒');
  });

  it('applies the built-in default of 30 seconds when nobody sets a timeout', async () => {
    vi.useFakeTimers();
    try {
      const hang: ToolDef<Ctx> = { ...echo, execute: () => new Promise<never>(() => {}) };
      const running = run(
        setup([[call('c1', 'echo', { q: 'a' }), finish('tool-calls')], [finish()]], {
          tools: [hang],
        }).input,
      );
      await vi.advanceTimersByTimeAsync(DEFAULT_TOOL_TIMEOUT_MS - 1);
      let done = false;
      void running.then(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const { events, result } = await running;
      expect(DEFAULT_TOOL_TIMEOUT_MS).toBe(30_000);
      expect(results(events)[0]).toMatchObject({ isError: true });
      expect(results(events)[0]?.content).toContain('30 秒');
      expect(result.end).toEqual({ reason: 'completed' });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31, 3e9])(
    'does not time a tool out at once for the unusable timeout %s',
    async (timeoutMs) => {
      const tool: ToolDef<Ctx> = {
        ...echo,
        timeoutMs,
        async execute() {
          await new Promise((r) => setTimeout(r, 40));
          return { content: 'finished' };
        },
      };
      const { events } = await run(
        setup([[call('c1', 'echo', { q: 'a' }), finish('tool-calls')], [finish()]], {
          tools: [tool],
        }).input,
      );
      expect(results(events)[0]).toMatchObject({ content: 'finished', isError: false });
    },
  );

  it('does not time out a tool that finishes in time', async () => {
    const quick: ToolDef<Ctx> = {
      ...echo,
      name: 'quick',
      timeoutMs: 200,
      async execute() {
        await tick();
        return { content: 'fine' };
      },
    };
    const { events } = await run(
      setup([[call('c1', 'quick', { q: 'a' }), finish('tool-calls')], [finish()]], {
        tools: [quick],
      }).input,
    );
    expect(results(events)[0]).toMatchObject({ content: 'fine', isError: false });
  });
});

describe('scheduling', () => {
  it('runs parallel tools together and leaves exclusive ones alone', async () => {
    const log: string[] = [];
    const gates = new Map<string, ReturnType<typeof deferred>>();
    const gated = (name: string, concurrency?: 'parallel' | 'exclusive'): ToolDef<Ctx> => ({
      ...echo,
      name,
      ...(concurrency ? { concurrency } : {}),
      async execute() {
        log.push(`start:${name}`);
        const gate = deferred();
        gates.set(name, gate);
        await gate.promise;
        log.push(`end:${name}`);
        return { content: name };
      },
    });
    const { input } = setup(
      [
        [
          call('1', 'p1', { q: '' }),
          call('2', 'p2', { q: '' }),
          call('3', 'e1', { q: '' }),
          call('4', 'p3', { q: '' }),
          call('5', 'e2', { q: '' }),
          finish('tool-calls'),
        ],
        [finish()],
      ],
      {
        tools: [
          gated('p1', 'parallel'),
          gated('p2', 'parallel'),
          gated('e1'),
          gated('p3', 'parallel'),
          gated('e2', 'exclusive'),
        ],
      },
    );
    const running = run(input);

    await tick();
    expect(log).toEqual(['start:p1', 'start:p2']);
    gates.get('p2')?.resolve();
    await tick();
    expect(log).toEqual(['start:p1', 'start:p2', 'end:p2']);
    gates.get('p1')?.resolve();
    await tick();
    // The exclusive tool waited for both parallel ones, and the next parallel one waits for it.
    expect(log.slice(3)).toEqual(['end:p1', 'start:e1']);
    gates.get('e1')?.resolve();
    await tick();
    expect(log.slice(5)).toEqual(['end:e1', 'start:p3']);
    gates.get('p3')?.resolve();
    await tick();
    expect(log.slice(7)).toEqual(['end:p3', 'start:e2']);
    gates.get('e2')?.resolve();

    const { result } = await running;
    expect(result.end).toEqual({ reason: 'completed' });
  });

  it('treats a tool without a concurrency setting as exclusive', async () => {
    let active = 0;
    let peak = 0;
    const tool: ToolDef<Ctx> = {
      ...echo,
      async execute() {
        active += 1;
        peak = Math.max(peak, active);
        await tick();
        active -= 1;
        return { content: 'ok' };
      },
    };
    await run(
      setup(
        [
          [call('1', 'echo', { q: '' }), call('2', 'echo', { q: '' }), finish('tool-calls')],
          [finish()],
        ],
        { tools: [tool] },
      ).input,
    );
    expect(peak).toBe(1);
  });

  it(`never runs more than ${MAX_PARALLEL_TOOLS} parallel tools at once`, async () => {
    let active = 0;
    let peak = 0;
    const tool: ToolDef<Ctx> = {
      ...echo,
      concurrency: 'parallel',
      async execute() {
        active += 1;
        peak = Math.max(peak, active);
        await tick();
        active -= 1;
        return { content: 'ok' };
      },
    };
    const calls = Array.from({ length: 25 }, (_, i) => call(`c${i}`, 'echo', { q: String(i) }));
    const { events, result } = await run(
      setup([[...calls, finish('tool-calls')], [finish()]], { tools: [tool] }).input,
    );
    expect(peak).toBe(MAX_PARALLEL_TOOLS);
    expect(results(events)).toHaveLength(25);
    expect(result.end).toEqual({ reason: 'completed' });
  });

  it('writes results back in call order although tools finish in another order', async () => {
    const gates = [deferred(), deferred(), deferred()];
    const tool: ToolDef<Ctx> = {
      ...echo,
      concurrency: 'parallel',
      async execute(input) {
        const q = (input as { q: string }).q;
        await gates[Number(q)]?.promise;
        return { content: `result-${q}` };
      },
    };
    const { model, input } = setup(
      [
        [
          call('a', 'echo', { q: '0' }),
          call('b', 'echo', { q: '1' }),
          call('c', 'echo', { q: '2' }),
          finish('tool-calls'),
        ],
        [finish()],
      ],
      { tools: [tool] },
    );
    const running = run(input);
    await tick();
    gates[2]?.resolve();
    await tick();
    gates[0]?.resolve();
    await tick();
    gates[1]?.resolve();
    const { events } = await running;

    // Events follow completion, so a UI can show each result as it arrives...
    expect(results(events).map((r) => r.toolCallId)).toEqual(['c', 'a', 'b']);
    // ...the stored message and the next request follow the order the model called them in.
    const parts = stepEnds(events)[0]?.messages[0]?.parts as { toolCallId: string }[];
    expect(parts.map((p) => p.toolCallId)).toEqual(['a', 'b', 'c']);
    expect(model.requests[1]?.messages[2]).toMatchObject({
      content: [{ toolCallId: 'a' }, { toolCallId: 'b' }, { toolCallId: 'c' }],
    });
  });

  it('keeps going when one of several parallel tools fails or times out', async () => {
    const tool: ToolDef<Ctx> = {
      ...echo,
      concurrency: 'parallel',
      timeoutMs: 30,
      async execute(input) {
        const q = (input as { q: string }).q;
        if (q === 'throw') throw new Error('nope');
        if (q === 'hang') await new Promise(() => {});
        return { content: 'ok' };
      },
    };
    const { events, result } = await run(
      setup(
        [
          [
            call('a', 'echo', { q: 'fine' }),
            call('b', 'echo', { q: 'throw' }),
            call('c', 'echo', { q: 'hang' }),
            call('d', 'echo', { q: 7 }),
            finish('tool-calls'),
          ],
          [finish()],
        ],
        { tools: [tool] },
      ).input,
    );
    const byId = Object.fromEntries(results(events).map((r) => [r.toolCallId, r.isError]));
    expect(byId).toEqual({ a: false, b: true, c: true, d: true });
    expect(result.end).toEqual({ reason: 'completed' });
  });

  it('answers invalid calls immediately, without waiting for running tools', async () => {
    const gate = deferred();
    const slow: ToolDef<Ctx> = {
      ...echo,
      name: 'slow',
      async execute() {
        await gate.promise;
        return { content: 'late' };
      },
    };
    const seen: string[] = [];
    const running = run(
      setup(
        [
          [call('a', 'slow', { q: '' }), call('b', 'slow', { q: 1 }), finish('tool-calls')],
          [finish()],
        ],
        { tools: [slow] },
      ).input,
      (event) => {
        if (event.type === 'tool_result') seen.push(event.toolCallId);
      },
    );
    await tick();
    expect(seen).toEqual(['b']);
    gate.resolve();
    await running;
    expect(seen).toEqual(['b', 'a']);
  });

  it('runs server tools of a step before yielding for a client tool', async () => {
    const ask: ToolDef<Ctx> = {
      name: 'ask_user',
      description: 'ask',
      inputSchema: z.object({ question: z.string() }),
      exposure: 'always',
    };
    const { events, result } = await run(
      setup(
        [
          [
            call('1', 'echo', { q: 'a' }),
            call('2', 'ask_user', { question: '?' }),
            finish('tool-calls'),
          ],
        ],
        { tools: [echo, ask] },
      ).input,
    );
    expect(results(events).map((r) => r.toolCallId)).toEqual(['1']);
    expect(result.end).toEqual({ reason: 'yielded' });
  });

  it('aborts with tools running: their signals fire and no queued tool starts', async () => {
    const controller = new AbortController();
    const signals: AbortSignal[] = [];
    const started: string[] = [];
    const tool: ToolDef<Ctx> = {
      ...echo,
      concurrency: 'parallel',
      async execute(input, c) {
        started.push((input as { q: string }).q);
        signals.push(c.signal);
        return new Promise(() => {});
      },
    };
    const calls = Array.from({ length: 12 }, (_, i) => call(`c${i}`, 'echo', { q: String(i) }));
    const { input } = setup([[...calls, finish('tool-calls')]], {
      tools: [tool],
      signal: controller.signal,
    });
    const running = run(input);
    await tick();
    expect(started).toHaveLength(MAX_PARALLEL_TOOLS);
    controller.abort();
    const { events, result } = await running;
    await tick();

    expect(result.end).toEqual({ reason: 'aborted' });
    expect(signals.every((s) => s.aborted)).toBe(true);
    expect(started).toHaveLength(MAX_PARALLEL_TOOLS);
    // The step is discarded, but the call was billed and its usage is reported.
    expect(stepEnds(events)).toMatchObject([{ messages: [], usage: usage(10, 5) }]);
    expect(result.usage).toEqual(usage(10, 5));
  });
});

describe('tool_progress', () => {
  it('forwards report() as events before the result when spaced past the throttle window', async () => {
    const clock = fakeClock();
    const tool: ToolDef<Ctx> = {
      ...echo,
      async execute(_input, c) {
        c.report('读取节点…', 0.25);
        clock.advance(TOOL_PROGRESS_THROTTLE_MS);
        await tick();
        c.report('整理结果…', 0.75);
        return { content: 'ok' };
      },
    };
    const { events } = await run(
      setup([[call('c1', 'echo', { q: 'a' }), finish('tool-calls')], [finish()]], {
        tools: [tool],
        clock,
      }).input,
    );
    const toolEvents = events.filter((e) => e.type === 'tool_progress' || e.type === 'tool_result');
    expect(toolEvents).toMatchObject([
      {
        type: 'tool_progress',
        step: 1,
        toolCallId: 'c1',
        toolName: 'echo',
        message: '读取节点…',
        progress: 0.25,
      },
      {
        type: 'tool_progress',
        step: 1,
        toolCallId: 'c1',
        toolName: 'echo',
        message: '整理结果…',
        progress: 0.75,
      },
      { type: 'tool_result', toolCallId: 'c1' },
    ]);
    expect(types(events).indexOf('tool_progress')).toBeLessThan(
      types(events).indexOf('tool_result'),
    );
  });

  it('throttles rapid report() bursts to 150ms and drops pending/late updates once the tool finishes (P1-4)', async () => {
    const clock = fakeClock();
    const gate = deferred();
    let lateReport: (() => void) | undefined;
    const tool: ToolDef<Ctx> = {
      ...echo,
      async execute(_input, c) {
        c.report('step 1');
        c.report('step 2');
        c.report('step 3');
        clock.advance(TOOL_PROGRESS_THROTTLE_MS);
        await tick();
        c.report('step 4 (buffered before exit)');
        lateReport = () => c.report('late after exit');
        await gate.promise;
        return { content: 'ok' };
      },
    };
    const running = run(
      setup([[call('c1', 'echo', { q: 'a' }), finish('tool-calls')], [finish()]], {
        tools: [tool],
        clock,
      }).input,
    );
    await tick();
    gate.resolve();
    const { events } = await running;
    // Advancing clock after completion must not flush cancelled trailing updates or late reports.
    lateReport?.();
    clock.advance(TOOL_PROGRESS_THROTTLE_MS * 2);

    const progress = events.filter((e) => e.type === 'tool_progress');
    expect(progress.map((e) => e.message)).toEqual(['step 1', 'step 3']);
  });

  it('ignores progress reported after a timeout while other tools are still running', async () => {
    const reports: (() => void)[] = [];
    const tools: ToolDef<Ctx>[] = [
      {
        ...echo,
        name: 'stuck',
        concurrency: 'parallel',
        timeoutMs: 15,
        async execute(_input, c) {
          reports.push(() => c.report('too late'));
          return new Promise(() => {});
        },
      },
      {
        ...echo,
        name: 'steady',
        concurrency: 'parallel',
        async execute() {
          await new Promise((r) => setTimeout(r, 60));
          reports[0]?.();
          await tick();
          return { content: 'ok' };
        },
      },
    ];
    const { events } = await run(
      setup(
        [
          [call('c1', 'stuck', { q: '' }), call('c2', 'steady', { q: '' }), finish('tool-calls')],
          [finish()],
        ],
        { tools },
      ).input,
    );
    expect(results(events).map((r) => r.toolCallId)).toEqual(['c1', 'c2']);
    expect(events.filter((e) => e.type === 'tool_progress')).toEqual([]);
  });
});

describe('headless runs', () => {
  const ask: ToolDef<Ctx> = {
    name: 'ask_user',
    description: 'ask',
    inputSchema: z.object({ question: z.string() }),
    exposure: 'always',
    interactive: true,
  };

  it('shows interactive tools to the model when a user is online', async () => {
    const { model, input } = setup([[finish()]], { tools: [echo, ask] });
    await run(input);
    expect(model.requests[0]?.tools.map((t) => t.name)).toEqual(['echo', 'ask_user']);
  });

  it('hides interactive tools in a headless run and treats a call to one as unknown', async () => {
    const { model, input } = setup(
      [[call('c1', 'ask_user', { question: '?' }), finish('tool-calls')], [finish()]],
      { tools: [echo, ask], headless: true },
    );
    const { events, result } = await run(input);
    expect(model.requests[0]?.tools.map((t) => t.name)).toEqual(['echo']);
    expect(results(events)[0]).toMatchObject({ isError: true, content: '未知工具：ask_user' });
    expect(result.end).toEqual({ reason: 'completed' });
  });

  it('keeps non-interactive tools in a headless run', async () => {
    const { model, input } = setup([[finish()]], { tools: [echo, ask], headless: true });
    await run(input);
    expect(model.requests[0]?.tools.map((t) => t.name)).toEqual(['echo']);
  });
});

describe('result limit', () => {
  const big = (length: number, fill = 'x') => fill.repeat(length);

  it('leaves a result at the limit alone', () => {
    const exact = big(DEFAULT_MAX_RESULT_CHARS);
    expect(capResult(exact, DEFAULT_MAX_RESULT_CHARS)).toBe(exact);
  });

  it('keeps the first 4000 and last 1000 characters with a marker that counts the omitted ones', () => {
    const content = `${'H'.repeat(4000)}${'m'.repeat(5000)}${'T'.repeat(1000)}`;
    const capped = capResult(content, DEFAULT_MAX_RESULT_CHARS);
    expect(capped.startsWith('H'.repeat(4000))).toBe(true);
    expect(capped.endsWith('T'.repeat(1000))).toBe(true);
    expect(capped).toContain('已省略中间 5000 个字符');
    expect(capped).not.toContain('m');
    expect(capped.length).toBeLessThan(4000 + 1000 + 100);
  });

  it('never returns more than it was given', () => {
    const content = 'a'.repeat(11);
    expect(capResult(content, 10)).toBe(content);
  });

  it('shrinks the kept head and tail for a smaller limit', () => {
    const capped = capResult(`${'a'.repeat(100)}${'b'.repeat(100)}`, 50);
    expect(capped.startsWith('a'.repeat(40))).toBe(true);
    expect(capped.endsWith('b'.repeat(10))).toBe(true);
    expect(capped).toContain('已省略中间 150 个字符');
  });

  it.each([
    ['head', `x${'😀'.repeat(6000)}`],
    ['tail', `${'😀'.repeat(6000)}x`],
  ])('does not cut a surrogate pair in half at the %s', (_where, content) => {
    const capped = capResult(content, DEFAULT_MAX_RESULT_CHARS);
    // A lone surrogate is not valid Unicode; encodeURIComponent throws on one.
    expect(() => encodeURIComponent(capped)).not.toThrow();
    expect(capped).toContain('已省略中间');
  });

  it('caps what the model and the events see, for results and for errors', async () => {
    const huge = big(20_000);
    const tools: ToolDef<Ctx>[] = [
      {
        ...echo,
        name: 'ok',
        async execute() {
          return { content: huge };
        },
      },
      {
        ...echo,
        name: 'bad',
        async execute() {
          return { content: huge, isError: true };
        },
      },
      {
        ...echo,
        name: 'throws',
        async execute() {
          throw new Error(huge);
        },
      },
    ];
    const { model, events } = await (async () => {
      const { model, input } = setup(
        [
          [
            call('1', 'ok', { q: '' }),
            call('2', 'bad', { q: '' }),
            call('3', 'throws', { q: '' }),
            finish('tool-calls'),
          ],
          [finish()],
        ],
        { tools },
      );
      return { model, ...(await run(input)) };
    })();
    for (const r of results(events)) {
      expect(r.content.length).toBeLessThan(DEFAULT_MAX_RESULT_CHARS);
      expect(r.content).toContain('已省略中间');
    }
    const sent = (model.requests[1]?.messages[2]?.content ?? []) as { output: { value: string } }[];
    expect(sent).toHaveLength(3);
    for (const part of sent)
      expect(part.output.value.length).toBeLessThan(DEFAULT_MAX_RESULT_CHARS);
    const stored = stepEnds(events)[0]?.messages[0]?.parts as UIMessage['parts'];
    expect(JSON.stringify(stored).length).toBeLessThan(3 * DEFAULT_MAX_RESULT_CHARS);
  });

  it('lets a tool and the profile set their own limit', async () => {
    const tools: ToolDef<Ctx>[] = [
      {
        ...echo,
        name: 'default',
        async execute() {
          return { content: big(500) };
        },
      },
      {
        ...echo,
        name: 'tight',
        maxResultChars: 100,
        async execute() {
          return { content: big(500) };
        },
      },
    ];
    const { events } = await run(
      setup(
        [
          [call('1', 'default', { q: '' }), call('2', 'tight', { q: '' }), finish('tool-calls')],
          [finish()],
        ],
        { tools, profile: { toolDefaults: { maxResultChars: 300 } } },
      ).input,
    );
    const byId = Object.fromEntries(results(events).map((r) => [r.toolCallId, r.content]));
    expect(byId['1']).toContain('已省略中间');
    expect(byId['2']).toContain('已省略中间');
    expect((byId['2'] ?? '').length).toBeLessThan((byId['1'] ?? '').length);
  });

  it('keeps endTurn on a capped result', async () => {
    const tool: ToolDef<Ctx> = {
      ...echo,
      async execute() {
        return { content: big(20_000), endTurn: true };
      },
    };
    const { result } = await run(
      setup([[call('1', 'echo', { q: '' }), finish('tool-calls')]], { tools: [tool] }).input,
    );
    expect(result.end).toEqual({ reason: 'yielded' });
  });

  it('appends ToolDef.truncationHint (string or callback) when capping oversized results (P1-1)', async () => {
    const content = 'x'.repeat(20_000);
    expect(capResult(content, DEFAULT_MAX_RESULT_CHARS, '请传 offset 分页读取')).toContain(
      '[…结果过长，已省略中间 15000 个字符… 请传 offset 分页读取]',
    );
    expect(
      capResult(
        content,
        DEFAULT_MAX_RESULT_CHARS,
        ({ totalChars, shownChars }) => `共 ${totalChars} 字，已展示 ${shownChars} 字`,
      ),
    ).toContain('共 20000 字，已展示 5000 字');
    // Throwing callback never breaks capping.
    expect(
      capResult(content, DEFAULT_MAX_RESULT_CHARS, () => {
        throw new Error('boom');
      }),
    ).toContain('[…结果过长，已省略中间 15000 个字符…]');

    const paged: ToolDef<Ctx> = {
      ...echo,
      name: 'paged',
      maxResultChars: 200,
      truncationHint: ({ totalChars }) => `请用 page=2 继续读取（总长 ${totalChars}）`,
      async execute() {
        return { content: 'y'.repeat(1000) };
      },
    };
    const { events } = await run(
      setup([[call('c1', 'paged', { q: '' }), finish('tool-calls')], [finish()]], {
        tools: [paged],
      }).input,
    );
    expect(results(events)[0]?.content).toContain('请用 page=2 继续读取（总长 1000）');
  });

  it('answers a tool that returns something that is not a result with an error', async () => {
    const tool = { ...echo, execute: async () => undefined } as unknown as ToolDef<Ctx>;
    const { events, result } = await run(
      setup([[call('1', 'echo', { q: '' }), finish('tool-calls')], [finish()]], { tools: [tool] })
        .input,
    );
    expect(results(events)[0]).toMatchObject({ isError: true });
    expect(result.end).toEqual({ reason: 'completed' });
  });
});

describe('hostile tools', () => {
  it('answers a tool that throws something that cannot be stringified', async () => {
    const tool: ToolDef<Ctx> = {
      ...echo,
      async execute() {
        throw Object.create(null);
      },
    };
    const { events, result } = await run(
      setup([[call('c1', 'echo', { q: 'a' }), finish('tool-calls')], [finish()]], { tools: [tool] })
        .input,
    );
    expect(results(events)[0]).toMatchObject({
      isError: true,
      content: '工具 echo 执行失败：未知错误',
    });
    expect(result.end).toEqual({ reason: 'completed' });
    const part = stepEnds(events)[0]?.messages[0]?.parts[0];
    expect(part).toMatchObject({ state: 'output-error' });
  });

  it('ignores progress reported after the call finished normally', async () => {
    const reports: (() => void)[] = [];
    const tools: ToolDef<Ctx>[] = [
      {
        ...echo,
        name: 'quick',
        concurrency: 'parallel',
        async execute(_input, c) {
          reports.push(() => c.report('after the end'));
          return { content: 'done' };
        },
      },
      {
        ...echo,
        name: 'steady',
        concurrency: 'parallel',
        async execute() {
          await new Promise((r) => setTimeout(r, 30));
          reports[0]?.();
          await tick();
          return { content: 'ok' };
        },
      },
    ];
    const { events } = await run(
      setup(
        [
          [call('c1', 'quick', { q: '' }), call('c2', 'steady', { q: '' }), finish('tool-calls')],
          [finish()],
        ],
        { tools },
      ).input,
    );
    expect(events.filter((e) => e.type === 'tool_progress')).toEqual([]);
  });

  it.each([Number.NaN, -1, 0])('falls back to the default result limit for %s', async (limit) => {
    const tool: ToolDef<Ctx> = {
      ...echo,
      maxResultChars: limit,
      async execute() {
        return { content: 'x'.repeat(20_000) };
      },
    };
    const { events } = await run(
      setup([[call('c1', 'echo', { q: 'a' }), finish('tool-calls')], [finish()]], {
        tools: [tool],
        profile: { toolDefaults: { maxResultChars: limit } },
      }).input,
    );
    const content = results(events)[0]?.content ?? '';
    expect(content).toContain('已省略中间');
    expect(content).not.toContain('NaN');
    expect(content.length).toBeGreaterThan(DEFAULT_MAX_RESULT_CHARS / 2);
    expect(content.length).toBeLessThan(DEFAULT_MAX_RESULT_CHARS);
  });
});

describe('stopping', () => {
  it('does not start an exclusive tool that was waiting at the barrier when the Turn aborts', async () => {
    const controller = new AbortController();
    const started: string[] = [];
    const tools: ToolDef<Ctx>[] = [
      {
        ...echo,
        name: 'hang',
        concurrency: 'parallel',
        async execute() {
          started.push('hang');
          return new Promise(() => {});
        },
      },
      {
        ...echo,
        name: 'after',
        async execute() {
          started.push('after');
          return { content: 'ran' };
        },
      },
    ];
    const running = run(
      setup([[call('1', 'hang', { q: '' }), call('2', 'after', { q: '' }), finish('tool-calls')]], {
        tools,
        signal: controller.signal,
      }).input,
    );
    await tick();
    controller.abort();
    const { result } = await running;
    await tick();
    expect(started).toEqual(['hang']);
    expect(result.end).toEqual({ reason: 'aborted' });
  });

  it('aborts the running tools when the consumer abandons the Turn without aborting it', async () => {
    const started: string[] = [];
    const signals: AbortSignal[] = [];
    const tools: ToolDef<Ctx>[] = ['a', 'b'].map((name) => ({
      ...echo,
      name,
      async execute(_input, c) {
        started.push(name);
        signals.push(c.signal);
        if (name === 'a') return { content: 'a done' };
        return new Promise<never>(() => {});
      },
    }));
    const { input } = setup(
      [
        [
          call('1', 'a', { q: '' }),
          call('2', 'b', { q: '' }),
          call('3', 'a', { q: '' }),
          finish('tool-calls'),
        ],
      ],
      { tools },
    );
    const generator = runTurn(input);
    let next = await generator.next();
    while (!next.done && next.value.type !== 'tool_result') next = await generator.next();
    await tick();
    await generator.return(undefined as never);
    await tick();
    expect(input.signal.aborted).toBe(false);
    expect(started).toEqual(['a', 'b']);
    // 'b' was still running; 'a' had finished.
    expect(signals[1]?.aborted).toBe(true);
  });
});

describe('bounded lossless repairToolInput (P1-5)', () => {
  const schema = z.object({
    id: z.string(),
    count: z.number().int(),
    ratio: z.number(),
    enabled: z.boolean(),
    tags: z.array(z.string()),
    nested: z.object({ limit: z.number().int(), active: z.boolean() }),
    flexible: z.union([z.string(), z.number()]).optional(),
  });

  it('unwraps stringified objects/arrays, exact round-trip numbers, and exact true/false booleans', () => {
    const repaired = repairToolInput(
      {
        id: '12345',
        count: '42',
        ratio: '-3.25',
        enabled: 'true',
        tags: '["a","b"]',
        nested: '{"limit":"10","active":"false"}',
        flexible: '99',
      },
      schema,
    );
    expect(repaired).toEqual({
      id: '12345', // string field untouched
      count: 42,
      ratio: -3.25,
      enabled: true,
      tags: ['a', 'b'],
      nested: { limit: 10, active: false },
      flexible: '99', // union allows string -> untouched
    });
    expect(schema.safeParse(repaired).success).toBe(true);
  });

  it('rejects ambiguous booleans ("yes"/"1") and non-round-trip or lossy numbers', () => {
    const boolSchema = z.object({ flag: z.boolean() });
    for (const bad of ['yes', 'no', '1', '0', 'TRUE', 'True', ' true ']) {
      expect(repairToolInput({ flag: bad }, boolSchema)).toEqual({ flag: bad });
    }
    const numSchema = z.object({ n: z.number(), i: z.number().int() });
    for (const bad of ['007', '-0', '+1', '1.50', '9007199254740993', '0x10', ' 5 ', '12px']) {
      expect(repairToolInput({ n: bad, i: '1' }, numSchema)).toMatchObject({ n: bad, i: 1 });
    }
    // Float string is rejected for an integer field.
    expect(repairToolInput({ n: '3.5', i: '3.5' }, numSchema)).toEqual({ n: 3.5, i: '3.5' });
  });

  it('enforces recursion depth and work caps without throwing', () => {
    // Build a deeply nested JSON Schema beyond MAX_REPAIR_DEPTH
    let deepSchema: Record<string, unknown> = { type: 'number' };
    let deepValue: unknown = '7';
    for (let i = 0; i < MAX_REPAIR_DEPTH + 4; i++) {
      deepSchema = { type: 'object', properties: { next: deepSchema } };
      deepValue = { next: deepValue };
    }
    const repaired = repairToolInput(deepValue, deepSchema);
    // Walk to the leaf: beyond MAX_REPAIR_DEPTH it was left untouched as '7'.
    let cursor: unknown = repaired;
    for (let i = 0; i < MAX_REPAIR_DEPTH + 4; i++) {
      cursor = (cursor as { next: unknown }).next;
    }
    expect(cursor).toBe('7');
  });

  it('repairs model tool calls transparently before Zod validation while preserving raw call input', async () => {
    const execute = vi.fn(async (input: unknown) => ({ content: JSON.stringify(input) }));
    const tool: ToolDef<Ctx> = {
      name: 'filter',
      description: 'Filter items',
      inputSchema: z.object({
        limit: z.number().int(),
        strict: z.boolean(),
        ids: z.array(z.string()),
      }),
      exposure: 'always',
      execute,
    };
    const rawArgs = { limit: '5', strict: 'false', ids: '["n1","n2"]' };
    const { events, result } = await run(
      setup([[call('c1', 'filter', rawArgs), finish('tool-calls')], [finish()]], { tools: [tool] })
        .input,
    );
    expect(result.end).toEqual({ reason: 'completed' });
    expect(execute).toHaveBeenCalledWith(
      { limit: 5, strict: false, ids: ['n1', 'n2'] },
      expect.anything(),
    );
    expect(results(events)[0]).toMatchObject({ isError: false });
    // Persisted call input keeps what the model originally sent.
    expect(stepEnds(events)[0]?.messages[0]?.parts[0]).toMatchObject({ input: rawArgs });
  });

  it('skips repairToolInput on client-side yield tools and repairInput: false tools so raw persisted input stays valid', async () => {
    const yieldTool: ToolDef<Ctx> = {
      name: 'ask_card',
      description: 'Client yield card',
      inputSchema: z.object({ recommended: z.number().int() }).strict(),
      exposure: 'always',
    };
    const yieldRun = await run(
      setup(
        [[call('c-yield', 'ask_card', { recommended: '0' }), finish('tool-calls')], [finish()]],
        {
          tools: [yieldTool],
        },
      ).input,
    );
    // Must reject instead of yielding with uncoerced `{ recommended: '0' }` that client schema parsing would drop.
    expect(yieldRun.result.end).toEqual({ reason: 'completed' });
    expect(results(yieldRun.events)[0]).toMatchObject({
      toolCallId: 'c-yield',
      isError: true,
    });
    expect(results(yieldRun.events)[0]?.content).toContain('recommended');

    const execute = vi.fn(async () => ({ content: 'ok' }));
    const rawContractTool: ToolDef<Ctx> = {
      name: 'propose_card',
      description: 'Server card read from raw input',
      inputSchema: z.object({ spec: z.object({ title: z.string() }) }).strict(),
      repairInput: false,
      exposure: 'always',
      execute,
    };
    const serverRun = await run(
      setup(
        [
          [call('c-card', 'propose_card', { spec: '{"title":"雨夜"}' }), finish('tool-calls')],
          [finish()],
        ],
        { tools: [rawContractTool] },
      ).input,
    );
    expect(execute).not.toHaveBeenCalled();
    expect(results(serverRun.events)[0]).toMatchObject({ toolCallId: 'c-card', isError: true });
    expect(results(serverRun.events)[0]?.content).toContain('spec');
  });

  it('appends allowed keys on unrecognized_keys and expands matching Zod v4 invalid_union branches', async () => {
    const strictNested: ToolDef<Ctx> = {
      name: 'configure',
      description: 'Strict nested config',
      inputSchema: z
        .object({
          type: z.enum(['image', 'video']),
          config: z
            .object({
              modelId: z.string().optional(),
              params: z
                .object({ ratio: z.string().optional(), duration: z.number().optional() })
                .strict()
                .optional(),
            })
            .strict()
            .optional(),
          options: z
            .array(
              z.union([
                z.string().min(1),
                z.object({ label: z.string().min(1), description: z.string().optional() }).strict(),
              ]),
            )
            .optional(),
        })
        .strict(),
      exposure: 'always',
      execute: async () => ({ content: 'ok' }),
    };

    const { events } = await run(
      setup(
        [
          [
            call('c-err', 'configure', {
              type: 'video',
              config: { modelId: 'm1', ratio: '9:16', duration: 5 },
              options: [{ description: '缺 label 字段' }],
            }),
            finish('tool-calls'),
          ],
          [finish()],
        ],
        { tools: [strictNested] },
      ).input,
    );
    const errText = results(events)[0]?.content ?? '';
    expect(errText).toContain('config：');
    expect(errText).toContain('允许字段：modelId, params');
    expect(errText).toContain('options.0.label：');
    expect(errText).not.toMatch(/options\.0：Invalid input$/);
  });
});
