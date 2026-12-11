import type { UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import { CLEARED_CONTEXT, CLEARED_RESULT } from './compaction';
import type { AgentEvent } from './events';
import { compactHistory, estimateContextUsage, projectCompactedHistory } from './manual-compact';
import { assertValidHistory } from './messages';
import type { ModelRequest, ModelStreamEvent } from './model-port';
import { compactionDataSchema } from './parts';
import { SUMMARY_SYSTEM } from './summarizer';
import { fakeClock } from './testing/fake-clock';
import { type Ctx, echo, run, setup, stepEnds, text, transitions, types } from './testing/harness';
import {
  brokenPrefixes,
  hasReasoning,
  modelText,
  reportedUsage,
  SUMMARY,
  step,
  summaryScript,
  tokens,
  toolPairsIntact,
  toolResults,
  turns,
  user,
  withContext,
} from './testing/histories';
import {
  call,
  finish,
  hangingStream,
  type Script,
  say,
  scriptedModel,
  think,
  usage,
} from './testing/scripted-model';
import { estimateRequestTokens, estimateTextTokens } from './tokens';
import type { ToolDef } from './tools';

/** A 24k window: level 2 starts at 14400 tokens, level 3 at 19400, 7200 tokens stay raw. */
const LIMITS = { contextWindowTokens: 24_000, maxOutputTokensPerStep: 1_000 };

const only = <T extends AgentEvent['type']>(events: AgentEvent[], type: T) =>
  events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type);
const compactions = (events: AgentEvent[], level: string) =>
  only(events, 'compaction').filter((e) => e.level === level);

function build(
  scripts: Script[],
  options: {
    history?: UIMessage[];
    summarizer?: Script[];
    compaction?: Parameters<typeof setup>[1] extends infer O
      ? O extends { profile?: { compaction?: infer C } }
        ? C
        : never
      : never;
    tools?: ToolDef<Ctx>[];
    userMessage?: UIMessage;
    limits?: typeof LIMITS;
    clock?: ReturnType<typeof fakeClock>;
    signal?: AbortSignal;
    profile?: Record<string, unknown>;
  } = {},
) {
  const summarizer = scriptedModel(options.summarizer ?? []);
  const built = setup(scripts, {
    ...(options.history ? { history: options.history } : {}),
    ...(options.tools ? { tools: options.tools } : {}),
    ...(options.userMessage ? { userMessage: options.userMessage } : {}),
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    profile: {
      limits: options.limits ?? LIMITS,
      compaction: options.compaction ?? { summary: { model: summarizer } },
      ...options.profile,
    },
  });
  return { ...built, summarizer };
}

/** Four old Turns of two ~1800-token results each: 14.4k+ tokens, over level 2 but under level 3. */
const resultHistory = (reasoning = false): UIMessage[] =>
  [1, 2, 3, 4, 5].flatMap((n) => [
    user(`u${n}`, `question ${n}`),
    step(`a${n}`, `t${n}`, {
      ...(reasoning ? { reasoning: 'thinking it over' } : {}),
      tools: [
        { id: `c${2 * n - 1}`, output: tokens(1800) },
        { id: `c${2 * n}`, output: tokens(1800) },
      ],
    }),
  ]);

describe('configuration', () => {
  it('fails the Turn before any model call when the thresholds clash (a 32k window)', async () => {
    const { model, input } = build([[say('never'), finish()]], {
      limits: { contextWindowTokens: 32_000, maxOutputTokensPerStep: 4_000 },
      compaction: {},
    });
    const { result } = await run(input);
    expect(result.end).toMatchObject({ reason: 'error', code: 'invalid_config' });
    expect(result.end.reason === 'error' && result.end.message).toContain(
      'Invalid compaction config',
    );
    expect(model.requests).toHaveLength(0);
  });
});

describe('level 1: result cap', () => {
  it('reports a capped result after its tool_result, and nothing for one that fits', async () => {
    const tools: ToolDef<Ctx>[] = [
      {
        ...echo,
        name: 'big',
        async execute() {
          return { content: 'x'.repeat(20_000) };
        },
      },
      {
        ...echo,
        name: 'small',
        async execute() {
          return { content: 'ok' };
        },
      },
    ];
    const { input } = build(
      [
        [call('c1', 'big', { q: '' }), call('c2', 'small', { q: '' }), finish('tool-calls')],
        [say('done'), finish()],
      ],
      { tools },
    );
    const { events } = await run(input);
    const capped = compactions(events, 'tool_result_cap');
    expect(capped).toMatchObject([{ toolCallId: 'c1', step: 1 }]);
    const order = events.filter((e) => e.type === 'tool_result' || e.type === 'compaction');
    expect(order.map((e) => (e.type === 'compaction' ? 'cap' : e.toolCallId))).toEqual([
      'c1',
      'cap',
      'c2',
    ]);
  });

  it('also reports a capped error message', async () => {
    const tools: ToolDef<Ctx>[] = [
      {
        ...echo,
        name: 'bad',
        async execute() {
          throw new Error('e'.repeat(20_000));
        },
      },
    ];
    const { input } = build([[call('c1', 'bad', { q: '' }), finish('tool-calls')], [finish()]], {
      tools,
    });
    const { events } = await run(input);
    expect(compactions(events, 'tool_result_cap')).toHaveLength(1);
  });
});

