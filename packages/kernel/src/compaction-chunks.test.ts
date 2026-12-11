import type { UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import type { AgentEvent } from './events';
import type { ModelRequest } from './model-port';
import { compactionDataSchema } from './parts';
import { SUMMARY_SECTIONS, TRUNCATED_NOTE } from './summarizer';
import { run, setup, stepEnds } from './testing/harness';
import { reportedUsage, tokens, turns, user } from './testing/histories';
import {
  call,
  finish,
  type Script,
  say,
  scriptedModel,
  thenHang,
  usage,
} from './testing/scripted-model';
import { addUsage, estimateRequestTokens } from './tokens';

/** A 24k window: level 3 starts at 19400 tokens, 7200 stay raw. */
const LIMITS = { contextWindowTokens: 24_000, maxOutputTokensPerStep: 1_000 };
/** A summary model that takes 8000 tokens in and 1000 out: about 5800 tokens of messages a chunk. */
const SUMMARY_MODEL = { inputWindowTokens: 8_000, maxOutputTokens: 1_000 };

const summaryOf = (tag: string) =>
  SUMMARY_SECTIONS.map((section) => `## ${section}\n${tag}`).join('\n');
const summaryStep = (tag: string, u = usage(300, 100)): Script => [
  say(summaryOf(tag)),
  finish('stop', u),
];

const summaryEvents = (events: AgentEvent[]) =>
  events.filter(
    (e): e is Extract<AgentEvent, { type: 'compaction'; level: 'summary' }> =>
      e.type === 'compaction' && e.level === 'summary',
  );

function build(
  scripts: Script[],
  summarizerScripts: Script[],
  options: {
    history?: UIMessage[];
    userMessage?: UIMessage;
    signal?: AbortSignal;
    summary?: Partial<typeof SUMMARY_MODEL>;
  } = {},
) {
  const summarizer = scriptedModel(summarizerScripts);
  const built = setup(scripts, {
    history: options.history ?? turns(12, 2000),
    ...(options.userMessage ? { userMessage: options.userMessage } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    profile: {
      limits: LIMITS,
      compaction: { summary: { model: summarizer, ...SUMMARY_MODEL, ...options.summary } },
    },
  });
  return { ...built, summarizer };
}

const sentTokens = (request: ModelRequest) =>
  estimateRequestTokens({ system: request.system, tools: [], messages: request.messages });
const requestText = (request: ModelRequest | undefined) => JSON.stringify(request?.messages);

describe('a compaction that takes several chunks (design §7.3)', () => {
  const chunks = (n: number) =>
    Array.from({ length: n }, (_, i) => summaryStep(`S${i + 1}`, usage(100 * (i + 1), 10)));

  it('summarizes in order, each call carrying the summary before it, and applies the last one', async () => {
    const { model, summarizer, input } = build(
      [[say('ok'), finish('stop', usage(5_000, 20))]],
      chunks(10),
    );
    const { events, result } = await run(input);

    const calls = summarizer.requests.length;
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(requestText(summarizer.requests[0])).not.toContain('previous-summary');
    for (let i = 1; i < calls; i++) {
      expect(requestText(summarizer.requests[i])).toContain(`S${i}`);
      expect(requestText(summarizer.requests[i])).not.toContain(`S${i - 1}\\n`);
    }
    for (const request of summarizer.requests) {
      expect(sentTokens(request)).toBeLessThanOrEqual(8_000 - 1_000);
    }

    // One event for the whole thing, with the sum of what the calls reported.
    const used = chunks(calls).reduce(
      (sum, _s, i) => addUsage(sum, usage(100 * (i + 1), 10)),
      usage(0, 0),
    );
    expect(summaryEvents(events)).toEqual([
      expect.objectContaining({
        status: 'applied',
        trigger: 'threshold',
        chunks: calls,
        usage: used,
      }),
    ]);
    // The marker is the last chunk's summary, and the model is shown it.
    const marker = stepEnds(events)[0]?.messages[0]?.parts[0];
    expect(
      compactionDataSchema.parse(marker && 'data' in marker ? marker.data : null).summary,
    ).toBe(summaryOf(`S${calls}`));
    expect(requestText(model.requests[0])).toContain(`S${calls}`);
    expect(result.usage).toEqual(reportedUsage(events));
    expect(result.usage).toEqual(addUsage(used, usage(5_000, 20)));
  });

  it('every message of the compacted part goes to exactly one chunk, in order', async () => {
    const { summarizer, input } = build(
      [[say('ok'), finish('stop', usage(5_000, 20))]],
      chunks(10),
    );
    await run(input);
    const first = (n: number) =>
      summarizer.requests.findIndex((r) => requestText(r).includes(`question ${n} `));
    const seen = [1, 2, 3, 4, 5, 6, 7, 8].map(first).filter((i) => i >= 0);
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    expect(new Set(seen).size).toBeGreaterThan(1);
    // The oldest message is in the first chunk: nothing is left out any more.
    expect(requestText(summarizer.requests[0])).toContain('question 1 ');
    for (const request of summarizer.requests) {
      expect(requestText(request)).not.toMatch(/更早的/);
    }
  });

  it('is a single call, and chunks: 1, when the part fits one chunk', async () => {
    const { summarizer, input } = build(
      [[say('ok'), finish('stop', usage(5_000, 20))]],
      chunks(3),
      { history: turns(10, 2000), summary: { inputWindowTokens: 32_000 } },
    );
    const { events } = await run(input);
    expect(summarizer.requests).toHaveLength(1);
    expect(summaryEvents(events)).toMatchObject([{ status: 'applied', chunks: 1 }]);
  });

  it('cuts one message that alone is longer than a chunk', async () => {
    const huge: UIMessage = user('big', `HEAD ${'好'.repeat(5_900)}`);
    const { summarizer, input } = build(
      [[say('ok'), finish('stop', usage(5_000, 20))]],
      chunks(10),
      { history: [...turns(2, 2000), huge, ...turns(10, 2000, 'z')] },
    );
    const { events } = await run(input);
    const carrying = summarizer.requests.filter((r) => requestText(r).includes('HEAD '));
    expect(carrying).toHaveLength(1);
    expect(requestText(carrying[0])).toContain(TRUNCATED_NOTE);
    expect(summaryEvents(events)[0]).toMatchObject({ status: 'applied' });
  });

  describe('when a chunk fails', () => {
    it('fails the whole compaction, once, and counts what the finished chunks were billed', async () => {
      const { model, summarizer, input } = build(
        [[say('ok'), finish('stop', usage(5_000, 20))]],
        [summaryStep('S1', usage(100, 10)), [say('no sections'), finish('stop', usage(50, 5))]],
      );
      const { events, result } = await run(input);

      expect(summarizer.requests).toHaveLength(2);
      expect(summaryEvents(events)).toEqual([
        expect.objectContaining({
          status: 'failed',
          chunks: 2,
          usage: usage(150, 15),
          reason: expect.stringContaining('第 2 块'),
        }),
      ]);
      // No marker: the history stays as it was, and the step goes on without a summary.
      expect(stepEnds(events)[0]?.messages.map((m) => m.role)).toEqual(['assistant']);
      expect(requestText(model.requests[0])).not.toContain('[此前对话的摘要]');
      expect(result.usage).toEqual(addUsage(usage(150, 15), usage(5_000, 20)));
      expect(result.usage).toEqual(reportedUsage(events));
    });

    it('counts one failure toward the breaker however many calls it took', async () => {
      // Three failed compactions trip the breaker. Each takes two calls; counting the calls would
      // trip it after two.
      const attempt = [
        summaryStep('S1'),
        [{ type: 'error', code: 'server', message: 'x' } as const],
      ];
      const tool = (i: number): Script => [
        call(`c${i}`, 'echo', { q: `${i}` }),
        finish('tool-calls', usage(20_000, 100)),
      ];
      const { summarizer, input } = build(
        [tool(1), tool(2), tool(3), tool(4), [say('done'), finish('stop', usage(20_000, 10))]],
        [...attempt, ...attempt, ...attempt, ...attempt],
      );
      const { events, result } = await run(input);
      expect(result.end).toEqual({ reason: 'completed' });
      expect(summaryEvents(events).map((e) => e.status)).toEqual(['failed', 'failed', 'failed']);
      expect(summarizer.requests).toHaveLength(6);
    });

    it('adds the estimate of a call that never finished to the Turn, not to usage', async () => {
      const { input, summarizer } = build(
        [[say('ok'), finish('stop', usage(5_000, 20))]],
        [
          summaryStep('S1', usage(100, 10)),
          [say('par'), { type: 'error', code: 'transport', message: 'reset' }],
        ],
      );
      const { events, result } = await run(input);
      expect(summarizer.requests).toHaveLength(2);
      const failed = summaryEvents(events)[0];
      expect(failed?.usage).toEqual(usage(100, 10));
      expect(failed?.estimatedUsage?.inputTokens).toBeGreaterThan(0);
      expect(result.estimatedUsage).toEqual(failed?.estimatedUsage);
    });
  });

  it('ends the Turn as aborted when the signal fires in a later chunk, billing the chunks done', async () => {
    const controller = new AbortController();
    const { model, input } = build(
      [[say('never'), finish()]],
      [
        summaryStep('S1', usage(100, 10)),
        () => {
          controller.abort();
          return thenHang([say('par')]);
        },
      ],
      { signal: controller.signal },
    );
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'aborted' });
    expect(model.requests).toHaveLength(0);
    expect(result.usage).toEqual(usage(100, 10));
    expect(result.estimatedUsage?.inputTokens).toBeGreaterThan(0);
    // The chunks done are handed over in one failed event, so the host records their usage.
    const [aborted] = summaryEvents(events);
    expect(summaryEvents(events)).toHaveLength(1);
    expect(aborted).toMatchObject({ status: 'failed', reason: '已中止', chunks: 2 });
    expect(aborted?.usage).toEqual(usage(100, 10));
    // Nothing but those events carries summary usage: the sum equals the Turn's.
    expect(result.usage).toEqual(aborted?.usage);
  });

  it('hands over no event when the abort comes in the first chunk', async () => {
    const controller = new AbortController();
    const { input } = build(
      [[say('never'), finish()]],
      [
        () => {
          controller.abort();
          return thenHang([say('par')]);
        },
      ],
      { signal: controller.signal },
    );
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'aborted' });
    expect(summaryEvents(events)).toEqual([]);
  });

  it('fails, and does not loop, when the window cannot hold the summary it has to carry', async () => {
    // The last compaction left a big summary; this window has no room for it beside a message.
    const marker: UIMessage = {
      id: 'marker',
      role: 'user',
      parts: [
        {
          type: 'data-compaction',
          data: {
            summary: `${summaryOf('OLD')}\n${tokens(3_400)}`,
            firstKeptMessageId: 't1-u',
            activatedTools: [],
          },
        },
      ],
    };
    const { model, summarizer, input } = build(
      [[say('ok'), finish('stop', usage(5_000, 20))]],
      chunks(5),
      {
        history: [marker, ...turns(12, 2000)],
        summary: { inputWindowTokens: 5_300, maxOutputTokens: 1_000 },
      },
    );
    const { events, result } = await run(input);
    expect(summarizer.requests).toHaveLength(0);
    expect(summaryEvents(events)).toEqual([
      expect.objectContaining({
        status: 'failed',
        chunks: 0,
        reason: expect.stringContaining('太小'),
      }),
    ]);
    expect(model.requests).toHaveLength(1);
    expect(result.end).toEqual({ reason: 'completed' });
  });
});

describe('the reactive compaction takes chunks too', () => {
  it('summarizes in several calls after the provider refuses the step as too long', async () => {
    const overflow: Script = [{ type: 'error', code: 'context_overflow', message: 'too long' }];
    const { model, summarizer, input } = build(
      [overflow, [say('ok'), finish()]],
      Array.from({ length: 10 }, (_, i) => summaryStep(`S${i + 1}`)),
      { history: turns(8, 1500), summary: { inputWindowTokens: 5_300 } },
    );
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(summarizer.requests.length).toBeGreaterThan(1);
    expect(summaryEvents(events)).toMatchObject([
      { status: 'applied', trigger: 'reactive', chunks: summarizer.requests.length },
    ]);
    expect(model.requests).toHaveLength(2);
  });
});
