import { describe, expect, it } from 'vitest';
import {
  callSignature,
  DEFAULT_LOOP_GUARD,
  LoopGuard,
  type RecordedCall,
  resolveLoopGuard,
} from './loop-guard';
import { detectReplyLoop, ReplyLoopGuard } from './reply-loop-guard';

const call = (
  toolName: string,
  input: unknown = {},
  content = 'ok',
  isError = false,
): RecordedCall => ({
  toolName,
  input,
  result: { content, isError },
});

function guard(config = {}) {
  return new LoopGuard(resolveLoopGuard(config));
}

/** Records one call at a time and returns the verdict after each. */
function feed(g: LoopGuard, calls: RecordedCall[]) {
  return calls.map((c) => {
    g.record([c]);
    return g.evaluate();
  });
}

describe('callSignature', () => {
  it('ignores the order of keys, at any depth', () => {
    const a = callSignature(call('t', { a: 1, b: { x: 1, y: [{ p: 1, q: 2 }] } }));
    const b = callSignature(call('t', { b: { y: [{ q: 2, p: 1 }], x: 1 }, a: 1 }));
    expect(a).toBe(b);
  });

  it('tells apart the tool, the arguments, the result and whether it failed', () => {
    const base = callSignature(call('t', { a: 1 }, 'ok'));
    expect(callSignature(call('u', { a: 1 }, 'ok'))).not.toBe(base);
    expect(callSignature(call('t', { a: 2 }, 'ok'))).not.toBe(base);
    expect(callSignature(call('t', { a: 1 }, 'other'))).not.toBe(base);
    expect(callSignature(call('t', { a: 1 }, 'ok', true))).not.toBe(base);
  });

  it('keeps array order significant', () => {
    expect(callSignature(call('t', { a: [1, 2] }))).not.toBe(
      callSignature(call('t', { a: [2, 1] })),
    );
  });
});