describe('level 2: clearing old results', () => {
  it('replaces the oldest results with the placeholder once the context passes 60%, keeping five', async () => {
    const history = resultHistory();
    const snapshot = JSON.stringify(history);
    const { model, input } = build([[say('ok'), finish()]], { history });
    const { events, result } = await run(input);

    expect(result.end).toEqual({ reason: 'completed' });
    expect(compactions(events, 'clear_old_results')).toMatchObject([{ step: 1, cleared: 5 }]);
    const results = toolResults(model.requests[0]?.messages ?? []);
    for (const id of ['c1', 'c2', 'c3', 'c4', 'c5']) expect(results[id]).toBe(CLEARED_RESULT);
    for (const id of ['c6', 'c7', 'c8', 'c9', 'c10']) expect(results[id]).toHaveLength(5400);
    // The stored history is never rewritten.
    expect(JSON.stringify(history)).toBe(snapshot);
    // The event comes before the step it belongs to.
    expect(types(events).indexOf('compaction')).toBeLessThan(types(events).indexOf('step_start'));
  });

  it('does nothing below the threshold', async () => {
    const { model, input } = build([[say('ok'), finish()]], {
      history: resultHistory().slice(0, 6),
    });
    const { events } = await run(input);
    expect(compactions(events, 'clear_old_results')).toEqual([]);
    expect(
      Object.values(toolResults(model.requests[0]?.messages ?? [])).every((r) => r.length === 5400),
    ).toBe(true);
  });

  it('can be turned off', async () => {
    const { model, input } = build([[say('ok'), finish()]], {
      history: resultHistory(),
      compaction: { clearOldResults: false, summary: false },
    });
    const { events } = await run(input);
    expect(only(events, 'compaction')).toEqual([]);
    expect(toolResults(model.requests[0]?.messages ?? []).c1).toHaveLength(5400);
  });

  it('honours its own threshold and how many results to keep', async () => {
    const { model, input } = build([[say('ok'), finish()]], {
      history: resultHistory().slice(0, 6),
      compaction: {
        clearOldResults: { thresholdRatio: 0.1, keepRecentResults: 1 },
        summary: false,
      },
    });
    await run(input);
    const results = toolResults(model.requests[0]?.messages ?? []);
    expect(results.c1).toBe(CLEARED_RESULT);
    expect(results.c5).toBe(CLEARED_RESULT);
    expect(results.c6).toHaveLength(5400);
  });

  it('treats the per-Turn context of earlier Turns like old results', async () => {
    const history = [
      withContext('u0', '协作区概要：旧', 'q0'),
      ...resultHistory().slice(0, 1),
      step('a0', 't0', { text: 'hi' }),
      ...resultHistory().slice(1),
    ];
    const userMessage = withContext('u-now', '协作区概要：现在', 'now');
    const { model, input } = build([[say('ok'), finish()]], { history, userMessage });
    await run(input);
    const sent = (model.requests[0]?.messages ?? []).map(modelText).join('\n');
    expect(sent).toContain(CLEARED_CONTEXT);
    expect(sent).not.toContain('协作区概要：旧');
    expect(sent).toContain('协作区概要：现在');
  });

  it('clears results of earlier Turns first and the current Turn only when that is not enough', async () => {
    // Step 1 makes seven results in the current Turn; the provider says the context is well over threshold.
    const calls = Array.from({ length: 7 }, (_, i) => call(`n${i + 1}`, 'echo', { q: `${i}` }));
    const { model, input } = build(
      [
        [...calls, finish('tool-calls', usage(19_200, 100))],
        [say('done'), finish('stop', usage(15_100, 10))],
      ],
      { history: resultHistory().slice(0, 2) },
    );
    const { events } = await run(input);
    const second = toolResults(model.requests[1]?.messages ?? []);
    // Old Turn (c1, c2) first (~3.6k saved -> 15.7k > 15.399k threshold), then the current Turn's
    // oldest two: five newest stay.
    expect(second.c1).toBe(CLEARED_RESULT);
    expect(second.c2).toBe(CLEARED_RESULT);
    expect(second.n1).toBe(CLEARED_RESULT);
    expect(second.n2).toBe(CLEARED_RESULT);
    for (const id of ['n3', 'n4', 'n5', 'n6', 'n7']) expect(second[id]).not.toBe(CLEARED_RESULT);
    expect(compactions(events, 'clear_old_results')).toMatchObject([{ step: 2, cleared: 4 }]);
  });

  it('stops at earlier Turns when that brings the context under the threshold', async () => {
    const calls = Array.from({ length: 7 }, (_, i) => call(`n${i + 1}`, 'echo', { q: `${i}` }));
    const { model, input } = build(
      [
        [...calls, finish('tool-calls', usage(16_000, 100))],
        [say('done'), finish()],
      ],
      { history: resultHistory().slice(0, 4) },
    );
    const { events } = await run(input);
    const second = toolResults(model.requests[1]?.messages ?? []);
    // c1-c4 hold ~7k tokens: clearing them takes 16.1k under the threshold, so the current Turn is spared.
    for (const id of ['c1', 'c2', 'c3', 'c4']) expect(second[id]).toBe(CLEARED_RESULT);
    for (const id of ['n1', 'n2', 'n3']) expect(second[id]).not.toBe(CLEARED_RESULT);
    expect(compactions(events, 'clear_old_results')).toMatchObject([{ step: 2, cleared: 4 }]);
  });

  it('locks the clear boundary on later steps instead of sliding one slot per tool call (P0-2)', async () => {
    const { model, input } = build(
      [
        [call('n1', 'echo', { q: 'a' }), finish('tool-calls', usage(9_000, 100))],
        [say('done'), finish()],
      ],
      { history: resultHistory() },
    );
    const { events } = await run(input);
    // Step 1 cleared five results (c1..c5); step 2 keeps c1..c5 cleared without sliding c6 out of
    // the prompt prefix, so KV-cache stays intact.
    const second = toolResults(model.requests[1]?.messages ?? []);
    for (const id of ['c1', 'c2', 'c3', 'c4', 'c5']) expect(second[id]).toBe(CLEARED_RESULT);
    for (const id of ['c6', 'c7', 'c8', 'c9', 'c10']) expect(second[id]).toHaveLength(5400);
    expect(compactions(events, 'clear_old_results')).toMatchObject([{ cleared: 5 }]);
    expect(brokenPrefixes(model.requests, events)).toEqual([]);
  });

  it('advances the locked boundary only after clearBatchStep new results accumulate AND threshold is re-crossed (P0-2)', async () => {
    // 10 old slots (c1..c10). Step 1 crosses threshold -> clears c1..c5 and locks boundary at 5.
    // Steps 1..4 add 4 new tool results (even with usage above threshold): boundary stays locked!
    // Step 5 adds the 5th new tool result (total +5 >= clearBatchStep=5) while usage > threshold:
    // now batch 2 advances to clear c6..c10 in one shot.
    const { model, input } = build(
      [
        [call('n1', 'echo', { q: '1' }), finish('tool-calls', usage(16_000, 100))],
        [call('n2', 'echo', { q: '2' }), finish('tool-calls', usage(16_000, 100))],
        [call('n3', 'echo', { q: '3' }), finish('tool-calls', usage(16_000, 100))],
        [call('n4', 'echo', { q: '4' }), finish('tool-calls', usage(16_000, 100))],
        [call('n5', 'echo', { q: '5' }), finish('tool-calls', usage(16_000, 100))],
        [say('done'), finish()],
      ],
      { history: resultHistory() },
    );
    const { events } = await run(input);
    // Only two clear_old_results events: initial batch (step 1: 5) and second batch (step 6: 10).
    expect(compactions(events, 'clear_old_results')).toMatchObject([
      { step: 1, cleared: 5 },
      { step: 6, cleared: 10 },
    ]);
    // Steps 2..5 kept c6 intact (zero prefix churn across 4 consecutive steps!).
    for (const reqIndex of [1, 2, 3, 4]) {
      const seen = toolResults(model.requests[reqIndex]?.messages ?? []);
      expect(seen.c5).toBe(CLEARED_RESULT);
      expect(seen.c6).toHaveLength(5400);
    }
    // Step 6 cleared c6..c10 in one batch, keeping n1..n5.
    const finalSeen = toolResults(model.requests[5]?.messages ?? []);
    for (const id of ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'c9', 'c10']) {
      expect(finalSeen[id]).toBe(CLEARED_RESULT);
    }
    for (const id of ['n1', 'n2', 'n3', 'n4', 'n5']) {
      expect(finalSeen[id]).not.toBe(CLEARED_RESULT);
    }
    expect(brokenPrefixes(model.requests, events)).toEqual([]);
  });

  it('does not advance batch even after clearBatchStep new results when context stays under threshold', async () => {
    const { model, input } = build(
      [
        [
          call('n1', 'echo', { q: '1' }),
          call('n2', 'echo', { q: '2' }),
          call('n3', 'echo', { q: '3' }),
          call('n4', 'echo', { q: '4' }),
          call('n5', 'echo', { q: '5' }),
          finish('tool-calls', usage(9_000, 100)),
        ],
        [say('done'), finish()],
      ],
      { history: resultHistory() },
    );
    const { events } = await run(input);
    expect(compactions(events, 'clear_old_results')).toMatchObject([{ step: 1, cleared: 5 }]);
    expect(toolResults(model.requests[1]?.messages ?? []).c6).toHaveLength(5400);
    expect(brokenPrefixes(model.requests, events)).toEqual([]);
  });

  it('keeps tool_search results and does not count them among the five', async () => {
    const search = {
      id: 's1',
      name: 'tool_search',
      output: JSON.stringify({ activated: ['lookup'] }),
    };
    const history = [user('u0', 'q'), step('a0', 't0', { tools: [search] }), ...resultHistory()];
    const { model, input } = build([[say('ok'), finish()]], { history });
    await run(input);
    const results = toolResults(model.requests[0]?.messages ?? []);
    expect(results.s1).toBe(search.output);
    expect(results.c5).toBe(CLEARED_RESULT);
    expect(results.c6).toHaveLength(5400);
  });

  it('keeps load_skill results and does not count them among the five', async () => {
    const skillResult = {
      id: 'k1',
      name: 'load_skill',
      input: { name: 'story' },
      output: '<skill name="story">正文</skill>',
    };
    const history = [
      user('u0', 'q'),
      step('a0', 't0', { tools: [skillResult] }),
      ...resultHistory(),
    ];
    const { model, input } = build([[say('ok'), finish()]], { history });
    await run(input);
    const results = toolResults(model.requests[0]?.messages ?? []);
    expect(results.k1).toBe(skillResult.output);
    // Same split as without the skill result: five ordinary results stay, the older ones go.
    expect(results.c5).toBe(CLEARED_RESULT);
    expect(results.c6).toHaveLength(5400);
  });

  it('still lets a summary cover a load_skill result that level 2 spared', async () => {
    const skillResult = {
      id: 'k1',
      name: 'load_skill',
      input: { name: 'story' },
      output: '<skill name="story">SKILL-BODY-SENTINEL</skill>',
    };
    const history = [
      user('s-u', 'first'),
      step('s-a', 's', { tools: [skillResult] }),
      ...turns(10, 2000),
    ];
    const { model, summarizer, input } = build([[say('ok'), finish()]], {
      history,
      summarizer: [summaryScript()],
    });
    await run(input);
    // The summarizer is given the result; the view that follows has the summary in its place.
    expect(JSON.stringify(summarizer.requests[0]?.messages)).toContain('SKILL-BODY-SENTINEL');
    expect(JSON.stringify(model.requests[0]?.messages)).not.toContain('SKILL-BODY-SENTINEL');
  });

  it('keeps the system prompt and the tool list as they were, on every step of a Turn that clears', async () => {
    const { model, input } = build(
      [
        [call('n1', 'echo', { q: 'a' }), finish('tool-calls', usage(9_000, 100))],
        [say('ok'), finish()],
      ],
      { history: resultHistory() },
    );
    const { events } = await run(input);
    expect(compactions(events, 'clear_old_results').length).toBeGreaterThan(0);
    expect(model.requests).toHaveLength(2);
    for (const request of model.requests) {
      expect(request.system).toBe(input.system);
      expect(request.tools.map((t) => t.name)).toEqual(['echo', 'ask_user', 'present']);
    }
  });
});

