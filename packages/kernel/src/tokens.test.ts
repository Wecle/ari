import type { ProviderMetadata } from 'ai';
import { describe, expect, it } from 'vitest';
import { step, tokens, user } from './testing/histories';
import {
  addUsage,
  estimateAbandonedCallUsage,
  estimateMessagesTokens,
  estimateMessageTokens,
  estimateRequestTokens,
  estimateTextTokens,
  fileTokensMetadata,
  IMAGE_TOKENS,
  mayHaveBeenBilled,
  OTHER_FILE_TOKENS,
  zeroUsage,
} from './tokens';

describe('estimateTextTokens', () => {
  it('counts Chinese as 1.05 tokens a character and ASCII as a third', () => {
    expect(estimateTextTokens('')).toBe(0);
    expect(estimateTextTokens('中'.repeat(100))).toBe(105);
    expect(estimateTextTokens('a'.repeat(99))).toBe(33);
    expect(estimateTextTokens('中文abc')).toBe(Math.ceil(2 * 1.05 + 3 / 3));
  });

  it('counts CJK punctuation, kana, hangul and fullwidth forms as CJK, and emoji dearly', () => {
    expect(estimateTextTokens('，。！')).toBe(Math.ceil(3 * 1.05));
    expect(estimateTextTokens('かな한글')).toBe(Math.ceil(4 * 1.05));
    expect(estimateTextTokens('😀')).toBe(2);
    expect(estimateTextTokens('é')).toBe(1);
  });

  it('is higher for Chinese than for the same number of ASCII characters', () => {
    expect(estimateTextTokens('中'.repeat(30))).toBeGreaterThan(estimateTextTokens('a'.repeat(30)));
  });
});

describe('estimateTextTokens on dense ASCII', () => {
  const sample = {
    hex: 'deadbeef0123456789abcdef0123456789abcdef',
    uuid: '3f2b8c1e-9a4d-4e7b-8c55-0d1f2a3b4c5d',
    base64: 'aGVsbG8gd29ybGQsIHRoaXMgaXMgYSBiYXNlNjQgYmxvYg==',
    id: 'node_01HZXK3Q9T7M2V8N4B6C1D5F0G',
    url: 'https://example.com/assets/12345/preview.png?x=1&y=2',
  };

  it.each(Object.entries(sample))('counts about two characters a token for %s', (_name, value) => {
    expect(estimateTextTokens(value)).toBe(Math.ceil(value.length / 2));
  });

  it('counts compact JSON about two characters a token, more than prose of the same length', () => {
    const json = JSON.stringify({ nodeId: 'a1b2c3', ids: [1, 2, 3], ok: true, name: 'x' });
    expect(estimateTextTokens(json)).toBeGreaterThanOrEqual(Math.floor(json.length / 2.2));
    const prose = 'the quick brown fox jumps over the lazy dog and keeps running far away';
    expect(estimateTextTokens(prose)).toBe(Math.ceil(prose.length / 3));
  });

  it('does not make ordinary words with a comma or a dot dense', () => {
    expect(estimateTextTokens('Hello, world. Goodbye, moon!')).toBe(
      Math.ceil('Hello, world. Goodbye, moon!'.length / 3),
    );
  });

  it('treats a run only when it is long enough, and each run of a string on its own', () => {
    expect(estimateTextTokens('c1')).toBe(1);
    expect(estimateTextTokens('a1b2c3d')).toBe(Math.ceil(7 / 3));
    expect(estimateTextTokens('a1b2c3d4')).toBe(4);
    expect(estimateTextTokens(`hello ${sample.hex} world`)).toBe(
      Math.ceil(6 / 3 + sample.hex.length / 2 + 6 / 3),
    );
  });

  it('keeps Chinese at 1.05 and counts Chinese next to ids separately', () => {
    expect(estimateTextTokens(`节点${sample.id}`)).toBe(Math.ceil(2 * 1.05 + sample.id.length / 2));
    expect(estimateTextTokens('中'.repeat(10))).toBe(Math.ceil(10 * 1.05));
  });

  it('prices an image at 3700 tokens and any other file at 500', () => {
    const file = (mediaType: string) => ({
      id: 'f',
      role: 'user' as const,
      parts: [{ type: 'file' as const, mediaType, url: 'x' }],
    });
    expect(estimateMessageTokens(file('image/png'))).toBeGreaterThanOrEqual(IMAGE_TOKENS);
    expect(IMAGE_TOKENS).toBe(3700);
    expect(estimateMessageTokens(file('application/pdf'))).toBeLessThan(IMAGE_TOKENS);
    expect(estimateMessageTokens(file('application/pdf'))).toBeGreaterThanOrEqual(
      OTHER_FILE_TOKENS,
    );
  });

  it('prices a file part by the tokens its host said it will cost, not by its media type', () => {
    const file = (providerMetadata?: ProviderMetadata) => ({
      id: 'f',
      role: 'user' as const,
      parts: [
        {
          type: 'file' as const,
          mediaType: 'text/plain',
          url: 'asset:x',
          ...(providerMetadata ? { providerMetadata } : {}),
        },
      ],
    });
    const plain = estimateMessageTokens(file());
    expect(estimateMessageTokens({ ...file(), parts: [] })).toBeLessThan(plain);
    expect(plain - estimateMessageTokens({ ...file(), parts: [] })).toBe(OTHER_FILE_TOKENS);
    const hinted = estimateMessageTokens({
      ...file(),
      parts: file(fileTokensMetadata(12_345)).parts,
    });
    expect(hinted - estimateMessageTokens({ ...file(), parts: [] })).toBe(12_345);
    // a hint that is not a number is ignored
    expect(estimateMessageTokens(file({ agentKernel: { tokens: 'many' } }))).toBe(plain);
  });
});

