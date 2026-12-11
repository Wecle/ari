import type { ModelMessage, UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import {
  activatedToolsIn,
  CLEARED_RESULT,
  clearOldResults,
  compactionOf,
  isTurnStart,
  planCut,
} from './compaction';
import type { AgentEvent, TurnResult } from './events';
import { findHistoryViolations } from './messages';
import type { ModelStreamEvent } from './model-port';
import { compactionDataSchema } from './parts';
import { run, setup, stepEnds } from './testing/harness';
import {
  brokenPrefixes,
  estimatedInCompactions,
  notice,
  reportedUsage,
  SUMMARY,
  step,
  summaryScript,
  type ToolRun,
  tokens,
  toolPairsIntact,
  user,
  withContext,
} from './testing/histories';
import { call, finish, say, scriptedModel, think, usage } from './testing/scripted-model';
import { estimateMessageTokens } from './tokens';

/** mulberry32: a small seeded generator, so a failing seed can be replayed. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    chance: (p: number) => next() < p,
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T,
  };
}
type Rng = ReturnType<typeof rng>;

const SIZES = [5, 40, 300, 1500, 3500] as const;

interface Generated {
  messages: UIMessage[];
  /** A tool call in the last assistant message that no result answered (a yielded question). */
  dangling: boolean;
}

/**
 * A random but well-formed history: Turns of a user message (sometimes with a per-Turn context)
 * and a few steps, with thinking, text, tool results, errors, tool_search activations, reminders
 * and, optionally, a summary marker at the front.
 */
function genHistory(r: Rng, options: { marker?: boolean; dangling?: boolean } = {}): Generated {
  let counter = 0;
  const id = (prefix: string) => `${prefix}${++counter}`;
  const messages: UIMessage[] = [];
  if (options.marker) {
    messages.push({
      id: id('m'),
      role: 'user',
      parts: [
        {
          type: 'data-compaction',
          data: { summary: SUMMARY, firstKeptMessageId: 'whatever', activatedTools: ['old'] },
        },
      ],
    });
  }
  const turns = r.int(1, 10);
  let dangling = false;
  for (let t = 1; t <= turns; t++) {
    const text = `q${t} ${tokens(r.pick(SIZES))}`;
    messages.push(
      r.chance(0.5)
        ? withContext(id('u'), `ctx ${tokens(r.pick(SIZES))}`, text)
        : user(id('u'), text),
    );
    const steps = r.int(0, 4);
    for (let s = 0; s < steps; s++) {
      const tools: ToolRun[] = Array.from({ length: r.int(0, 3) }, () => {
        const callId = id('c');
        if (r.chance(0.15)) {
          return {
            id: callId,
            name: 'tool_search',
            output: JSON.stringify({ activated: [`tool-${r.int(1, 4)}`] }),
          };
        }
        return r.chance(0.2)
          ? { id: callId, error: tokens(r.pick(SIZES)) }
          : { id: callId, output: tokens(r.pick(SIZES)) };
      });
      const text = r.chance(0.6) ? tokens(r.pick(SIZES)) : undefined;
      const reasoning = r.chance(0.5) ? tokens(r.pick(SIZES)) : undefined;
      if (text === undefined && tools.length === 0) continue;
      messages.push(
        step(id('a'), `t${t}`, {
          ...(text === undefined ? {} : { text }),
          ...(reasoning === undefined ? {} : { reasoning }),
          tools,
        }),
      );
      if (r.chance(0.1)) messages.push(notice(id('n')));
    }
  }
  if (options.dangling && r.chance(0.5)) {
    // A yielded question in the last Turn: the call has no answer yet.
    messages.push({
      id: id('a'),
      role: 'assistant',
      metadata: { turnId: 'last' },
      parts: [
        {
          type: 'tool-ask_user',
          toolCallId: id('c'),
          state: 'input-available',
          input: { question: '?' },
        },
      ],
    });
    dangling = true;
  }
  return { messages, dangling };
}

const seeds = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

const toolOutputs = (messages: UIMessage[]) =>
  messages.flatMap((m) =>
    m.parts.flatMap((p) =>
      'toolCallId' in p
        ? [
            {
              id: p.toolCallId,
              body: p.state === 'output-error' ? p.errorText : 'output' in p ? p.output : undefined,
              search: p.type === 'tool-tool_search',
            },
          ]
        : [],
    ),
  );

