import { OpenAIResponsesLanguageModel } from '@ai-sdk/openai/internal';
import { OpenAICompatibleChatLanguageModel } from '@ai-sdk/openai-compatible';
import type { ModelMessage, UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import { fromAiSdk } from './ai-sdk';
import { toModelMessages } from './messages';
import {
  assistantStep,
  attachedPart,
  dataUrl,
  fileUrls,
  plainPart,
  rawOutputPart,
  shot,
  userText,
} from './testing/media';

const A = dataUrl(1);
const B = dataUrl(2, 'image/jpeg');
const C = dataUrl(3);

/** What goes over the wire: URL objects become their href. */
const wire = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

const file = (url: string, mediaType = 'image/png') => ({
  type: 'file',
  mediaType,
  data: { type: 'url', url },
});

const OUTPUT_INTRO = '以下是工具结果中的图片：';
const NOTE = '（图片见下一条消息）';

function oneStep(): UIMessage[] {
  return [
    userText('u1', 'look'),
    assistantStep(
      'a1',
      attachedPart('c1', 'one', [shot(A, 'L1')]),
      attachedPart('c2', 'two', [shot(B, 'L2', 'image/jpeg'), shot(C)]),
    ),
  ];
}

describe('toModelMessages with toolResultMedia inline', () => {
  it('is the default', async () => {
    expect(await toModelMessages(oneStep())).toEqual(
      await toModelMessages(oneStep(), { toolResultMedia: 'inline' }),
    );
  });

  it('turns a result with attachments into content-type output: the text, each label, each file', async () => {
    const messages = await toModelMessages(oneStep(), { toolResultMedia: 'inline' });
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
    expect(wire(messages[2])).toMatchObject({
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'c1',
          toolName: 'view',
          output: {
            type: 'content',
            value: [{ type: 'text', text: 'one' }, { type: 'text', text: 'L1' }, file(A)],
          },
        },
        {
          type: 'tool-result',
          toolCallId: 'c2',
          output: {
            type: 'content',
            value: [
              { type: 'text', text: 'two' },
              { type: 'text', text: 'L2' },
              file(B, 'image/jpeg'),
              file(C),
            ],
          },
        },
      ],
    });
  });

  it('leaves the other results of the step, and the call metadata, as they were', async () => {
    const messages = await toModelMessages(
      [
        userText('u1', 'q'),
        assistantStep(
          'a1',
          plainPart('c1', 'plain'),
          {
            ...attachedPart('c2', 'with', [shot(A)]),
            callProviderMetadata: { google: { thoughtSignature: 'ts' } },
          } as UIMessage['parts'][number],
          {
            type: 'tool-view',
            toolCallId: 'c3',
            state: 'output-error',
            input: {},
            errorText: 'failed',
          } as UIMessage['parts'][number],
        ),
      ],
      { toolResultMedia: 'inline' },
    );
    expect(wire(messages[2])).toMatchObject({
      content: [
        { toolCallId: 'c1', output: { type: 'text', value: 'plain' } },
        {
          toolCallId: 'c2',
          output: { type: 'content' },
          providerOptions: { google: { thoughtSignature: 'ts' } },
        },
        { toolCallId: 'c3', output: { type: 'error-text', value: 'failed' } },
      ],
    });
  });

  it('adds no label part for an attachment without a label, or with a blank one', async () => {
    const messages = await toModelMessages(
      [
        userText('u1', 'q'),
        assistantStep('a1', attachedPart('c1', 'x', [shot(A), shot(B, ''), shot(C, '  ')])),
      ],
      { toolResultMedia: 'inline' },
    );
    const output = (wire(messages[2]) as { content: { output: { value: { type: string }[] } }[] })
      .content[0]?.output.value;
    expect(output?.map((part) => part.type)).toEqual(['text', 'file', 'file', 'file']);
  });
});

describe('toModelMessages with an empty attachment list', () => {
  it.each(['inline', 'hoist'] as const)(
    'sends a result stored as { content, attachments: [] } exactly as the plain string (%s)',
    async (toolResultMedia) => {
      const stored = (output: unknown): UIMessage[] => [
        userText('u1', 'q'),
        assistantStep('a1', rawOutputPart('c1', output)),
      ];
      expect(
        await toModelMessages(stored({ content: 'found', attachments: [] }), { toolResultMedia }),
      ).toEqual(await toModelMessages(stored('found'), { toolResultMedia }));
    },
  );
});