describe('mayHaveBeenBilled', () => {
  it('charges anything that streamed before it failed', () => {
    for (const end of [
      'rate_limit',
      'server',
      'auth',
      'invalid_request',
      'context_overflow',
      'unknown',
      'threw',
    ] as const) {
      expect(mayHaveBeenBilled(true, end)).toBe(true);
    }
  });

  it('charges a dropped connection, an idle timeout and an abort even when nothing streamed', () => {
    for (const end of ['transport', 'timeout', 'idle_timeout', 'aborted', 'closed'] as const) {
      expect(mayHaveBeenBilled(false, end)).toBe(true);
    }
  });

  it('does not charge a refusal that arrived before any output', () => {
    for (const end of [
      'rate_limit',
      'server',
      'auth',
      'invalid_request',
      'context_overflow',
      'unknown',
      'threw',
    ] as const) {
      expect(mayHaveBeenBilled(false, end)).toBe(false);
    }
  });
});

describe('estimateMessageTokens', () => {
  it('grows with every kind of content and is cached per message object', () => {
    const plain = user('u', 'hi');
    const withTool = step('a', 't', { tools: [{ id: 'c1', output: tokens(100) }] });
    expect(estimateMessageTokens(withTool)).toBeGreaterThan(100);
    expect(estimateMessageTokens(withTool)).toBe(estimateMessageTokens(withTool));
    expect(estimateMessagesTokens([plain, withTool])).toBe(
      estimateMessageTokens(plain) + estimateMessageTokens(withTool),
    );
  });

  it('prices thinking blocks according to reasoningReplay', () => {
    const encrypted = step('a1', 't1', { reasoning: tokens(500), text: 'ok' });
    const plaintext = {
      id: 'a2',
      role: 'assistant' as const,
      parts: [
        { type: 'reasoning' as const, text: tokens(500), state: 'done' as const },
        { type: 'text' as const, text: 'ok', state: 'done' as const },
      ],
    };
    expect(estimateMessageTokens(encrypted)).toBeGreaterThanOrEqual(500);
    expect(estimateMessageTokens(plaintext)).toBeGreaterThanOrEqual(500);
    // encrypted_only ignores plaintext reasoning without providerMetadata, keeps encrypted ones
    expect(estimateMessageTokens(plaintext, { reasoning: 'encrypted_only' })).toBeLessThan(50);
    expect(
      estimateMessageTokens(encrypted, { reasoning: 'encrypted_only' }),
    ).toBeGreaterThanOrEqual(500);
    expect(estimateMessageTokens(encrypted, { reasoning: 'none' })).toBeLessThan(50);
    // current_turn strips earlier turns' reasoning and keeps current turn's reasoning
    const history = [user('u1', 'q1'), encrypted, user('u2', 'q2'), plaintext];
    expect(estimateMessagesTokens(history, { reasoningReplay: 'preserve' })).toBeGreaterThanOrEqual(
      1000,
    );
    const currentTurn = estimateMessagesTokens(history, { reasoningReplay: 'current_turn' });
    expect(currentTurn).toBeGreaterThanOrEqual(500);
    expect(currentTurn).toBeLessThan(700);
    const encryptedOnly = estimateMessagesTokens(history, { reasoningReplay: 'encrypted_only' });
    expect(encryptedOnly).toBeGreaterThanOrEqual(500);
    expect(encryptedOnly).toBeLessThan(700);
  });

  it('never counts host/UI details in tool output token estimates', () => {
    const compact = step('a1', 't', { tools: [{ id: 'c1', output: '{"status":"ok"}' }] });
    const withHugeDetails = step('a2', 't', {
      tools: [
        {
          id: 'c1',
          output: {
            content: '{"status":"ok"}',
            details: {
              shots: Array.from({ length: 200 }, (_, i) => ({ id: i, text: 'x'.repeat(200) })),
            },
          },
        },
      ],
    });
    expect(estimateMessageTokens(withHugeDetails)).toBe(estimateMessageTokens(compact));
  });

  it('prices summaries, reminders and per-Turn contexts, which the model reads', () => {
    const summary = {
      id: 'm',
      role: 'user' as const,
      parts: [
        {
          type: 'data-compaction' as const,
          data: { summary: tokens(200), firstKeptMessageId: 'x', activatedTools: [] },
        },
      ],
    };
    expect(estimateMessageTokens(summary)).toBeGreaterThanOrEqual(200);
    const context = user('u', 'q', [{ type: 'data-context', data: { text: tokens(50) } }]);
    expect(estimateMessageTokens(context)).toBeGreaterThanOrEqual(50);
  });
});

describe('estimateAbandonedCallUsage', () => {
  it('prices the whole request as input and what arrived as output, all other counters zero', () => {
    const request = {
      system: tokens(100),
      tools: [],
      messages: [
        { role: 'user' as const, content: [{ type: 'text' as const, text: tokens(200) }] },
      ],
    };
    expect(estimateRequestTokens(request)).toBeGreaterThanOrEqual(300);
    expect(estimateAbandonedCallUsage({ request, outputTokens: 40, reasoningTokens: 10 })).toEqual({
      inputTokens: estimateRequestTokens(request),
      outputTokens: 40,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 10,
    });
  });

  it('adds usages field by field', () => {
    const a = { ...zeroUsage(), inputTokens: 1, outputTokens: 2, reasoningTokens: 3 };
    expect(addUsage(a, a)).toEqual({
      ...zeroUsage(),
      inputTokens: 2,
      outputTokens: 4,
      reasoningTokens: 6,
    });
  });
});
