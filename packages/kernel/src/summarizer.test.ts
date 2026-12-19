import { describe, expect, it } from 'vitest';
import type { ModelStreamEvent } from './model-port';
import {
  callSharedPrefixSummarizer,
  callSummarizer,
  DEFAULT_SHARED_PREFIX_SUMMARY_PROMPT,
  parseSummary,
  renderForSummary,
  SUMMARY_SECTIONS,
  SUMMARY_SYSTEM,
  summarizeInChunks,
  TRUNCATED_NOTE,
  takeChunk,
} from './summarizer';
import { fakeClock } from './testing/fake-clock';
import { SUMMARY, step, summaryScript, tokens, user } from './testing/histories';
import {
  finish,
  hangingStream,
  say,
  scriptedModel,
  thenHang,
  usage,
} from './testing/scripted-model';
import { estimateRequestTokens, estimateTextTokens } from './tokens';

describe('parseSummary', () => {
  it('accepts an answer with the four sections in order', () => {
    expect(parseSummary(SUMMARY)).toBe(SUMMARY);
    expect(parseSummary(`\n${SUMMARY}\n`)).toBe(SUMMARY);
  });

  it('tolerates a code fence around it', () => {
    expect(parseSummary(`\`\`\`markdown\n${SUMMARY}\n\`\`\``)).toBe(SUMMARY);
  });

  it('drops whatever comes before the first heading', () => {
    expect(parseSummary(`好的，下面是摘要：\n\n${SUMMARY}`)).toBe(SUMMARY);
    expect(parseSummary(`\`\`\`markdown\n说明文字\n${SUMMARY}\n\`\`\``)).toBe(SUMMARY);
  });

  it('does not take a heading word inside a sentence for the start', () => {
    expect(parseSummary(`先写 ## 目标 再说\n${SUMMARY}`)).toBe(SUMMARY);
  });

  it.each(SUMMARY_SECTIONS)('rejects an answer missing "%s"', (section) => {
    expect(parseSummary(SUMMARY.replace(`## ${section}`, `## 别的`))).toBeNull();
  });

  it('rejects sections out of order, and plain prose', () => {
    const reversed = [...SUMMARY_SECTIONS]
      .reverse()
      .map((s) => `## ${s}\n无`)
      .join('\n');
    expect(parseSummary(reversed)).toBeNull();
    expect(parseSummary('用户想写剧本。')).toBeNull();
    expect(parseSummary('')).toBeNull();
  });
});

const render = (messages: Parameters<typeof renderForSummary>[0]) => renderForSummary(messages);

describe('renderForSummary', () => {
  it('renders the conversation and leaves out thinking, reminders and the per-Turn context', () => {
    const text = render([
      user('u1', '写个剧本', [{ type: 'data-context', data: { text: 'CANVAS-SECRET' } }]),
      step('a1', 't', {
        reasoning: 'THINKING',
        text: '好的',
        tools: [{ id: 'c1', name: 'lookup', input: { q: 'x' }, output: '结果' }],
      }),
      {
        id: 'n',
        role: 'user',
        parts: [{ type: 'data-notice', data: { kind: 'budget', text: 'NOTICE' } }],
      },
    ]).join('\n');
    expect(text).toContain('[用户] 写个剧本');
    expect(text).toContain('[助手] 好的');
    expect(text).toContain('[助手调用工具 lookup]');
    expect(text).toContain('[工具结果] 结果');
    expect(text).not.toContain('THINKING');
    expect(text).not.toContain('CANVAS-SECRET');
    expect(text).not.toContain('NOTICE');
  });

  it('gives one piece per message that has anything to say, and clips long tool results', () => {
    const pieces = render([
      user('u0', '问题'),
      step('a', 't', { tools: [{ id: 'c', output: 'z'.repeat(50_000) }] }),
      {
        id: 'n',
        role: 'user',
        parts: [{ type: 'data-notice', data: { kind: 'budget', text: 'NOTICE' } }],
      },
    ]);
    expect(pieces).toHaveLength(2);
    expect(pieces.join('').length).toBeLessThan(3_000);
  });
});