describe('level 3: summary compaction', () => {
  /** 10 old Turns, 2k tokens each: ~20k, over level 3 (19.4k). */
  const bigHistory = () => turns(10, 2000);

  it('summarizes the old part, keeps the recent raw text, and appends a marker', async () => {
    const history = bigHistory();
    const { model, summarizer, input } = build(
      [[say('answer'), finish('stop', usage(5_000, 40))]],
      {
        history,
        summarizer: [summaryScript(SUMMARY, usage(900, 300))],
      },
    );
    const { events, result } = await run(input);

    expect(result.end).toEqual({ reason: 'completed' });
    // The summary call goes first, with its own instructions and the compacted part.
    expect(summarizer.requests).toHaveLength(1);
    expect(summarizer.requests[0]?.system).toBe(SUMMARY_SYSTEM);
    expect(summarizer.requests[0]?.tools).toEqual([]);
    expect(modelText(summarizer.requests[0]?.messages[0])).toContain('question 1 ');
    expect(modelText(summarizer.requests[0]?.messages[0])).not.toContain('question 10 ');

    const [summaryEvent] = compactions(events, 'summary');
    expect(summaryEvent).toMatchObject({
      status: 'applied',
      trigger: 'threshold',
      step: 1,
      usage: usage(900, 300),
    });
    expect(events.indexOf(summaryEvent as AgentEvent)).toBeLessThan(
      types(events).indexOf('step_start'),
    );
    expect(transitions(events)).toEqual([null]);

    // The marker rides with the step's messages, before the assistant message.
    const [end] = stepEnds(events);
    expect(end?.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    const marker = end?.messages[0];
    const data = compactionDataSchema.parse(
      marker?.parts[0] && 'data' in marker.parts[0] ? marker.parts[0].data : null,
    );
    expect(data.summary).toBe(SUMMARY);
    expect(data.activatedTools).toEqual([]);
    // About 7200 tokens stay raw, cut at a Turn start: the last three Turns.
    expect(data.firstKeptMessageId).toBe('t8-u');
    assertValidHistory([...history, text('u1', 'user', 'hello'), ...(end?.messages ?? [])]);

    // The model got the summary, then the kept messages, then the new user message.
    const sent = model.requests[0]?.messages ?? [];
    expect(modelText(sent[0])).toBe(`[此前对话的摘要]\n${SUMMARY}`);
    expect(modelText(sent[1])).toContain('question 8 ');
    expect(sent).toHaveLength(1 + 6 + 1);
    expect(modelText(sent.at(-1))).toBe('hello');
    // The system prompt and the tools did not change, summary or not.
    expect(model.requests[0]?.system).toBe(input.system);
  });

  it('counts the summary call in the Turn usage next to the steps', async () => {
    const { input } = build([[say('answer'), finish('stop', usage(5_000, 40))]], {
      history: bigHistory(),
      summarizer: [summaryScript(SUMMARY, usage(900, 300))],
    });
    const { events, result } = await run(input);
    expect(result.usage).toEqual(usage(5_900, 340));
    const parts = [
      ...stepEnds(events).map((e) => e.usage),
      ...compactions(events, 'summary').flatMap((e) =>
        e.type === 'compaction' && 'usage' in e && e.usage ? [e.usage] : [],
      ),
    ];
    expect(parts.reduce((n, u) => n + u.inputTokens + u.outputTokens, 0)).toBe(5_900 + 340);
    expect(events.at(-1)).toMatchObject({ type: 'run_end', usage: usage(5_900, 340) });
    expect(result.estimatedUsage).toBeUndefined();
  });

  it('counts the summary call against maxTotalTokens like any step', async () => {
    const budget = {
      maxSteps: 50,
      maxToolCalls: 100,
      maxTotalTokens: 20_000,
      maxWallMs: 3_600_000,
    };
    const { input } = build(
      [
        [call('c1', 'echo', { q: 'a' }), finish('tool-calls', usage(9_000, 100))],
        [call('c2', 'echo', { q: 'b' }), finish('tool-calls', usage(9_000, 100))],
        [say('never'), finish()],
      ],
      {
        history: turns(10, 2000),
        summarizer: [summaryScript(SUMMARY, usage(2_000, 500))],
        profile: { budget },
      },
    );
    const { result } = await run(input);
    // 2500 for the summary + 9100 + 9100 passes 20000 only because the summary is counted.
    expect(result.end).toEqual({ reason: 'budget_exceeded', limit: 'total_tokens' });
    expect(result.steps).toBe(2);
  });

  it('writes the next summary as an update of the previous one, and merges the activated tools', async () => {
    const marker: UIMessage = {
      id: 'm0',
      role: 'user',
      parts: [
        {
          type: 'data-compaction',
          data: {
            summary: SUMMARY.replace('内容：目标', '旧摘要正文'),
            firstKeptMessageId: 't1-u',
            activatedTools: ['older'],
          },
        },
      ],
    };
    const search = {
      id: 's1',
      name: 'tool_search',
      output: JSON.stringify({ activated: ['newer', 'older'] }),
    };
    const history = [
      marker,
      user('t1-u', `question ${tokens(1000)}`),
      step('t1-a', 't1', { tools: [search] }),
      ...turns(9, 2000, 'v'),
    ];
    const { summarizer, model, input } = build([[say('ok'), finish()]], {
      history,
      summarizer: [summaryScript()],
    });
    const { events } = await run(input);

    const asked = modelText(summarizer.requests[0]?.messages[0]);
    expect(asked).toContain('<previous-summary>');
    expect(asked).toContain('旧摘要正文');
    const next = stepEnds(events)[0]?.messages[0]?.parts[0];
    const data = compactionDataSchema.parse(next && 'data' in next ? next.data : null);
    // Union of the previous marker's list and the activations in the part that was compacted.
    expect(data.activatedTools).toEqual(['older', 'newer']);
    // The old marker is replaced in the view by the new one.
    const sent = model.requests[0]?.messages ?? [];
    expect(sent.filter((m) => modelText(m).startsWith('[此前对话的摘要]'))).toHaveLength(1);
    expect(modelText(sent[0])).not.toContain('旧摘要正文');
  });

  it('does not list tools that were activated in the part that stays raw', async () => {
    const search = {
      id: 's1',
      name: 'tool_search',
      output: JSON.stringify({ activated: ['kept'] }),
    };
    const history = [...turns(10, 2000), user('k-u', 'q'), step('k-a', 'k', { tools: [search] })];
    const { input } = build([[say('ok'), finish()]], { history, summarizer: [summaryScript()] });
    const { events } = await run(input);
    const part = stepEnds(events)[0]?.messages[0]?.parts[0];
    expect(
      compactionDataSchema.parse(part && 'data' in part ? part.data : null).activatedTools,
    ).toEqual([]);
  });

  it('shows the model the summary, then history from firstKeptMessageId, when the host passes a marker', async () => {
    const marker: UIMessage = {
      id: 'm0',
      role: 'user',
      parts: [
        {
          type: 'data-compaction',
          data: { summary: 'S', firstKeptMessageId: 'k1', activatedTools: [] },
        },
      ],
    };
    const history = [
      marker,
      user('k1', 'kept'),
      step('k2', 'k', { text: 'reply', reasoning: 'secret' }),
    ];
    const { model, input } = build([[say('ok'), finish()]], { history });
    await run(input);
    const sent = model.requests[0]?.messages ?? [];
    expect(sent.map(modelText)).toEqual(['[此前对话的摘要]\nS', 'kept', 'reply', 'hello']);
    // The default keeps thinking, host marker or not.
    expect(hasReasoning(sent)).toBe(true);
  });

  it('cuts a Turn that has grown too long at a Step, and the summary covers what came before', async () => {
    const { model, summarizer, input } = build(
      [
        [call('c1', 'echo', { q: 'a' }), finish('tool-calls', usage(20_000, 100))],
        [say('done'), finish('stop', usage(3_000, 10))],
      ],
      { summarizer: [summaryScript()] },
    );
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(compactions(events, 'summary')).toMatchObject([{ status: 'applied', step: 2 }]);
    expect(transitions(events)).toEqual([null, 'tool_results']);
    const marker = stepEnds(events)[1]?.messages[0]?.parts[0];
    const data = compactionDataSchema.parse(marker && 'data' in marker ? marker.data : null);
    // The only cut inside a Turn: in front of the assistant message that holds call and result.
    expect(data.firstKeptMessageId).toBe('id-1');
    expect(modelText(summarizer.requests[0]?.messages[0])).toContain('[用户] hello');
    const sent = model.requests[1]?.messages ?? [];
    expect(sent.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
    expect(toolPairsIntact(sent)).toBe(true);
  });

  it('measures the context afresh after a summary instead of trusting the figure from before it', async () => {
    const calls = Array.from({ length: 7 }, (_, i) => call(`n${i + 1}`, 'echo', { q: `${i}` }));
    const { model, input } = build(
      [
        [...calls, finish('tool-calls', usage(20_000, 100))],
        [say('done'), finish()],
      ],
      { summarizer: [summaryScript()] },
    );
    const { events } = await run(input);
    expect(compactions(events, 'summary')).toMatchObject([{ status: 'applied', step: 2 }]);
    // The 20k reading described the prompt before the summary; nothing is cleared on its account.
    expect(compactions(events, 'clear_old_results')).toEqual([]);
    const second = toolResults(model.requests[1]?.messages ?? []);
    expect(Object.values(second).some((r) => r === CLEARED_RESULT)).toBe(false);
    expect(Object.keys(second)).toHaveLength(7);
  });

  it('puts a pending reminder before the summary in the messages it persists', async () => {
    const budget = {
      maxSteps: 5,
      maxToolCalls: 100,
      maxTotalTokens: 10_000_000,
      maxWallMs: 3_600_000,
    };
    const step1 = (n: number, u = usage(100, 10)) => [
      call(`c${n}`, 'echo', { q: `${n}` }),
      finish('tool-calls', u),
    ];
    const { input } = build(
      [step1(1), step1(2), step1(3), step1(4, usage(20_000, 10)), [say('done'), finish()]],
      { summarizer: [summaryScript()], profile: { budget } },
    );
    const { events } = await run(input);
    const fifth = stepEnds(events)[4]?.messages ?? [];
    expect(fifth.map((m) => m.parts[0]?.type)).toEqual(['data-notice', 'data-compaction', 'text']);
  });

  it('defaults the summary model to the profile model when the host names none', async () => {
    const { model, input } = build([summaryScript(), [say('ok'), finish()]], {
      history: bigHistory(),
      compaction: {},
    });
    const { events } = await run(input);
    expect(compactions(events, 'summary')).toMatchObject([{ status: 'applied' }]);
    expect(model.requests).toHaveLength(2);
    expect(model.requests[0]?.system).toBe(SUMMARY_SYSTEM);
  });

  it('does not summarize when level 3 is off, however long the history is', async () => {
    const { summarizer, input } = build([[say('ok'), finish()]], {
      history: bigHistory(),
      compaction: { summary: false },
    });
    const { events } = await run(input);
    expect(summarizer.requests).toHaveLength(0);
    expect(compactions(events, 'summary')).toEqual([]);
  });

  it('does not summarize while the context is under the threshold', async () => {
    const { summarizer, input } = build([[say('ok'), finish()]], { history: turns(8, 2000) });
    await run(input);
    expect(summarizer.requests).toHaveLength(0);
  });

  it('ends with the abort when the Turn is stopped during the summary, and estimates that call', async () => {
    const controller = new AbortController();
    const { input } = build([[say('never'), finish()]], {
      history: bigHistory(),
      summarizer: [
        () =>
          (async function* () {
            yield say('part');
            controller.abort();
            await new Promise(() => {});
          })(),
      ],
      signal: controller.signal,
    });
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'aborted' });
    expect(result.estimatedUsage?.inputTokens).toBeGreaterThan(0);
    expect(result.estimatedUsage?.outputTokens).toBe(estimateTextTokens('part'));
    expect(result.usage).toEqual(usage(0, 0));
    expect(stepEnds(events)).toEqual([]);
    expect(only(events, 'step_start')).toEqual([]);
  });
});

