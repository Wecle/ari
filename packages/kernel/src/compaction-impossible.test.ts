import { beforeEach, describe, expect, it, vi } from 'vitest';
import { planCut } from './compaction';
import { run, setup, text } from './testing/harness';
import { tokens } from './testing/histories';
import { call, finish, say, scriptedModel, usage } from './testing/scripted-model';

vi.mock('./compaction', async (importOriginal) => {
  const original = await importOriginal<typeof import('./compaction')>();
  return { ...original, planCut: vi.fn(original.planCut) };
});

/** A 24k window: level 3 starts at 19400 tokens. */
const LIMITS = { contextWindowTokens: 24_000, maxOutputTokensPerStep: 1_000 };
const OVERFLOW = {
  reason: 'error',
  code: 'context_overflow',
  message: '当前这一轮的内容本身已超过模型窗口，无法压缩。',
} as const;

const build = (scripts: Parameters<typeof setup>[0], size: number) => {
  const summarizer = scriptedModel([]);
  const built = setup(scripts, {
    userMessage: text('u1', 'user', tokens(size)),
    profile: { limits: LIMITS, compaction: { summary: { model: summarizer } } },
  });
  return { ...built, summarizer };
};

beforeEach(() => {
  vi.mocked(planCut).mockClear();
});

describe('a Turn that cannot be cut (design §7.3)', () => {
  it('ends with context_overflow, without a request, when the Turn alone is over the window', async () => {
    const { model, summarizer, input } = build([[say('never'), finish()]], 24_500);
    const { events, result } = await run(input);
    expect(result.end).toEqual(OVERFLOW);
    expect(model.requests).toHaveLength(0);
    expect(summarizer.requests).toHaveLength(0);
    expect(events.map((e) => e.type)).toEqual(['run_start', 'run_end']);
  });

  it('ends when the next answer might not fit, not merely because a summary is due', async () => {
    // Window 24000, answer room 1000: about 22500 tokens of messages still fit, 23200 do not.
    const fits = build([[say('ok'), finish()]], 22_500);
    expect((await run(fits.input)).result.end).toEqual({ reason: 'completed' });
    const over = build([[say('never'), finish()]], 23_200);
    expect((await run(over.input)).result.end).toEqual(OVERFLOW);
  });

  it('goes on with the step when it is over the summary threshold but still fits', async () => {
    const { model, summarizer, input } = build([[say('ok'), finish()]], 20_000);
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(model.requests).toHaveLength(1);
    expect(summarizer.requests).toHaveLength(0);
  });

  it('does not look for a cut again until the history has grown', async () => {
    // Step 1 finds no cut and goes on. The provider then refuses it as too long, and the reactive
    // summary has the very same history to cut: it is not planned a second time.
    const { input } = build(
      [[{ type: 'error', code: 'context_overflow', message: 'too long' }]],
      20_000,
    );
    const { result } = await run(input);
    expect(result.end).toMatchObject({ reason: 'error', code: 'context_overflow' });
    expect(planCut).toHaveBeenCalledTimes(1);
  });

  it('looks again once the Turn has added to the history', async () => {
    const { model, input } = build(
      [
        [call('c1', 'echo', { q: 'a' }), finish('tool-calls', usage(20_500, 100))],
        [say('done'), finish('stop', usage(20_700, 10))],
      ],
      20_000,
    );
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(model.requests).toHaveLength(2);
    expect(planCut).toHaveBeenCalledTimes(2);
  });
});