describe('LoopGuard', () => {
  const A = call('a');
  const B = call('b');
  const C = call('c');

  it('warns at 3, warns harder at 5 and stops at 8 identical calls in a row', () => {
    const verdicts = feed(guard(), Array(8).fill(A));
    expect(verdicts.map((v) => v.kind)).toEqual([
      'ok',
      'ok',
      'warn',
      'ok',
      'warn',
      'ok',
      'ok',
      'stop',
    ]);
    expect(verdicts[2]).toMatchObject({ level: 1, count: 3, period: 1, toolName: 'a' });
    expect(verdicts[4]).toMatchObject({ level: 2, count: 5 });
    expect(verdicts[7]).toMatchObject({ count: 8 });
  });

  it('does not count calls whose result differs, or whose arguments differ', () => {
    const polled = Array.from({ length: 12 }, (_, i) => call('poll', {}, `progress ${i}`));
    expect(feed(guard(), polled).every((v) => v.kind === 'ok')).toBe(true);
    const varied = Array.from({ length: 12 }, (_, i) => call('read', { id: i }, 'same'));
    expect(feed(guard(), varied).every((v) => v.kind === 'ok')).toBe(true);
  });

  it('counts the same failure repeated, since the result is the same', () => {
    const failing = call('t', { a: 1 }, 'boom', true);
    expect(feed(guard(), Array(3).fill(failing)).at(-1)).toMatchObject({ kind: 'warn', count: 3 });
  });

  it('resets when another call comes in between', () => {
    expect(feed(guard(), [A, A, B, A, A]).every((v) => v.kind === 'ok')).toBe(true);
  });

  it('spots a cycle of two calls only after it has gone round several times', () => {
    const verdicts = feed(guard(), [A, B, A, B, A, B]);
    expect(verdicts.slice(0, 5).every((v) => v.kind === 'ok')).toBe(true);
    expect(verdicts[5]).toMatchObject({ kind: 'warn', level: 1, count: 3, period: 2 });
  });

  it('does not take one round trip, or two, for a loop', () => {
    expect(feed(guard(), [A, B]).every((v) => v.kind === 'ok')).toBe(true);
    expect(feed(guard(), [A, B, A, B]).every((v) => v.kind === 'ok')).toBe(true);
  });

  it('stops a cycle of three after 8 rounds', () => {
    const cycle = Array.from({ length: 24 }, (_, i) => [A, B, C][i % 3] as RecordedCall);
    const verdicts = feed(guard(), cycle);
    expect(verdicts.findIndex((v) => v.kind === 'stop')).toBe(23);
    expect(verdicts[23]).toMatchObject({ count: 8, period: 3 });
  });

  it('ignores cycles longer than maxCycleLength', () => {
    const D = call('d');
    const E = call('e');
    const cycle = Array.from({ length: 40 }, (_, i) => [A, B, C, D, E][i % 5] as RecordedCall);
    expect(feed(guard(), cycle).every((v) => v.kind === 'ok')).toBe(true);
    const longer = guard({ maxCycleLength: 5 });
    expect(feed(longer, cycle).some((v) => v.kind === 'stop')).toBe(true);
  });

  it('prefers the shortest cycle when a run fits several', () => {
    const verdicts = feed(guard(), Array(6).fill(A));
    expect(verdicts[2]).toMatchObject({ kind: 'warn', period: 1, count: 3 });
  });

  it('warns each level once per run, and again for a later run', () => {
    const g = guard();
    const kinds = feed(g, [A, A, A, A, B, A, A, A]).map((v) => v.kind);
    expect(kinds).toEqual(['ok', 'ok', 'warn', 'ok', 'ok', 'ok', 'ok', 'warn']);
  });

  it('reports only the strongest level when one step jumps over the first', () => {
    const g = guard();
    for (let i = 0; i < 5; i++) g.record([A]);
    expect(g.evaluate()).toMatchObject({ kind: 'warn', level: 2, count: 5 });
    expect(g.evaluate()).toEqual({ kind: 'ok' });
  });

  it('counts identical calls made together in one step once', () => {
    const g = guard();
    g.record([A, A, A, A, A, A, A, A]);
    expect(g.evaluate()).toEqual({ kind: 'ok' });
    // It takes later steps to repeat: three steps of it are what warns.
    g.record([A, A]);
    expect(g.evaluate()).toEqual({ kind: 'ok' });
    g.record([A, A, A]);
    expect(g.evaluate()).toMatchObject({ kind: 'warn', level: 1, count: 3 });
  });

  it('needs eight steps of parallel repeats to stop, not one', () => {
    const g = guard();
    const verdicts = Array.from({ length: 8 }, () => {
      g.record(Array(4).fill(A));
      return g.evaluate().kind;
    });
    expect(verdicts).toEqual(['ok', 'ok', 'warn', 'ok', 'warn', 'ok', 'ok', 'stop']);
  });

  it('keeps the order of the different calls of one step', () => {
    const g = guard();
    for (let i = 0; i < 3; i++) g.record([A, B, A]);
    expect(g.evaluate()).toMatchObject({ kind: 'warn', count: 3, period: 2 });
  });

  it('takes thresholds from the host', () => {
    const verdicts = feed(guard({ warnAt: 2, strongWarnAt: 3, stopAt: 4 }), Array(4).fill(A));
    expect(verdicts.map((v) => v.kind)).toEqual(['ok', 'warn', 'warn', 'stop']);
  });

  it('keeps only a bounded window of history', () => {
    const g = guard();
    for (let i = 0; i < 1_000; i++) g.record([call('t', { i })]);
    expect(g.evaluate()).toEqual({ kind: 'ok' });
  });
});

describe('resolveLoopGuard', () => {
  it('fills in the defaults', () => {
    expect(resolveLoopGuard(undefined)).toEqual(DEFAULT_LOOP_GUARD);
    expect(resolveLoopGuard({ stopAt: 10 })).toEqual({ ...DEFAULT_LOOP_GUARD, stopAt: 10 });
  });

  it.each([
    { warnAt: 1 },
    { warnAt: 5, strongWarnAt: 5 },
    { stopAt: 4 },
    { warnAt: 2.5 },
    { maxCycleLength: 0 },
    { stopAt: Number.NaN },
    { ignoreTools: [''] },
    { resetTools: [123 as unknown as string] },
  ])('rejects %j', (config) => {
    expect(() => resolveLoopGuard(config)).toThrow('Invalid loopGuard');
  });
});

