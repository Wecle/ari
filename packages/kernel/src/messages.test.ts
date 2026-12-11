import type { ModelMessage, UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import {
  assertValidHistory,
  DANGLING_TOOL_RESULT,
  fillDanglingToolCalls,
  findHistoryViolations,
  InvalidHistoryError,
  toModelMessages,
} from './messages';
import { toolOutputContent, toolOutputDetails, unwrapToolOutput } from './parts';

const user = (id: string, body: string): UIMessage => ({
  id,
  role: 'user',
  parts: [{ type: 'text', text: body }],
});

const toolPart = (
  toolCallId: string,
  state: 'input-available' | 'output-available' | 'output-error',
) =>
  ({
    type: 'tool-lookup',
    toolCallId,
    input: { q: toolCallId },
    state,
    ...(state === 'output-available' ? { output: `result-${toolCallId}` } : {}),
    ...(state === 'output-error' ? { errorText: `failed-${toolCallId}` } : {}),
  }) as UIMessage['parts'][number];

const assistant = (id: string, ...parts: UIMessage['parts']): UIMessage => ({
  id,
  role: 'assistant',
  parts,
});

/** What a provider checks: each assistant tool call is answered by the tool message right after it. */
function expectPairedToolCalls(messages: ModelMessage[]) {
  messages.forEach((message, index) => {
    if (message.role === 'assistant' && Array.isArray(message.content)) {
      const calls = message.content.flatMap((p) => (p.type === 'tool-call' ? [p.toolCallId] : []));
      if (calls.length === 0) return;
      const next = messages[index + 1];
      expect(next?.role).toBe('tool');
      const results = (next?.content ?? []) as { toolCallId: string }[];
      const answered = results.map((r) => r.toolCallId);
      expect(answered.sort()).toEqual([...calls].sort());
    }
    if (message.role === 'tool') expect(messages[index - 1]?.role).toBe('assistant');
  });
}

describe('toModelMessages', () => {
  it('splits a step message into the assistant message and its tool results', async () => {
    const messages = await toModelMessages([
      user('u1', 'hi'),
      assistant(
        'a1',
        { type: 'text', text: 'checking' },
        toolPart('c1', 'output-available'),
        toolPart('c2', 'output-error'),
      ),
      assistant('a2', { type: 'text', text: 'done' }),
    ]);
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(messages[2]).toMatchObject({
      content: [
        { type: 'tool-result', toolCallId: 'c1', output: { type: 'text', value: 'result-c1' } },
        {
          type: 'tool-result',
          toolCallId: 'c2',
          output: { type: 'error-text', value: 'failed-c2' },
        },
      ],
    });
    expectPairedToolCalls(messages);
  });

  it('hands reasoning provider metadata back as provider options', async () => {
    const providerMetadata = { anthropic: { signature: 'sig' } };
    const [, message] = await toModelMessages([
      user('u1', 'hi'),
      assistant(
        'a1',
        { type: 'reasoning', text: 'hmm', providerMetadata },
        { type: 'text', text: 'ok' },
      ),
    ]);
    expect(message).toMatchObject({
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'hmm', providerOptions: providerMetadata },
        { type: 'text', text: 'ok' },
      ],
    });
  });

  it('shows kernel notices and compaction summaries to the model, and hides other data parts', async () => {
    const messages = await toModelMessages([
      {
        id: 'c1',
        role: 'user',
        parts: [
          {
            type: 'data-compaction',
            data: { summary: 'user wants a script', firstKeptMessageId: 'm9', activatedTools: [] },
          },
        ],
      },
      {
        id: 'n1',
        role: 'user',
        parts: [
          { type: 'data-notice', data: { kind: 'budget', text: '请尽快收尾' } },
          { type: 'data-ui-only', data: { anything: 1 } },
        ],
      },
    ]);
    expect(messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: '[此前对话的摘要]\nuser wants a script' }] },
      { role: 'user', content: [{ type: 'text', text: '请尽快收尾' }] },
    ]);
  });
});