describe('level 3: summary failures and the circuit breaker', () => {
  const bigHistory = () => turns(10, 2000);
  const failing = (): ModelStreamEvent[] => [
    { type: 'error', code: 'server', message: 'summary down' },
  ];
  /** Fails after the provider had started to answer, so it may have been billed. */
  const failingMidway = (): ModelStreamEvent[] => [
    say('## 目标'),
    { type: 'error', code: 'server', message: 'summary down' },
  ];

  it('goes on to the model when one summary fails, and says why in a failed event', async () => {
    const { model, input } = build([[say('ok'), finish()]], {
      history: bigHistory(),
      summarizer: [failingMidway()],
    });
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(compactions(events, 'summary')).toMatchObject([
      { status: 'failed', trigger: 'threshold', reason: 'summary down' },
    ]);
    expect(model.requests).toHaveLength(1);
    expect(stepEnds(events)[0]?.messages).toHaveLength(1);
    // A failed call reported no usage: it is an estimate, kept apart from `usage`.
    expect(result.usage).toEqual(usage(10, 5));
    expect(result.estimatedUsage?.inputTokens).toBeGreaterThan(0);
    expect(compactions(events, 'summary')[0]).toMatchObject({
      estimatedUsage: result.estimatedUsage,
    });
  });

  it('does not charge a summary that was refused before it streamed anything', async () => {
    const { input } = build([[say('ok'), finish()]], {
      history: bigHistory(),
      summarizer: [failing()],
    });
    const { events, result } = await run(input);
    expect(compactions(events, 'summary')).toMatchObject([{ status: 'failed' }]);
    expect(compactions(events, 'summary')[0]).not.toHaveProperty('estimatedUsage');
    expect(result.estimatedUsage).toBeUndefined();
  });

  it('counts the real usage of a summary that finished but was unusable', async () => {
    const { input } = build([[say('ok'), finish('stop', usage(100, 5))]], {
      history: bigHistory(),
      summarizer: [[say('no sections'), finish('stop', usage(800, 20))]],
    });
    const { events, result } = await run(input);
    expect(compactions(events, 'summary')[0]).toMatchObject({
      status: 'failed',
      usage: usage(800, 20),
    });
    expect(result.usage).toEqual(usage(900, 25));
    expect(result.estimatedUsage).toBeUndefined();
  });

  it('gives up after three failures in a row: no fourth attempt, and an error when over the window', async () => {
    const step1 = (n: number, u = usage(23_500, 10)) => [
      call(`c${n}`, 'echo', { q: `${n}` }),
      finish('tool-calls', u),
    ];
    const { model, summarizer, input } = build([step1(1), step1(2), step1(3), step1(4), step1(5)], {
      summarizer: [failing(), failing(), failing(), failing()],
    });
    const { events, result } = await run(input);

    // Step 1 has no provider figure yet; the attempts come before steps 2, 3 and 4.
    expect(
      compactions(events, 'summary').map(
        (e) => e.type === 'compaction' && e.level === 'summary' && e.status,
      ),
    ).toEqual(['failed', 'failed', 'failed']);
    expect(summarizer.requests).toHaveLength(3);
    expect(result.end).toMatchObject({ reason: 'error', code: 'context_overflow' });
    expect(model.requests).toHaveLength(3);
    // What was stored of the three steps is still a valid history.
    assertValidHistory([input.userMessage, ...stepEnds(events).flatMap((e) => e.messages)]);
  });

  it('keeps going past the breaker while the context still fits the window', async () => {
    const step1 = (n: number, u = usage(20_000, 10)) => [
      call(`c${n}`, 'echo', { q: `${n}` }),
      finish('tool-calls', u),
    ];
    const { summarizer, input } = build(
      [
        step1(1),
        step1(2),
        step1(3),
        step1(4),
        step1(5),
        [say('done'), finish('stop', usage(20_000, 10))],
      ],
      { summarizer: [failing(), failing(), failing(), failing(), failing()] },
    );
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(summarizer.requests).toHaveLength(3);
    expect(compactions(events, 'summary')).toHaveLength(3);
  });

  it('resets the count after a success', async () => {
    // Each step adds about 5000 tokens, enough new content for the next summary (design §7.3).
    const bulk: ToolDef<Ctx> = {
      ...echo,
      name: 'bulk',
      maxResultChars: 20_000,
      async execute() {
        return { content: 'x'.repeat(15_000) };
      },
    };
    const toolStep = (n: number) => [
      call(`c${n}`, 'bulk', { q: `${n}` }),
      finish('tool-calls', usage(20_000, 10)),
    ];
    const { summarizer, input } = build(
      [
        toolStep(1),
        toolStep(2),
        toolStep(3),
        toolStep(4),
        toolStep(5),
        toolStep(6),
        toolStep(7),
        [say('done'), finish()],
      ],
      {
        tools: [bulk],
        history: turns(2, 200),
        summarizer: [failing(), failing(), summaryScript(), failing(), failing(), failing()],
      },
    );
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    // fail, fail, ok, fail, fail, fail: without the reset the third failure would come on the
    // fifth call and the sixth would never be made.
    expect(summarizer.requests).toHaveLength(6);
  });
});

describe('reactive compaction', () => {
  const overflow: ModelStreamEvent[] = [
    { type: 'error', code: 'context_overflow', message: 'too long' },
  ];

  it('summarizes once on context_overflow and sends the same step again', async () => {
    const { model, summarizer, input } = build(
      [overflow, [say('ok'), finish('stop', usage(500, 5))]],
      { history: turns(4, 1000), summarizer: [summaryScript(SUMMARY, usage(200, 100))] },
    );
    const { events, result } = await run(input);

    expect(result.end).toEqual({ reason: 'completed' });
    expect(result.steps).toBe(1);
    expect(transitions(events)).toEqual([null, 'reactive_compaction']);
    expect(summarizer.requests).toHaveLength(1);
    expect(compactions(events, 'summary')).toMatchObject([
      { status: 'applied', trigger: 'reactive', step: 1 },
    ]);
    // step_start, (overflow), compaction_start, compaction, step_start again
    expect(types(events).slice(1, 5)).toEqual([
      'step_start',
      'compaction_start',
      'compaction',
      'step_start',
    ]);
    expect(model.requests).toHaveLength(2);
    expect(modelText(model.requests[1]?.messages[0])).toBe(`[此前对话的摘要]\n${SUMMARY}`);
    expect(model.requests[1]?.messages.length).toBeLessThan(
      model.requests[0]?.messages.length ?? 0,
    );
    expect(stepEnds(events)[0]?.messages[0]?.parts[0]?.type).toBe('data-compaction');
    expect(result.usage).toEqual(usage(700, 105));
  });

  it('ends with the overflow when it comes again after the compaction', async () => {
    const { model, summarizer, input } = build([overflow, overflow, [say('never'), finish()]], {
      history: turns(4, 1000),
      summarizer: [summaryScript(), summaryScript()],
    });
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'error', code: 'context_overflow', message: 'too long' });
    expect(summarizer.requests).toHaveLength(1);
    expect(model.requests).toHaveLength(2);
  });

  it('ends with the overflow when the summary fails', async () => {
    const { model, input } = build([overflow, [say('never'), finish()]], {
      history: turns(4, 1000),
      summarizer: [[{ type: 'error', code: 'server', message: 'down' }]],
    });
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'error', code: 'context_overflow', message: 'too long' });
    expect(compactions(events, 'summary')).toMatchObject([
      { status: 'failed', trigger: 'reactive' },
    ]);
    expect(model.requests).toHaveLength(1);
  });

  it('ends with the overflow when summaries are off or the breaker has tripped', async () => {
    const off = build([overflow, [say('never'), finish()]], {
      history: turns(4, 1000),
      compaction: { summary: false },
    });
    expect((await run(off.input)).result.end).toMatchObject({ code: 'context_overflow' });
    expect(off.model.requests).toHaveLength(1);
  });

  it('has nothing to compact when there is no earlier history', async () => {
    const { summarizer, input } = build([overflow], { summarizer: [summaryScript()] });
    const { result } = await run(input);
    expect(result.end).toMatchObject({ reason: 'error', code: 'context_overflow' });
    expect(summarizer.requests).toHaveLength(0);
  });

  it('retries a transient failure after the compaction as a retry, not as another compaction', async () => {
    const clock = fakeClock();
    const { model, input } = build(
      [overflow, [{ type: 'error', code: 'server', message: 's' }], [say('ok'), finish()]],
      { history: turns(4, 1000), summarizer: [summaryScript()], clock },
    );
    const { events } = await run(input, (event) => {
      if (event.type === 'retry') queueMicrotask(() => clock.advance(event.delayMs));
    });
    expect(transitions(events)).toEqual([null, 'reactive_compaction', 'retry']);
    expect(model.requests).toHaveLength(3);
  });
});