describe('property: clearing old results', () => {
  it.each(seeds(300))('seed %i gives a valid history with every call still answered', (seed) => {
    const r = rng(seed);
    const { messages } = genHistory(r, { marker: r.chance(0.3) });
    const body = messages.filter((m) => !m.parts.some((p) => p.type === 'data-compaction'));
    const snapshot = JSON.stringify(body);
    const keep = r.int(0, 8);
    const currentTurnStart = r.int(0, body.length);
    const includeCurrentTurn = r.chance(0.5);
    const out = clearOldResults(body, {
      currentTurnStart,
      keepRecentResults: keep,
      includeCurrentTurn,
    });

    expect(JSON.stringify(body)).toBe(snapshot);
    expect(findHistoryViolations(out.messages)).toEqual([]);
    expect(out.messages.map((m) => [m.id, m.role, m.parts.length])).toEqual(
      body.map((m) => [m.id, m.role, m.parts.length]),
    );

    const before = toolOutputs(body);
    const after = toolOutputs(out.messages);
    expect(after.map((a) => a.id)).toEqual(before.map((b) => b.id));
    // tool_search results are never cleared; at least `keep` ordinary results survive.
    for (const [i, a] of after.entries()) if (a.search) expect(a.body).toEqual(before[i]?.body);
    const ordinary = after.filter((a) => !a.search);
    const survivors = ordinary.filter((a) => a.body !== CLEARED_RESULT).length;
    expect(survivors).toBeGreaterThanOrEqual(Math.min(keep, ordinary.length));
    // The newest `keep` ordinary results are untouched.
    const newest = ordinary.slice(Math.max(0, ordinary.length - keep));
    for (const a of newest) expect(a.body).not.toBe(CLEARED_RESULT);
    // The current Turn is spared unless asked for.
    if (!includeCurrentTurn) {
      const spared = toolOutputs(body.slice(currentTurnStart)).filter((a) => !a.search);
      const sparedAfter = toolOutputs(out.messages.slice(currentTurnStart)).filter(
        (a) => !a.search,
      );
      expect(sparedAfter.map((a) => a.body)).toEqual(spared.map((a) => a.body));
    }
    // Clearing again changes nothing.
    const again = clearOldResults(out.messages, {
      currentTurnStart,
      keepRecentResults: keep,
      includeCurrentTurn,
    });
    expect(again.cleared).toBe(0);
    expect(out.savedTokens).toBeGreaterThanOrEqual(0);
  });
});

describe('property: clearing leaves reasoning alone', () => {
  it.each(seeds(50))('seed %i keeps every reasoning block byte for byte', (seed) => {
    const r = rng(seed);
    const { messages } = genHistory(r);
    const out = clearOldResults(messages, {
      currentTurnStart: r.int(0, messages.length),
      keepRecentResults: r.int(0, 5),
      includeCurrentTurn: r.chance(0.5),
    });
    const reasoning = (list: UIMessage[]) =>
      list.flatMap((m) => m.parts.filter((p) => p.type === 'reasoning'));
    expect(JSON.stringify(reasoning(out.messages))).toBe(JSON.stringify(reasoning(messages)));
  });
});

describe('property: where a summary cuts', () => {
  it.each(seeds(60))(
    'seed %i cuts at a Turn start or a Step, never apart a call from its result',
    (seed) => {
      const r = rng(seed);
      const { messages } = genHistory(r);
      const keepRecent = r.pick([0, 100, 1000, 5000, 20000]);
      const from = r.chance(0.5) ? 0 : r.int(0, Math.max(0, messages.length - 1));
      const cut = planCut({ body: messages, from, keepRecentTokens: keepRecent });
      if (cut === null) return;

      expect(cut).toBeGreaterThan(from);
      expect(cut).toBeLessThan(messages.length);
      const first = messages[cut] as UIMessage;
      expect(isTurnStart(first) || first.role === 'assistant').toBe(true);
      // Both halves are histories of their own: a call and its result sit in one message.
      expect(findHistoryViolations(messages.slice(from, cut))).toEqual([]);
      expect(findHistoryViolations(messages.slice(cut))).toEqual([]);
      // The kept tail holds at most keepRecent tokens, unless even the last boundary holds more.
      const tail = messages.slice(cut).reduce((n, m) => n + estimateMessageTokens(m), 0);
      if (tail > keepRecent) {
        const later = messages
          .slice(cut + 1)
          .findIndex((m) => isTurnStart(m) || m.role === 'assistant');
        expect(later).toBe(-1);
      }
      // A Turn start is preferred: if one fits, the cut is one.
      const fits = (i: number) =>
        messages.slice(i).reduce((n, m) => n + estimateMessageTokens(m), 0) <= keepRecent;
      const turnStartFits = messages.some((m, i) => i > from && isTurnStart(m) && fits(i));
      if (turnStartFits) expect(isTurnStart(first)).toBe(true);
    },
  );
});

