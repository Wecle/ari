import type { UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import { CLEARED_CONTEXT, compactionOf, pinnedContextsInView } from './compaction';
import { assertValidHistory } from './messages';
import { run, setup, stepEnds } from './testing/harness';
import { modelText, step, summaryScript, tokens, turns, user } from './testing/histories';
import { marker, pinned } from './testing/pinned';
import { finish, type Script, say, scriptedModel } from './testing/scripted-model';

/** A 24k window: level 2 starts at 14400 tokens, level 3 at 19400, 7200 tokens stay raw. */
const LIMITS = { contextWindowTokens: 24_000, maxOutputTokensPerStep: 1_000 };

function build(scripts: Script[], options: { history: UIMessage[]; summarizer?: Script[] }) {
  const summarizer = scriptedModel(options.summarizer ?? []);
  const built = setup(scripts, {
    history: options.history,
    profile: { limits: LIMITS, compaction: { summary: { model: summarizer } } },
  });
  return { ...built, summarizer };
}

/** `turns(10, 2000)` with pinned parts put in front of the user message of the given Turns. */
function withPins(pins: Record<number, ReturnType<typeof pinned>[]>): UIMessage[] {
  return turns(10, 2000).map((message, index) => {
    const found = pins[Math.floor(index / 2) + 1];
    return message.role === 'user' && found
      ? { ...message, parts: [...found, ...message.parts] }
      : message;
  });
}

const markerOf = (events: Awaited<ReturnType<typeof run>>['events']) =>
  compactionOf(stepEnds(events)[0]?.messages[0] as UIMessage);

describe('level 3 carries pinned context', () => {
  it('carries the newest version of each key cut away, shows it after the summary, and keeps it out of the summarizer', async () => {
    const history = withPins({
      1: [pinned('alpha', 'v1', 'ALPHA ONE'), pinned('beta', 'b1', 'BETA ONE')],
      2: [pinned('alpha', 'v2', 'ALPHA TWO')],
    });
    const { model, summarizer, input } = build([[say('ok'), finish()]], {
      history,
      summarizer: [summaryScript()],
    });
    const { events } = await run(input);

    const data = markerOf(events);
    expect(data?.firstKeptMessageId).toBe('t8-u');
    expect(data?.pinnedContexts).toEqual([
      { key: 'alpha', version: 'v2', text: 'ALPHA TWO' },
      { key: 'beta', version: 'b1', text: 'BETA ONE' },
    ]);

    const asked = modelText(summarizer.requests[0]?.messages[0]);
    expect(asked).toContain('question 1 ');
    for (const text of ['ALPHA ONE', 'ALPHA TWO', 'BETA ONE']) expect(asked).not.toContain(text);

    const sent = model.requests[0]?.messages ?? [];
    // One message: the summary, then each pinned text as a <system-context>, then the kept Turns.
    expect(sent[0]?.role).toBe('user');
    expect(sent[0]?.content).toEqual([
      { type: 'text', text: expect.stringMatching(/^\[此前对话的摘要\]/) },
      { type: 'text', text: '<system-context>\nALPHA TWO\n</system-context>' },
      { type: 'text', text: '<system-context>\nBETA ONE\n</system-context>' },
    ]);
    expect(modelText(sent[1])).toContain('question 8 ');
  });

  it('leaves a key out of the marker when the part that stays raw already has it', async () => {
    const history = withPins({
      1: [pinned('alpha', 'v1', 'ALPHA ONE'), pinned('beta', 'b1', 'BETA ONE')],
      2: [pinned('alpha', 'v2', 'ALPHA TWO')],
      9: [pinned('alpha', 'v3', 'ALPHA THREE')],
    });
    const { model, input } = build([[say('ok'), finish()]], {
      history,
      summarizer: [summaryScript()],
    });
    const { events } = await run(input);
    expect(markerOf(events)?.pinnedContexts).toEqual([
      { key: 'beta', version: 'b1', text: 'BETA ONE' },
    ]);
    const all = (model.requests[0]?.messages ?? []).map(modelText).join('\n');
    expect(all).toContain('ALPHA THREE');
    expect(all).not.toContain('ALPHA ONE');
    expect(all).not.toContain('ALPHA TWO');
  });

  it('carries what an earlier marker carried through the next summary', async () => {
    const history = [
      marker('m0', 't1-u', [{ key: 'alpha', version: 'v0', text: 'OLD ALPHA' }]),
      ...turns(10, 2000),
    ];
    const { input } = build([[say('ok'), finish()]], { history, summarizer: [summaryScript()] });
    const { events } = await run(input);
    expect(markerOf(events)?.pinnedContexts).toEqual([
      { key: 'alpha', version: 'v0', text: 'OLD ALPHA' },
    ]);
  });

  it('lets the host read the pinned versions from what it stores, so nothing is re-sent', async () => {
    const history = withPins({ 1: [pinned('alpha', 'v1', 'ALPHA ONE')] });
    const first = build([[say('answer'), finish()]], { history, summarizer: [summaryScript()] });
    const { events } = await run(first.input);
    const stored = [
      ...history,
      first.input.userMessage,
      ...stepEnds(events).flatMap((e) => e.messages),
    ];
    const latest = stored.findLast((m) => m.parts.some((p) => p.type === 'data-compaction'));
    const data = compactionOf(latest as UIMessage);
    const from = stored.findIndex((m) => m.id === data?.firstKeptMessageId);
    const assembled = [latest as UIMessage, ...stored.slice(from).filter((m) => m !== latest)];
    assertValidHistory(assembled);
    expect(pinnedContextsInView(assembled)).toEqual(new Map([['alpha', 'v1']]));
  });
});

describe('level 2 keeps pinned context in the model view', () => {
  /** Five old Turns of two ~1800-token results: over level 2 (14.4k), under level 3. */
  const old = (): UIMessage[] =>
    [1, 2, 3, 4, 5].flatMap((n) => [
      n === 1
        ? {
            id: 'u1',
            role: 'user' as const,
            parts: [
              { type: 'data-context' as const, data: { text: '易变的上下文' } },
              pinned('alpha', 'v1', 'ALPHA PINNED'),
              { type: 'text' as const, text: 'question 1' },
            ],
          }
        : user(`u${n}`, `question ${n}`),
      step(`a${n}`, `t${n}`, {
        tools: [
          { id: `c${2 * n - 1}`, output: tokens(1800) },
          { id: `c${2 * n}`, output: tokens(1800) },
        ],
      }),
    ]);

  it('replaces an unpinned earlier context and keeps the pinned one verbatim', async () => {
    const { model, input } = build([[say('ok'), finish()]], { history: old() });
    await run(input);
    const sent = (model.requests[0]?.messages ?? []).map(modelText).join('\n');
    expect(sent).toContain(CLEARED_CONTEXT);
    expect(sent).not.toContain('易变的上下文');
    expect(sent).toContain('<system-context>\nALPHA PINNED\n</system-context>');
  });
});
