import type { UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import { listMediaRefs, type MediaReplacement, replaceMediaRefs } from './media-refs';
import { assertValidHistory } from './messages';
import {
  assistantStep,
  attachedPart,
  dataUrl,
  plainPart,
  rawOutputPart,
  shot,
  userFile,
  userText,
} from './testing/media';

type Part = UIMessage['parts'][number];

const toolOutput = (message: UIMessage | undefined, index = 0) =>
  ((message?.parts[index] ?? {}) as { output?: unknown }).output;

/** u1: text + two files; a1: a tool result with two attachments; u2: one file; a2: one attachment. */
function history(): UIMessage[] {
  return [
    {
      id: 'u1',
      role: 'user',
      parts: [
        { type: 'text', text: '看这两张' },
        userFile('asset:ast_a', '角色.png'),
        userFile('asset:ast_b'),
      ],
    },
    assistantStep(
      'a1',
      attachedPart('c1', '已查看', [shot('asset:ast_c', '[图片 #1]'), shot('asset:ast_d')]),
    ),
    {
      id: 'u2',
      role: 'user',
      parts: [userFile('asset:ast_e'), { type: 'text', text: '再看' }],
    },
    assistantStep('a2', attachedPart('c2', '又看了', [shot('asset:ast_f', '[图片 #4]')])),
    userText('u3', '结束'),
  ];
}

describe('listMediaRefs', () => {
  it('lists user file parts and tool attachments interleaved in the order they appear in the history', () => {
    const refs = listMediaRefs(history());
    expect(refs.map((ref) => [ref.location, ref.messageId, ref.url])).toEqual([
      ['user', 'u1', 'asset:ast_a'],
      ['user', 'u1', 'asset:ast_b'],
      ['tool', 'a1', 'asset:ast_c'],
      ['tool', 'a1', 'asset:ast_d'],
      ['user', 'u2', 'asset:ast_e'],
      ['tool', 'a2', 'asset:ast_f'],
    ]);
  });

  it('gives a user file its media type and filename, and a tool attachment its media type only', () => {
    const refs = listMediaRefs(history());
    expect(refs[0]).toEqual({
      url: 'asset:ast_a',
      mediaType: 'image/png',
      filename: '角色.png',
      location: 'user',
      messageId: 'u1',
    });
    expect(refs[1]).not.toHaveProperty('filename');
    expect(refs[2]).toEqual({
      url: 'asset:ast_c',
      mediaType: 'image/png',
      location: 'tool',
      messageId: 'a1',
    });
  });

  it('ignores everything that is not a user file part or an attachment in the stored shape', () => {
    const messages: UIMessage[] = [
      // A file part outside a user message is not an asset the user attached.
      assistantStep('a0', { type: 'text', text: 'hi' }, userFile('asset:ast_x')),
      assistantStep(
        'a1',
        plainPart('c1', 'a string result'),
        {
          type: 'tool-view',
          toolCallId: 'c2',
          state: 'output-error',
          input: {},
          errorText: 'boom',
        } as Part,
        { type: 'tool-view', toolCallId: 'c3', state: 'input-available', input: {} } as Part,
        // An object that is not the attachment shape is not read.
        rawOutputPart('c4', { content: 'x', attachments: [{ url: 'asset:ast_y' }] }),
        rawOutputPart('c5', { attachments: [shot('asset:ast_z')] }),
        rawOutputPart('c6', { other: 1 }),
      ),
      {
        id: 'u1',
        role: 'user',
        parts: [
          { type: 'text', text: 'no files' },
          { type: 'data-context', data: { text: 'ctx' } },
        ],
      },
    ];
    expect(listMediaRefs(messages)).toEqual([]);
  });

  it('does not list a tool result found in a user message, which is not where a tool result lives', () => {
    const messages: UIMessage[] = [
      {
        id: 'u1',
        role: 'user',
        parts: [{ type: 'text', text: 'x' }, attachedPart('c1', 'r', [shot('asset:ast_a')])],
      },
    ];
    expect(listMediaRefs(messages)).toEqual([]);
  });

  it('is empty for an empty history', () => {
    expect(listMediaRefs([])).toEqual([]);
  });
});

describe('replaceMediaRefs', () => {
  const same = (n: number): MediaReplacement[] =>
    listMediaRefs(history())
      .map((ref) => ({ url: ref.url, mediaType: ref.mediaType }))
      .slice(0, n);

  it('swaps a user file part for its new url with the label text in front of it', () => {
    const replacements: MediaReplacement[] = [
      { url: dataUrl(1, 'image/jpeg'), mediaType: 'image/jpeg', label: '[图片 #1] 角色' },
      ...same(6).slice(1),
    ];
    const out = replaceMediaRefs(history(), replacements);
    expect(out[0]?.parts).toEqual([
      { type: 'text', text: '看这两张' },
      { type: 'text', text: '[图片 #1] 角色' },
      {
        type: 'file',
        mediaType: 'image/jpeg',
        url: dataUrl(1, 'image/jpeg'),
        filename: '角色.png',
      },
      userFile('asset:ast_b'),
    ]);
  });

  it('puts no label part in front of a file that has no label, or a blank one', () => {
    const out = replaceMediaRefs(history(), [
      { url: dataUrl(1), mediaType: 'image/png' },
      { url: dataUrl(2), mediaType: 'image/png', label: '  ' },
      ...same(6).slice(2),
    ]);
    expect(out[0]?.parts.map((part) => part.type)).toEqual(['text', 'file', 'file']);
  });

  it('swaps a user file part for a text part', () => {
    const out = replaceMediaRefs(history(), [
      ...same(6).slice(0, 1),
      { text: '[图片 #2] 素材已不可用' },
      ...same(6).slice(2),
    ]);
    expect(out[0]?.parts).toEqual([
      { type: 'text', text: '看这两张' },
      userFile('asset:ast_a', '角色.png'),
      { type: 'text', text: '[图片 #2] 素材已不可用' },
    ]);
  });

  it('swaps a tool attachment for one with its new url, media type and label', () => {
    const out = replaceMediaRefs(history(), [
      ...same(6).slice(0, 2),
      { url: dataUrl(3, 'image/jpeg'), mediaType: 'image/jpeg', label: '[图片 #3] 新' },
      ...same(6).slice(3),
    ]);
    expect(toolOutput(out[1])).toEqual({
      content: '已查看',
      attachments: [
        { url: dataUrl(3, 'image/jpeg'), mediaType: 'image/jpeg', label: '[图片 #3] 新' },
        { url: 'asset:ast_d', mediaType: 'image/png' },
      ],
    });
  });

  it('gives a tool attachment exactly the label of its replacement, none if it brings none', () => {
    const out = replaceMediaRefs(history(), [
      ...same(6).slice(0, 2),
      { url: dataUrl(1), mediaType: 'image/png' },
      ...same(6).slice(3),
    ]);
    const [first] = (toolOutput(out[1]) as { attachments: Record<string, unknown>[] }).attachments;
    expect(first).toEqual({ url: dataUrl(1), mediaType: 'image/png' });
    expect(first).not.toHaveProperty('label');
  });

  it('swaps a tool attachment for text after the content and drops the attachment', () => {
    const out = replaceMediaRefs(history(), [
      ...same(6).slice(0, 2),
      { text: '[图片 #3] 本次请求已省略' },
      ...same(6).slice(3),
    ]);
    expect(toolOutput(out[1])).toEqual({
      content: '已查看\n[图片 #3] 本次请求已省略',
      attachments: [{ url: 'asset:ast_d', mediaType: 'image/png' }],
    });
  });

  it('turns the output back into a string when every attachment of a result became text', () => {
    const out = replaceMediaRefs(history(), [
      ...same(6).slice(0, 2),
      { text: '甲' },
      { text: '乙' },
      ...same(6).slice(4),
    ]);
    expect(toolOutput(out[1])).toBe('已查看\n甲\n乙');
  });

  it('handles a result mixing text and url replacements, keeping the attachments that are left in order', () => {
    const out = replaceMediaRefs(history(), [
      ...same(6).slice(0, 2),
      { text: '甲' },
      { url: dataUrl(1), mediaType: 'image/png', label: 'L' },
      ...same(6).slice(4),
    ]);
    expect(toolOutput(out[1])).toEqual({
      content: '已查看\n甲',
      attachments: [{ url: dataUrl(1), mediaType: 'image/png', label: 'L' }],
    });
  });

  it('keeps the tool part itself: its call, input, state and provider metadata', () => {
    const messages: UIMessage[] = [
      userText('u1', 'q'),
      assistantStep('a1', {
        ...attachedPart('c1', 'ok', [shot('asset:ast_a')]),
        callProviderMetadata: { google: { thoughtSignature: 'ts' } },
      } as Part),
    ];
    const out = replaceMediaRefs(messages, [{ url: dataUrl(1), mediaType: 'image/png' }]);
    expect(out[1]?.parts[0]).toMatchObject({
      type: 'tool-view',
      toolCallId: 'c1',
      state: 'output-available',
      input: { q: 'c1' },
      callProviderMetadata: { google: { thoughtSignature: 'ts' } },
    });
  });

  it('does not touch what it was given, and shares the messages it did not change', () => {
    const original = history();
    const snapshot = JSON.stringify(original);
    const out = replaceMediaRefs(original, [
      { text: 'a' },
      ...same(6).slice(1, 2),
      { text: 'b' },
      ...same(6).slice(3),
    ]);
    expect(JSON.stringify(original)).toBe(snapshot);
    expect(out[4]).toBe(original[4]);
    expect(out[0]).not.toBe(original[0]);
  });

  it('adds and removes no message and no tool part, and keeps their order', () => {
    const original = history();
    const out = replaceMediaRefs(
      original,
      listMediaRefs(original).map((_, i) =>
        i % 2 === 0
          ? { text: `t${i}` }
          : { url: dataUrl(1), mediaType: 'image/png', label: `l${i}` },
      ),
    );
    expect(out.map((m) => m.id)).toEqual(original.map((m) => m.id));
    const toolIds = (messages: UIMessage[]) =>
      messages.flatMap((m) => m.parts.flatMap((p) => ('toolCallId' in p ? [p.toolCallId] : [])));
    expect(toolIds(out)).toEqual(toolIds(original));
  });

  it('leaves a history that is valid valid, for every kind of replacement', () => {
    const original = history();
    assertValidHistory(original);
    const kinds: MediaReplacement[][] = [
      listMediaRefs(original).map((ref) => ({ url: dataUrl(1), mediaType: ref.mediaType })),
      listMediaRefs(original).map((ref) => ({
        url: dataUrl(1),
        mediaType: ref.mediaType,
        label: 'L',
      })),
      listMediaRefs(original).map((_, i) => ({ text: `占位 ${i}` })),
    ];
    for (const replacements of kinds) {
      expect(() => assertValidHistory(replaceMediaRefs(original, replacements))).not.toThrow();
    }
  });

  it('keeps a user message that held nothing but one file valid when the file becomes text', () => {
    const messages: UIMessage[] = [{ id: 'u1', role: 'user', parts: [userFile('asset:ast_a')] }];
    const out = replaceMediaRefs(messages, [{ text: '素材已不可用' }]);
    expect(() => assertValidHistory(out)).not.toThrow();
  });

  it.each([
    ['too few', 5],
    ['too many', 7],
    ['none', 0],
  ])('throws when given %s replacements', (_name, count) => {
    const replacements = Array.from({ length: count }, () => ({ text: 'x' }));
    expect(() => replaceMediaRefs(history(), replacements)).toThrow(/6/);
  });

  it('throws on a replacement that would break the history or the request', () => {
    const one = (replacement: MediaReplacement) =>
      replaceMediaRefs(
        [{ id: 'u1', role: 'user', parts: [userFile('asset:ast_a')] }],
        [replacement],
      );
    expect(() => one({ text: '' })).toThrow();
    expect(() => one({ text: '  \n' })).toThrow();
    expect(() => one({ url: 'not a url', mediaType: 'image/png' })).toThrow();
    expect(() => one({ url: dataUrl(1), mediaType: '' })).toThrow();
  });

  it('leaves a result stored with an empty attachment list as it is', () => {
    const messages: UIMessage[] = [
      userText('u1', 'q'),
      assistantStep('a1', rawOutputPart('c1', { content: 'r', attachments: [] })),
    ];
    const out = replaceMediaRefs(messages, []);
    expect(out[1]).toBe(messages[1]);
  });

  it('appends text to an empty content without a line break in front of it', () => {
    const messages: UIMessage[] = [
      userText('u1', 'q'),
      assistantStep('a1', attachedPart('c1', '', [shot('asset:ast_a')])),
    ];
    expect(toolOutput(replaceMediaRefs(messages, [{ text: '素材已不可用' }])[1])).toBe(
      '素材已不可用',
    );
  });

  it('returns an empty history for an empty history', () => {
    expect(replaceMediaRefs([], [])).toEqual([]);
  });
});