describe('takeChunk', () => {
  const pieces = (count: number, size: number, prefix = 'm') =>
    Array.from({ length: count }, (_, i) => `${prefix}${i} ${tokens(size)}`);
  const take = (over: Partial<Parameters<typeof takeChunk>[0]> = {}) =>
    takeChunk({
      rendered: pieces(10, 1000),
      from: 0,
      currentSummary: null,
      maxInputTokens: 10_000,
      ...over,
    });
  const inputOf = (chunk: ReturnType<typeof takeChunk>) => (chunk.kind === 'ok' ? chunk.input : '');
  /** What the summary model is asked, in tokens: the instructions and this input. */
  const requestTokens = (input: string) =>
    estimateTextTokens(SUMMARY_SYSTEM) + estimateTextTokens(input);

  it('takes messages in order until the next would not fit, and says where the next chunk starts', () => {
    const chunk = take();
    expect(chunk.kind).toBe('ok');
    const input = inputOf(chunk);
    const next = chunk.kind === 'ok' ? chunk.next : -1;
    expect(next).toBeGreaterThan(1);
    expect(next).toBeLessThan(10);
    for (let i = 0; i < next; i++) expect(input).toContain(`m${i} `);
    expect(input).not.toContain(`m${next} `);
    expect(requestTokens(input)).toBeLessThanOrEqual(10_000);
    // Taking one more would have gone over.
    expect(requestTokens(inputOf(take({ rendered: pieces(next + 1, 1000) })))).toBeLessThanOrEqual(
      10_000 + 1_100,
    );
  });

  it('starts where it is told to, and takes the rest in one chunk when it fits', () => {
    const chunk = take({ rendered: pieces(3, 500), from: 1 });
    expect(chunk).toMatchObject({ kind: 'ok', next: 3 });
    expect(inputOf(chunk)).not.toContain('m0 ');
    expect(inputOf(chunk)).toContain('m1 ');
    expect(inputOf(chunk)).toContain('m2 ');
  });

  it('puts the current summary in front, and makes room for it', () => {
    const without = take();
    const withSummary = take({ currentSummary: `OLD ${tokens(3_000)}` });
    expect(inputOf(withSummary).indexOf('<previous-summary>\nOLD')).toBeLessThan(
      inputOf(withSummary).indexOf('<conversation>'),
    );
    expect(inputOf(without)).not.toContain('previous-summary');
    expect(requestTokens(inputOf(withSummary))).toBeLessThanOrEqual(10_000);
    const taken = (chunk: ReturnType<typeof take>) => (chunk.kind === 'ok' ? chunk.next : 0);
    expect(taken(withSummary)).toBeLessThan(taken(without));
  });

  it('cuts a message that alone is longer than a whole chunk, and says so', () => {
    const chunk = take({ rendered: [`HEAD ${tokens(30_000)}`, 'tail message'] });
    expect(chunk).toMatchObject({ kind: 'ok', next: 1 });
    const input = inputOf(chunk);
    expect(input).toContain('HEAD ');
    expect(input).toContain(TRUNCATED_NOTE);
    expect(input).not.toContain('tail message');
    expect(requestTokens(input)).toBeLessThanOrEqual(10_000);
    expect(input).not.toMatch(/更早的 \d+ 条消息/);
  });

  it('does not cut a message that merely did not fit after others: it starts the next chunk whole', () => {
    const chunk = take({ rendered: [`a0 ${tokens(5_000)}`, `a1 ${tokens(5_000)}`] });
    expect(chunk).toMatchObject({ kind: 'ok', next: 1 });
    expect(inputOf(chunk)).not.toContain(TRUNCATED_NOTE);
    const second = take({ rendered: [`a0 ${tokens(5_000)}`, `a1 ${tokens(5_000)}`], from: 1 });
    expect(second).toMatchObject({ kind: 'ok', next: 2 });
    expect(inputOf(second)).toContain('a1 ');
    expect(inputOf(second)).not.toContain(TRUNCATED_NOTE);
  });

  it('never splits a surrogate pair when it cuts, whichever way the budget falls', () => {
    // A lone half of a pair is cheaper than the whole emoji, so some budgets cut right between them.
    for (let budget = 3_000; budget < 3_040; budget++) {
      const input = inputOf(take({ rendered: ['😀'.repeat(20_000)], maxInputTokens: budget }));
      expect(input).toContain(TRUNCATED_NOTE);
      expect(() => encodeURIComponent(input)).not.toThrow();
    }
  });

  it('always takes at least one message, so a conversation runs out', () => {
    let from = 0;
    let chunks = 0;
    const rendered = pieces(20, 3_000);
    while (from < rendered.length) {
      const chunk = take({ rendered, from, maxInputTokens: 4_000 });
      if (chunk.kind !== 'ok') throw new Error('too small');
      expect(chunk.next).toBeGreaterThan(from);
      from = chunk.next;
      chunks += 1;
    }
    expect(chunks).toBe(20);
  });

  it('gives an empty chunk for no messages, as one call has always been made', () => {
    expect(take({ rendered: [] })).toMatchObject({ kind: 'ok', next: 0 });
  });

  it('says so when the prompt and the current summary leave no room for conversation', () => {
    expect(take({ maxInputTokens: 1_000 })).toMatchObject({ kind: 'too_small' });
    const full = take({ currentSummary: tokens(9_500) });
    expect(full).toMatchObject({ kind: 'too_small' });
    // Just enough room is not too small.
    expect(take({ maxInputTokens: 2_000 }).kind).toBe('ok');
  });
});

