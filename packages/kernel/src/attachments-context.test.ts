import type { ModelMessage, UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import { CLEARED_RESULT, clearOldResults } from './compaction';
import {
  assertValidHistory,
  findHistoryViolations,
  InvalidHistoryError,
  toModelMessages,
} from './messages';
import { renderForSummary, summarizeInChunks } from './summarizer';
import { fakeClock } from './testing/fake-clock';
import { run, setup } from './testing/harness';
import { SUMMARY, step, summaryScript, user } from './testing/histories';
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
import { finish, scriptedModel } from './testing/scripted-model';
import {
  estimateMessageTokens,
  estimateRequestTokens,
  estimateTextTokens,
  IMAGE_TOKENS,
  OTHER_FILE_TOKENS,
} from './tokens';

type Part = UIMessage['parts'][number];

// --- history validity ---------------------------------------------------------------------------

describe('findHistoryViolations on tool outputs', () => {
  const withOutput = (output: unknown): UIMessage[] => [
    userText('u1', 'q'),
    assistantStep('a1', rawOutputPart('c1', output)),
  ];

  it.each([
    ['a string', 'plain result'],
    ['an empty string', ''],
    ['attachments in the stored shape', { content: 'x', attachments: [shot('asset:ast_1', 'L')] }],
    ['an attachment without a label', { content: 'x', attachments: [shot('asset:ast_1')] }],
    ['an empty attachment list', { content: 'x', attachments: [] }],
    ['a data url', { content: 'x', attachments: [shot(dataUrl(1))] }],
    // The old shapes the kernel reads leniently stay legal: none of them is the attachment shape.
    ['a bare activated object', { activated: ['a'] }],
    ['some other object', { anything: 1 }],
    ['an array of text parts', [{ type: 'text', text: 'part' }]],
    ['a number', 42],
  ])('accepts %s', (_name, output) => {
    expect(findHistoryViolations(withOutput(output))).toEqual([]);
  });

  it.each([
    ['content missing', { attachments: [shot('asset:ast_1')] }],
    ['attachments missing', { content: 'x' }],
    ['content not a string', { content: 5, attachments: [] }],
    ['attachments not an array', { content: 'x', attachments: 'asset:ast_1' }],
    ['an attachment without a url', { content: 'x', attachments: [{ mediaType: 'image/png' }] }],
    ['an attachment without a media type', { content: 'x', attachments: [{ url: 'asset:a' }] }],
    ['an attachment with an empty url', { content: 'x', attachments: [shot('')] }],
    [
      'an attachment with an empty media type',
      { content: 'x', attachments: [shot('asset:a', 'L', '')] },
    ],
    ['an attachment whose url is not a url', { content: 'x', attachments: [shot('not a url')] }],
    [
      'an attachment whose label is not a string',
      { content: 'x', attachments: [{ ...shot('asset:a'), label: 5 }] },
    ],
    ['an attachment that is null', { content: 'x', attachments: [null] }],
    [
      'one bad attachment among good ones',
      { content: 'x', attachments: [shot('asset:a'), { url: 'asset:b' }] },
    ],
  ])('flags %s', (_name, output) => {
    expect(findHistoryViolations(withOutput(output))).toEqual([
      { kind: 'invalid_tool_output', messageId: 'a1', toolCallId: 'c1' },
    ]);
  });

  it('only looks at results that are available', () => {
    const history: UIMessage[] = [
      userText('u1', 'q'),
      assistantStep('a1', {
        type: 'tool-view',
        toolCallId: 'c1',
        state: 'output-error',
        input: {},
        errorText: 'x',
        output: { content: 5 },
      } as unknown as Part),
    ];
    expect(findHistoryViolations(history)).toEqual([]);
  });

  it('makes assertValidHistory throw, and ends a Turn as invalid_history before any model call', async () => {
    const history = withOutput({ content: 'x' });
    expect(() => assertValidHistory(history)).toThrow(InvalidHistoryError);
    const { input, model } = setup([[finish()]], { history });
    const { result } = await run(input);
    expect(result.end).toMatchObject({ reason: 'error', code: 'invalid_history' });
    expect(model.requests).toHaveLength(0);
  });
});

// --- token estimates ----------------------------------------------------------------------------

describe('token estimates of attachments', () => {
  const message = (...parts: Part[]): UIMessage => assistantStep('a1', ...parts);

  it('counts each image attachment like an image file part, on top of the text', () => {
    const plain = estimateMessageTokens(message(plainPart('c1', 'result text')));
    const two = estimateMessageTokens(
      message(attachedPart('c1', 'result text', [shot('asset:a'), shot('asset:b')])),
    );
    expect(two - plain).toBe(2 * IMAGE_TOKENS);
  });

  it('counts an attachment by its media type: images and other files differ', () => {
    const plain = estimateMessageTokens(message(plainPart('c1', 'r')));
    const pdf = estimateMessageTokens(
      message(attachedPart('c1', 'r', [shot('asset:a', undefined, 'application/pdf')])),
    );
    const video = estimateMessageTokens(
      message(attachedPart('c1', 'r', [shot('asset:a', undefined, 'video/mp4')])),
    );
    expect(pdf - plain).toBe(OTHER_FILE_TOKENS);
    expect(video - plain).toBe(OTHER_FILE_TOKENS);
  });

  it('counts a label as text', () => {
    const label = '[图片 #1] 素材「角色设定-阿青」assetId=ast_xxx';
    const without = estimateMessageTokens(message(attachedPart('c1', 'r', [shot('asset:a')])));
    const labelled = estimateMessageTokens(
      message(attachedPart('c1', 'r', [shot('asset:a', label)])),
    );
    expect(labelled - without).toBe(estimateTextTokens(label));
  });

  it('does not count the characters of the url', () => {
    const small = estimateMessageTokens(message(attachedPart('c1', 'r', [shot('asset:a')])));
    const huge = estimateMessageTokens(message(attachedPart('c1', 'r', [shot(dataUrl(200_000))])));
    expect(huge).toBe(small);
  });

  it('prices a request the same way once the result is a model message (inline)', async () => {
    const history = [
      userText('u1', 'q'),
      assistantStep(
        'a1',
        attachedPart('c1', 'result text', [shot(dataUrl(100_000), 'L'), shot(dataUrl(2))]),
      ),
    ];
    const plainHistory = [userText('u1', 'q'), assistantStep('a1', plainPart('c1', 'result text'))];
    const price = async (messages: UIMessage[], toolResultMedia: 'inline' | 'hoist') =>
      estimateRequestTokens({
        system: '',
        tools: [],
        messages: await toModelMessages(messages, { toolResultMedia }),
      });
    const plain = await price(plainHistory, 'inline');
    const inline = await price(history, 'inline');
    // Two images and the label; nothing for the 400 KB of base64.
    expect(inline - plain).toBe(2 * IMAGE_TOKENS + estimateTextTokens('L'));
    // Hoisted: the same two images (plus the intro and note text) sit in a user message.
    const hoisted = await price(history, 'hoist');
    expect(hoisted - plain).toBeGreaterThanOrEqual(2 * IMAGE_TOKENS);
    expect(hoisted - plain).toBeLessThan(2 * IMAGE_TOKENS + 100);
  });

  it('prices an image file part of a model message at IMAGE_TOKENS, any other file at OTHER_FILE_TOKENS', () => {
    const request = (mediaType: string): ModelMessage[] => [
      {
        role: 'user',
        content: [{ type: 'file', mediaType, data: { type: 'url', url: new URL('asset:x') } }],
      },
    ];
    const empty = estimateRequestTokens({
      system: '',
      tools: [],
      messages: [{ role: 'user', content: [] }],
    });
    expect(
      estimateRequestTokens({ system: '', tools: [], messages: request('image/png') }) - empty,
    ).toBe(IMAGE_TOKENS);
    expect(
      estimateRequestTokens({ system: '', tools: [], messages: request('application/pdf') }) -
        empty,
    ).toBe(OTHER_FILE_TOKENS);
  });
});

// --- clearing old results (design §7.2) ---------------------------------------------------------

describe('clearing a result that has attachments', () => {
  const messages = (): UIMessage[] => [
    userText('u1', 'first'),
    assistantStep(
      'a1',
      attachedPart('c1', '看了两张', [shot('asset:ast_a', '[图片 #1] 阿青'), shot('asset:ast_b')]),
      attachedPart('c2', '看了一张', [shot('asset:ast_c', '  ')]),
      plainPart('c3', 'plain'),
    ),
    userText('u2', 'second'),
    assistantStep('a2', attachedPart('c4', 'kept', [shot('asset:ast_d', 'L4')])),
    userText('u3', 'now'),
  ];

  const clear = (keepRecentResults: number) =>
    clearOldResults(messages(), {
      currentTurnStart: 4,
      keepRecentResults,
      includeCurrentTurn: true,
    });

  const outputs = (out: UIMessage[]) =>
    Object.fromEntries(
      out.flatMap((m) =>
        m.parts.flatMap((p) =>
          'toolCallId' in p ? [[p.toolCallId, (p as { output: unknown }).output]] : [],
        ),
      ),
    );

  it('replaces content with the placeholder, adds each label (or （图片）), and drops the attachments', () => {
    const out = outputs(clear(1).messages);
    expect(out.c1).toBe(`${CLEARED_RESULT}\n[图片 #1] 阿青\n（图片）`);
    expect(out.c2).toBe(`${CLEARED_RESULT}\n（图片）`);
    expect(out.c3).toBe(CLEARED_RESULT);
  });

  it('keeps the attachments of the newest results, as they are', () => {
    const out = outputs(clear(1).messages);
    expect(out.c4).toEqual({ content: 'kept', attachments: [shot('asset:ast_d', 'L4')] });
  });

  it('counts what clearing saves, images included', () => {
    const cleared = clear(1);
    expect(cleared.cleared).toBe(3);
    // Three images go; the labels that stay as words cost a little.
    expect(cleared.savedTokens).toBeGreaterThan(2.9 * IMAGE_TOKENS);
    expect(cleared.savedTokens).toBeLessThan(3 * IMAGE_TOKENS + 100);
  });

  it('does not touch the stored messages', () => {
    const original = messages();
    const snapshot = JSON.stringify(original);
    clearOldResults(original, {
      currentTurnStart: 4,
      keepRecentResults: 0,
      includeCurrentTurn: true,
    });
    expect(JSON.stringify(original)).toBe(snapshot);
  });

  it('leaves no file part in what the model is sent', async () => {
    const out = clear(1).messages;
    const sent = JSON.stringify(await toModelMessages(out, { toolResultMedia: 'hoist' }));
    expect(sent).not.toContain('asset:ast_a');
    expect(sent).not.toContain('asset:ast_b');
    expect(sent).not.toContain('asset:ast_c');
    expect(sent).toContain('[图片 #1] 阿青');
    expect(sent).toContain('asset:ast_d');
  });
});

// --- summaries (design §7.3) --------------------------------------------------------------------

describe('summary input', () => {
  const conversation = (): UIMessage[] => [
    {
      id: 'u1',
      role: 'user',
      parts: [{ type: 'text', text: '看看这张' }, userFile('asset:ast_user', '阿青.png')],
    },
    step('a0', 't1', { text: '好' }),
    assistantStep(
      'a1',
      attachedPart('c1', '已查看素材', [
        shot('asset:ast_a', '[图片 #1] 素材「阿青」assetId=ast_a'),
        shot(dataUrl(50), undefined),
      ]),
    ),
  ];

  it('renders attachments as their label, or （图片）, and the content with them', () => {
    const text = renderForSummary(conversation()).join('\n');
    expect(text).toContain('[工具结果] 已查看素材');
    expect(text).toContain('[图片 #1] 素材「阿青」assetId=ast_a');
    expect(text).toContain('（图片）');
  });

  it('does not put the stored object, a url or any base64 into the text', () => {
    const text = renderForSummary(conversation()).join('\n');
    expect(text).not.toContain('attachments');
    expect(text).not.toContain('"url"');
    expect(text).not.toContain('asset:ast_a');
    expect(text).not.toContain('base64');
  });

  it('still names a user file part in words, never as a file part', () => {
    const text = renderForSummary(conversation()).join('\n');
    expect(text).toContain('[用户附件 image/png 阿青.png]');
    expect(text).not.toContain('asset:ast_user');
  });

  it('sends the summary model text parts only', async () => {
    const model = scriptedModel([summaryScript(SUMMARY)]);
    const call = await summarizeInChunks({
      model,
      messages: conversation(),
      previousSummary: null,
      inputWindowTokens: 32_000,
      maxOutputTokens: 1_000,
      signal: new AbortController().signal,
      clock: fakeClock(),
      idleTimeoutMs: 60_000,
    });
    expect(call.kind).toBe('ok');
    const request = model.requests[0];
    expect(request?.messages).toHaveLength(1);
    for (const message of request?.messages ?? []) {
      expect(typeof message.content).not.toBe('string');
      for (const part of message.content as { type: string }[]) expect(part.type).toBe('text');
    }
    const sent = JSON.stringify(request?.messages);
    expect(sent).toContain('[图片 #1] 素材「阿青」assetId=ast_a');
    expect(sent).not.toContain('base64');
    expect(sent).not.toContain('asset:');
  });

  it('is unchanged for a history without attachments', () => {
    const text = renderForSummary([
      user('u1', 'q'),
      step('a1', 't', { tools: [{ id: 'c1', name: 'lookup', input: { q: 'x' }, output: '结果' }] }),
    ]).join('\n');
    expect(text).toBe('[用户] q\n[助手调用工具 lookup] {"q":"x"}\n[工具结果] 结果');
  });
});
