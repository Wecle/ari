import type { UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import {
  assertValidHistory,
  fillDanglingToolCalls,
  findHistoryViolations,
  toModelMessages,
} from './messages';

// Pins what `toModelMessages` makes of histories that have no tool attachments: string tool outputs
// and everything else the kernel stored before attachments existed. The golden file was written by
// the code as it stood before attachments, so a change in its bytes is a change for old histories,
// which tool attachments must never cause (task 17b, "旧历史").

type Part = UIMessage['parts'][number];

const text = (id: string, role: UIMessage['role'], body: string): UIMessage => ({
  id,
  role,
  parts: [{ type: 'text', text: body }],
});

const tool = (
  name: string,
  toolCallId: string,
  state: 'input-available' | 'output-available' | 'output-error',
  extra: Record<string, unknown> = {},
) =>
  ({
    type: `tool-${name}`,
    toolCallId,
    input: { q: toolCallId },
    state,
    ...(state === 'output-available' ? { output: `result of ${toolCallId}` } : {}),
    ...(state === 'output-error' ? { errorText: `failed ${toolCallId}` } : {}),
    ...extra,
  }) as Part;

const assistant = (id: string, ...parts: Part[]): UIMessage => ({ id, role: 'assistant', parts });

const cases: Record<string, UIMessage[]> = {
  plainConversation: [
    text('u1', 'user', '你好'),
    text('a1', 'assistant', '你好，有什么可以帮你？'),
    text('u2', 'user', 'hello'),
  ],
  stringToolResults: [
    text('u1', 'user', 'look it up'),
    assistant(
      'a1',
      { type: 'text', text: 'checking', state: 'done' },
      tool('lookup', 'c1', 'output-available'),
      tool('lookup', 'c2', 'output-error'),
      tool('other', 'c3', 'output-available', { output: '' }),
    ),
    assistant('a2', { type: 'text', text: 'done', state: 'done' }),
  ],
  danglingCalls: [
    text('u1', 'user', 'ask'),
    assistant(
      'a1',
      tool('ask_user', 'c1', 'input-available'),
      tool('echo', 'c2', 'output-available'),
    ),
    text('u2', 'user', 'never mind'),
  ],
  reasoningAndMetadata: [
    text('u1', 'user', 'think'),
    assistant(
      'a1',
      {
        type: 'reasoning',
        text: 'hmm',
        state: 'done',
        providerMetadata: { 'agent-openai-compatible.chat': { signature: 'sig' } },
      },
      tool('lookup', 'c1', 'output-available', {
        callProviderMetadata: { google: { thoughtSignature: 'ts' } },
      }),
    ),
    assistant('a2', { type: 'text', text: 'ok', state: 'done' }),
  ],
  kernelDataParts: [
    {
      id: 'c0',
      role: 'user',
      parts: [
        {
          type: 'data-compaction',
          data: { summary: '用户要写剧本', firstKeptMessageId: 'm9', activatedTools: ['x'] },
        },
      ],
    },
    {
      id: 'u1',
      role: 'user',
      parts: [
        { type: 'data-context', data: { text: '选中节点：A' } },
        { type: 'text', text: '继续' },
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
  ],
  userFiles: [
    {
      id: 'u1',
      role: 'user',
      parts: [
        { type: 'text', text: 'see these' },
        {
          type: 'file',
          mediaType: 'image/png',
          url: 'data:image/png;base64,AAAA',
          filename: 'a.png',
        },
        { type: 'file', mediaType: 'image/jpeg', url: 'asset:ast_1' },
        {
          type: 'file',
          mediaType: 'video/mp4',
          url: 'https://example.com/v.mp4',
          filename: 'v.mp4',
        },
      ],
    },
  ],
  stepStartBlocks: [
    text('u1', 'user', 'go'),
    assistant(
      'a1',
      tool('lookup', 'c1', 'output-available'),
      { type: 'step-start' },
      { type: 'text', text: 'second block', state: 'done' },
      tool('lookup', 'c2', 'output-available'),
    ),
  ],
  nonStringOutputs: [
    text('u1', 'user', 'old shapes'),
    assistant(
      'a1',
      tool('search', 'c1', 'output-available', { output: { activated: ['a', 'b'] } }),
      tool('search', 'c2', 'output-available', { output: [{ type: 'text', text: 'part' }] }),
      tool('search', 'c3', 'output-available', { output: { anything: 1 } }),
      tool('search', 'c4', 'output-available', { output: 42 }),
    ),
  ],
  toolSearchAndSources: [
    text('u1', 'user', 'find'),
    assistant(
      'a1',
      tool('tool_search', 'c1', 'output-available', { output: '{"activated":["lookup"]}' }),
      {
        type: 'data-sources',
        id: 'c1',
        data: { items: [{ title: 't', url: 'https://a.example/x', domain: 'a.example' }] },
      } as Part,
    ),
    assistant('a2', { type: 'text', text: 'found', state: 'done' }),
  ],
  dynamicTool: [
    text('u1', 'user', 'dyn'),
    assistant('a1', {
      type: 'dynamic-tool',
      toolName: 'mcp_call',
      toolCallId: 'c1',
      input: { a: 1 },
      state: 'output-available',
      output: 'dynamic result',
    } as Part),
  ],
  clearedPlaceholder: [
    text('u1', 'user', 'old'),
    assistant('a1', tool('lookup', 'c1', 'output-available', { output: '[旧工具结果已清理]' })),
    assistant('a2', tool('lookup', 'c2', 'output-error', { errorText: '[旧工具结果已清理]' })),
  ],
};

describe('conversion of histories without tool attachments', () => {
  it('turns every old-shape history into the model messages it always did, byte for byte', async () => {
    const converted: Record<string, unknown> = {};
    for (const [name, history] of Object.entries(cases)) {
      converted[name] = await toModelMessages(fillDanglingToolCalls(history));
    }
    await expect(`${JSON.stringify(converted, null, 2)}\n`).toMatchFileSnapshot(
      './__fixtures__/legacy-conversion.golden.txt',
    );
  });

  it('finds no violation in any of them', () => {
    for (const history of Object.values(cases)) {
      const filled = fillDanglingToolCalls(history);
      expect(findHistoryViolations(filled)).toEqual([]);
      expect(() => assertValidHistory(filled)).not.toThrow();
    }
  });
});