describe('summarizeInChunks', () => {
  const summaryOf = (tag: string) =>
    SUMMARY_SECTIONS.map((section) => `## ${section}\n${tag}`).join('\n');
  /**
   * Each message is about 1000 tokens. With the 4600-token window, 1000 for the answer and about
   * 1100 for the instructions, two of them fit a chunk and three do not.
   */
  const conversation = (count: number) =>
    Array.from({ length: count }, (_, i) => user(`u${i}`, `m${i} ${tokens(1_000)}`));
  const summarize = (model: ReturnType<typeof scriptedModel>, extra = {}) =>
    summarizeInChunks({
      model,
      messages: conversation(6),
      previousSummary: null,
      inputWindowTokens: 4_600,
      maxOutputTokens: 1_000,
      signal: new AbortController().signal,
      clock: fakeClock(),
      idleTimeoutMs: 60_000,
      ...extra,
    });
  const sent = (model: ReturnType<typeof scriptedModel>, index: number) =>
    modelTextOf(model.requests[index]);
  const modelTextOf = (request: { messages: { content: unknown }[] } | undefined) =>
    JSON.stringify(request?.messages[0]?.content);

  it('makes one call when everything fits, as before', async () => {
    const model = scriptedModel([summaryScript(summaryOf('ONLY'), usage(40, 10))]);
    const result = await summarize(model, { messages: conversation(2) });
    expect(result).toEqual({
      kind: 'ok',
      summary: summaryOf('ONLY'),
      usage: usage(40, 10),
      chunks: 1,
    });
    expect(model.requests).toHaveLength(1);
  });

  it('goes through the conversation in order, each chunk carrying the summary so far', async () => {
    const model = scriptedModel([
      summaryScript(summaryOf('S1'), usage(100, 10)),
      summaryScript(summaryOf('S2'), usage(200, 20)),
      summaryScript(summaryOf('S3'), usage(300, 30)),
    ]);
    const result = await summarize(model, { previousSummary: 'EARLIER' });

    expect(model.requests).toHaveLength(3);
    expect(result).toEqual({
      kind: 'ok',
      summary: summaryOf('S3'),
      usage: usage(600, 60),
      chunks: 3,
    });
    expect(sent(model, 0)).toContain('EARLIER');
    expect(sent(model, 1)).toContain('S1');
    expect(sent(model, 1)).not.toContain('EARLIER');
    expect(sent(model, 2)).toContain('S2');
    expect(sent(model, 2)).not.toContain('S1');
    // Every message is summarized exactly once, in order.
    const where = (i: number) =>
      model.requests.findIndex((_, k) => sent(model, k).includes(`m${i} `));
    expect([0, 1, 2, 3, 4, 5].map(where)).toEqual([0, 0, 1, 1, 2, 2]);
    for (const request of model.requests) {
      const tokensSent = estimateRequestTokens({
        system: request.system,
        tools: request.tools,
        messages: request.messages,
      });
      expect(tokensSent).toBeLessThanOrEqual(4_600 - 1_000);
    }
  });

  it('sends no previous-summary block in the first chunk when there was none', async () => {
    const model = scriptedModel([
      summaryScript(summaryOf('S1')),
      summaryScript(summaryOf('S2')),
      summaryScript(summaryOf('S3')),
    ]);
    await summarize(model);
    expect(sent(model, 0)).not.toContain('previous-summary');
    expect(sent(model, 1)).toContain('previous-summary');
  });

  it('fails the whole compaction when a later chunk fails, still counting what was spent', async () => {
    const model = scriptedModel([
      summaryScript(summaryOf('S1'), usage(100, 10)),
      [say('no sections'), finish('stop', usage(50, 5))],
      summaryScript(summaryOf('never')),
    ]);
    const result = await summarize(model);
    expect(model.requests).toHaveLength(2);
    expect(result).toEqual({
      kind: 'failed',
      reason: `第 2 块：${'摘要缺少约定的四个小节'}`,
      usage: usage(150, 15),
      chunks: 2,
    });
  });

  it.each([
    ['an error event', [say('par'), { type: 'error', code: 'server', message: 'boom' }]],
    ['a cut-off answer', [say(summaryOf('S2')), finish('length', usage(7, 7))]],
  ] as const)('fails on %s in the second chunk', async (_name, script) => {
    const model = scriptedModel([summaryScript(summaryOf('S1'), usage(100, 10)), [...script]]);
    const result = await summarize(model);
    expect(result.kind).toBe('failed');
    expect(result.chunks).toBe(2);
    expect(result.kind === 'failed' && result.reason.startsWith('第 2 块：')).toBe(true);
    expect(result.kind === 'failed' && result.usage?.inputTokens).toBeGreaterThanOrEqual(100);
  });

  it('adds the estimate of an unfinished call to the failure', async () => {
    const model = scriptedModel([
      summaryScript(summaryOf('S1'), usage(100, 10)),
      [say('par'), { type: 'error', code: 'transport', message: 'reset' }],
    ]);
    const result = await summarize(model);
    expect(result.kind === 'failed' && result.usage).toEqual(usage(100, 10));
    expect(result.kind === 'failed' && result.estimatedUsage?.inputTokens).toBeGreaterThan(0);
  });

  it('a failure in the first chunk reads as before, with no chunk number', async () => {
    const result = await summarize(scriptedModel([[say('no sections'), finish()]]));
    expect(result).toMatchObject({ kind: 'failed', reason: '摘要缺少约定的四个小节', chunks: 1 });
  });

  it('reports an abort in a later chunk with what the finished chunks were billed', async () => {
    const controller = new AbortController();
    const model = scriptedModel([
      summaryScript(summaryOf('S1'), usage(100, 10)),
      () => {
        controller.abort();
        return thenHang([say('par')]);
      },
    ]);
    const result = await summarize(model, { signal: controller.signal });
    expect(result).toMatchObject({ kind: 'aborted', usage: usage(100, 10), chunks: 2 });
    expect(result.kind === 'aborted' && result.estimatedUsage?.inputTokens).toBeGreaterThan(0);
  });

  it('does not start another chunk once aborted between two, and estimates nothing for it', async () => {
    const controller = new AbortController();
    // The abort comes as the first call is wrapped up, after it has given its answer.
    const answeredThenAborted = (): AsyncIterable<ModelStreamEvent> => ({
      [Symbol.asyncIterator]: () => {
        const events = summaryScript(summaryOf('S1'), usage(100, 10));
        let next = 0;
        return {
          next: async () =>
            next < events.length
              ? { done: false, value: events[next++] as ModelStreamEvent }
              : { done: true, value: undefined },
          return: async () => {
            controller.abort();
            return { done: true, value: undefined };
          },
        };
      },
    });
    const model = scriptedModel([answeredThenAborted, summaryScript(summaryOf('never'))]);
    const result = await summarize(model, { signal: controller.signal });
    expect(result).toEqual({ kind: 'aborted', usage: usage(100, 10), chunks: 1 });
    expect(model.requests).toHaveLength(1);
  });

  it('cuts one message that is longer than a chunk, and carries on', async () => {
    const model = scriptedModel([summaryScript(summaryOf('S1'))]);
    const result = await summarize(model, {
      messages: [user('u', `HEAD ${'好'.repeat(5_000)}`)],
      inputWindowTokens: 6_000,
    });
    expect(result).toMatchObject({ kind: 'ok', chunks: 1 });
    expect(sent(model, 0)).toContain(TRUNCATED_NOTE);
  });

  it('fails without a call, and without looping, when the window leaves no room for the summary it carries', async () => {
    const model = scriptedModel([summaryScript(summaryOf('never'))]);
    const result = await summarize(model, {
      previousSummary: tokens(3_000),
    });
    expect(result).toMatchObject({ kind: 'failed', chunks: 0 });
    expect(result.kind === 'failed' && result.reason).toContain('太小');
    expect(model.requests).toHaveLength(0);
  });

  it('fails when a produced summary leaves no room for the next chunk', async () => {
    const model = scriptedModel([
      summaryScript(`${summaryOf('S1')}\n${tokens(8_500)}`, usage(10, 10)),
      summaryScript(summaryOf('never')),
    ]);
    const result = await summarize(model);
    expect(result).toMatchObject({ kind: 'failed', chunks: 1, usage: usage(10, 10) });
    expect(model.requests).toHaveLength(1);
  });
});

