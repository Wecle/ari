import type { UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import { assertValidHistory, toModelMessages } from './messages';
import { agentMessageMetadataSchema } from './parts';
import { fakeClock } from './testing/fake-clock';
import { type Ctx, echo, run, setup, stepEnds, text } from './testing/harness';
import { recordingTelemetry } from './testing/recording-telemetry';
import { call, finish, say, thenHang, think, usage } from './testing/scripted-model';
import type { ToolDef } from './tools';

const failure = (code: 'server' | 'invalid_request' | 'transport', message = 'cut') =>
  ({ type: 'error', code, message }) as const;

const assistantOf = (message: UIMessage | undefined) => ({
  role: message?.role,
  metadata: message?.metadata,
  types: message?.parts.map((part) => part.type),
});

describe('a step interrupted after it showed text (design §10.4)', () => {
  describe('by a model error', () => {
    it('keeps the visible text as an assistant message marked interrupted: error', async () => {
      const { model, input } = setup([[say('half a sen'), failure('server')], [say('never')]]);
      const { events, result } = await run(input);

      expect(result.end).toEqual({ reason: 'error', code: 'server', message: 'cut' });
      expect(model.requests).toHaveLength(1);
      const [end] = stepEnds(events);
      expect(end).toMatchObject({ step: 1, finishReason: 'error', usage: usage(0, 0) });
      expect(end?.messages).toEqual([
        {
          id: 'id-1',
          role: 'assistant',
          metadata: { turnId: 'run-1', interrupted: 'error' },
          parts: [{ type: 'text', text: 'half a sen', state: 'done' }],
        },
      ]);
      expect(agentMessageMetadataSchema.safeParse(end?.messages[0]?.metadata).success).toBe(true);
    });

    it('keeps reasoning and text in order and drops every tool part', async () => {
      const { input } = setup([
        [
          think('hmm'),
          say('let me look'),
          call('c1', 'echo', { q: 'x' }),
          say(' again', 't1'),
          failure('server'),
        ],
      ]);
      const { events } = await run(input);
      const [message] = stepEnds(events).flatMap((e) => e.messages);
      expect(message?.parts).toEqual([
        { type: 'reasoning', text: 'hmm', state: 'done' },
        { type: 'text', text: 'let me look', state: 'done' },
        { type: 'text', text: ' again', state: 'done' },
      ]);
    });

    it('puts it after the summary marker and reminders that came before the step', async () => {
      const { input } = setup([[say('par'), failure('server')]], {
        profile: { hooks: { prepareStep: () => ({ messages: ['please hurry'] }) } },
      });
      const { events } = await run(input);
      const messages = stepEnds(events).flatMap((e) => e.messages);
      expect(messages.map((m) => [m.role, m.metadata])).toEqual([
        ['user', { turnId: 'run-1' }],
        ['assistant', { turnId: 'run-1', interrupted: 'error' }],
      ]);
      expect(messages[0]?.parts[0]).toMatchObject({ type: 'data-notice' });
    });

    it('leaves no message when only reasoning, whitespace or nothing had come out', async () => {
      for (const partial of [[think('hmm')], [say('  \n')], [think('hmm'), say(' ')], []]) {
        const { input } = setup([[...partial, failure('invalid_request')]]);
        const { events, result } = await run(input);
        expect(result.end).toMatchObject({ reason: 'error', code: 'invalid_request' });
        expect(stepEnds(events)).toEqual([]);
      }
    });

    it('keeps the text of a stream that closed without saying how it ended', async () => {
      const { input } = setup([[say('half')]]);
      const { events, result } = await run(input);
      expect(result.end).toMatchObject({ reason: 'error', code: 'transport' });
      expect(stepEnds(events).flatMap((e) => e.messages.map(assistantOf))).toEqual([
        { role: 'assistant', metadata: { turnId: 'run-1', interrupted: 'error' }, types: ['text'] },
      ]);
    });

    it('leaves no message when the step finished but was refused by the content filter', async () => {
      const { input } = setup([[say('x'), finish('content-filter')]]);
      const { events } = await run(input);
      expect(stepEnds(events).flatMap((e) => e.messages)).toEqual([]);
    });

    it('does not bill what the provider never reported, and still estimates it', async () => {
      const { input } = setup([[say('half'), failure('server')]]);
      const { result } = await run(input);
      expect(result.usage).toEqual(usage(0, 0));
      expect(result.estimatedUsage?.outputTokens).toBeGreaterThan(0);
    });

    it('records the step as discarded', async () => {
      const telemetry = recordingTelemetry();
      const { input } = setup([[say('half'), failure('server')]], { profile: { telemetry } });
      await run(input);
      const step = telemetry.spans.filter((span) => span.name === 'step');
      expect(step).toHaveLength(1);
      expect(step[0]?.end).toMatchObject({ outcome: 'discarded' });
    });

    it('leaves a history the next Turn can send, text and all', async () => {
      const first = setup([[say('half a sen'), failure('server')]]);
      const { events } = await run(first.input);
      const saved = stepEnds(events).flatMap((e) => e.messages);
      const history = [first.input.userMessage, ...saved];
      assertValidHistory(history);

      const second = setup([[say('ok'), finish()]], {
        history,
        userMessage: text('u2', 'user', 'go on'),
      });
      await run(second.input);
      const sent = await toModelMessages([...history, text('u2', 'user', 'go on')]);
      expect(second.model.requests[0]?.messages).toEqual(sent);
      expect(JSON.stringify(sent)).toContain('half a sen');
    });
  });

  describe('by the idle timeout', () => {
    it('keeps the text, marked interrupted: error', async () => {
      const clock = fakeClock();
      const { input } = setup([() => thenHang([say('par')])], { clock });
      // The idle timer of the next event is set once the consumer has taken the text.
      const { events, result } = await run(input, (event) => {
        if (event.type === 'text_delta')
          void clock.untilPending().then(() => clock.advance(180_000));
      });
      expect(result.end).toMatchObject({ reason: 'error', code: 'timeout' });
      expect(stepEnds(events).flatMap((e) => e.messages.map(assistantOf))).toEqual([
        {
          role: 'assistant',
          metadata: { turnId: 'run-1', interrupted: 'error' },
          types: ['text'],
        },
      ]);
    });

    it('leaves nothing when the stream was silent from the start (that is retried instead)', async () => {
      const clock = fakeClock();
      const { input } = setup([() => thenHang([think('hmm')]), [say('ok'), finish()]], { clock });
      const { events, result } = await run(input, (event) => {
        if (event.type === 'reasoning_delta') {
          void clock.untilPending().then(() => clock.advance(180_000));
        }
        if (event.type === 'retry') queueMicrotask(() => clock.advance(event.delayMs));
      });
      expect(result.end).toEqual({ reason: 'completed' });
      expect(stepEnds(events).flatMap((e) => e.messages.map((m) => m.metadata))).toEqual([
        { turnId: 'run-1' },
      ]);
    });
  });

  describe('by an abort', () => {
    it('keeps the text of a stream cut off mid-way, marked interrupted: stopped', async () => {
      const controller = new AbortController();
      const { input } = setup([() => thenHang([think('hmm'), say('par')])], {
        signal: controller.signal,
      });
      const { events, result } = await run(input, (event) => {
        if (event.type === 'text_delta') controller.abort();
      });
      expect(result.end).toEqual({ reason: 'aborted' });
      const [end] = stepEnds(events);
      expect(end?.usage).toEqual(usage(0, 0));
      expect(end?.messages).toMatchObject([
        {
          role: 'assistant',
          metadata: { turnId: 'run-1', interrupted: 'stopped' },
          parts: [
            { type: 'reasoning', text: 'hmm' },
            { type: 'text', text: 'par' },
          ],
        },
      ]);
      expect(result.usage).toEqual(usage(0, 0));
      expect(result.estimatedUsage?.outputTokens).toBeGreaterThan(0);
    });

    it('leaves nothing when only reasoning had come out', async () => {
      const controller = new AbortController();
      const { input } = setup([() => thenHang([think('hmm')])], { signal: controller.signal });
      const { events } = await run(input, (event) => {
        if (event.type === 'reasoning_delta') controller.abort();
      });
      expect(stepEnds(events)).toEqual([]);
    });

    it('keeps the text of a step whose tool was running, without any tool part, and reports the real usage', async () => {
      const controller = new AbortController();
      const slow: ToolDef<Ctx> = {
        ...echo,
        async execute(_input, c) {
          controller.abort();
          await new Promise((resolve) => c.signal.addEventListener('abort', resolve));
          return { content: 'late' };
        },
      };
      const { input } = setup(
        [[say('checking'), call('c1', 'echo', { q: 'a' }), finish('tool-calls', usage(300, 30))]],
        { tools: [slow], signal: controller.signal },
      );
      const { events, result } = await run(input);

      expect(result.end).toEqual({ reason: 'aborted' });
      expect(stepEnds(events)).toMatchObject([
        {
          finishReason: 'tool-calls',
          usage: usage(300, 30),
          messages: [
            {
              role: 'assistant',
              metadata: { turnId: 'run-1', interrupted: 'stopped' },
              parts: [{ type: 'text', text: 'checking', state: 'done' }],
            },
          ],
        },
      ]);
      expect(result.usage).toEqual(usage(300, 30));
      expect(result.estimatedUsage).toBeUndefined();
    });

    it('records a step stopped during its tools as discarded', async () => {
      const telemetry = recordingTelemetry();
      const controller = new AbortController();
      const slow: ToolDef<Ctx> = {
        ...echo,
        async execute(_input, c) {
          controller.abort();
          await new Promise((resolve) => c.signal.addEventListener('abort', resolve));
          return { content: 'late' };
        },
      };
      const { input } = setup(
        [[say('checking'), call('c1', 'echo', { q: 'a' }), finish('tool-calls')]],
        {
          tools: [slow],
          signal: controller.signal,
          profile: { telemetry },
        },
      );
      await run(input);
      const steps = telemetry.spans.filter((span) => span.name === 'step');
      expect(steps).toHaveLength(1);
      expect(steps[0]?.end).toMatchObject({ outcome: 'discarded', messages: 1 });
    });

    it('leaves no message when the tool step had no text', async () => {
      const controller = new AbortController();
      const slow: ToolDef<Ctx> = {
        ...echo,
        async execute(_input, c) {
          controller.abort();
          await new Promise((resolve) => c.signal.addEventListener('abort', resolve));
          return { content: 'late' };
        },
      };
      const { input } = setup(
        [[think('hmm'), call('c1', 'echo', { q: 'a' }), finish('tool-calls')]],
        {
          tools: [slow],
          signal: controller.signal,
        },
      );
      const { events } = await run(input);
      expect(stepEnds(events)).toMatchObject([{ messages: [] }]);
    });
  });

  it('keeps the earlier, complete steps as they were', async () => {
    const { input } = setup([
      [say('first'), call('c1', 'echo', { q: 'a' }), finish('tool-calls')],
      [say('second'), failure('server')],
    ]);
    const { events } = await run(input);
    const messages = stepEnds(events).flatMap((e) => e.messages);
    expect(messages.map((m) => m.metadata)).toEqual([
      { turnId: 'run-1' },
      { turnId: 'run-1', interrupted: 'error' },
    ]);
    assertValidHistory([text('u1', 'user', 'hello'), ...messages]);
  });
});
