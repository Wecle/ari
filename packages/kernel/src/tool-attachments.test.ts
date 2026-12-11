import { readUIMessageStream, type UIMessage, type UIMessageChunk } from 'ai';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { CLEARED_RESULT, clearOldResults } from './compaction';
import type { AgentEvent } from './events';
import { listMediaRefs, replaceMediaRefs } from './media-refs';
import { toolOutputContent, toolOutputDetails } from './parts';
import { renderForSummary } from './summarizer';
import { type Ctx, run, setup, stepEnds } from './testing/harness';
import { assistantStep, dataUrl, fileUrls, shot, userFile, userText } from './testing/media';
import { call, finish, say } from './testing/scripted-model';
import type { ToolDef, ToolResult } from './tools';
import { toUiMessageStream } from './ui-stream';

const view = (result: ToolResult | (() => ToolResult)): ToolDef<Ctx> => ({
  name: 'view',
  description: 'View something',
  inputSchema: z.object({ q: z.string() }),
  exposure: 'always',
  async execute() {
    return typeof result === 'function' ? result() : result;
  },
});

const oneCall = () => [
  [call('c1', 'view', { q: 'x' }), finish('tool-calls')],
  [say('done'), finish()],
];

const toolResultEvent = (events: AgentEvent[]) =>
  events.flatMap((event) => (event.type === 'tool_result' ? [event] : []))[0];

const storedToolPart = (events: AgentEvent[]) =>
  stepEnds(events)
    .flatMap((end) => end.messages.flatMap((message) => message.parts))
    .find((part) => part.type === 'tool-view') as Record<string, unknown> | undefined;

async function chunksOf(events: AgentEvent[]): Promise<UIMessageChunk[]> {
  async function* source() {
    for (const event of events) yield event;
  }
  const reader = toUiMessageStream(source(), { errorText: () => 'failed' }).getReader();
  const out: UIMessageChunk[] = [];
  for (;;) {
    const next = await reader.read();
    if (next.done) return out;
    out.push(next.value);
  }
}

const A = dataUrl(1);
const B = dataUrl(2, 'image/jpeg');