describe('estimated usage of calls that never finished', () => {
  it('is absent when every call finished', async () => {
    const { input } = build([[say('hi'), finish()]]);
    const { events, result } = await run(input);
    expect(result.estimatedUsage).toBeUndefined();
    expect(events.at(-1)).not.toHaveProperty('estimatedUsage');
  });

  it('charges a retried step for the attempts that streamed something, not for plain refusals', async () => {
    const attempt = async (scripts: Script[]) => {
      const clock = fakeClock();
      const { input } = build(scripts, { clock });
      return run(input, (event) => {
        if (event.type === 'retry') queueMicrotask(() => clock.advance(event.delayMs));
      });
    };
    const once = await attempt([
      [think('hmm'), { type: 'error', code: 'server', message: 'x' }],
      [say('ok'), finish('stop', usage(40, 4))],
    ]);
    // The same, with a rate limit refusal in between that streamed nothing.
    const twice = await attempt([
      [think('hmm'), { type: 'error', code: 'server', message: 'x' }],
      [{ type: 'error', code: 'rate_limit', message: 'x' }],
      [say('ok'), finish('stop', usage(40, 4))],
    ]);
    expect(twice.result.end).toEqual({ reason: 'completed' });
    expect(twice.result.usage).toEqual(usage(40, 4));
    expect(twice.result.estimatedUsage).toEqual(once.result.estimatedUsage);
    const estimated = twice.result.estimatedUsage;
    expect(estimated?.outputTokens).toBe(estimateTextTokens('hmm'));
    expect(estimated?.reasoningTokens).toBe(estimateTextTokens('hmm'));
    expect(estimated?.cacheReadTokens).toBe(0);
    expect(twice.events.at(-1)).toMatchObject({ type: 'run_end', estimatedUsage: estimated });
    expect(reportedUsage(twice.events)).toEqual(twice.result.usage);
  });

  it.each([
    'rate_limit',
    'server',
    'auth',
    'invalid_request',
    'context_overflow',
    'unknown',
  ] as const)(
    'does not charge a %s refusal that arrived before anything streamed',
    async (code) => {
      const { input } = build([[{ type: 'error', code, message: 'no' }]], {
        profile: { retry: { maxRetries: 0 } },
        compaction: { summary: false },
      });
      const { result } = await run(input);
      expect(result.end).toMatchObject({ reason: 'error', code });
      expect(result.estimatedUsage).toBeUndefined();
    },
  );

  it.each(['transport', 'timeout'] as const)(
    'charges a %s failure even though nothing streamed: the request may have been processed',
    async (code) => {
      const { input } = build([[{ type: 'error', code, message: 'cut' }]], {
        profile: { retry: { maxRetries: 0 } },
      });
      const { result } = await run(input);
      expect(result.end).toMatchObject({ reason: 'error', code });
      expect(result.estimatedUsage?.inputTokens).toBeGreaterThan(0);
      expect(result.estimatedUsage?.outputTokens).toBe(0);
    },
  );

  it('charges a refusal that came after the stream had started', async () => {
    const { input } = build(
      [[{ type: 'activity' }, { type: 'error', code: 'rate_limit', message: 'x' }]],
      { profile: { retry: { maxRetries: 0 } } },
    );
    const { result } = await run(input);
    expect(result.estimatedUsage?.inputTokens).toBeGreaterThan(0);
  });

  it('charges a Turn stopped before the model said anything, and a stream that went silent at once', async () => {
    const controller = new AbortController();
    const stopped = build(
      [
        () => {
          queueMicrotask(() => controller.abort());
          return hangingStream();
        },
      ],
      { signal: controller.signal },
    );
    const aborted = await run(stopped.input);
    expect(aborted.result.end).toEqual({ reason: 'aborted' });
    expect(aborted.result.estimatedUsage?.inputTokens).toBeGreaterThan(0);

    const clock = fakeClock();
    const silent = build([() => hangingStream()], {
      clock,
      profile: { retry: { maxRetries: 0 } },
    });
    const pending = run(silent.input);
    await clock.untilPending();
    clock.advance(90_000);
    const idle = await pending;
    expect(idle.result.end).toMatchObject({ reason: 'error', code: 'timeout' });
    expect(idle.result.estimatedUsage?.inputTokens).toBeGreaterThan(0);
  });

  it('prices a stream that went idle, one that ended without finish and an error mid-way, exactly', async () => {
    const clock = fakeClock();
    const { model, input } = build(
      [
        () => hangingStream(),
        [think('t')],
        [think('hmm'), { type: 'error', code: 'invalid_request', message: 'bad' }],
      ],
      { clock },
    );
    const pending = run(input, (event) => {
      if (event.type === 'retry') queueMicrotask(() => clock.advance(event.delayMs));
    });
    await clock.untilPending();
    clock.advance(90_000);
    const { events, result } = await pending;
    expect(result.end).toMatchObject({ reason: 'error', code: 'invalid_request' });
    expect(result.usage).toEqual(usage(0, 0));
    expect(model.requests).toHaveLength(3);
    // Three calls, none finished: each is charged for its whole request, plus what it streamed.
    const inputTokens = model.requests.reduce(
      (n, request) => n + estimateRequestTokens(request),
      0,
    );
    expect(result.estimatedUsage).toEqual({
      inputTokens,
      outputTokens: estimateTextTokens('t') + estimateTextTokens('hmm'),
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: estimateTextTokens('t') + estimateTextTokens('hmm'),
    });
    expect(events.at(-1)).toMatchObject({ type: 'run_end', estimatedUsage: result.estimatedUsage });
  });

  it('prices the step in flight when the Turn is aborted, with what had streamed', async () => {
    const controller = new AbortController();
    const { input } = build(
      [
        [call('c1', 'echo', { q: 'a' }), finish('tool-calls', usage(10, 5))],
        () =>
          (async function* () {
            yield say('partial answer');
            controller.abort();
            await new Promise(() => {});
          })(),
      ],
      { signal: controller.signal },
    );
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'aborted' });
    expect(result.usage).toEqual(usage(10, 5));
    expect(result.estimatedUsage?.outputTokens).toBe(estimateTextTokens('partial answer'));
  });

  it('reports the real usage of a call whose step was discarded by an abort during its tools, as a step_end', async () => {
    const controller = new AbortController();
    const slow: ToolDef<Ctx> = {
      ...echo,
      async execute(_input, c) {
        queueMicrotask(() => controller.abort());
        await new Promise((resolve) => c.signal.addEventListener('abort', resolve));
        return { content: 'late' };
      },
    };
    const { input } = build(
      [[call('c1', 'echo', { q: 'a' }), finish('tool-calls', usage(300, 30))]],
      {
        tools: [slow],
        signal: controller.signal,
      },
    );
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'aborted' });
    // Reported like any discarded step: a step_end without messages, and the real usage.
    expect(stepEnds(events)).toMatchObject([{ messages: [], usage: usage(300, 30) }]);
    expect(result.usage).toEqual(usage(300, 30));
    expect(result.estimatedUsage).toBeUndefined();
  });

  it('counts a failed summary call, and still keeps the invariant for the steps', async () => {
    const { input } = build([[say('ok'), finish('stop', usage(100, 10))]], {
      history: turns(10, 2000),
      summarizer: [[{ type: 'error', code: 'transport', message: 'cut' }]],
    });
    const { events, result } = await run(input);
    expect(result.usage).toEqual(usage(100, 10));
    expect(result.estimatedUsage?.inputTokens).toBeGreaterThan(10_000);
    expect(stepEnds(events).map((e) => e.usage)).toEqual([usage(100, 10)]);
  });
});

describe('what the host stores is what the next Turn sees', () => {
  it('assembles the marker and the kept messages the way design §7.4 says, and the model sees the same', async () => {
    const history = turns(10, 2000);
    const first = build([[say('answer'), finish()]], { history, summarizer: [summaryScript()] });
    const { events } = await run(first.input);
    const stored = [
      ...history,
      first.input.userMessage,
      ...stepEnds(events).flatMap((e) => e.messages),
    ];

    // The latest marker, then everything from firstKeptMessageId on, the marker itself excluded.
    const marker = stored.findLast((m) =>
      m.parts.some((p) => p.type === 'data-compaction'),
    ) as UIMessage;
    const part = marker.parts[0];
    const data = compactionDataSchema.parse(part && 'data' in part ? part.data : null);
    const from = stored.findIndex((m) => m.id === data.firstKeptMessageId);
    const assembled = [marker, ...stored.slice(from).filter((m) => m !== marker)];
    assertValidHistory(assembled);

    const second = build([[say('again'), finish()]], {
      history: assembled,
      userMessage: user('u2', 'next'),
    });
    await run(second.input);
    const sentFirst = (first.model.requests[0]?.messages ?? []).map(modelText);
    const sentSecond = (second.model.requests[0]?.messages ?? []).map(modelText);
    expect(sentSecond.slice(0, sentFirst.length)).toEqual(sentFirst);
    expect(sentSecond.slice(sentFirst.length)).toEqual(['answer', 'next']);
  });
});

/** Reasoning blocks of a model request, as text plus the provider options they are replayed with. */
const reasoningSent = (messages: { role: string; content: unknown }[]) =>
  messages.flatMap((m) =>
    m.role === 'assistant' && Array.isArray(m.content)
      ? m.content.flatMap((c: { type: string; text?: string; providerOptions?: unknown }) =>
          c.type === 'reasoning'
            ? [JSON.stringify({ text: c.text, metadata: c.providerOptions ?? null })]
            : [],
        )
      : [],
  );
/** The same, for stored messages. */
const reasoningStored = (messages: UIMessage[]) =>
  messages.flatMap((m) =>
    m.parts.flatMap((p) =>
      p.type === 'reasoning'
        ? [JSON.stringify({ text: p.text, metadata: p.providerMetadata ?? null })]
        : [],
    ),
  );

/** 10 old Turns of 2k tokens, each assistant message with a reasoning block: over level 3. */
const thinkingHistory = () =>
  turns(10, 2000).map((m) =>
    m.role === 'assistant'
      ? {
          ...m,
          parts: [
            {
              type: 'reasoning' as const,
              text: `mm ${m.id}`,
              state: 'done' as const,
              providerMetadata: { deepseek: { id: m.id } },
            },
            ...m.parts,
          ],
        }
      : m,
  );