/** The latest marker, then everything from its firstKeptMessageId, the marker left out (design §7.4). */
function assemble(stored: UIMessage[]): UIMessage[] {
  const marker = stored.findLast((m) => m.parts.some((p) => p.type === 'data-compaction'));
  if (!marker) return stored;
  const part = marker.parts[0];
  const data = compactionDataSchema.parse(part && 'data' in part ? part.data : null);
  const from = stored.findIndex((m) => m.id === data.firstKeptMessageId);
  return [marker, ...stored.slice(from).filter((m) => m !== marker)];
}

/**
 * One random Turn on a random history, with a small window so that all three levels come into
 * play. Deterministic in `seed`.
 */
async function runSeed(seed: number) {
  const r = rng(seed);
  const { messages: history } = genHistory(r, { marker: r.chance(0.3), dangling: true });
  const limits = { contextWindowTokens: 24_000, maxOutputTokensPerStep: 1_000 };

  const mainSteps = r.int(1, 5);
  const scripts: ModelStreamEvent[][] = [];
  for (let i = 0; i < mainSteps; i++) {
    const last = i === mainSteps - 1;
    const used = r.pick([500, 9_000, 16_000, 20_000, 23_000]);
    const calls = Array.from({ length: r.int(1, 3) }, (_, k) =>
      call(`new-${i}-${k}`, 'echo', { q: `${i}${k}` }),
    );
    // Now and then the model refuses the step as too long; the next script answers the resend.
    if (r.chance(0.12))
      scripts.push([{ type: 'error', code: 'context_overflow', message: 'too long' }]);
    // Sometimes it thinks first.
    const thought: ModelStreamEvent[] = r.chance(0.5)
      ? [think(`thinking it over ${seed}-${i}`)]
      : [];
    scripts.push(
      last
        ? [...thought, say(`final ${tokens(r.pick(SIZES))}`), finish('stop', usage(used, 50))]
        : [...thought, ...calls, finish('tool-calls', usage(used, 50))],
    );
  }
  const summarizer = scriptedModel(
    Array.from({ length: 12 }, () =>
      r.chance(0.2) ? [say('not a summary'), finish()] : summaryScript(),
    ),
  );
  const { model, input } = setup(scripts, {
    history,
    profile: { limits, compaction: { summary: { model: summarizer } } },
  });
  const { events, result } = await run(input);
  return { history, model, summarizer, input, events, result, limits };
}

const kinds = ({ events, result }: { events: AgentEvent[]; result: TurnResult }) =>
  events
    .flatMap((e) =>
      e.type === 'compaction'
        ? [`${e.level}:${'status' in e ? e.status : ''}:${'trigger' in e ? e.trigger : ''}`]
        : [],
    )
    .concat(result.end.reason);

const reasoningOfStored = (messages: UIMessage[]) =>
  messages.flatMap((m) =>
    m.parts.flatMap((p) =>
      p.type === 'reasoning'
        ? [JSON.stringify({ text: p.text, metadata: p.providerMetadata ?? null })]
        : [],
    ),
  );
const reasoningOfRequest = (messages: ModelMessage[]) =>
  messages.flatMap((m) =>
    m.role === 'assistant' && typeof m.content !== 'string'
      ? m.content.flatMap((c) =>
          c.type === 'reasoning'
            ? [JSON.stringify({ text: c.text, metadata: c.providerOptions ?? null })]
            : [],
        )
      : [],
  );