describe('a tool result with attachments', () => {
  it('is stored with an output of { content, attachments }', async () => {
    const attachments = [shot('asset:ast_a', '[图片 #1]'), shot(B, undefined, 'image/jpeg')];
    const { input } = setup(oneCall(), { tools: [view({ content: 'found', attachments })] });
    const { events, result } = await run(input);

    expect(result.end.reason).toBe('completed');
    expect(storedToolPart(events)).toMatchObject({
      state: 'output-available',
      output: { content: 'found', attachments },
    });
  });

  it.each([
    ['none', undefined],
    ['an empty list', []],
  ])('is stored as a plain string with %s', async (_name, attachments) => {
    const { input } = setup(oneCall(), {
      tools: [view({ content: 'found', ...(attachments ? { attachments } : {}) })],
    });
    const { events } = await run(input);

    expect(storedToolPart(events)).toMatchObject({ state: 'output-available', output: 'found' });
    expect(toolResultEvent(events)).not.toHaveProperty('attachments');
  });

  it('rides the tool_result event, and nothing else of the attachment does', async () => {
    const attachments = [shot('asset:ast_a', 'L')];
    const { input } = setup(oneCall(), {
      tools: [
        view({
          content: 'found',
          attachments: [{ ...attachments[0], extra: 'dropped' }] as never,
        }),
      ],
    });
    const { events } = await run(input);

    expect(toolResultEvent(events)).toMatchObject({ content: 'found', isError: false });
    expect(toolResultEvent(events)?.attachments).toEqual(attachments);
    expect(JSON.stringify(storedToolPart(events))).not.toContain('dropped');
  });

  it('is ignored when the result is an error: nothing in the event, nothing stored', async () => {
    const { input } = setup(oneCall(), {
      tools: [view({ content: 'nope', isError: true, attachments: [shot('asset:ast_secret')] })],
    });
    const { events } = await run(input);

    expect(toolResultEvent(events)).toMatchObject({ content: 'nope', isError: true });
    expect(toolResultEvent(events)).not.toHaveProperty('attachments');
    const part = storedToolPart(events);
    expect(part).toMatchObject({ state: 'output-error', errorText: 'nope' });
    expect(JSON.stringify(stepEnds(events).map((end) => end.messages))).not.toContain('ast_secret');
  });

  it('keeps the well-formed attachments and drops the others, still answering the call', async () => {
    const good = shot('asset:ast_ok', 'fine');
    const { input } = setup(oneCall(), {
      tools: [
        view({
          content: 'found',
          attachments: [
            { mediaType: 'image/png' },
            good,
            { url: '', mediaType: 'image/png' },
            { url: 'not a url', mediaType: 'image/png' },
            { url: 'asset:ast_x', mediaType: '' },
            { url: 'asset:ast_y', mediaType: 'image/png', label: 7 },
            null,
          ] as never,
        }),
      ],
    });
    const { events, result } = await run(input);

    expect(result.end.reason).toBe('completed');
    expect(toolResultEvent(events)?.attachments).toEqual([good]);
    expect(storedToolPart(events)).toMatchObject({
      output: { content: 'found', attachments: [good] },
    });
  });

  it.each([
    ['a string', 'asset:ast_a'],
    ['an object', { url: 'asset:ast_a', mediaType: 'image/png' }],
    ['all of them bad', [{ url: 'x' }]],
  ])('stores a plain string when the attachments are %s', async (_name, attachments) => {
    const { input } = setup(oneCall(), {
      tools: [view({ content: 'found', attachments: attachments as never })],
    });
    const { events, result } = await run(input);

    expect(result.end.reason).toBe('completed');
    expect(storedToolPart(events)).toMatchObject({ output: 'found' });
    expect(toolResultEvent(events)).not.toHaveProperty('attachments');
  });

  it('is cut down in content only: a long text is capped, the attachments stay', async () => {
    const attachments = [shot('asset:ast_a', 'L'), shot('asset:ast_b')];
    const long = 'x'.repeat(20_000);
    const { input } = setup(oneCall(), { tools: [view({ content: long, attachments })] });
    const { events } = await run(input);

    const stored = storedToolPart(events)?.output as { content: string; attachments: unknown[] };
    expect(stored.content.length).toBeLessThan(long.length);
    expect(stored.content).toContain('结果过长');
    expect(stored.attachments).toEqual(attachments);
    expect(toolResultEvent(events)?.attachments).toEqual(attachments);
    expect(events.some((e) => e.type === 'compaction' && e.level === 'tool_result_cap')).toBe(true);
  });

  it('is not counted in maxResultChars: huge urls and labels do not make a short text get cut', async () => {
    const attachments = [shot(dataUrl(20_000), 'l'.repeat(10_000))];
    const { input } = setup(oneCall(), { tools: [view({ content: 'short', attachments })] });
    const { events } = await run(input);

    expect(storedToolPart(events)).toMatchObject({ output: { content: 'short', attachments } });
    expect(events.some((e) => e.type === 'compaction' && e.level === 'tool_result_cap')).toBe(
      false,
    );
  });

  it('can be added by an afterToolCall hook, which is then held to the same rules', async () => {
    const added = shot('asset:ast_hook', 'hooked');
    const { input } = setup(oneCall(), {
      tools: [view({ content: 'found' })],
      profile: {
        hooks: {
          afterToolCall: (_call, result) => ({
            ...result,
            attachments: [added, { url: 'x' } as never],
          }),
        },
      },
    });
    const { events } = await run(input);

    expect(toolResultEvent(events)?.attachments).toEqual([added]);
    expect(storedToolPart(events)).toMatchObject({
      output: { content: 'found', attachments: [added] },
    });
  });
});

