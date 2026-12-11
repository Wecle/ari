import { readUIMessageStream, type UIMessage, type UIMessageChunk } from 'ai';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { AgentEvent } from './events';
import { findHistoryViolations, toModelMessages } from './messages';
import { MAX_SOURCES_PER_CALL, type Source } from './parts';
import { type Ctx, run, setup, stepEnds } from './testing/harness';
import { call, finish, say } from './testing/scripted-model';
import type { ToolDef, ToolResult } from './tools';
import { toUiMessageStream } from './ui-stream';

const page = (n: number): Source => ({
  title: `页面 ${n}`,
  url: `https://site${n}.example/a`,
  domain: `site${n}.example`,
});

const lookup = (result: ToolResult): ToolDef<Ctx> => ({
  name: 'lookup',
  description: 'Look something up',
  inputSchema: z.object({ q: z.string() }),
  exposure: 'always',
  async execute() {
    return result;
  },
});

const scriptOneCall = () => [
  [call('c1', 'lookup', { q: 'x' }), finish('tool-calls')],
  [say('done'), finish()],
];

const toolResult = (events: AgentEvent[]) =>
  events.flatMap((event) => (event.type === 'tool_result' ? [event] : []))[0];

const storedParts = (events: AgentEvent[]) =>
  stepEnds(events).flatMap((end) => end.messages.flatMap((message) => message.parts));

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

describe('tool result sources', () => {
  it('rides the tool_result event and is stored right after its tool part under the call id', async () => {
    const sources = [page(1), page(2)];
    const { input } = setup(scriptOneCall(), { tools: [lookup({ content: 'found', sources })] });
    const { events } = await run(input);

    expect(toolResult(events)).toMatchObject({ toolCallId: 'c1', isError: false, sources });
    const parts = storedParts(events);
    const toolIndex = parts.findIndex((part) => part.type === 'tool-lookup');
    expect(parts[toolIndex]).toMatchObject({ state: 'output-available', output: 'found' });
    expect(parts[toolIndex + 1]).toEqual({
      type: 'data-sources',
      id: 'c1',
      data: { items: sources },
    });
  });

  it('is left out of an error result', async () => {
    const { input } = setup(scriptOneCall(), {
      tools: [lookup({ content: 'nope', isError: true, sources: [page(1)] })],
    });
    const { events } = await run(input);

    expect(toolResult(events)).not.toHaveProperty('sources');
    expect(storedParts(events).some((part) => part.type === 'data-sources')).toBe(false);
  });

  it.each([
    ['an empty list', []],
    ['a javascript: url', [{ ...page(1), url: 'javascript:alert(1)' }]],
    ['a url that is not a url', [{ ...page(1), url: 'not a url' }]],
    ['an empty title', [{ ...page(1), title: '' }]],
    [
      `more than ${MAX_SOURCES_PER_CALL} items`,
      Array.from({ length: MAX_SOURCES_PER_CALL + 1 }, (_, n) => page(n)),
    ],
  ])('drops %s but still answers the call', async (_name, sources) => {
    const { input } = setup(scriptOneCall(), { tools: [lookup({ content: 'found', sources })] });
    const { events, result } = await run(input);

    expect(result.end.reason).toBe('completed');
    expect(toolResult(events)).toMatchObject({ content: 'found', isError: false });
    expect(toolResult(events)).not.toHaveProperty('sources');
    expect(storedParts(events).some((part) => part.type === 'data-sources')).toBe(false);
  });

  it('streams a non-transient data-sources chunk that rebuilds to the stored message', async () => {
    const sources = [page(1)];
    const { input } = setup(scriptOneCall(), { tools: [lookup({ content: 'found', sources })] });
    const { events } = await run(input);
    const chunks = await chunksOf(events);

    const chunk = chunks.find((c) => c.type === 'data-sources');
    expect(chunk).toEqual({ type: 'data-sources', id: 'c1', data: { items: sources } });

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
    const sourcesPart = message?.parts.find((part) => part.type === 'data-sources');
    expect(sourcesPart).toMatchObject({ id: 'c1', data: { items: sources } });
  });

  it('never reaches the model', async () => {
    const sources = [page(1)];
    const { input, model } = setup(scriptOneCall(), {
      tools: [lookup({ content: 'found', sources })],
    });
    await run(input);

    // The second request carries the first step's messages, including its stored data-sources part.
    const secondRequest = JSON.stringify(model.requests[1]?.messages);
    expect(secondRequest).toContain('found');
    expect(secondRequest).not.toContain('site1.example');
    expect(secondRequest).not.toContain('页面 1');
  });
});

describe('data-sources in history', () => {
  const withSources = (data: unknown): UIMessage => ({
    id: 'a1',
    role: 'assistant',
    parts: [
      {
        type: 'tool-lookup',
        toolCallId: 'c1',
        state: 'output-available',
        input: { q: 'x' },
        output: 'found',
      },
      { type: 'data-sources', id: 'c1', data } as UIMessage['parts'][number],
    ],
  });

  it('accepts a valid part and drops it from the model messages', async () => {
    const message = withSources({ items: [page(1)] });
    expect(findHistoryViolations([message])).toEqual([]);
    expect(JSON.stringify(await toModelMessages([message]))).not.toContain('site1.example');
  });

  it('flags a malformed part as an invalid data part', () => {
    const violations = findHistoryViolations([withSources({ items: [{ title: 'x' }] })]);
    expect(violations).toEqual([
      { kind: 'invalid_data_part', messageId: 'a1', partType: 'data-sources' },
    ]);
  });
});