describe('findHistoryViolations', () => {
  it('accepts a well-formed history', () => {
    const history = [
      user('u1', 'hi'),
      assistant('a1', toolPart('c1', 'output-available'), toolPart('c2', 'output-error')),
      assistant('a2', { type: 'text', text: 'done' }),
    ];
    expect(findHistoryViolations(history)).toEqual([]);
    expect(() => assertValidHistory(history)).not.toThrow();
  });

  it('reports each kind of violation', () => {
    const violations = findHistoryViolations([
      { id: 'u1', role: 'user', parts: [toolPart('x', 'output-available')] },
      assistant('a1', toolPart('c1', 'input-available')),
      assistant('a2', toolPart('c1', 'output-available')),
      { id: 'u2', role: 'user', parts: [{ type: 'data-notice', data: { kind: 'nope' } }] },
      { id: 'u3', role: 'user', parts: [{ type: 'text', text: '  \n' }] },
      assistant('a3', { type: 'reasoning', text: 'only thinking' }),
    ]);
    expect(violations).toEqual([
      { kind: 'tool_part_outside_assistant', messageId: 'u1', toolCallId: 'x' },
      { kind: 'dangling_tool_call', messageId: 'a1', toolCallId: 'c1' },
      { kind: 'duplicate_tool_call_id', messageId: 'a2', toolCallId: 'c1' },
      { kind: 'invalid_data_part', messageId: 'u2', partType: 'data-notice' },
      { kind: 'empty_message', messageId: 'u2' },
      { kind: 'empty_message', messageId: 'u3' },
      { kind: 'empty_message', messageId: 'a3' },
    ]);
    expect(() => assertValidHistory([assistant('a1', toolPart('c1', 'input-available'))])).toThrow(
      InvalidHistoryError,
    );
  });
});

describe('fillDanglingToolCalls', () => {
  const history = [
    user('u1', 'hi'),
    assistant(
      'a1',
      { type: 'text', text: 'two questions' },
      toolPart('c1', 'input-available'),
      toolPart('c2', 'output-available'),
    ),
    user('u2', 'never mind'),
  ];

  it('answers only the unanswered calls and leaves the input alone', () => {
    const filled = fillDanglingToolCalls(history);
    expect(filled[1]?.parts[1]).toEqual({
      type: 'tool-lookup',
      toolCallId: 'c1',
      input: { q: 'c1' },
      state: 'output-available',
      output: DANGLING_TOOL_RESULT,
    });
    expect(filled[1]?.parts[2]).toBe(history[1]?.parts[2]);
    expect(filled[0]).toBe(history[0]);
    expect(history[1]?.parts[1]).toMatchObject({ state: 'input-available' });
  });

  it('makes a dangling history valid and convertible, and is idempotent', async () => {
    const filled = fillDanglingToolCalls(history);
    expect(() => assertValidHistory(filled)).not.toThrow();
    expect(fillDanglingToolCalls(filled)).toBe(filled);
    const messages = await toModelMessages(filled);
    expectPairedToolCalls(messages);
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
  });

  it('keeps provider metadata of the call and drops approval leftovers', () => {
    const part = {
      type: 'tool-lookup',
      toolCallId: 'c1',
      state: 'approval-requested',
      input: { q: 1 },
      approval: { id: 'ap1' },
      callProviderMetadata: { openai: { itemId: 'i1' } },
    } as UIMessage['parts'][number];
    const [filled] = fillDanglingToolCalls([assistant('a1', part)]);
    expect(filled?.parts[0]).toEqual({
      type: 'tool-lookup',
      toolCallId: 'c1',
      input: { q: 1 },
      state: 'output-available',
      output: DANGLING_TOOL_RESULT,
      callProviderMetadata: { openai: { itemId: 'i1' } },
    });
  });

  it('returns the same array when nothing dangles', () => {
    const clean = [user('u1', 'hi'), assistant('a1', toolPart('c1', 'output-available'))];
    expect(fillDanglingToolCalls(clean)).toBe(clean);
  });
});