describe('reasoning is always replayed unchanged', () => {
  it('leaves every reasoning block and its metadata alone when old results are cleared', async () => {
    const history = resultHistory(true);
    const { model, input } = build([[say('ok'), finish()]], { history });
    const { events } = await run(input);
    expect(compactions(events, 'clear_old_results')).toMatchObject([{ cleared: 5 }]);
    const sent = model.requests[0]?.messages ?? [];
    expect(reasoningSent(sent)).toEqual(reasoningStored(history));
    expect(reasoningSent(sent)).toHaveLength(5);
    expect(toolResults(sent).c1).toBe(CLEARED_RESULT);
  });

  it('drops the reasoning of the messages a summary replaces, and replays the kept ones as they were', async () => {
    const history = thinkingHistory();
    const { model, input } = build([[say('ok'), finish()]], {
      history,
      summarizer: [summaryScript()],
    });
    const { events } = await run(input);
    const [applied] = compactions(events, 'summary');
    expect(applied).toMatchObject({ status: 'applied' });
    const marker = stepEnds(events)[0]?.messages[0]?.parts[0];
    const firstKept = compactionDataSchema.parse(
      marker && 'data' in marker ? marker.data : null,
    ).firstKeptMessageId;
    const kept = history.slice(history.findIndex((m) => m.id === firstKept));
    const sent = reasoningSent(model.requests[0]?.messages ?? []);
    expect(sent).toEqual(reasoningStored(kept));
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.length).toBeLessThan(10);
  });

  it('replays the reasoning of the Turn own steps byte for byte through a summary in the middle of the loop', async () => {
    const { model, input } = build(
      [
        [
          think('first thoughts'),
          call('c1', 'echo', { q: 'a' }),
          finish('tool-calls', usage(20_000, 100)),
        ],
        [
          think('second thoughts', 'r1'),
          call('c2', 'echo', { q: 'b' }),
          finish('tool-calls', usage(3_000, 100)),
        ],
        [say('done'), finish()],
      ],
      { summarizer: [summaryScript()] },
    );
    const { events } = await run(input);
    expect(compactions(events, 'summary')).toMatchObject([{ status: 'applied', step: 2 }]);
    const written = stepEnds(events).flatMap((e) => e.messages);
    expect(reasoningStored(written)).toEqual([
      JSON.stringify({ text: 'first thoughts', metadata: null }),
      JSON.stringify({ text: 'second thoughts', metadata: null }),
    ]);
    // Step 2 comes after the summary and step 3 after one more step: the Turn own reasoning is
    // sent back each time.
    expect(reasoningSent(model.requests[1]?.messages ?? [])).toEqual([
      JSON.stringify({ text: 'first thoughts', metadata: null }),
    ]);
    expect(reasoningSent(model.requests[2]?.messages ?? [])).toEqual(reasoningStored(written));
  });

  it('replays the reasoning of the Turn own steps through clearing in the middle of the loop', async () => {
    const calls = Array.from({ length: 5 }, (_, i) => call(`n${i + 1}`, 'echo', { q: `${i}` }));
    const { model, input } = build(
      [
        [think('s1'), ...calls, finish('tool-calls', usage(16_000, 100))],
        [
          think('s2', 'r1'),
          call('n6', 'echo', { q: 'z' }),
          finish('tool-calls', usage(9_100, 100)),
        ],
        [say('done'), finish()],
      ],
      { history: resultHistory(true) },
    );
    const { events } = await run(input);
    // Batch 1 clears on step 1; step 1 adds 5 tool results (>= clearBatchStep) and reports 16k -> batch 2 clears on step 2.
    expect(compactions(events, 'clear_old_results').length).toBeGreaterThan(1);
    const stored = [...resultHistory(true), ...stepEnds(events).flatMap((e) => e.messages)];
    expect(reasoningSent(model.requests[2]?.messages ?? [])).toEqual(reasoningStored(stored));
  });

  it('counts the reasoning toward the size of the context', async () => {
    const marker: UIMessage = {
      id: 'm0',
      role: 'user',
      parts: [
        {
          type: 'data-compaction',
          data: { summary: 'S', firstKeptMessageId: 'k1', activatedTools: [] },
        },
      ],
    };
    const history = [
      marker,
      user('k1', 'kept'),
      step('k2', 'k', { text: 'reply', reasoning: tokens(30_000) }),
      user('k3', 'more'),
      step('k4', 'k', { text: 'reply' }),
    ];
    const { model, summarizer, input } = build([[say('ok'), finish()]], {
      history,
      summarizer: [summaryScript()],
    });
    const { events } = await run(input);
    expect(compactions(events, 'summary')).toMatchObject([{ status: 'applied' }]);
    expect(summarizer.requests).toHaveLength(1);
    // The message that held it went into the summary, with its reasoning.
    expect(reasoningSent(model.requests[0]?.messages ?? [])).toHaveLength(0);
  });

  it('compacts in the middle of a tool loop', async () => {
    const { events } = await run(
      build(
        [
          [think('t'), call('c1', 'echo', { q: 'a' }), finish('tool-calls', usage(20_000, 100))],
          [say('done'), finish('stop', usage(3_000, 10))],
        ],
        { summarizer: [summaryScript()] },
      ).input,
    );
    expect(compactions(events, 'summary')).toMatchObject([{ status: 'applied', step: 2 }]);
  });

  it('answers a context_overflow in the middle of a tool loop with the one reactive summary', async () => {
    const { model, summarizer, input } = build(
      [
        [call('c1', 'echo', { q: 'a' }), finish('tool-calls', usage(500, 10))],
        [{ type: 'error', code: 'context_overflow', message: 'too long' }],
        [say('ok'), finish()],
      ],
      { history: turns(4, 1000), summarizer: [summaryScript()] },
    );
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(transitions(events)).toEqual([null, 'tool_results', 'reactive_compaction']);
    expect(compactions(events, 'summary')).toMatchObject([{ trigger: 'reactive', step: 2 }]);
    expect(summarizer.requests).toHaveLength(1);
    expect(model.requests).toHaveLength(3);
  });
});

describe('reactive compaction: once per Turn', () => {
  const overflow: ModelStreamEvent[] = [
    { type: 'error', code: 'context_overflow', message: 'too long' },
  ];
  const tool = (n: number, used = 500): ModelStreamEvent[] => [
    call(`c${n}`, 'echo', { q: `${n}` }),
    finish('tool-calls', usage(used, 10)),
  ];

  it('does not summarize again when a later step of the same Turn overflows', async () => {
    const { model, summarizer, input } = build(
      [tool(1), overflow, tool(2), overflow, [say('never'), finish()]],
      { history: turns(6, 1000), summarizer: [summaryScript(), summaryScript()] },
    );
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'error', code: 'context_overflow', message: 'too long' });
    expect(summarizer.requests).toHaveLength(1);
    expect(compactions(events, 'summary')).toMatchObject([{ trigger: 'reactive', step: 2 }]);
    expect(transitions(events)).toEqual([
      null,
      'tool_results',
      'reactive_compaction',
      'tool_results',
    ]);
    expect(model.requests).toHaveLength(4);
  });

  it('does not try a second time after a reactive summary failed either', async () => {
    const { summarizer, input } = build([overflow, overflow], {
      history: turns(6, 1000),
      summarizer: [[say('no sections'), finish()], summaryScript()],
    });
    const { result } = await run(input);
    expect(result.end).toMatchObject({ reason: 'error', code: 'context_overflow' });
    expect(summarizer.requests).toHaveLength(1);
  });

  it('ends with the overflow, and calls no summary, when the breaker is already open', async () => {
    const down: ModelStreamEvent[] = [{ type: 'error', code: 'server', message: 'down' }];
    const { model, summarizer, input } = build(
      [tool(1, 20_000), tool(2, 20_000), tool(3, 20_000), tool(4, 20_000), overflow, [say('x')]],
      { history: turns(2, 200), summarizer: [down, down, down, summaryScript()] },
    );
    const { events, result } = await run(input);
    // Three threshold summaries failed, so the Turn gave up on them; the overflow stands.
    expect(compactions(events, 'summary').map((e) => 'status' in e && e.status)).toEqual([
      'failed',
      'failed',
      'failed',
    ]);
    expect(result.end).toEqual({ reason: 'error', code: 'context_overflow', message: 'too long' });
    expect(summarizer.requests).toHaveLength(3);
    expect(model.requests).toHaveLength(5);
  });
});

describe('summary thrash guard', () => {
  /** A history whose newest message alone is over the level-3 threshold (19.4k of a 24k window). */
  const heavy = () => [
    ...turns(3, 200),
    user('big-u', 'now the big one'),
    step('big-a', 'big', { tools: [{ id: 'big-c', output: tokens(22_000) }] }),
  ];
  const tool = (n: number) => [
    call(`c${n}`, 'echo', { q: `${n}` }),
    finish('tool-calls', usage(22_500, 10)),
  ];

  it('does not summarize on every step while what is kept is still over the threshold', async () => {
    const { summarizer, input } = build(
      [tool(1), tool(2), tool(3), tool(4), [say('done'), finish()]],
      {
        history: heavy(),
        summarizer: Array.from({ length: 6 }, () => summaryScript()),
      },
    );
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    // Once before the first step; the steps after it add a few tokens each.
    expect(summarizer.requests).toHaveLength(1);
    expect(compactions(events, 'summary')).toMatchObject([{ step: 1, status: 'applied' }]);
  });

  it('summarizes again once enough has been added since the last one', async () => {
    const bulk: ToolDef<Ctx> = {
      ...echo,
      name: 'bulk',
      maxResultChars: 20_000,
      async execute() {
        return { content: 'x'.repeat(15_000) };
      },
    };
    const { summarizer, input } = build(
      [
        tool(1),
        [call('b2', 'bulk', { q: '2' }), finish('tool-calls', usage(22_500, 10))],
        tool(3),
        [say('done'), finish()],
      ],
      {
        tools: [bulk, echo],
        history: heavy(),
        summarizer: Array.from({ length: 6 }, () => summaryScript()),
      },
    );
    const { events } = await run(input);
    // Step 1, then not on step 2 (little added), but on step 3, after the 5000-token result.
    expect(compactions(events, 'summary').map((e) => 'step' in e && e.step)).toEqual([1, 3]);
    expect(summarizer.requests).toHaveLength(2);
  });

  it('does not hold back a reactive summary', async () => {
    const { summarizer, input } = build(
      [
        tool(1),
        [{ type: 'error', code: 'context_overflow', message: 'too long' }],
        [say('done'), finish()],
      ],
      { history: heavy(), summarizer: [summaryScript(), summaryScript()] },
    );
    const { events } = await run(input);
    expect(summarizer.requests).toHaveLength(2);
    expect(compactions(events, 'summary')).toMatchObject([
      { trigger: 'threshold', step: 1 },
      { trigger: 'reactive', step: 2 },
    ]);
  });
});