describe('toModelMessages with toolResultMedia hoist', () => {
  it('keeps the text of each result, adds the note, and puts both tools images in ONE user message after them', async () => {
    const messages = await toModelMessages(oneStep(), { toolResultMedia: 'hoist' });
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
    expect(wire(messages[2])).toMatchObject({
      content: [
        { toolCallId: 'c1', output: { type: 'text', value: `one\n${NOTE}` } },
        { toolCallId: 'c2', output: { type: 'text', value: `two\n${NOTE}` } },
      ],
    });
    expect(wire(messages[3])).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: OUTPUT_INTRO },
        { type: 'text', text: 'L1' },
        file(A),
        { type: 'text', text: 'L2' },
        file(B, 'image/jpeg'),
        file(C),
      ],
    });
  });

  it('collects the images in the order of the tool parts, not the order of the results', async () => {
    const messages = await toModelMessages(
      [
        userText('u1', 'q'),
        assistantStep(
          'a1',
          attachedPart('c9', 'last id first', [shot(C, 'third')]),
          attachedPart('c1', 'second', [shot(A, 'first'), shot(B)]),
        ),
      ],
      { toolResultMedia: 'hoist' },
    );
    expect(fileUrls(messages[3])).toEqual([C, A, B]);
  });

  it('hoists each Step on its own: a later Step does not add its images to an earlier message', async () => {
    const messages = await toModelMessages(
      [
        userText('u1', 'q'),
        assistantStep('a1', attachedPart('c1', 'one', [shot(A, 'first')])),
        assistantStep('a2', attachedPart('c2', 'two', [shot(B, 'second')]), plainPart('c3', 'x')),
        assistantStep('a3', plainPart('c4', 'no images here')),
        userText('u2', 'next'),
      ],
      { toolResultMedia: 'hoist' },
    );
    expect(messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'user', // images of a1
      'assistant',
      'tool',
      'user', // images of a2
      'assistant',
      'tool', // a3 has none: nothing is hoisted
      'user', // the real one
    ]);
    expect(fileUrls(messages[3])).toEqual([A]);
    expect(fileUrls(messages[6])).toEqual([B]);
    expect(fileUrls(messages[9])).toEqual([]);
  });

  it('adds nothing for results that have no attachments, and none for errors', async () => {
    const history: UIMessage[] = [
      userText('u1', 'q'),
      assistantStep('a1', plainPart('c1', 'plain'), {
        type: 'tool-view',
        toolCallId: 'c2',
        state: 'output-error',
        input: {},
        errorText: 'failed',
      } as UIMessage['parts'][number]),
    ];
    expect(await toModelMessages(history, { toolResultMedia: 'hoist' })).toEqual(
      await toModelMessages(history),
    );
  });

  it('only changes the results that have attachments within a mixed step', async () => {
    const messages = await toModelMessages(
      [
        userText('u1', 'q'),
        assistantStep('a1', plainPart('c1', 'plain'), attachedPart('c2', 'seen', [shot(A)])),
      ],
      { toolResultMedia: 'hoist' },
    );
    expect(wire(messages[2])).toMatchObject({
      content: [
        { toolCallId: 'c1', output: { type: 'text', value: 'plain' } },
        { toolCallId: 'c2', output: { type: 'text', value: `seen\n${NOTE}` } },
      ],
    });
  });

  it('puts no label text in front of an image without one', async () => {
    const messages = await toModelMessages(
      [userText('u1', 'q'), assistantStep('a1', attachedPart('c1', 'x', [shot(A), shot(B, ' ')]))],
      { toolResultMedia: 'hoist' },
    );
    expect(wire(messages[3])).toEqual({
      role: 'user',
      content: [{ type: 'text', text: OUTPUT_INTRO }, file(A), file(B)],
    });
  });

  it('puts the images after the tool message of the block they belong to, when one message holds several blocks', async () => {
    const messages = await toModelMessages(
      [
        userText('u1', 'q'),
        assistantStep(
          'a1',
          attachedPart('c1', 'one', [shot(A)]),
          { type: 'step-start' },
          attachedPart('c2', 'two', [shot(B)]),
        ),
      ],
      { toolResultMedia: 'hoist' },
    );
    expect(messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'user',
      'assistant',
      'tool',
      'user',
    ]);
    expect(fileUrls(messages[3])).toEqual([A]);
    expect(fileUrls(messages[6])).toEqual([B]);
  });
});

// --- the two provider packages the host builds its models from ---------------------------------

function recorder() {
  const bodies: Record<string, unknown>[] = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(
      JSON.stringify({ error: { message: 'recorded', type: 'invalid_request_error' } }),
      { status: 400, headers: { 'content-type': 'application/json' } },
    );
  };
  return { bodies, fetch };
}