describe('property: whole Turns on random histories', () => {
  it('every seed sends only valid requests, stores a valid history, and reaches every path', async () => {
    const tally: Record<string, number> = {};
    for (const seed of seeds(60)) {
      const { history, model, summarizer, input, events, result, limits } = await runSeed(seed);
      for (const key of new Set(kinds({ events, result }))) {
        tally[key] = (tally[key] ?? 0) + 1;
      }

      // Whatever the Turn ended with, the model was never sent an invalid request.
      expect(result.end.reason === 'error' && result.end.code === 'invalid_history').toBe(false);
      for (const request of model.requests) {
        expect(toolPairsIntact(request.messages)).toBe(true);
        expect(request.system).toBe(input.system);
        expect(request.tools.map((t) => t.name)).toEqual(['echo', 'ask_user', 'present']);
      }
      for (const request of summarizer.requests) expect(request.tools).toEqual([]);

      // Each request extends the one before it, except where the Turn compacted.
      expect(brokenPrefixes(model.requests, events)).toEqual([]);

      // Usage: what the provider reported is exactly the steps plus the summary calls, and an
      // estimate is never mixed into it.
      expect(result.usage).toEqual(reportedUsage(events));
      const runEnd = events.at(-1);
      expect(runEnd).toMatchObject({ type: 'run_end', usage: result.usage });
      expect(runEnd?.type === 'run_end' && runEnd.estimatedUsage).toEqual(result.estimatedUsage);
      const inCompactions = estimatedInCompactions(events);
      expect(result.estimatedUsage?.inputTokens ?? 0).toBeGreaterThanOrEqual(
        inCompactions.inputTokens,
      );
      expect(result.estimatedUsage?.outputTokens ?? 0).toBeGreaterThanOrEqual(
        inCompactions.outputTokens,
      );
      // The figures the scripts gave are the only ones in `usage`: every call that finished
      // reported at most 23k input and 50 output tokens.
      const finishedCalls = stepEnds(events).length + summarizer.requests.length;
      expect(result.usage.inputTokens).toBeLessThanOrEqual(finishedCalls * 23_000);
      expect(result.usage.outputTokens).toBeLessThanOrEqual(finishedCalls * 400);

      // Reasoning is replayed as it was stored: text and provider metadata byte for byte. A
      // request holds all of it until a summary drops the oldest messages, and then the
      // reasoning it still holds is the tail of what was stored.
      const stored = [...history, input.userMessage]; // grows to everything the host stored
      let index = -1;
      let summarized = false;
      for (const event of events) {
        if (
          event.type === 'compaction' &&
          event.level === 'summary' &&
          event.status === 'applied'
        ) {
          summarized = true;
        }
        if (event.type === 'step_end') stored.push(...event.messages);
        if (event.type !== 'step_start') continue;
        index += 1;
        const expected = reasoningOfStored(stored);
        const sent = reasoningOfRequest(model.requests[index]?.messages ?? []);
        expect(sent).toEqual(expected.slice(expected.length - sent.length));
        if (!summarized) expect(sent).toEqual(expected);
      }

      // What the host stored is a valid history (a yielded question aside, which gets patched).
      const violations = findHistoryViolations(stored).filter(
        (v) => v.kind !== 'dangling_tool_call',
      );
      expect(violations).toEqual([]);

      // Each marker points at a message that exists and is a place a summary may cut.
      const markers = stored.filter((m) => m.parts.some((p) => p.type === 'data-compaction'));
      for (const marker of markers.slice(history.some((m) => m === markers[0]) ? 1 : 0)) {
        const part = marker.parts[0];
        const data = compactionDataSchema.parse(part && 'data' in part ? part.data : null);
        const at = stored.findIndex((m) => m.id === data.firstKeptMessageId);
        expect(at).toBeGreaterThanOrEqual(0);
        const kept = stored[at] as UIMessage;
        expect(isTurnStart(kept) || kept.role === 'assistant').toBe(true);
        expect(kept.parts.some((p) => p.type === 'data-compaction')).toBe(false);
        // Tools only ever stay activated: the earlier list is kept, and none is invented.
        const earlier = history[0] && compactionOf(history[0]);
        const allowed = new Set([...(earlier?.activatedTools ?? []), ...activatedToolsIn(stored)]);
        for (const name of data.activatedTools) expect(allowed.has(name)).toBe(true);
        for (const name of earlier?.activatedTools ?? [])
          expect(data.activatedTools).toContain(name);
      }

      // The next Turn, on the history the host assembles from what it stored, is valid too.
      const assembled = assemble(stored);
      expect(
        findHistoryViolations(assembled).filter((v) => v.kind !== 'dangling_tool_call'),
      ).toEqual([]);
      const next = setup([[say('next'), finish()]], {
        history: assembled,
        profile: { limits, compaction: { summary: { model: scriptedModel([]) } } },
      });
      const after = await run(next.input);
      expect(
        after.result.end.reason === 'error' && after.result.end.code === 'invalid_history',
      ).toBe(false);
      for (const request of next.model.requests)
        expect(toolPairsIntact(request.messages)).toBe(true);
    }

    for (const key of [
      'clear_old_results::',
      'summary:applied:threshold',
      'summary:failed:threshold',
      'summary:applied:reactive',
      'summary:failed:reactive',
      'completed',
      'error',
    ]) {
      expect(tally[key] ?? 0, key).toBeGreaterThanOrEqual(1);
    }
  });
});