describe('data-context', () => {
  const context = (text: string): UIMessage['parts'][number] => ({
    type: 'data-context',
    data: { text },
  });

  it('reaches the model wrapped in <system-context>, before the user words', async () => {
    const messages = await toModelMessages([
      {
        id: 'u1',
        role: 'user',
        parts: [
          context('今天是 2026-10-16\n\n选中的节点：n1'),
          { type: 'text', text: '帮我改一下' },
        ],
      },
    ]);
    expect(messages).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: '<system-context>\n今天是 2026-10-16\n\n选中的节点：n1\n</system-context>',
          },
          { type: 'text', text: '帮我改一下' },
        ],
      },
    ]);
  });

  it('replays the same bytes from stored history on every later request', async () => {
    const stored = [
      { id: 'u1', role: 'user', parts: [context('A'), { type: 'text', text: 'first' }] },
      assistant('a1', { type: 'text', text: 'ok' }),
      { id: 'u2', role: 'user', parts: [context('B'), { type: 'text', text: 'second' }] },
    ] satisfies UIMessage[];
    const once = await toModelMessages(stored.slice(0, 2));
    const again = await toModelMessages(stored);
    expect(JSON.stringify(again.slice(0, 2))).toBe(JSON.stringify(once));
    expect(again[2]).toMatchObject({
      content: [{ text: '<system-context>\nB\n</system-context>' }, { text: 'second' }],
    });
  });

  it('counts as model-visible content', () => {
    expect(
      findHistoryViolations([{ id: 'u1', role: 'user', parts: [context('only context')] }]),
    ).toEqual([]);
  });

  it('is rejected when its format is not valid, and never reaches the model', async () => {
    const bad: UIMessage[] = [
      {
        id: 'u1',
        role: 'user',
        parts: [
          { type: 'data-context', data: { text: '' } },
          { type: 'text', text: 'hi' },
        ],
      },
      {
        id: 'u2',
        role: 'user',
        parts: [
          { type: 'data-context', data: 'plain string' },
          { type: 'text', text: 'hi' },
        ],
      },
      {
        id: 'u3',
        role: 'user',
        parts: [
          { type: 'data-context', data: { text: 3 } },
          { type: 'text', text: 'hi' },
        ],
      },
      {
        id: 'u4',
        role: 'user',
        parts: [
          { type: 'data-context', data: null },
          { type: 'text', text: 'hi' },
        ],
      },
    ];
    expect(findHistoryViolations(bad)).toEqual(
      bad.map((m) => ({ kind: 'invalid_data_part', messageId: m.id, partType: 'data-context' })),
    );
    for (const message of bad) {
      expect(() => assertValidHistory([message])).toThrow(InvalidHistoryError);
    }
    const [first] = await toModelMessages([bad[0] as UIMessage]);
    expect(JSON.stringify(first)).not.toContain('system-context');
  });

  it('does not make an otherwise empty message valid when its format is wrong', () => {
    expect(
      findHistoryViolations([
        { id: 'u1', role: 'user', parts: [{ type: 'data-context', data: { text: '' } }] },
      ]),
    ).toEqual([
      { kind: 'invalid_data_part', messageId: 'u1', partType: 'data-context' },
      { kind: 'empty_message', messageId: 'u1' },
    ]);
  });

  describe('data-attachments', () => {
    const withAttachments = (data: unknown): UIMessage => ({
      id: 'u1',
      role: 'user',
      parts: [
        { type: 'data-attachments', data } as UIMessage['parts'][number],
        { type: 'text', text: 'hi' },
      ],
    });

    it('is valid, and the model never sees it', async () => {
      const message = withAttachments({ items: [{ assetId: 'a1', name: '小猫' }] });
      expect(findHistoryViolations([message])).toEqual([]);
      expect(JSON.stringify(await toModelMessages([message]))).not.toContain('a1');
    });

    it.each([
      ['no items', { items: [] }],
      ['an item without an asset', { items: [{ name: 'x' }] }],
      ['no data', null],
    ])('is a violation with %s', (_name, data) => {
      expect(findHistoryViolations([withAttachments(data)])).toEqual([
        { kind: 'invalid_data_part', messageId: 'u1', partType: 'data-attachments' },
      ]);
    });
  });
});