describe('a discarded step still saves what was put in front of it', () => {
  const bigHistory = () => turns(10, 2000);

  const markerOf = (message: UIMessage | undefined) => {
    const part = message?.parts[0];
    return part?.type === 'data-compaction' ? compactionDataSchema.parse(part.data) : null;
  };

  it('carries the summary marker, without the discarded output, when the model filtered the content', async () => {
    const { input } = build([[say('blocked words'), finish('content-filter', usage(300, 20))]], {
      history: bigHistory(),
      summarizer: [summaryScript(SUMMARY, usage(900, 300))],
    });
    const { events, result } = await run(input);
    expect(result.end).toMatchObject({ reason: 'error' });
    const [end] = stepEnds(events);
    expect(end?.messages).toHaveLength(1);
    expect(markerOf(end?.messages[0])?.summary).toBe(SUMMARY);
    expect(end?.usage).toEqual(usage(300, 20));
    expect(result.usage).toEqual(usage(1_200, 320));
    expect(reportedUsage(events)).toEqual(result.usage);
  });

  it('carries it when the model call failed for good, with no usage and finishReason error', async () => {
    const { input } = build([[{ type: 'error', code: 'invalid_request', message: 'bad' }]], {
      history: bigHistory(),
      summarizer: [summaryScript(SUMMARY, usage(900, 300))],
    });
    const { events, result } = await run(input);
    expect(result.end).toMatchObject({ reason: 'error', code: 'invalid_request' });
    expect(stepEnds(events)).toMatchObject([
      { step: 1, finishReason: 'error', usage: usage(0, 0) },
    ]);
    expect(markerOf(stepEnds(events)[0]?.messages[0])?.summary).toBe(SUMMARY);
    expect(result.usage).toEqual(usage(900, 300));
    expect(reportedUsage(events)).toEqual(result.usage);
  });

  it('carries it when the Turn is aborted during the model call', async () => {
    const controller = new AbortController();
    const { input } = build(
      [
        () =>
          (async function* () {
            controller.abort();
            await new Promise(() => {});
          })(),
      ],
      {
        history: bigHistory(),
        summarizer: [summaryScript()],
        signal: controller.signal,
      },
    );
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'aborted' });
    expect(markerOf(stepEnds(events)[0]?.messages[0])?.summary).toBe(SUMMARY);
  });

  it('carries it with the real usage when the Turn is aborted during the tools', async () => {
    const controller = new AbortController();
    const slow: ToolDef<Ctx> = {
      ...echo,
      async execute(_input, c) {
        queueMicrotask(() => controller.abort());
        await new Promise((resolve) => c.signal.addEventListener('abort', resolve));
        return { content: 'late' };
      },
    };
    const { input } = build(
      [[call('c1', 'echo', { q: 'a' }), finish('tool-calls', usage(300, 30))]],
      {
        history: bigHistory(),
        summarizer: [summaryScript(SUMMARY, usage(900, 300))],
        tools: [slow],
        signal: controller.signal,
      },
    );
    const { events, result } = await run(input);
    const [end] = stepEnds(events);
    expect(end?.messages).toHaveLength(1);
    expect(markerOf(end?.messages[0])).not.toBeNull();
    expect(end?.usage).toEqual(usage(300, 30));
    expect(result.usage).toEqual(usage(1_200, 330));
    expect(reportedUsage(events)).toEqual(result.usage);
  });

  const budget = {
    maxSteps: 5,
    maxToolCalls: 100,
    maxTotalTokens: 10_000_000,
    maxWallMs: 3_600_000,
  };

  it('drops the reminder, which the model never saw, when the Turn ends before the step can start', async () => {
    const down: ModelStreamEvent[] = [{ type: 'error', code: 'server', message: 'down' }];
    const tool = (n: number, used: number) => [
      call(`c${n}`, 'echo', { q: `${n}` }),
      finish('tool-calls', usage(used, 10)),
    ];
    const { model, input } = build(
      [tool(1, 20_000), tool(2, 20_000), tool(3, 20_000), tool(4, 23_500)],
      { history: turns(2, 200), summarizer: [down, down, down], profile: { budget } },
    );
    const { events, result } = await run(input);
    // Three failed summaries, then a context that no longer fits: the fifth step never starts.
    expect(result.end).toMatchObject({ reason: 'error', code: 'context_overflow' });
    expect(model.requests).toHaveLength(4);
    expect(only(events, 'budget_warning')).toHaveLength(1);
    expect(stepEnds(events).map((e) => e.step)).toEqual([1, 2, 3, 4]);
  });

  it('keeps the summary marker but drops the reminder when the model call cannot even be built', async () => {
    const bulk: ToolDef<Ctx> = {
      ...echo,
      name: 'bulk',
      maxResultChars: 20_000,
      async execute() {
        return { content: 'x'.repeat(15_000) };
      },
    };
    const tool = (n: number) => [
      call(`c${n}`, 'bulk', { q: `${n}` }),
      finish('tool-calls', usage(20_000, 10)),
    ];
    let builds = 0;
    const { model, input } = build([tool(1), tool(2), tool(3), tool(4)], {
      tools: [bulk],
      history: turns(2, 200),
      summarizer: Array.from({ length: 4 }, () => summaryScript()),
      profile: {
        budget,
        resolveParts: (messages: UIMessage[]) => {
          // The fifth request is the first one with the reminder in front of it.
          if (++builds === 5) throw new Error('assets are gone');
          return messages;
        },
      },
    });
    const { events, result } = await run(input);
    expect(result.end).toMatchObject({ reason: 'error', code: 'resolve_parts_failed' });
    expect(model.requests).toHaveLength(4);
    const last = stepEnds(events).at(-1);
    expect(last).toMatchObject({ step: 5, usage: usage(0, 0), finishReason: 'error' });
    // The reminder came first and the summary after it; only the summary is saved.
    expect(last?.messages.map((m) => m.parts[0]?.type)).toEqual(['data-compaction']);
  });

  it('keeps both when a request carrying the reminder was sent and then failed', async () => {
    const tool = (n: number) => [call(`c${n}`, 'echo', { q: `${n}` }), finish('tool-calls')];
    const { input } = build(
      [
        tool(1),
        tool(2),
        tool(3),
        tool(4),
        [{ type: 'error', code: 'invalid_request', message: 'x' }],
      ],
      { profile: { budget } },
    );
    const { events } = await run(input);
    const last = stepEnds(events).at(-1);
    expect(last).toMatchObject({ step: 5, usage: usage(0, 0), finishReason: 'error' });
    expect(last?.messages.map((m) => m.parts[0]?.type)).toEqual(['data-notice']);
  });

  it('hands over the summary marker and the real usage when something throws unexpectedly', async () => {
    let calls = 0;
    const { input } = build([[say('answer'), finish('stop', usage(5_000, 40))]], {
      history: bigHistory(),
      summarizer: [summaryScript(SUMMARY, usage(900, 300))],
      profile: {
        // The first id is the summary marker's; the second would be the assistant message's.
        generateId: () => {
          if (++calls === 2) throw new Error('id source broke');
          return `id-${calls}`;
        },
      },
    });
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'error', code: 'internal', message: 'id source broke' });
    const [end] = stepEnds(events);
    expect(end).toMatchObject({ step: 1, finishReason: 'stop', usage: usage(5_000, 40) });
    expect(end?.messages).toHaveLength(1);
    expect(markerOf(end?.messages[0])?.summary).toBe(SUMMARY);
    expect(result.usage).toEqual(usage(5_900, 340));
    expect(reportedUsage(events)).toEqual(result.usage);
    expect(events.at(-1)).toMatchObject({ type: 'run_end', end: { reason: 'error' } });
  });

  it('hands over the summary marker when the model port throws instead of returning an error', async () => {
    // A port must not throw; one that does ends the Turn as an internal error, but not before the
    // summary that was paid for has been handed over. (No script: the scripted port throws.)
    const { input } = build([], { history: bigHistory(), summarizer: [summaryScript()] });
    const { events, result } = await run(input);
    expect(result.end).toMatchObject({ reason: 'error', code: 'internal' });
    expect(stepEnds(events)).toMatchObject([
      { step: 1, usage: usage(0, 0), finishReason: 'error' },
    ]);
    expect(markerOf(stepEnds(events)[0]?.messages[0])?.summary).toBe(SUMMARY);
  });

  it('cannot hand anything over once the consumer has stopped with return()', async () => {
    const { input } = build([[say('never'), finish()]], {
      history: bigHistory(),
      summarizer: [summaryScript()],
    });
    const generator = (await import('./run-turn')).runTurn(input);
    const seen: AgentEvent[] = [];
    for (let next = await generator.next(); !next.done; next = await generator.next()) {
      seen.push(next.value);
      if (next.value.type === 'compaction' && next.value.level === 'summary') break;
    }
    const closed = await generator.return({
      end: { reason: 'aborted' },
      usage: usage(0, 0),
      steps: 0,
    });
    expect(closed.done).toBe(true);
    // The marker was built but no step_end followed: a generator yields nothing after return().
    expect(stepEnds(seen)).toEqual([]);
    expect((await generator.next()).done).toBe(true);
  });

  it('adds no step_end for a failed step when there is nothing to save', async () => {
    const { input } = build([[{ type: 'error', code: 'invalid_request', message: 'x' }]]);
    const { events } = await run(input);
    expect(stepEnds(events)).toEqual([]);
  });
});

describe('the summary input is sized against the summary model own window', () => {
  /** 40 old Turns of 2k tokens: far more than the 24k agent window. */
  const huge = () => turns(40, 2000);
  const sentTokens = (request: ModelRequest | undefined) =>
    estimateRequestTokens({
      system: request?.system ?? '',
      tools: [],
      messages: request?.messages ?? [],
    });
  /** Summaries for as many chunks as the compaction may need. */
  const summaries = () => Array.from({ length: 30 }, () => summaryScript());

  it('uses the window the host gives, one chunk at a time', async () => {
    const own = scriptedModel(summaries());
    const { input } = build([[say('ok'), finish()]], {
      history: huge(),
      compaction: { summary: { model: own, inputWindowTokens: 12_000, maxOutputTokens: 2_000 } },
    });
    const { events } = await run(input);
    expect(own.requests.length).toBeGreaterThan(1);
    for (const request of own.requests) expect(sentTokens(request)).toBeLessThanOrEqual(10_000);
    // Every chunk but the last is filled; none leaves its messages out.
    for (const request of own.requests.slice(0, -1)) {
      expect(sentTokens(request)).toBeGreaterThan(5_000);
    }
    expect(modelText(own.requests[0]?.messages[0])).not.toMatch(/更早的 \d+ 条消息/);
    expect(compactions(events, 'summary')).toMatchObject([
      { status: 'applied', chunks: own.requests.length },
    ]);
  });

  it('assumes 32k for a named model whose window is not given, not the agent window', async () => {
    const own = scriptedModel(summaries());
    const { input } = build([[say('ok'), finish()]], {
      history: huge(),
      compaction: { summary: { model: own } },
    });
    await run(input);
    expect(sentTokens(own.requests[0])).toBeLessThanOrEqual(32_000 - 4_000);
    expect(sentTokens(own.requests[0])).toBeGreaterThan(24_000 - 4_000);
  });

  it('falls back to the agent window when the profile model writes the summary', async () => {
    const { model, input } = build([...summaries(), [say('ok'), finish()]], {
      history: huge(),
      compaction: {},
    });
    await run(input);
    // The first request of the profile model is the summary call.
    expect(model.requests[0]?.system).toBe(SUMMARY_SYSTEM);
    expect(sentTokens(model.requests[0])).toBeLessThanOrEqual(24_000 - 4_000);
  });
});

describe('a tool_search result in the shapes a tool can return', () => {
  const activatedInMarker = async (output: unknown) => {
    const search = { id: 's1', name: 'tool_search', output };
    const history = [user('u0', 'q'), step('a0', 't0', { tools: [search] }), ...turns(10, 2000)];
    const { input } = build([[say('ok'), finish()]], { history, summarizer: [summaryScript()] });
    const { events } = await run(input);
    const part = stepEnds(events)[0]?.messages[0]?.parts[0];
    return part?.type === 'data-compaction'
      ? compactionDataSchema.parse(part.data).activatedTools
      : null;
  };

  it('keeps the activation of a result that is an array of text parts', async () => {
    expect(
      await activatedInMarker([{ type: 'text', text: JSON.stringify({ activated: ['lookup'] }) }]),
    ).toEqual(['lookup']);
  });

  it('keeps the activation of a result that wraps the JSON in prose', async () => {
    expect(
      await activatedInMarker(
        '找到 1 个工具：\n{"activated":["lookup"],"matches":[]}\n请直接使用。',
      ),
    ).toEqual(['lookup']);
  });
});