describe('LoopGuard enhanced features (P1-5)', () => {
  it('observes beforeToolCall denials even when the model tweaks input arguments', () => {
    const g = guard();
    const denied = (i: number): RecordedCall => ({
      toolName: 'forbidden',
      input: { attempt: i },
      result: { content: '工具 forbidden 的调用被拒绝：后台禁止调用', isError: true },
      denied: true,
    });
    const verdicts = Array.from({ length: 8 }, (_, i) => {
      g.record([denied(i)]);
      return g.evaluate();
    });
    expect(verdicts.map((v) => v.kind)).toEqual([
      'ok',
      'ok',
      'warn',
      'ok',
      'warn',
      'ok',
      'ok',
      'stop',
    ]);
    expect(verdicts[7]).toMatchObject({ kind: 'stop', toolName: 'forbidden', count: 8 });
  });

  it('skips ignoreTools without breaking streaks, but still catches them if denied by a hook', () => {
    const g = guard({ ignoreTools: ['todo_update'] });
    const A = call('read', { id: 1 }, 'same');
    const todo = call('todo_update', { items: [] }, 'updated');

    // Repeating an ignored tool never warns.
    expect(feed(g, Array(10).fill(todo)).every((v) => v.kind === 'ok')).toBe(true);

    // Interleaving an ignored tool does not reset or mask an underlying loop on `read`.
    g.record([A]);
    expect(g.evaluate().kind).toBe('ok');
    g.record([todo]);
    expect(g.evaluate().kind).toBe('ok');
    g.record([A]);
    expect(g.evaluate().kind).toBe('ok');
    g.record([A]);
    expect(g.evaluate()).toMatchObject({ kind: 'warn', level: 1, toolName: 'read', count: 3 });

    // If an ignored tool IS denied by beforeToolCall, it is NOT ignored.
    const deniedTodo: RecordedCall = {
      ...todo,
      result: { content: 'denied', isError: true },
      denied: true,
    };
    expect(
      feed(guard({ ignoreTools: ['todo_update'] }), Array(3).fill(deniedTodo)).at(-1),
    ).toMatchObject({
      kind: 'warn',
      toolName: 'todo_update',
      count: 3,
    });
  });

  it('resets loop history on successful resetTools calls and via reset(), but not on error/denied calls', () => {
    const g = guard({ resetTools: ['wait'] });
    const A = call('poll', {}, 'pending');
    const okWait = call('wait', { ms: 1000 }, 'waited', false);
    const errWait = call('wait', { ms: 1000 }, 'failed', true);

    g.record([A]);
    g.record([A]);
    g.record([okWait]); // resets window
    expect(g.evaluate().kind).toBe('ok');
    g.record([A]);
    expect(g.evaluate().kind).toBe('ok');
    g.record([A]);
    expect(g.evaluate().kind).toBe('ok');
    g.record([A]);
    expect(g.evaluate()).toMatchObject({ kind: 'warn', level: 1, count: 3 });

    // Failed resetTool does NOT reset.
    const g2 = guard({ resetTools: ['wait'] });
    expect(feed(g2, [errWait, errWait, errWait]).at(-1)).toMatchObject({ kind: 'warn', count: 3 });

    // Explicit reset() clears everything.
    g.reset();
    expect(feed(g, [A, A]).every((v) => v.kind === 'ok')).toBe(true);
  });
});

describe('ReplyLoopGuard (P1-5)', () => {
  it('catches 256-unit sentence loops with <= 16 distinct units across English, Chinese and mixed punctuation', () => {
    const enLoop = Array.from({ length: 260 }, (_, i) => `Let me check item ${i % 4}. `).join('');
    expect(detectReplyLoop(enLoop)).toMatchObject({ kind: 'repeated_units', window: 256 });

    const zhLoop = Array.from({ length: 260 }, (_, i) => `我再确认一下第${i % 3}条！`).join('');
    expect(detectReplyLoop(zhLoop)).toMatchObject({ kind: 'repeated_units', window: 256 });

    // Streaming delta by delta trips as soon as the 256th unit lands.
    const guardStream = new ReplyLoopGuard();
    let hit = null;
    for (let i = 0; i < 260; i++) {
      hit = guardStream.push(`重复句${i % 2}。`);
      if (hit) break;
    }
    expect(hit).toEqual({ kind: 'repeated_units', window: 256, distinct: 2 });
  });

  it('catches 3x4096 run-on low-diversity loops for English, Chinese, and Emoji without sentence breaks', () => {
    const zhRunOn = '好的，'.repeat(4500);
    expect(detectReplyLoop(zhRunOn)).toMatchObject({ kind: 'run_on_low_diversity', units: 3 });

    const emojiRunOn = '😀😂'.repeat(4000);
    expect(detectReplyLoop(emojiRunOn)).toMatchObject({ kind: 'run_on_low_diversity', units: 3 });

    const enRunOn = 'wait now '.repeat(1500);
    expect(detectReplyLoop(enRunOn)).toMatchObject({ kind: 'run_on_low_diversity', units: 3 });
  });

  it('does not false-positive on normal diverse long prose in Chinese or English', () => {
    const diverseSentences = Array.from(
      { length: 400 },
      (_, i) => `第${i}镜：雨夜街口出现新角色编号${i}，镜头缓缓推进。`,
    ).join('\n');
    expect(detectReplyLoop(diverseSentences)).toBeNull();

    // Long comma-separated Chinese prose (> 3 * 4096 chars) with diverse characters
    const diverseRunOn = Array.from({ length: 16_000 }, (_, i) =>
      String.fromCharCode(0x4e00 + (i % 500)),
    ).join('');
    expect(detectReplyLoop(diverseRunOn)).toBeNull();
  });
});