const gateway = ({ path }: { path: string }) => `https://gateway.test/v1${path}`;
const headers = () => ({ Authorization: 'Bearer test-key' });

/** The request body the provider package builds for these model messages, as the host's models would send it. */
async function bodyOf(api: 'responses' | 'chat', messages: ModelMessage[]) {
  const { bodies, fetch } = recorder();
  const model =
    api === 'responses'
      ? new OpenAIResponsesLanguageModel('m', {
          provider: 'agent-openai-compatible.responses',
          url: gateway,
          headers,
          fetch,
        })
      : new OpenAICompatibleChatLanguageModel('m', {
          provider: 'agent-openai-compatible.chat',
          url: gateway,
          headers,
          includeUsage: true,
          fetch,
        });
  for await (const event of fromAiSdk(model).stream({
    system: 'sys',
    messages,
    tools: [],
    maxOutputTokens: 100,
    signal: new AbortController().signal,
  })) {
    void event;
  }
  expect(bodies).toHaveLength(1);
  return bodies[0] as Record<string, unknown>;
}

type ChatMessage = { role: string; content: unknown; tool_call_id?: string };
const chatMessages = (body: Record<string, unknown>) => body.messages as ChatMessage[];

describe('what the provider packages send', () => {
  it('Responses, inline: a function_call_output holds input_text and input_image', async () => {
    const messages = await toModelMessages(oneStep(), { toolResultMedia: 'inline' });
    const body = await bodyOf('responses', messages);
    const outputs = (body.input as { type: string; call_id?: string; output?: unknown }[]).filter(
      (item) => item.type === 'function_call_output',
    );
    expect(outputs).toEqual([
      {
        type: 'function_call_output',
        call_id: 'c1',
        output: [
          { type: 'input_text', text: 'one' },
          { type: 'input_text', text: 'L1' },
          { type: 'input_image', image_url: A },
        ],
      },
      {
        type: 'function_call_output',
        call_id: 'c2',
        output: [
          { type: 'input_text', text: 'two' },
          { type: 'input_text', text: 'L2' },
          { type: 'input_image', image_url: B },
          { type: 'input_image', image_url: C },
        ],
      },
    ]);
  });

  it('Chat, hoist: tool messages are plain text, the images are image_url parts of one user message', async () => {
    const messages = await toModelMessages(oneStep(), { toolResultMedia: 'hoist' });
    const sent = chatMessages(await bodyOf('chat', messages));
    expect(sent.map((m) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
      'tool',
      'user',
    ]);
    const tools = sent.filter((m) => m.role === 'tool');
    expect(tools).toEqual([
      { role: 'tool', tool_call_id: 'c1', content: `one\n${NOTE}` },
      { role: 'tool', tool_call_id: 'c2', content: `two\n${NOTE}` },
    ]);
    expect(sent[5]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: OUTPUT_INTRO },
        { type: 'text', text: 'L1' },
        { type: 'image_url', image_url: { url: A } },
        { type: 'text', text: 'L2' },
        { type: 'image_url', image_url: { url: B } },
        { type: 'image_url', image_url: { url: C } },
      ],
    });
  });

  it('Chat, hoist: no tool message carries base64, however many images', async () => {
    const big = dataUrl(5000);
    const messages = await toModelMessages(
      [
        userText('u1', 'q'),
        assistantStep(
          'a1',
          attachedPart('c1', 'one', [shot(big, 'L1'), shot(big)]),
          attachedPart('c2', 'two', [shot(big)]),
        ),
        assistantStep('a2', attachedPart('c3', 'three', [shot(big)])),
      ],
      { toolResultMedia: 'hoist' },
    );
    const sent = chatMessages(await bodyOf('chat', messages));
    const tools = sent.filter((m) => m.role === 'tool');
    expect(tools).toHaveLength(3);
    for (const message of tools) {
      expect(typeof message.content).toBe('string');
      expect(JSON.stringify(message)).not.toContain('base64');
      expect(JSON.stringify(message)).not.toContain('QUJD');
    }
    // The images are there, as image parts of the user messages.
    expect(JSON.stringify(sent.filter((m) => m.role === 'user'))).toContain('base64');
  });

  it('Chat, inline: a gateway client without multi-part tool content stringifies the images into the tool message, which is why hoist exists', async () => {
    const messages = await toModelMessages(oneStep(), { toolResultMedia: 'inline' });
    const sent = chatMessages(await bodyOf('chat', messages));
    const first = sent.find((m) => m.role === 'tool');
    expect(typeof first?.content).toBe('string');
    expect(first?.content as string).toContain('QUJD');
    expect(first?.content as string).toContain('"type":"file"');
  });
});