describe('callSummarizer', () => {
  const call = (model: ReturnType<typeof scriptedModel>, extra = {}) =>
    callSummarizer({
      model,
      input: 'conversation',
      maxOutputTokens: 4000,
      signal: new AbortController().signal,
      clock: fakeClock(),
      idleTimeoutMs: 60_000,
      ...extra,
    });

  it('sends the instructions as system, no tools, and the cap as the output limit', async () => {
    const model = scriptedModel([summaryScript(SUMMARY, usage(500, 200))]);
    const result = await call(model);
    expect(result).toEqual({ kind: 'ok', summary: SUMMARY, usage: usage(500, 200) });
    expect(model.requests[0]).toMatchObject({
      system: SUMMARY_SYSTEM,
      tools: [],
      maxOutputTokens: 4000,
      cacheRetention: 'none',
    });
  });

  it('fails on an error event, with an estimate because no usage came', async () => {
    const result = await call(
      scriptedModel([[say('abc'), { type: 'error', code: 'server', message: 'boom' }]]),
    );
    expect(result).toMatchObject({ kind: 'failed', reason: 'boom' });
    expect(result.kind === 'failed' && result.usage).toBeFalsy();
    expect(result.kind === 'failed' && result.estimatedUsage?.inputTokens).toBeGreaterThan(0);
  });

  it('does not charge a refusal that came before anything streamed, but charges a dropped connection', async () => {
    const refused = await call(
      scriptedModel([[{ type: 'error', code: 'rate_limit', message: 'slow down' }]]),
    );
    expect(refused).toMatchObject({ kind: 'failed', reason: 'slow down' });
    expect(refused).not.toHaveProperty('estimatedUsage');

    const dropped = await call(
      scriptedModel([[{ type: 'error', code: 'transport', message: 'reset' }]]),
    );
    expect(dropped.kind === 'failed' && dropped.estimatedUsage?.inputTokens).toBeGreaterThan(0);

    const closed = await call(scriptedModel([[]]));
    expect(closed.kind === 'failed' && closed.estimatedUsage?.inputTokens).toBeGreaterThan(0);

    const silent = await call(
      scriptedModel([[{ type: 'activity' }, { type: 'error', code: 'server', message: 'x' }]]),
    );
    expect(silent.kind === 'failed' && silent.estimatedUsage?.inputTokens).toBeGreaterThan(0);
  });

  it('fails on a malformed or cut-off answer and keeps the provider usage it did report', async () => {
    const malformed = await call(
      scriptedModel([[say('no sections'), finish('stop', usage(9, 9))]]),
    );
    expect(malformed).toMatchObject({ kind: 'failed', usage: usage(9, 9) });
    const cut = await call(scriptedModel([[say(SUMMARY), finish('length', usage(7, 7))]]));
    expect(cut).toMatchObject({ kind: 'failed', usage: usage(7, 7) });
  });

  it('fails on a stream that ends without finish', async () => {
    const result = await call(scriptedModel([[say('x')]]));
    expect(result).toMatchObject({ kind: 'failed' });
  });

  it('fails a stream that stays silent past the idle timeout, and cancels it', async () => {
    const clock = fakeClock();
    const model = scriptedModel([() => hangingStream()]);
    const pending = call(model, { clock });
    await clock.untilPending();
    clock.advance(60_000);
    const result = await pending;
    expect(result).toMatchObject({
      kind: 'failed',
      reason: expect.stringContaining('空闲超过 60 秒'),
    });
    expect(model.requests[0]?.signal.reason).toMatchObject({ name: 'TimeoutError' });
  });

  it('does not let keep-alive activity heartbeats extend summary timeout past idleTimeoutMs', async () => {
    const clock = fakeClock();
    const queue: ModelStreamEvent[] = [];
    let wake: (() => void) | undefined;
    const push = (event: ModelStreamEvent) => {
      queue.push(event);
      wake?.();
      wake = undefined;
    };
    const stream = {
      async *[Symbol.asyncIterator]() {
        while (true) {
          while (queue.length > 0) yield queue.shift() as ModelStreamEvent;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      },
    };
    const model = scriptedModel([() => stream]);
    const pending = call(model, { clock });
    await clock.untilPending();
    clock.advance(20_000);
    push({ type: 'activity' });
    await new Promise((r) => setTimeout(r, 0));
    clock.advance(20_000);
    push({ type: 'activity' });
    await new Promise((r) => setTimeout(r, 0));
    clock.advance(20_000);
    const result = await pending;
    expect(result).toMatchObject({
      kind: 'failed',
      reason: expect.stringContaining('空闲超过 60 秒'),
    });
    expect(model.requests[0]?.signal.reason).toMatchObject({ name: 'TimeoutError' });
  });

  it('reports an abort, with the estimate of what was sent', async () => {
    const controller = new AbortController();
    const model = scriptedModel([() => thenHang([say('part')])]);
    const pending = call(model, { signal: controller.signal });
    await new Promise((r) => setTimeout(r, 0));
    controller.abort();
    const result = await pending;
    expect(result.kind).toBe('aborted');
    expect(result.kind === 'aborted' && result.estimatedUsage.inputTokens).toBeGreaterThan(0);
  });

  it('treats a port that throws as a failed call', async () => {
    const result = await call(
      scriptedModel([
        () => {
          throw new Error('port broke');
        },
      ]),
    );
    expect(result).toMatchObject({ kind: 'failed', reason: 'port broke' });
  });
});

describe('callSharedPrefixSummarizer (P1-3)', () => {
  const prefixMessages = [
    { role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] },
  ];
  const tools = [{ name: 'echo', description: 'echo', inputSchema: { type: 'object' } }];
  const callShared = (model: ReturnType<typeof scriptedModel>, extra = {}) =>
    callSharedPrefixSummarizer({
      model,
      system: 'MAIN_SYSTEM',
      tools,
      prefixMessages,
      maxOutputTokens: 2000,
      signal: new AbortController().signal,
      clock: fakeClock(),
      idleTimeoutMs: 60_000,
      ...extra,
    });

  it('reuses main system, tools, and prefix messages without setting cacheRetention: none', async () => {
    const model = scriptedModel([summaryScript(SUMMARY, usage(200, 50))]);
    const result = await callShared(model, {
      providerOptions: { openai: { promptCacheKey: 'k1' } },
    });
    expect(result).toEqual({ kind: 'ok', summary: SUMMARY, usage: usage(200, 50) });
    expect(model.requests[0]).toMatchObject({
      system: 'MAIN_SYSTEM',
      tools,
      maxOutputTokens: 2000,
      providerOptions: { openai: { promptCacheKey: 'k1' } },
    });
    expect(model.requests[0]?.cacheRetention).toBeUndefined();
    expect(model.requests[0]?.messages).toHaveLength(2);
    expect(model.requests[0]?.messages[0]).toEqual(prefixMessages[0]);
    expect(JSON.stringify(model.requests[0]?.messages[1])).toContain('严禁调用任何工具');
    expect(DEFAULT_SHARED_PREFIX_SUMMARY_PROMPT).toContain('已被用户否决或已证实无效的方案');
  });

  it('returns fallback and aborts stream when the model attempts a tool call', async () => {
    const model = scriptedModel([
      [
        { type: 'tool-input-start', toolCallId: 'c1', toolName: 'echo' },
        { type: 'tool-input-delta', toolCallId: 'c1', delta: '{"q":"x"}' },
      ],
    ]);
    const result = await callShared(model);
    expect(result.kind).toBe('fallback');
    expect(result.kind === 'fallback' && result.reason).toContain('工具调用');
    expect(result.kind === 'fallback' && result.estimatedUsage?.inputTokens).toBeGreaterThan(0);
    expect(model.requests[0]?.signal.aborted).toBe(true);
  });

  it('returns fallback on context_overflow or malformed summary while keeping usage', async () => {
    const overflow = await callShared(
      scriptedModel([[{ type: 'error', code: 'context_overflow', message: 'too long' }]]),
    );
    expect(overflow).toMatchObject({ kind: 'fallback', reason: 'too long' });

    const malformed = await callShared(
      scriptedModel([[say('not structured'), finish('stop', usage(50, 10))]]),
    );
    expect(malformed).toMatchObject({ kind: 'fallback', usage: usage(50, 10) });
  });
});