describe('reasoningReplay in toModelMessages (P0-5)', () => {
  const providerMetadata = { openai: { itemId: 'rs_1', reasoningEncryptedContent: 'enc-blob' } };
  const conversation = (): UIMessage[] => [
    user('u1', 'turn 1'),
    assistant(
      'a1',
      { type: 'reasoning', text: 'old encrypted', providerMetadata },
      { type: 'reasoning', text: 'old plain' },
      { type: 'text', text: 'reply 1' },
    ),
    user('u2', 'turn 2'),
    assistant('a2', { type: 'reasoning', text: 'step1 plain' }, toolPart('c1', 'output-available')),
    {
      id: 'n1',
      role: 'user',
      parts: [{ type: 'data-notice', data: { kind: 'budget', text: 'wrap up' } }],
    },
    assistant(
      'a3',
      { type: 'reasoning', text: 'step2 encrypted', providerMetadata },
      { type: 'text', text: 'reply 2' },
    ),
  ];

  const reasoningTexts = (messages: ModelMessage[]) =>
    messages.flatMap((m) =>
      m.role === 'assistant' && Array.isArray(m.content)
        ? m.content.flatMap((p) => (p.type === 'reasoning' ? [p.text] : []))
        : [],
    );

  it('preserve (default) keeps every reasoning block across all turns', async () => {
    expect(reasoningTexts(await toModelMessages(conversation()))).toEqual([
      'old encrypted',
      'old plain',
      'step1 plain',
      'step2 encrypted',
    ]);
  });

  it('current_turn strips reasoning from earlier turns and keeps reasoning after the latest real user message', async () => {
    const out = await toModelMessages(conversation(), { reasoningReplay: 'current_turn' });
    expect(reasoningTexts(out)).toEqual(['step1 plain', 'step2 encrypted']);
  });

  it('encrypted_only replays only reasoning parts carrying non-empty providerMetadata', async () => {
    const withEmptyMeta = [
      ...conversation(),
      assistant(
        'a4',
        { type: 'reasoning', text: 'empty meta', providerMetadata: {} },
        { type: 'text', text: 'ok' },
      ),
    ];
    const out = await toModelMessages(withEmptyMeta, { reasoningReplay: 'encrypted_only' });
    expect(reasoningTexts(out)).toEqual(['old encrypted', 'step2 encrypted']);
  });
});

describe('dual-channel tool output details and parts helpers (P1-1)', () => {
  it('unwraps plain strings, attachments-only, details-only and combined wrappers cleanly', () => {
    expect(unwrapToolOutput('hello')).toEqual({ content: 'hello', attachments: [] });
    expect(toolOutputContent('hello')).toBe('hello');
    expect(toolOutputDetails('hello')).toBeUndefined();

    const att = [{ url: 'asset:a1', mediaType: 'image/png' }];
    expect(unwrapToolOutput({ content: 'ok', attachments: att })).toEqual({
      content: 'ok',
      attachments: att,
    });
    expect(toolOutputDetails({ content: 'ok', attachments: att })).toBeUndefined();

    const card = { kind: 'storyboard', shots: [{ id: 's1' }] };
    expect(unwrapToolOutput({ content: '{"status":"ok"}', details: card })).toEqual({
      content: '{"status":"ok"}',
      attachments: [],
      details: card,
    });
    expect(toolOutputContent({ content: '{"status":"ok"}', details: card })).toBe(
      '{"status":"ok"}',
    );
    expect(toolOutputDetails({ content: '{"status":"ok"}', details: card })).toEqual(card);

    expect(unwrapToolOutput({ content: 'both', attachments: att, details: card })).toEqual({
      content: 'both',
      attachments: att,
      details: card,
    });

    // Malformed / bare objects
    expect(unwrapToolOutput({ content: 'missing both' })).toBeNull();
    expect(unwrapToolOutput({ details: card })).toBeNull();
    expect(unwrapToolOutput({ other: 1 })).toBeNull();
    expect(toolOutputContent({ other: 1 })).toBeNull();
    expect(toolOutputDetails({ other: 1 })).toBeUndefined();
  });

  it('strips details in toModelMessages so details never reach the LLM, and validates malformed wrappers', async () => {
    const valid = [
      user('u1', 'hi'),
      assistant('a1', {
        type: 'tool-present_artifact',
        toolCallId: 'c1',
        input: { title: 'T' },
        state: 'output-available',
        output: {
          content: '{"kind":"storyboard","shotCount":1}',
          details: { secretCardPayload: 'DO_NOT_SEND_TO_LLM', shots: [{ id: 's1' }] },
        },
      } as UIMessage['parts'][number]),
    ];
    expect(findHistoryViolations(valid)).toEqual([]);
    const modelMessages = await toModelMessages(valid);
    const serialized = JSON.stringify(modelMessages);
    expect(serialized).toContain('shotCount');
    expect(serialized).not.toContain('DO_NOT_SEND_TO_LLM');
    expect(serialized).not.toContain('secretCardPayload');

    const badDetails = [
      user('u1', 'hi'),
      assistant('a1', {
        type: 'tool-present_artifact',
        toolCallId: 'c1',
        input: {},
        state: 'output-available',
        output: { details: { missingContent: true } },
      } as UIMessage['parts'][number]),
    ];
    expect(findHistoryViolations(badDetails)).toEqual([
      { kind: 'invalid_tool_output', messageId: 'a1', toolCallId: 'c1' },
    ]);
  });
});
