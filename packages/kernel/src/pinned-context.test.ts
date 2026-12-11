import type { UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import {
  CLEARED_CONTEXT,
  carriedPinnedContexts,
  clearOldResults,
  compactionOf,
  pinnedContextsInView,
} from './compaction';
import { assertValidHistory, findHistoryViolations, toModelMessages } from './messages';
import { compactionDataSchema, contextDataSchema } from './parts';
import { step, user, withContext } from './testing/histories';
import { marker, pinned, pinnedUser } from './testing/pinned';
import { estimateMessageTokens } from './tokens';

const opts = { currentTurnStart: 2, keepRecentResults: 5, includeCurrentTurn: false };

describe('pin on data-context', () => {
  it('is optional, and is checked when present', () => {
    expect(contextDataSchema.safeParse({ text: 'a' }).success).toBe(true);
    expect(
      contextDataSchema.safeParse({ text: 'a', pin: { key: 'k', version: 'v1' } }).success,
    ).toBe(true);
    for (const pin of [
      { key: '', version: 'v' },
      { key: 'k', version: '' },
      { key: 'k'.repeat(65), version: 'v' },
      { key: 'k', version: 'v'.repeat(129) },
      { key: 'k' },
      'k',
    ]) {
      expect(contextDataSchema.safeParse({ text: 'a', pin }).success).toBe(false);
    }
    expect(
      contextDataSchema.safeParse({
        text: 'a',
        pin: { key: 'k'.repeat(64), version: 'v'.repeat(128) },
      }).success,
    ).toBe(true);
  });

  it('is a violation in stored history when malformed', () => {
    const bad: UIMessage = {
      id: 'u1',
      role: 'user',
      parts: [
        { type: 'data-context', data: { text: 'a', pin: { key: '' } } },
        { type: 'text', text: 'hi' },
      ],
    };
    expect(findHistoryViolations([bad])).toEqual([
      { kind: 'invalid_data_part', messageId: 'u1', partType: 'data-context' },
    ]);
  });

  it('keeps an old marker without pinned contexts valid and unchanged', () => {
    const old = { summary: 'S', firstKeptMessageId: 'k', activatedTools: [] };
    expect(compactionDataSchema.parse(old)).toEqual(old);
  });
});

describe('level 2 leaves pinned context alone', () => {
  it('keeps a pinned part of an earlier Turn verbatim and clears the unpinned one next to it', () => {
    const pin = pinned('doc', 'v1', 'PINNED TEXT');
    const messages: UIMessage[] = [
      {
        id: 'u1',
        role: 'user',
        parts: [
          { type: 'data-context', data: { text: '易变的上下文' } },
          pin,
          { type: 'text', text: 'q1' },
        ],
      },
      step('a1', 't1', { text: 'a' }),
      withContext('u2', '当前', 'q2'),
    ];
    const { messages: out, cleared } = clearOldResults(messages, opts);
    expect(cleared).toBe(1);
    expect(out[0]?.parts[0]).toEqual({ type: 'data-context', data: { text: CLEARED_CONTEXT } });
    expect(out[0]?.parts[1]).toBe(pin);
    expect(() => assertValidHistory(out)).not.toThrow();
  });

  it('does not count a pinned part as something it saved', () => {
    const plain = [user('u1', 'q'), step('a1', 't1', { text: 'a' }), user('u2', 'q')];
    const withPin = [
      pinnedUser('u1', [pinned('doc', 'v1', 'x'.repeat(5000))], 'q'),
      plain[1] as UIMessage,
      plain[2] as UIMessage,
    ];
    const result = clearOldResults(withPin, opts);
    expect(result.cleared).toBe(0);
    expect(result.savedTokens).toBe(0);
    expect(result.messages[0]).toBe(withPin[0]);
  });

  it('counts only the unpinned part toward what it saved', () => {
    const body = 'y'.repeat(900);
    const unpinnedOnly = [
      withContext('u1', body, 'q'),
      step('a1', 't1', { text: 'a' }),
      user('u2', 'q'),
    ];
    const both = [
      {
        id: 'u1',
        role: 'user',
        parts: [
          { type: 'data-context', data: { text: body } },
          pinned('doc', 'v1', 'x'.repeat(5000)),
          { type: 'text', text: 'q' },
        ],
      } as UIMessage,
      unpinnedOnly[1] as UIMessage,
      unpinnedOnly[2] as UIMessage,
    ];
    const a = clearOldResults(unpinnedOnly, opts);
    const b = clearOldResults(both, opts);
    expect(b.cleared).toBe(1);
    expect(a.cleared).toBe(1);
    // The 5000 chars of the pinned part would have shown up here had it been cleared.
    expect(
      estimateMessageTokens(both[0] as UIMessage) -
        estimateMessageTokens(unpinnedOnly[0] as UIMessage),
    ).toBeGreaterThan(1000);
    expect(b.savedTokens).toBe(a.savedTokens);
  });
});

describe('pinnedContextsInView', () => {
  it('is empty when nothing is pinned', () => {
    expect(pinnedContextsInView([])).toEqual(new Map());
    expect(pinnedContextsInView([withContext('u1', 'ctx', 'q'), marker('m', 'u1')])).toEqual(
      new Map(),
    );
  });

  it('reads the versions in the marker, then lets later messages override them', () => {
    const view: UIMessage[] = [
      marker('m', 'k1', [
        { key: 'a', version: 'a1', text: 'A1' },
        { key: 'b', version: 'b1', text: 'B1' },
      ]),
      pinnedUser('k1', [pinned('a', 'a2', 'A2')]),
      step('k2', 't', { text: 'x' }),
    ];
    expect(pinnedContextsInView(view)).toEqual(
      new Map([
        ['a', 'a2'],
        ['b', 'b1'],
      ]),
    );
  });

  it('takes the last one when a key occurs several times after the marker', () => {
    const view: UIMessage[] = [
      pinnedUser('k1', [pinned('a', 'a1', 'A1')]),
      pinnedUser('k2', [pinned('a', 'a2', 'A2'), pinned('a', 'a3', 'A3')]),
      pinnedUser('k3', [pinned('b', 'b1', 'B1')]),
    ];
    expect(pinnedContextsInView(view)).toEqual(
      new Map([
        ['a', 'a3'],
        ['b', 'b1'],
      ]),
    );
  });

  it('treats a removal as an ordinary version and lets a newer one follow it', () => {
    expect(
      pinnedContextsInView([
        pinnedUser('k1', [pinned('a', 'a1', 'A1')]),
        pinnedUser('k2', [pinned('a', 'removed', '<x removed></x>')]),
      ]).get('a'),
    ).toBe('removed');
    expect(
      pinnedContextsInView([
        pinnedUser('k1', [pinned('a', 'removed', 'R')]),
        pinnedUser('k2', [pinned('a', 'a2', 'A2')]),
      ]).get('a'),
    ).toBe('a2');
  });

  it('ignores unpinned and malformed parts', () => {
    const view: UIMessage[] = [
      withContext('u1', 'plain', 'q'),
      {
        id: 'u2',
        role: 'user',
        parts: [
          { type: 'data-context', data: { text: 'bad', pin: { key: 'a' } } },
          { type: 'text', text: 'q' },
        ],
      },
    ];
    expect(pinnedContextsInView(view)).toEqual(new Map());
  });
});

describe('carriedPinnedContexts', () => {
  const previous = compactionOf(
    marker('m0', 'x', [
      { key: 'a', version: 'a0', text: 'A0' },
      { key: 'c', version: 'c0', text: 'C0' },
    ]),
  );

  it('carries the newest of each key in the part that is cut away', () => {
    const compacted = [
      pinnedUser('u1', [pinned('a', 'a1', 'A1')]),
      step('s1', 't', { text: 'x' }),
      pinnedUser('u2', [pinned('a', 'a2', 'A2'), pinned('b', 'b1', 'B1')]),
    ];
    expect(carriedPinnedContexts({ previous: null, compacted, kept: [] })).toEqual([
      { key: 'a', version: 'a2', text: 'A2' },
      { key: 'b', version: 'b1', text: 'B1' },
    ]);
  });

  it('does not carry a key the kept part already has, whatever its version', () => {
    const compacted = [pinnedUser('u1', [pinned('a', 'a2', 'A2'), pinned('b', 'b1', 'B1')])];
    const kept = [pinnedUser('u9', [pinned('a', 'a3', 'A3')])];
    expect(carriedPinnedContexts({ previous: null, compacted, kept })).toEqual([
      { key: 'b', version: 'b1', text: 'B1' },
    ]);
  });

  it('keeps what the previous marker carried unless it was replaced or the kept part has it', () => {
    const compacted = [pinnedUser('u1', [pinned('a', 'a1', 'A1')])];
    expect(carriedPinnedContexts({ previous, compacted, kept: [] })).toEqual([
      { key: 'a', version: 'a1', text: 'A1' },
      { key: 'c', version: 'c0', text: 'C0' },
    ]);
    expect(
      carriedPinnedContexts({
        previous,
        compacted,
        kept: [pinnedUser('u9', [pinned('c', 'c1', 'C1')])],
      }),
    ).toEqual([{ key: 'a', version: 'a1', text: 'A1' }]);
  });

  it('is empty when no pinned part was cut away', () => {
    expect(
      carriedPinnedContexts({
        previous: null,
        compacted: [withContext('u1', 'plain', 'q')],
        kept: [],
      }),
    ).toEqual([]);
  });

  it('ignores a pinned part that is not valid', () => {
    const bad: UIMessage = {
      id: 'u1',
      role: 'user',
      parts: [
        { type: 'data-context', data: { text: '', pin: { key: 'a', version: 'v' } } },
        { type: 'text', text: 'q' },
      ],
    };
    expect(carriedPinnedContexts({ previous: null, compacted: [bad], kept: [] })).toEqual([]);
  });
});

describe('the marker in the model messages', () => {
  it('renders the summary, then each pinned content as its own <system-context>, in order', async () => {
    const messages = await toModelMessages([
      marker(
        'm',
        'k1',
        [
          { key: 'a', version: 'a2', text: 'TEXT A' },
          { key: 'b', version: 'b1', text: 'TEXT B' },
        ],
        'SUMMARY',
      ),
      user('k1', 'kept'),
    ]);
    expect(messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: '[此前对话的摘要]\nSUMMARY' },
          { type: 'text', text: '<system-context>\nTEXT A\n</system-context>' },
          { type: 'text', text: '<system-context>\nTEXT B\n</system-context>' },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: 'kept' }] },
    ]);
  });

  it('renders a marker without pinned contexts exactly as before', async () => {
    const messages = await toModelMessages([marker('m', 'k1', [], 'SUMMARY'), user('k1', 'kept')]);
    expect(messages[0]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: '[此前对话的摘要]\nSUMMARY' }],
    });
  });

  it('is byte-identical on every later request', async () => {
    const view = [
      marker('m', 'k1', [{ key: 'a', version: 'a1', text: 'TEXT A' }]),
      user('k1', 'kept'),
    ];
    const once = JSON.stringify(await toModelMessages(view));
    expect(JSON.stringify(await toModelMessages(structuredClone(view)))).toBe(once);
  });

  it('counts the pinned texts of a marker in its size', () => {
    const bare = estimateMessageTokens(marker('m1', 'k', []));
    const carrying = estimateMessageTokens(
      marker('m2', 'k', [{ key: 'a', version: 'v', text: 'z'.repeat(3000) }]),
    );
    expect(carrying - bare).toBeGreaterThanOrEqual(1000);
  });
});