describe('initialAnchor stateless token anchor (P0-3)', () => {
  it('uses initialAnchor on step 1 when afterMessageId matches and passes the 50% floor guard', async () => {
    // 10 turns of 2000 estimated tokens (~20k est), exceeding summary threshold (19.4k).
    // Provider previously reported 12k real tokens (>= 50% of 20k = 10k): avoids premature summary!
    const history = turns(10, 2000);
    const lastAssistant = history.at(-1) as UIMessage;
    const { input, summarizer } = build([[say('ok'), finish()]], {
      history,
      summarizer: [summaryScript()],
    });
    const { events } = await run({
      ...input,
      initialAnchor: { tokens: 12_000, afterMessageId: lastAssistant.id },
    });
    expect(summarizer.requests).toHaveLength(0);
    expect(compactions(events, 'summary')).toEqual([]);
  });

  it('triggers step-1 compaction when initialAnchor exceeds the summary threshold even on small text', async () => {
    const history = turns(4, 1000);
    const lastAssistant = history.at(-1) as UIMessage;
    const { input, summarizer } = build([[say('ok'), finish()]], {
      history,
      summarizer: [summaryScript()],
    });
    const { events } = await run({
      ...input,
      initialAnchor: { tokens: 20_500, afterMessageId: lastAssistant.id },
    });
    expect(summarizer.requests).toHaveLength(1);
    expect(compactions(events, 'summary')).toMatchObject([{ step: 1, status: 'applied' }]);
  });

  it('rejects a suspiciously low initialAnchor (< 50% of heuristic estimate) and falls back to estimation', async () => {
    // History estimates ~20k tokens (> 19.4k threshold). Anchor reports only 4k (< 50%), simulating
    // a gateway that omitted cacheReadTokens: floor guard rejects it and compaction still triggers.
    const history = turns(10, 2000);
    const lastAssistant = history.at(-1) as UIMessage;
    const { input, summarizer } = build([[say('ok'), finish()]], {
      history,
      summarizer: [summaryScript()],
    });
    const { events } = await run({
      ...input,
      initialAnchor: { tokens: 4_000, afterMessageId: lastAssistant.id },
    });
    expect(summarizer.requests).toHaveLength(1);
    expect(compactions(events, 'summary')).toMatchObject([{ step: 1, status: 'applied' }]);
  });

  it('ignores initialAnchor when afterMessageId is not found in the active history', async () => {
    const history = turns(10, 2000);
    const { input, summarizer } = build([[say('ok'), finish()]], {
      history,
      summarizer: [summaryScript()],
    });
    const { events } = await run({
      ...input,
      initialAnchor: { tokens: 12_000, afterMessageId: 'trimmed-away-id' },
    });
    expect(summarizer.requests).toHaveLength(1);
    expect(compactions(events, 'summary')).toMatchObject([{ step: 1, status: 'applied' }]);
  });
});

describe('shared-prefix compaction, shrinkage proof and compaction_start (P1-3)', () => {
  it('reuses byte-identical system, tools, prefix messages and providerOptions when isWarm() is true', async () => {
    const sharedModel = scriptedModel([summaryScript(SUMMARY, usage(400, 80))]);
    const isolatedModel = scriptedModel([summaryScript(SUMMARY, usage(999, 99))]);
    const providerOptions = { openai: { promptCacheKey: 'br_thread_1' } };
    const { model, input } = build([[say('done'), finish()]], {
      history: turns(10, 2000),
      compaction: {
        summary: {
          model: isolatedModel,
          sharedPrefix: { isWarm: () => true, model: sharedModel },
        },
      },
      profile: {
        hooks: {
          prepareStep: () => ({ providerOptions }),
        },
      },
    });
    const { events, result } = await run(input);

    expect(result.end).toEqual({ reason: 'completed' });
    expect(sharedModel.requests).toHaveLength(1);
    expect(isolatedModel.requests).toHaveLength(0);
    const spReq = sharedModel.requests[0] as ModelRequest;
    expect(spReq.system).toBe(input.system);
    expect(spReq.tools).toEqual(model.requests[0]?.tools);
    expect(spReq.providerOptions).toEqual(providerOptions);
    expect(spReq.cacheRetention).toBeUndefined();
    expect(modelText(spReq.messages.at(-1))).toContain('严禁调用任何工具');
    expect(only(events, 'compaction_start')).toMatchObject([
      { level: 'summary', step: 1, trigger: 'threshold' },
    ]);
    expect(compactions(events, 'summary')).toMatchObject([
      { step: 1, status: 'applied', chunks: 1, usage: usage(400, 80) },
    ]);
    expect(types(events).indexOf('compaction_start')).toBeLessThan(
      types(events).indexOf('compaction'),
    );
  });

  it('skips shared-prefix when isWarm() is false and calls isolated summary model with cacheRetention: none', async () => {
    const sharedModel = scriptedModel([summaryScript(SUMMARY, usage(400, 80))]);
    const isolatedModel = scriptedModel([summaryScript(SUMMARY, usage(300, 60))]);
    const { input } = build([[say('done'), finish()]], {
      history: turns(10, 2000),
      compaction: {
        summary: {
          model: isolatedModel,
          sharedPrefix: { isWarm: () => false, model: sharedModel },
        },
      },
    });
    const { events } = await run(input);
    expect(sharedModel.requests).toHaveLength(0);
    expect(isolatedModel.requests).toHaveLength(1);
    expect(isolatedModel.requests[0]?.cacheRetention).toBe('none');
    expect(compactions(events, 'summary')).toMatchObject([{ status: 'applied', chunks: 1 }]);
  });

  it('falls back seamlessly to isolated summaryModel when shared-prefix attempts a tool call or overflows', async () => {
    for (const badScript of [
      [call('bad-tool', 'echo', { q: 'x' }), finish('tool-calls', usage(200, 20))],
      [{ type: 'error' as const, code: 'context_overflow' as const, message: 'too long' }],
    ]) {
      const sharedModel = scriptedModel([badScript]);
      const isolatedModel = scriptedModel([summaryScript(SUMMARY, usage(300, 60))]);
      const { input } = build([[say('done'), finish('stop', usage(100, 10))]], {
        history: turns(10, 2000),
        compaction: {
          summary: {
            model: isolatedModel,
            sharedPrefix: { isWarm: () => true, model: sharedModel },
          },
        },
      });
      const { events, result } = await run(input);
      expect(result.end).toEqual({ reason: 'completed' });
      expect(sharedModel.requests).toHaveLength(1);
      expect(isolatedModel.requests).toHaveLength(1);
      expect(isolatedModel.requests[0]?.cacheRetention).toBe('none');
      expect(compactions(events, 'summary')).toMatchObject([{ status: 'applied', chunks: 2 }]);
      expect(result.usage).toEqual(reportedUsage(events));
    }
  });

  it('rejects committing a bloated summary that fails the shrinkage proof and keeps history untouched', async () => {
    // History has 4 turns (~4k tokens) compacted via reactive overflow, but summarizer outputs a
    // 6000-token bloated summary (> compacted ~3k tokens) -> shrinkage proof rejects replacement!
    const bloatedSummary = `${SUMMARY}\n${tokens(6_000)}`;
    const overflow: Script = [{ type: 'error', code: 'context_overflow', message: 'too long' }];
    const { model, summarizer, input } = build([overflow], {
      history: turns(4, 1000),
      summarizer: [summaryScript(bloatedSummary, usage(500, 400))],
    });
    const { events, result } = await run(input);
    expect(summarizer.requests).toHaveLength(1);
    expect(model.requests).toHaveLength(1);
    expect(compactions(events, 'summary')).toMatchObject([
      {
        step: 1,
        trigger: 'reactive',
        status: 'failed',
        reason: expect.stringContaining('收缩证明'),
        usage: usage(500, 400),
      },
    ]);
    // Provider usage of the rejected summary call is still accounted for.
    expect(result.usage).toEqual(usage(500, 400));
    expect(result.end).toMatchObject({ reason: 'error', code: 'context_overflow' });
  });
});

describe('manual compaction & context usage estimation', () => {
  it('estimates context usage, compacts history with focusInstruction, and projects compacted view for subsequent turns', async () => {
    const history = turns(4, 1_500);
    const before = estimateContextUsage({
      system: 'sys',
      messages: history,
      contextWindowTokens: 32_000,
    });
    expect(before.usedTokens).toBeGreaterThan(3_000);
    expect(before.activeMessages).toBe(history.length);
    expect(before.compactionCount).toBe(0);
    expect(before.source).toBe('estimate');

    const summaryModel = scriptedModel([summaryScript(SUMMARY, usage(800, 180))]);
    const compacted = await compactHistory({
      model: summaryModel,
      system: 'sys',
      messages: history,
      contextWindowTokens: 32_000,
      focusInstruction: '保留核心决策',
      signal: new AbortController().signal,
      generateId: () => 'cmp-1',
    });

    expect(compacted.kind).toBe('applied');
    if (compacted.kind !== 'applied') return;
    expect(compacted.compactedMessages).toBe(history.length);
    expect(compacted.savedTokens).toBeGreaterThan(0);
    expect(compacted.after.usedTokens).toBeLessThan(compacted.before.usedTokens);
    expect(compacted.after.compactionCount).toBe(1);
    expect(compacted.after.activeMessages).toBe(1);
    expect(JSON.stringify(summaryModel.requests[0]?.messages)).toContain('保留核心决策');

    // Persisting marker in append-only log and projecting yields [marker] for the next runTurn
    const persisted = [...history, compacted.marker];
    const projected = projectCompactedHistory(persisted);
    expect(projected).toHaveLength(1);
    expect(projected[0]?.id).toBe('cmp-1');
    assertValidHistory(projected);

    // Next Turn runs cleanly on projected history and skips empty second compact
    const emptySecond = await compactHistory({
      model: scriptedModel([]),
      system: 'sys',
      messages: persisted,
      contextWindowTokens: 32_000,
      signal: new AbortController().signal,
      generateId: () => 'cmp-2',
    });
    expect(emptySecond.kind).toBe('skipped');
  });
});
