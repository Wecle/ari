import type { UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import {
  activatedToolsIn,
  activatedToolsOf,
  CLEARED_CONTEXT,
  CLEARED_RESULT,
  clearOldResults,
  DEFAULT_SUMMARY_INPUT_WINDOW_TOKENS,
  isTurnStart,
  planCut,
  resolveCompaction,
} from './compaction';
import { assertValidHistory } from './messages';
import { notice, step, tokens, turns, user, withContext } from './testing/histories';
import { scriptedModel } from './testing/scripted-model';

const model = scriptedModel([]);
const profile = (
  limits: { contextWindowTokens: number; maxOutputTokensPerStep: number },
  compaction?: Parameters<typeof resolveCompaction>[0]['compaction'],
) => ({ limits, model, ...(compaction ? { compaction } : {}) });

describe('resolveCompaction', () => {
  it('turns all three levels on with the design defaults', () => {
    const resolved = resolveCompaction(
      profile({ contextWindowTokens: 200_000, maxOutputTokensPerStep: 8_000 }),
    );
    expect(resolved.clear).toEqual({
      thresholdTokens: 144_000,
      keepRecentResults: 5,
      clearBatchStep: 5,
    });
    // 200000 - 8000 - min(16000, 30000), keepRecent = min(20000, 60000)
    expect(resolved.summary).toMatchObject({
      thresholdTokens: 176_000,
      keepRecentTokens: 20_000,
      maxOutputTokens: 4_000,
      model,
      sharedPrefix: null,
    });
  });

  it('takes 15% of the window as the reserve and 30% as keepRecent on a small window', () => {
    const resolved = resolveCompaction(
      profile({ contextWindowTokens: 64_000, maxOutputTokensPerStep: 4_000 }),
    );
    expect(resolved.summary?.thresholdTokens).toBe(64_000 - 4_000 - 9_600);
    expect(resolved.summary?.keepRecentTokens).toBe(19_200);
    expect(resolved.clear?.thresholdTokens).toBe(46_080);
  });

  it('clamps the default clear threshold on medium windows like 64k/8192 while still rejecting cramped 32k/4k', () => {
    const med = resolveCompaction(
      profile({ contextWindowTokens: 64_000, maxOutputTokensPerStep: 8_192 }),
    );
    expect(med.clear?.thresholdTokens).toBe((med.summary?.thresholdTokens ?? 0) - 4_000 - 1);
    const small = resolveCompaction(
      profile({ contextWindowTokens: 30_000, maxOutputTokensPerStep: 1_000 }),
    );
    expect(small.clear?.thresholdTokens).toBe((small.summary?.thresholdTokens ?? 0) - 4_000 - 1);
  });

  it('lets the host name the summary model and turn a level off', () => {
    const cheap = scriptedModel([]);
    const resolved = resolveCompaction(
      profile(
        { contextWindowTokens: 200_000, maxOutputTokensPerStep: 8_000 },
        { clearOldResults: false, summary: { model: cheap } },
      ),
    );
    expect(resolved.clear).toBeNull();
    expect(resolved.summary?.model).toBe(cheap);
    const off = resolveCompaction(
      profile({ contextWindowTokens: 200_000, maxOutputTokensPerStep: 8_000 }, { summary: false }),
    );
    expect(off.summary).toBeNull();
  });

  it('rejects a 32k window, where every step would compact', () => {
    // level 3 at 32000 - 4000 - 4800 = 23200 is not above keepRecent 9600 + 4000... but level 2 at 19200 is not below 23200 - 4000
    expect(() =>
      resolveCompaction(profile({ contextWindowTokens: 32_000, maxOutputTokensPerStep: 4_000 })),
    ).toThrow(/clear threshold/);
  });

  it('requires the summary threshold to exceed keepRecent + 4000', () => {
    expect(() =>
      resolveCompaction(
        profile(
          { contextWindowTokens: 64_000, maxOutputTokensPerStep: 4_000 },
          { clearOldResults: false, summary: { keepRecentTokens: 50_400 - 4_000 } },
        ),
      ),
    ).toThrow(/keepRecent/);
    expect(() =>
      resolveCompaction(
        profile(
          { contextWindowTokens: 64_000, maxOutputTokensPerStep: 4_000 },
          { clearOldResults: false, summary: { keepRecentTokens: 50_400 - 4_001 } },
        ),
      ),
    ).not.toThrow();
  });

  it('requires the clear threshold to sit more than 4000 under the summary threshold', () => {
    const limits = { contextWindowTokens: 64_000, maxOutputTokensPerStep: 4_000 };
    // summary threshold 50400
    expect(() =>
      resolveCompaction(profile(limits, { clearOldResults: { thresholdRatio: 46_400 / 64_000 } })),
    ).toThrow(/clear threshold/);
    expect(() =>
      resolveCompaction(profile(limits, { clearOldResults: { thresholdRatio: 46_399 / 64_000 } })),
    ).not.toThrow();
  });

  it('does not check level 2 against level 3 when either is off', () => {
    const limits = { contextWindowTokens: 32_000, maxOutputTokensPerStep: 4_000 };
    expect(() => resolveCompaction(profile(limits, { summary: false }))).not.toThrow();
    expect(() => resolveCompaction(profile(limits, { clearOldResults: false }))).not.toThrow();
  });

  it("sizes the summary input by the summary model's own window", () => {
    const limits = { contextWindowTokens: 200_000, maxOutputTokensPerStep: 8_000 };
    const cheap = scriptedModel([]);
    // A named model with an unknown window gets the safe 32k, not the agent's 200k.
    expect(
      resolveCompaction(profile(limits, { summary: { model: cheap } })).summary?.inputWindowTokens,
    ).toBe(DEFAULT_SUMMARY_INPUT_WINDOW_TOKENS);
    expect(DEFAULT_SUMMARY_INPUT_WINDOW_TOKENS).toBe(32_000);
    // The profile's own model has the agent's window.
    expect(resolveCompaction(profile(limits)).summary?.inputWindowTokens).toBe(200_000);
    expect(
      resolveCompaction(profile(limits, { summary: { model: cheap, inputWindowTokens: 64_000 } }))
        .summary?.inputWindowTokens,
    ).toBe(64_000);
  });

  it('needs the summary window to leave room for the input beyond the summary itself', () => {
    const limits = { contextWindowTokens: 200_000, maxOutputTokensPerStep: 8_000 };
    const withWindow = (inputWindowTokens: number) =>
      resolveCompaction(
        profile(limits, { summary: { inputWindowTokens, maxOutputTokens: 4_000 } }),
      );
    expect(() => withWindow(8_000)).toThrow(/inputWindowTokens/);
    expect(() => withWindow(8_001)).not.toThrow();
    expect(() => withWindow(0)).toThrow(/inputWindowTokens/);
    expect(() => withWindow(20_000.5)).toThrow(/inputWindowTokens/);
  });

  it.each([
    { contextWindowTokens: 0, maxOutputTokensPerStep: 1 },
    { contextWindowTokens: 1000, maxOutputTokensPerStep: 1000 },
    { contextWindowTokens: 1000.5, maxOutputTokensPerStep: 10 },
  ])('rejects bad limits %j', (limits) => {
    expect(() => resolveCompaction(profile(limits))).toThrow(/limits/);
  });

  it.each([
    { clearOldResults: { thresholdRatio: 1 } },
    { clearOldResults: { thresholdRatio: 0 } },
    { clearOldResults: { keepRecentResults: -1 } },
    { clearOldResults: { clearBatchStep: 0 } },
    { clearOldResults: { clearBatchStep: 1.5 } },
    { summary: { maxOutputTokens: 0 } },
    { summary: { keepRecentTokens: 0 } },
    { summary: { reserveTokens: -1 } },
    { summary: { sharedPrefix: { isWarm: 'nope' as unknown as () => boolean } } },
    { summary: { sharedPrefix: { isWarm: () => true, prompt: '   ' } } },
  ])('rejects %j', (compaction) => {
    expect(() =>
      resolveCompaction(
        profile({ contextWindowTokens: 200_000, maxOutputTokensPerStep: 8_000 }, compaction),
      ),
    ).toThrow(/Invalid compaction config/);
  });
});

const echoResult = (id: string, size = 100) => ({ id, output: tokens(size) });

describe('clearOldResults', () => {
  const history = (): UIMessage[] => [
    user('u1', 'first'),
    step('a1', 't1', { tools: [echoResult('c1'), echoResult('c2')] }),
    user('u2', 'second'),
    step('a2', 't2', { tools: [echoResult('c3'), echoResult('c4')] }),
    user('u3', 'third'),
    step('a3', 't3', { tools: [echoResult('c5'), echoResult('c6')] }),
    user('u4', 'now'),
  ];

  const outputs = (messages: UIMessage[]) =>
    messages.flatMap((m) =>
      m.parts.flatMap((p) =>
        'toolCallId' in p
          ? [
              [
                p.toolCallId,
                p.state === 'output-available' ? p.output : (p as { errorText: string }).errorText,
              ],
            ]
          : [],
      ),
    );

  it('keeps the newest five results and replaces the older ones', () => {
    const { messages, cleared, savedTokens } = clearOldResults(history(), {
      currentTurnStart: 6,
      keepRecentResults: 5,
      includeCurrentTurn: false,
    });
    expect(cleared).toBe(1);
    expect(savedTokens).toBeGreaterThan(0);
    const out = Object.fromEntries(outputs(messages));
    expect(out.c1).toBe(CLEARED_RESULT);
    for (const id of ['c2', 'c3', 'c4', 'c5', 'c6']) expect(out[id]).not.toBe(CLEARED_RESULT);
  });

  it('does not touch the stored messages', () => {
    const original = history();
    const snapshot = JSON.stringify(original);
    clearOldResults(original, {
      currentTurnStart: 6,
      keepRecentResults: 0,
      includeCurrentTurn: true,
    });
    expect(JSON.stringify(original)).toBe(snapshot);
  });

  it('clears the earlier Turns before the current one, which only the second pass touches', () => {
    const messages = [
      ...history().slice(0, 6),
      user('u4', 'now'),
      step('a4', 't4', { tools: [echoResult('c7'), echoResult('c8'), echoResult('c9')] }),
    ];
    const base = { currentTurnStart: 6, keepRecentResults: 2 };
    const first = Object.fromEntries(
      outputs(clearOldResults(messages, { ...base, includeCurrentTurn: false }).messages),
    );
    // The two newest overall stay (c8, c9); c7 belongs to the current Turn and is spared this pass.
    expect(['c1', 'c2', 'c3', 'c4', 'c5', 'c6'].every((id) => first[id] === CLEARED_RESULT)).toBe(
      true,
    );
    expect(first.c7).not.toBe(CLEARED_RESULT);
    const second = Object.fromEntries(
      outputs(clearOldResults(messages, { ...base, includeCurrentTurn: true }).messages),
    );
    expect(second.c7).toBe(CLEARED_RESULT);
    expect(second.c8).not.toBe(CLEARED_RESULT);
    expect(second.c9).not.toBe(CLEARED_RESULT);
  });

  it('spares the newest five overall even when the current Turn has fewer', () => {
    const messages = [
      ...history().slice(0, 6),
      user('u4', 'now'),
      step('a4', 't4', { tools: [echoResult('c7')] }),
    ];
    const out = Object.fromEntries(
      outputs(
        clearOldResults(messages, {
          currentTurnStart: 6,
          keepRecentResults: 5,
          includeCurrentTurn: true,
        }).messages,
      ),
    );
    expect(out.c1).toBe(CLEARED_RESULT);
    expect(out.c2).toBe(CLEARED_RESULT);
    expect(out.c3).not.toBe(CLEARED_RESULT);
    expect(out.c7).not.toBe(CLEARED_RESULT);
  });

  it('never clears tool_search results and does not count them among the newest five', () => {
    const search = (id: string) => ({
      id,
      name: 'tool_search',
      output: JSON.stringify({ activated: ['x'] }),
    });
    const messages = [
      user('u1', 'q'),
      step('a1', 't1', { tools: [search('s1'), echoResult('c1'), echoResult('c2')] }),
      user('u2', 'q'),
    ];
    const out = Object.fromEntries(
      outputs(
        clearOldResults(messages, {
          currentTurnStart: 2,
          keepRecentResults: 1,
          includeCurrentTurn: false,
        }).messages,
      ),
    );
    expect(out.s1).toBe(JSON.stringify({ activated: ['x'] }));
    expect(out.c1).toBe(CLEARED_RESULT);
    expect(out.c2).not.toBe(CLEARED_RESULT);
  });

  it('never clears load_skill results and does not count them among the newest five', () => {
    const skillResult = (id: string) => ({
      id,
      name: 'load_skill',
      input: { name: 'story' },
      output: '<skill name="story">正文</skill>',
    });
    const messages = [
      user('u1', 'q'),
      step('a1', 't1', {
        tools: [skillResult('k1'), echoResult('c1'), echoResult('c2'), skillResult('k2')],
      }),
      user('u2', 'q'),
    ];
    const result = clearOldResults(messages, {
      currentTurnStart: 2,
      keepRecentResults: 1,
      includeCurrentTurn: false,
    });
    const out = Object.fromEntries(outputs(result.messages));
    expect(out.k1).toBe('<skill name="story">正文</skill>');
    expect(out.k2).toBe('<skill name="story">正文</skill>');
    expect(out.c1).toBe(CLEARED_RESULT);
    expect(out.c2).not.toBe(CLEARED_RESULT);
    expect(result.cleared).toBe(1);
  });

  it('spares a load_skill result in the current Turn pass too, and an error from it is spared the same', () => {
    const messages = [
      user('u1', 'q'),
      step('a1', 't1', {
        tools: [
          { id: 'k1', name: 'load_skill', error: '未知技能：x' },
          echoResult('c1'),
          echoResult('c2'),
        ],
      }),
    ];
    const result = clearOldResults(messages, {
      currentTurnStart: 0,
      keepRecentResults: 1,
      includeCurrentTurn: true,
    });
    const out = Object.fromEntries(outputs(result.messages));
    expect(out.c1).toBe(CLEARED_RESULT);
    expect(out.c2).not.toBe(CLEARED_RESULT);
    expect(JSON.stringify(result.messages)).toContain('未知技能：x');
    expect(JSON.stringify(result.messages)).not.toContain('"errorText":"[旧工具结果已清理]"');
  });

  it('clears an error text the same way and keeps the part a call-and-result pair', () => {
    const messages = [
      user('u1', 'q'),
      step('a1', 't1', { tools: [{ id: 'c1', error: 'boom'.repeat(100) }, echoResult('c2')] }),
      user('u2', 'q'),
    ];
    const result = clearOldResults(messages, {
      currentTurnStart: 2,
      keepRecentResults: 1,
      includeCurrentTurn: false,
    });
    expect(Object.fromEntries(outputs(result.messages)).c1).toBe(CLEARED_RESULT);
    expect(() => assertValidHistory(result.messages)).not.toThrow();
  });

  it('treats the per-Turn context of earlier Turns like old results and spares the current one', () => {
    const messages = [
      withContext('u1', '协作区：旧', 'q1'),
      step('a1', 't1', { text: 'a' }),
      withContext('u2', '协作区：新', 'q2'),
    ];
    const { messages: out, cleared } = clearOldResults(messages, {
      currentTurnStart: 2,
      keepRecentResults: 5,
      includeCurrentTurn: false,
    });
    expect(cleared).toBe(1);
    expect(out[0]?.parts[0]).toEqual({ type: 'data-context', data: { text: CLEARED_CONTEXT } });
    expect(out[2]).toBe(messages[2]);
    expect(() => assertValidHistory(out)).not.toThrow();
  });

  it('replays a lockedUntilSlot boundary without sliding as new results arrive', () => {
    const extended = [
      ...history(),
      step('a4', 't4', { tools: [echoResult('c7'), echoResult('c8')] }),
    ];
    const locked = clearOldResults(extended, {
      currentTurnStart: 6,
      keepRecentResults: 5,
      includeCurrentTurn: true,
      lockedUntilSlot: 1,
    });
    expect(locked.totalSlots).toBe(8);
    expect(locked.clearedUntilSlot).toBe(1);
    const out = Object.fromEntries(outputs(locked.messages));
    expect(out.c1).toBe(CLEARED_RESULT);
    for (const id of ['c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8']) {
      expect(out[id]).not.toBe(CLEARED_RESULT);
    }
  });

  it('is idempotent: cleared parts are not cleared or counted again', () => {
    const once = clearOldResults(history(), {
      currentTurnStart: 6,
      keepRecentResults: 0,
      includeCurrentTurn: true,
    });
    const twice = clearOldResults(once.messages, {
      currentTurnStart: 6,
      keepRecentResults: 0,
      includeCurrentTurn: true,
    });
    expect(twice.cleared).toBe(0);
  });
});

describe('clearing and reasoning', () => {
  it('replaces tool results and leaves every reasoning block, with its metadata, as it was', () => {
    const messages = [
      user('u1', 'q'),
      step('a1', 't1', {
        reasoning: 'hmm',
        text: 'ok',
        tools: [echoResult('c1'), echoResult('c2')],
      }),
      user('u2', 'q'),
    ];
    const { messages: out, cleared } = clearOldResults(messages, {
      currentTurnStart: 2,
      keepRecentResults: 0,
      includeCurrentTurn: false,
    });
    expect(cleared).toBe(2);
    const reasoning = (list: UIMessage[]) =>
      list.flatMap((m) => m.parts.filter((p) => p.type === 'reasoning'));
    expect(reasoning(out)).toEqual(reasoning(messages));
    expect(reasoning(out)[0]).toMatchObject({
      providerMetadata: { anthropic: { signature: 'sig-a1' } },
    });
    expect(out[1]?.parts.map((p) => p.type)).toEqual([
      'reasoning',
      'text',
      'tool-echo',
      'tool-echo',
    ]);
  });
});

describe('activated tools', () => {
  it('reads the list from an object or from a string holding one', () => {
    expect(activatedToolsOf({ activated: ['a', 'b'] })).toEqual(['a', 'b']);
    expect(activatedToolsOf(JSON.stringify({ matches: [], activated: ['a'] }))).toEqual(['a']);
    expect(activatedToolsOf('not json')).toEqual([]);
    expect(activatedToolsOf({ activated: 'a' })).toEqual([]);
    expect(activatedToolsOf(null)).toEqual([]);
    expect(activatedToolsOf({ activated: ['a', 1, 'b'] })).toEqual(['a', 'b']);
  });

  it('reads the activation out of an array of text parts', () => {
    expect(
      activatedToolsOf([
        { type: 'text', text: JSON.stringify({ activated: ['a', 'b'] }) },
        { type: 'text', text: 'no json here' },
        { type: 'image', data: '{"activated":["no"]}' },
        { type: 'text', text: JSON.stringify({ activated: ['b', 'c'] }) },
        null,
        'loose string',
      ]),
    ).toEqual(['a', 'b', 'c']);
    expect(activatedToolsOf([])).toEqual([]);
  });

  it('finds the JSON in prose, the first object that has an activated array', () => {
    expect(activatedToolsOf('已找到：\n{"activated":["a"],"matches":[1]}\n结束')).toEqual(['a']);
    expect(
      activatedToolsOf('meta {"count":1} then {"nested":{"x":1}} then {"activated":["z"]} end'),
    ).toEqual(['z']);
    // A brace inside a JSON string does not end the object early.
    expect(activatedToolsOf('x {"note":"a } b","activated":["q"]} y')).toEqual(['q']);
    // An unparsable brace before it is skipped.
    expect(activatedToolsOf('{oops} {"activated":["q"]}')).toEqual(['q']);
  });

  it('activates nothing from text that only mentions the word', () => {
    expect(activatedToolsOf('activated: [a, b]')).toEqual([]);
    expect(activatedToolsOf('{"activated":"a"}')).toEqual([]);
    expect(activatedToolsOf('{"activated":')).toEqual([]);
    expect(activatedToolsOf(42)).toEqual([]);
    expect(activatedToolsOf(undefined)).toEqual([]);
    expect(activatedToolsOf([['nested']])).toEqual([]);
  });

  it('collects the tools every tool_search in the messages activated, once each', () => {
    const search = (id: string, activated: string[]) => ({
      id,
      name: 'tool_search',
      output: JSON.stringify({ activated }),
    });
    const messages = [
      step('a1', 't', { tools: [search('s1', ['x', 'y'])] }),
      step('a2', 't', { tools: [search('s2', ['y', 'z']), echoResult('c1')] }),
    ];
    expect(activatedToolsIn(messages)).toEqual(['x', 'y', 'z']);
  });
});

describe('planCut', () => {
  it('cuts at a Turn start so that at most keepRecent tokens stay', () => {
    const body = turns(10, 1000);
    const cut = planCut({ body, from: 0, keepRecentTokens: 3500 });
    // each Turn is about 1000 tokens, so the last three Turns stay
    expect(body[cut as number]?.id).toBe('t8-u');
  });

  it('prefers the earliest Turn start that fits to an earlier Step that fits', () => {
    const body = [
      user('old', 'old'),
      step('x', 'o', { tools: [echoResult('c1', 800)] }),
      step('y', 'o', { tools: [echoResult('c2', 800)] }),
      user('u', 'current'),
      step('s1', 'c', { tools: [echoResult('c3', 100)] }),
    ];
    // x, y, u and s1 all fit in 2000 tokens; a Step cut at x would keep the most, a Turn start wins
    const cut = planCut({ body, from: 0, keepRecentTokens: 2000 });
    expect(body[cut as number]?.id).toBe('u');
  });

  it('cuts a Turn too long to keep at a Step, never inside one', () => {
    const body = [
      user('u', 'long'),
      ...Array.from({ length: 8 }, (_, i) =>
        step(`s${i}`, 'c', { tools: [echoResult(`c${i}`, 500)] }),
      ),
    ];
    const cut = planCut({ body, from: 0, keepRecentTokens: 2000 });
    expect(body[cut as number]?.role).toBe('assistant');
    expect(cut).toBeGreaterThan(0);
  });

  it('never makes a reminder the first kept message', () => {
    const body = [
      ...turns(3, 1000),
      step('s1', 'c', { tools: [echoResult('c1', 100)] }),
      notice('n1'),
    ];
    for (let keep = 0; keep < 6000; keep += 50) {
      const cut = planCut({ body, from: 0, keepRecentTokens: keep });
      if (cut !== null) expect(body[cut]?.id).not.toBe('n1');
    }
  });

  it('falls back to the latest boundary when even the last message exceeds keepRecent', () => {
    const body = [
      ...turns(2, 100),
      user('u', 'now'),
      step('s1', 'c', { tools: [echoResult('c1', 5000)] }),
    ];
    const cut = planCut({ body, from: 0, keepRecentTokens: 100 });
    expect(body[cut as number]?.id).toBe('s1');
  });

  it('returns null when there is nothing to summarize', () => {
    expect(planCut({ body: [user('u', 'only')], from: 0, keepRecentTokens: 100 })).toBeNull();
    const body = turns(3, 100);
    expect(planCut({ body, from: body.length - 1, keepRecentTokens: 100 })).toBeNull();
  });

  it('only cuts after what an earlier summary already covers', () => {
    const body = turns(6, 1000);
    const cut = planCut({ body, from: 8, keepRecentTokens: 100_000 });
    expect(cut).toBe(10);
    expect(isTurnStart(body[10] as UIMessage)).toBe(true);
  });
});