describe('what the model is sent for a stored result with attachments', () => {
  const tools = () => [view({ content: 'found', attachments: [shot(A, 'L1'), shot(B, 'L2')] })];

  it('is content-type output in the tool message by default (inline)', async () => {
    const { input, model } = setup(oneCall(), { tools: tools() });
    await run(input);

    const tool = model.requests[1]?.messages.find((m) => m.role === 'tool');
    expect(tool).toBeDefined();
    const [result] = (tool?.content ?? []) as { output: { type: string; value: unknown[] } }[];
    expect(result?.output.type).toBe('content');
    expect(fileUrls(tool)).toEqual([]);
    expect(JSON.parse(JSON.stringify(result?.output.value))).toEqual([
      { type: 'text', text: 'found' },
      { type: 'text', text: 'L1' },
      { type: 'file', mediaType: 'image/png', data: { type: 'url', url: A } },
      { type: 'text', text: 'L2' },
      { type: 'file', mediaType: 'image/png', data: { type: 'url', url: B } },
    ]);
  });

  it('follows the profile: hoist sends text in the tool message and the images in a user message after it', async () => {
    const { input, model } = setup(oneCall(), {
      tools: tools(),
      profile: { toolResultMedia: 'hoist' },
    });
    await run(input);

    const sent = model.requests[1]?.messages ?? [];
    expect(sent.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
    expect(fileUrls(sent[3])).toEqual([A, B]);
    expect(JSON.stringify(sent[2])).not.toContain('QUJD');
  });

  it('does not store the hoisted message: the Turn writes the step as it was, and the next Turn hoists again', async () => {
    const hoisting = { toolResultMedia: 'hoist' as const };
    const firstSetup = setup(oneCall(), { tools: tools(), profile: hoisting });
    const first = await run(firstSetup.input);
    const stored = stepEnds(first.events).flatMap((end) => end.messages);
    expect(stored.map((m) => m.role)).toEqual(['assistant', 'assistant']);
    expect(JSON.stringify(stored)).not.toContain('以下是工具结果中的图片');

    const second = setup([[say('again'), finish()]], {
      tools: tools(),
      profile: hoisting,
      history: [firstSetup.input.userMessage, ...stored],
      userMessage: userText('u2', 'next'),
    });
    await run(second.input);
    const sent = second.model.requests[0]?.messages ?? [];
    expect(sent.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'user',
      'assistant',
      'user',
    ]);
    expect(fileUrls(sent[3])).toEqual([A, B]);
  });

  it('shows the model what the history said, so a Turn that answers from the images completes', async () => {
    const { input } = setup(oneCall(), { tools: tools() });
    const { result } = await run(input);
    expect(result.end.reason).toBe('completed');
  });
});

describe('the UI stream of a result with attachments', () => {
  it('carries the attachments in the tool output, so the client holds what is stored', async () => {
    const attachments = [shot('asset:ast_a', 'L'), shot(B, undefined, 'image/jpeg')];
    const { input } = setup(oneCall(), { tools: [view({ content: 'found', attachments })] });
    const { events } = await run(input);
    const chunks = await chunksOf(events);

    const chunk = chunks.find((c) => c.type === 'tool-output-available');
    expect(chunk).toEqual({
      type: 'tool-output-available',
      toolCallId: 'c1',
      output: { content: 'found', attachments },
    });

    let message: UIMessage | undefined;
    for await (const snapshot of readUIMessageStream({
      stream: new ReadableStream({
        start(controller) {
          for (const c of chunks) controller.enqueue(c);
          controller.close();
        },
      }),
    })) {
      message = snapshot;
    }
    const built = message?.parts.find((part) => part.type === 'tool-view');
    expect(built).toMatchObject({ output: storedToolPart(events)?.output });
  });

  it('keeps a plain string output when there are none, and has no attachments on an error', async () => {
    const plain = await run(setup(oneCall(), { tools: [view({ content: 'found' })] }).input);
    expect(
      (await chunksOf(plain.events)).find((c) => c.type === 'tool-output-available'),
    ).toMatchObject({ output: 'found' });

    const failed = await run(
      setup(oneCall(), {
        tools: [view({ content: 'nope', isError: true, attachments: [shot('asset:ast_a')] })],
      }).input,
    );
    const chunks = await chunksOf(failed.events);
    expect(chunks.find((c) => c.type === 'tool-output-error')).toEqual({
      type: 'tool-output-error',
      toolCallId: 'c1',
      errorText: 'nope',
    });
    expect(JSON.stringify(chunks)).not.toContain('ast_a');
  });

  it('adds no part type: the chunk types are the ones a result without attachments streams', async () => {
    const types = async (result: ToolResult) =>
      (await chunksOf((await run(setup(oneCall(), { tools: [view(result)] }).input)).events)).map(
        (c) => c.type,
      );
    expect(await types({ content: 'found', attachments: [shot('asset:ast_a')] })).toEqual(
      await types({ content: 'found' }),
    );
  });
});

describe('resolveParts and attachments', () => {
  const resolved = () => {
    const seen: string[][] = [];
    const resolveParts = (messages: UIMessage[]) => {
      const refs = listMediaRefs(messages);
      seen.push(refs.map((ref) => ref.url));
      return replaceMediaRefs(
        messages,
        refs.map((ref, i) => ({
          url: dataUrl(i + 1),
          mediaType: ref.mediaType,
          label: `[图片 #${i + 1}]`,
        })),
      );
    };
    return { seen, resolveParts };
  };

  it('lets the model see the replaced urls while what is stored keeps the references', async () => {
    const { seen, resolveParts } = resolved();
    const history: UIMessage[] = [
      {
        id: 'u0',
        role: 'user',
        parts: [{ type: 'text', text: '看这张' }, userFile('asset:ast_user', '阿青.png')],
      },
      assistantStep('a0', { type: 'text', text: '好的', state: 'done' }),
    ];
    const snapshot = JSON.stringify(history);
    const { input, model } = setup(oneCall(), {
      history,
      tools: [
        view({ content: 'found', attachments: [shot('asset:ast_tool', '[图片 #2] 原标签')] }),
      ],
      profile: { resolveParts },
    });
    const { events, result } = await run(input);

    expect(result.end.reason).toBe('completed');
    // The host saw the stored references every time, never what an earlier call made of them.
    expect(seen).toEqual([['asset:ast_user'], ['asset:ast_user', 'asset:ast_tool']]);
    // The model got the replaced ones.
    expect(fileUrls(model.requests[0]?.messages[0])).toEqual([dataUrl(1)]);
    expect(fileUrls(model.requests[1]?.messages[0])).toEqual([dataUrl(1)]);
    const tool = model.requests[1]?.messages.find((m) => m.role === 'tool');
    expect(JSON.stringify(tool)).toContain(dataUrl(2));
    expect(JSON.stringify(tool)).toContain('[图片 #2]');
    expect(JSON.stringify(tool)).not.toContain('ast_tool');
    // What the Turn stores is still the reference, and the history it was given is untouched.
    expect(storedToolPart(events)).toMatchObject({
      output: {
        content: 'found',
        attachments: [{ url: 'asset:ast_tool', label: '[图片 #2] 原标签' }],
      },
    });
    expect(JSON.stringify(stepEnds(events).map((end) => end.messages))).not.toContain('base64');
    expect(JSON.stringify(history)).toBe(snapshot);
  });

  it('works the same for a hoisting profile', async () => {
    const { resolveParts } = resolved();
    const { input, model } = setup(oneCall(), {
      tools: [view({ content: 'found', attachments: [shot('asset:ast_tool')] })],
      profile: { resolveParts, toolResultMedia: 'hoist' },
    });
    const { result } = await run(input);

    expect(result.end.reason).toBe('completed');
    const sent = model.requests[1]?.messages ?? [];
    expect(sent.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
    expect(fileUrls(sent[3])).toEqual([dataUrl(1)]);
  });

  it('turns a replacement count that does not match into a failed Turn, not a bad request', async () => {
    const { input, model } = setup(oneCall(), {
      history: [
        {
          id: 'u0',
          role: 'user',
          parts: [userFile('asset:ast_user'), { type: 'text', text: 'x' }],
        },
        assistantStep('a0', { type: 'text', text: 'ok', state: 'done' }),
      ],
      profile: { resolveParts: (messages) => replaceMediaRefs(messages, []) },
    });
    const { result } = await run(input);

    expect(result.end).toMatchObject({ reason: 'error', code: 'resolve_parts_failed' });
    expect(model.requests).toHaveLength(0);
  });
});

describe('a tool result with details (P1-1 dual-channel output)', () => {
  it('stores { content, details } for host/UI, streams it, and sends only content to the model and summarizer', async () => {
    const details = {
      kind: 'storyboard',
      title: '雨夜',
      shots: [{ id: 's1', body: 'SECRET_CARD' }],
    };
    const { input, model } = setup(oneCall(), {
      tools: [view({ content: '{"kind":"storyboard","shotCount":1}', details })],
    });
    const { events, result } = await run(input);

    expect(result.end.reason).toBe('completed');
    expect(toolResultEvent(events)).toMatchObject({
      content: '{"kind":"storyboard","shotCount":1}',
      details,
    });
    const storedOutput = storedToolPart(events)?.output;
    expect(storedOutput).toEqual({
      content: '{"kind":"storyboard","shotCount":1}',
      details,
    });
    expect(toolOutputContent(storedOutput)).toBe('{"kind":"storyboard","shotCount":1}');
    expect(toolOutputDetails(storedOutput)).toEqual(details);

    // Next step's LLM request only receives `content`, never `details`.
    const sent = JSON.stringify(model.requests[1]?.messages ?? []);
    expect(sent).toContain('shotCount');
    expect(sent).not.toContain('SECRET_CARD');

    // UI stream carries the same wrapped output for immediate client rendering.
    const chunks = await chunksOf(events);
    expect(chunks.find((c) => c.type === 'tool-output-available')).toEqual({
      type: 'tool-output-available',
      toolCallId: 'c1',
      output: { content: '{"kind":"storyboard","shotCount":1}', details },
    });

    // Summary input and Level 2 clearing never leak `details`.
    const storedMessages = stepEnds(events).flatMap((end) => end.messages);
    expect(renderForSummary(storedMessages).join('\n')).not.toContain('SECRET_CARD');
    const cleared = clearOldResults(storedMessages, {
      currentTurnStart: storedMessages.length,
      keepRecentResults: 0,
      includeCurrentTurn: false,
    });
    expect(JSON.stringify(cleared.messages)).toContain(CLEARED_RESULT);
    expect(JSON.stringify(cleared.messages)).not.toContain('SECRET_CARD');
  });

  it('combines attachments and details in one wrapper and drops details on isError', async () => {
    const attachments = [shot('asset:ast_a', 'L')];
    const details = { meta: 'ok' };
    const { input, model } = setup(oneCall(), {
      tools: [view({ content: 'ok', attachments, details })],
    });
    const { events } = await run(input);
    expect(storedToolPart(events)?.output).toEqual({ content: 'ok', attachments, details });
    expect(JSON.stringify(model.requests[1]?.messages ?? [])).not.toContain('"meta"');

    const failed = await run(
      setup(oneCall(), {
        tools: [view({ content: 'err', isError: true, details: { leaked: true } })],
      }).input,
    );
    expect(toolResultEvent(failed.events)).not.toHaveProperty('details');
    expect(JSON.stringify(stepEnds(failed.events))).not.toContain('leaked');
  });
});
