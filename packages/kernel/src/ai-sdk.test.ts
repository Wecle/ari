import { APICallError, InvalidResponseDataError, TypeValidationError } from 'ai';
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { classifyModelError, fromAiSdk, toJsonSchema } from './ai-sdk';
import type { ModelRequest, ModelStreamEvent } from './model-port';

type Chunk =
  Awaited<ReturnType<MockLanguageModelV4['doStream']>>['stream'] extends ReadableStream<infer T>
    ? T
    : never;

const stats = {
  inputTokens: { total: 100, noCache: 60, cacheRead: 30, cacheWrite: 10 },
  outputTokens: { total: 40, text: 25, reasoning: 15 },
};

const done = (unified: 'stop' | 'tool-calls' = 'stop', raw = 'stop'): Chunk => ({
  type: 'finish',
  usage: stats,
  finishReason: { unified, raw },
});

function modelOf(chunks: Chunk[]) {
  return new MockLanguageModelV4({
    doStream: async () => ({
      stream: convertArrayToReadableStream([{ type: 'stream-start', warnings: [] }, ...chunks]),
    }),
  });
}

function failing(error: unknown) {
  return new MockLanguageModelV4({
    doStream: async () => {
      throw error;
    },
  });
}

const request = (overrides: Partial<ModelRequest> = {}): ModelRequest => ({
  system: 'be brief',
  messages: [{ role: 'user', content: 'hi' }],
  tools: [],
  maxOutputTokens: 1000,
  signal: new AbortController().signal,
  ...overrides,
});

async function collect(model: MockLanguageModelV4, overrides?: Partial<ModelRequest>) {
  const events: ModelStreamEvent[] = [];
  for await (const event of fromAiSdk(model).stream(request(overrides))) events.push(event);
  return events;
}

const apiError = (
  statusCode: number | undefined,
  extra: Partial<ConstructorParameters<typeof APICallError>[0]> = {},
) =>
  new APICallError({
    message: `status ${statusCode}`,
    url: 'https://x',
    requestBodyValues: {},
    statusCode,
    isRetryable: true,
    ...extra,
  });

describe('fromAiSdk stream mapping', () => {
  it('maps text, usage and the finish reason', async () => {
    const events = await collect(
      modelOf([
        { type: 'text-start', id: 't0' },
        { type: 'text-delta', id: 't0', delta: 'Hel' },
        { type: 'text-delta', id: 't0', delta: 'lo' },
        { type: 'text-end', id: 't0' },
        done(),
      ]),
    );
    expect(events).toEqual([
      { type: 'text-delta', id: 't0', text: 'Hel' },
      { type: 'text-delta', id: 't0', text: 'lo' },
      {
        type: 'finish',
        finishReason: 'stop',
        usage: {
          totalTokens: 140,
          inputTokens: 100,
          outputTokens: 40,
          cacheReadTokens: 30,
          cacheWriteTokens: 10,
          reasoningTokens: 15,
        },
      },
    ]);
  });

  it('preserves tool input fragments before the complete call', async () => {
    const events = await collect(
      modelOf([
        { type: 'tool-input-start', id: 'c1', toolName: 'echo' },
        { type: 'tool-input-delta', id: 'c1', delta: '{"q":' },
        { type: 'tool-input-delta', id: 'c1', delta: '"x"}' },
        { type: 'tool-input-end', id: 'c1' },
        { type: 'tool-call', toolCallId: 'c1', toolName: 'echo', input: '{"q":"x"}' },
        done('tool-calls'),
      ]),
      { tools: [{ name: 'echo', description: 'e', inputSchema: { type: 'object' } }] },
    );
    expect(events.map((e) => e.type)).toEqual([
      'tool-input-start',
      'tool-input-delta',
      'tool-input-delta',
      'tool-input-end',
      'tool-call',
      'finish',
    ]);
  });

  it('passes reasoning text and forwards providerMetadata on reasoning-end', async () => {
    const events = await collect(
      modelOf([
        { type: 'reasoning-start', id: 'r0', providerMetadata: { x: { a: 1 } } },
        { type: 'reasoning-delta', id: 'r0', delta: 'think', providerMetadata: { x: { b: 2 } } },
        { type: 'reasoning-end', id: 'r0', providerMetadata: { x: { c: 3 } } },
        done(),
      ]),
    );
    expect(events.filter((e) => e.type !== 'finish')).toEqual([
      { type: 'reasoning-delta', id: 'r0', text: 'think' },
      { type: 'reasoning-end', id: 'r0', providerMetadata: { x: { c: 3 } } },
    ]);
  });

  it('falls back to reasoning-delta/start providerMetadata when reasoning-end carries none, and omits it when absent', async () => {
    const withDeltaMeta = await collect(
      modelOf([
        { type: 'reasoning-start', id: 'r0' },
        {
          type: 'reasoning-delta',
          id: 'r0',
          delta: 'think',
          providerMetadata: { anthropic: { signature: 'sig-1' } },
        },
        { type: 'reasoning-end', id: 'r0' },
        done(),
      ]),
    );
    expect(withDeltaMeta.filter((e) => e.type !== 'finish')).toEqual([
      { type: 'reasoning-delta', id: 'r0', text: 'think' },
      { type: 'reasoning-end', id: 'r0', providerMetadata: { anthropic: { signature: 'sig-1' } } },
    ]);

    const plain = await collect(
      modelOf([
        { type: 'reasoning-start', id: 'r1' },
        { type: 'reasoning-delta', id: 'r1', delta: 'plain' },
        { type: 'reasoning-end', id: 'r1' },
        done(),
      ]),
    );
    expect(plain.filter((e) => e.type !== 'finish')).toEqual([
      { type: 'reasoning-delta', id: 'r1', text: 'plain' },
      { type: 'reasoning-end', id: 'r1' },
    ]);

    // Empty reasoning deltas (e.g. Anthropic omitted-display thinking or signature_delta) must not emit
    // phantom empty reasoning-delta events while still preserving providerMetadata on reasoning-end.
    const omitted = await collect(
      modelOf([
        { type: 'reasoning-start', id: 'r2' },
        { type: 'reasoning-delta', id: 'r2', delta: '' },
        {
          type: 'reasoning-delta',
          id: 'r2',
          delta: '',
          providerMetadata: { anthropic: { signature: 'sig-omitted' } },
        },
        { type: 'reasoning-end', id: 'r2' },
        done(),
      ]),
    );
    expect(omitted.filter((e) => e.type !== 'finish')).toEqual([
      {
        type: 'reasoning-end',
        id: 'r2',
        providerMetadata: { anthropic: { signature: 'sig-omitted' } },
      },
    ]);
  });

  it('emits tool calls with parsed input, and flags arguments that are not JSON', async () => {
    const events = await collect(
      modelOf([
        {
          type: 'tool-call',
          toolCallId: 'c1',
          toolName: 'search',
          input: '{"q":"a"}',
          providerMetadata: { x: { y: 1 } },
        },
        { type: 'tool-call', toolCallId: 'c2', toolName: 'search', input: '{bad' },
        { type: 'tool-call', toolCallId: 'c3', toolName: 'unlisted', input: '{"q":1}' },
        { type: 'tool-call', toolCallId: 'c4', toolName: 'unlisted', input: '{bad' },
        { type: 'tool-call', toolCallId: 'c5', toolName: 'search', input: '[1,2]' },
        { type: 'tool-call', toolCallId: 'c6', toolName: 'search', input: 'null' },
        done('tool-calls', 'tool_use'),
      ]),
      { tools: [{ name: 'search', description: 'd', inputSchema: { type: 'object' } }] },
    );
    expect(events).toMatchObject([
      {
        type: 'tool-call',
        toolCallId: 'c1',
        toolName: 'search',
        input: { q: 'a' },
        providerMetadata: { x: { y: 1 } },
      },
      {
        type: 'tool-call',
        toolCallId: 'c2',
        toolName: 'search',
        input: {},
        inputError: expect.stringContaining('{bad'),
      },
      { type: 'tool-call', toolCallId: 'c3', toolName: 'unlisted', input: { q: 1 } },
      {
        type: 'tool-call',
        toolCallId: 'c4',
        toolName: 'unlisted',
        input: {},
        inputError: expect.stringContaining('{bad'),
      },
      {
        type: 'tool-call',
        toolCallId: 'c5',
        toolName: 'search',
        input: {},
        inputError: '参数必须是 JSON 对象',
      },
      {
        type: 'tool-call',
        toolCallId: 'c6',
        toolName: 'search',
        input: {},
        inputError: '参数必须是 JSON 对象',
      },
      { type: 'finish', finishReason: 'tool-calls' },
    ]);
  });

  it('passes system, tools, output limit and provider options to the model', async () => {
    const model = modelOf([done()]);
    await collect(model, {
      tools: [
        {
          name: 'search',
          description: 'find things',
          inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
        },
      ],
      providerOptions: { anthropic: { thinking: { type: 'enabled', budgetTokens: 1024 } } },
    });
    expect(model.doStreamCalls).toHaveLength(1);
    const call = model.doStreamCalls[0];
    expect(call?.maxOutputTokens).toBe(1000);
    expect(call?.prompt[0]).toMatchObject({ role: 'system', content: 'be brief' });
    expect(call?.tools).toMatchObject([
      {
        type: 'function',
        name: 'search',
        description: 'find things',
        inputSchema: { type: 'object' },
      },
    ]);
    expect(call?.providerOptions).toEqual({
      anthropic: { thinking: { type: 'enabled', budgetTokens: 1024 } },
    });
  });

  it('sends no tools field when no tool is visible', async () => {
    const model = modelOf([done()]);
    await collect(model);
    expect(model.doStreamCalls[0]?.tools).toBeUndefined();
  });

  it('replays stored reasoning with its provider metadata in the prompt', async () => {
    const model = modelOf([done()]);
    await collect(model, {
      messages: [
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: [
            {
              type: 'reasoning',
              text: 'hmm',
              providerOptions: { anthropic: { signature: 'sig' } },
            },
            { type: 'text', text: 'ok' },
          ],
        },
        { role: 'user', content: 'go on' },
      ],
    });
    expect(model.doStreamCalls[0]?.prompt[2]).toMatchObject({
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'hmm', providerOptions: { anthropic: { signature: 'sig' } } },
        { type: 'text' },
      ],
    });
  });

  it('ends quietly when the signal fires mid-stream', async () => {
    const controller = new AbortController();
    const model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: new ReadableStream<Chunk>({
          start(stream) {
            stream.enqueue({ type: 'stream-start', warnings: [] });
            stream.enqueue({ type: 'text-start', id: 't0' });
            stream.enqueue({ type: 'text-delta', id: 't0', delta: 'par' });
          },
        }),
      }),
    });
    const events: ModelStreamEvent[] = [];
    for await (const event of fromAiSdk(model).stream(request({ signal: controller.signal }))) {
      events.push(event);
      controller.abort();
    }
    expect(events).toEqual([{ type: 'text-delta', id: 't0', text: 'par' }]);
  });

  it('ends quietly when the signal is already aborted', async () => {
    const events = await collect(modelOf([done()]), { signal: AbortSignal.abort() });
    expect(events).toEqual([]);
  });
});

describe('fromAiSdk failures never throw', () => {
  it('does not retry a retryable API error: maxRetries is 0', async () => {
    const model = failing(apiError(429, { responseHeaders: { 'retry-after': '7' } }));
    const events = await collect(model);
    expect(model.doStreamCalls).toHaveLength(1);
    expect(events).toEqual([
      { type: 'error', code: 'rate_limit', message: 'status 429', retryAfterMs: 7000 },
    ]);
  });

  it('classifies a mid-stream error', async () => {
    const events = await collect(
      modelOf([
        { type: 'text-start', id: 't0' },
        { type: 'text-delta', id: 't0', delta: 'par' },
        {
          type: 'error',
          error: { error: { type: 'server_error', code: 'server_error', message: 'Overloaded' } },
        },
      ]),
    );
    expect(events).toEqual([
      { type: 'text-delta', id: 't0', text: 'par' },
      { type: 'error', code: 'server', message: 'Overloaded' },
    ]);
  });

  it('reports a stream that ended without a finish reason as a transport error', async () => {
    const error = new InvalidResponseDataError({
      data: {},
      message: 'Response stream ended without a finish reason.',
    });
    expect(await collect(modelOf([{ type: 'error', error }]))).toEqual([
      {
        type: 'error',
        code: 'transport',
        message: 'Response stream ended without a finish reason.',
      },
    ]);
  });

  it('turns a thrown non-API error into an error event', async () => {
    expect(await collect(failing(new Error('kaboom')))).toEqual([
      { type: 'error', code: 'unknown', message: 'kaboom' },
    ]);
  });
});

describe('classifyModelError', () => {
  const body = (message: string) => JSON.stringify({ error: { message } });

  it.each([
    [apiError(429), 'rate_limit'],
    [apiError(500), 'server'],
    [apiError(503), 'server'],
    [apiError(529), 'server'],
    [apiError(401), 'auth'],
    [apiError(402), 'auth'],
    [apiError(403), 'auth'],
    [apiError(408), 'timeout'],
    [apiError(404), 'invalid_request'],
    [apiError(400, { responseBody: body('bad field') }), 'invalid_request'],
    [
      apiError(400, { responseBody: body('prompt is too long: 215000 tokens > 200000 maximum') }),
      'context_overflow',
    ],
    [
      apiError(400, { responseBody: body("This model's maximum context length is 65536 tokens") }),
      'context_overflow',
    ],
    [apiError(400, { responseBody: body('context_length_exceeded') }), 'context_overflow'],
    [
      apiError(413, { responseBody: body('Request exceeds the context window') }),
      'context_overflow',
    ],
    [apiError(undefined, { message: 'Cannot connect to API: fetch failed' }), 'transport'],
    [apiError(undefined, { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }), 'timeout'],
    [apiError(undefined, { cause: { code: 'ETIMEDOUT' } }), 'timeout'],
    [apiError(429, { responseBody: body('You exceeded your current quota') }), 'rate_limit'],
    [
      apiError(429, { responseBody: JSON.stringify({ error: { code: 'insufficient_quota' } }) }),
      'auth',
    ],
    [
      apiError(429, {
        responseBody: JSON.stringify({ error: { code: 'insufficient_user_quota' } }),
      }),
      'auth',
    ],
    [
      apiError(529, {
        responseBody: JSON.stringify({
          error: { type: 'overloaded_error', message: 'Overloaded' },
        }),
      }),
      'server',
    ],
    [
      apiError(429, {
        responseBody: JSON.stringify({
          error: { type: 'rate_limit_error', message: 'Rate limit' },
        }),
      }),
      'rate_limit',
    ],
    [
      apiError(403, {
        responseBody: JSON.stringify({ error: { type: 'permission_error', message: 'Forbidden' } }),
      }),
      'auth',
    ],
    [
      apiError(413, {
        responseBody: JSON.stringify({
          error: { type: 'request_too_large', message: 'Request exceeds maximum size' },
        }),
      }),
      'invalid_request',
    ],
    [
      apiError(413, {
        responseBody: JSON.stringify({
          error: { type: 'request_too_large', message: 'Request exceeds the max token limit' },
        }),
      }),
      'context_overflow',
    ],
    [
      { error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded for this minute' } },
      'rate_limit',
    ],
    [{ error: { status: 'UNAUTHENTICATED', message: 'Invalid API key' } }, 'auth'],
    [{ error: { status: 'PERMISSION_DENIED', message: 'Access denied' } }, 'auth'],
    [{ error: { status: 'UNAVAILABLE', message: 'Service temporarily unavailable' } }, 'server'],
    [{ error: { status: 'DEADLINE_EXCEEDED', message: 'Deadline exceeded' } }, 'timeout'],
    [
      apiError(429, {
        responseBody: JSON.stringify({ error: { type: 'exceeded_current_quota_error' } }),
      }),
      'auth',
    ],
    [new InvalidResponseDataError({ data: {}, message: 'bad data' }), 'transport'],
    // The gateway sent a stream event the SDK's schema refuses (a `response.created` without a model).
    [
      new TypeValidationError({ value: { type: 'response.created' }, cause: 'bad event' }),
      'transport',
    ],
    [new Error('boom'), 'unknown'],
    [Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' }), 'timeout'],
    [new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }), 'transport'],
    [{ error: { code: 'rate_limit_exceeded', message: 'slow down' } }, 'rate_limit'],
    // A payload that reaches us as it is has no SDK wrapper and no text to refine the code by.
    [{ error: { code: 'server_error' } }, 'server'],
    [{ error: { code: 'insufficient_quota' } }, 'auth'],
    [{ error: { type: 'insufficient_quota' } }, 'auth'],
    [{ error: { code: 'context_length_exceeded' } }, 'context_overflow'],
    [{ error: { code: 'invalid_api_key' } }, 'auth'],
    [{ error: { type: 'invalid_request_error', code: 'invalid_api_key' } }, 'auth'],
    [{ error: { type: 'authentication_error', message: 'bad key' } }, 'auth'],
    [{ error: { type: 'invalid_request_error', message: 'bad' } }, 'invalid_request'],
    [new Error('???'), 'unknown'],
    ['plain string', 'unknown'],
  ])('maps %# to %s', (error, code) => {
    expect(classifyModelError(error).code).toBe(code);
  });

  it('reads retryable and retry_after from a payload that reaches us as it is', () => {
    expect(
      classifyModelError({
        error: { code: 'rate_limit_exceeded', retryable: false, retry_after: 4 },
      }),
    ).toEqual({
      code: 'rate_limit',
      message: 'Unknown model error',
      retryAfterMs: 4000,
      retryable: false,
    });
  });

  it('reads Retry-After in seconds, milliseconds or as a date', () => {
    expect(
      classifyModelError(apiError(429, { responseHeaders: { 'Retry-After': '3' } })).retryAfterMs,
    ).toBe(3000);
    expect(
      classifyModelError(apiError(429, { responseHeaders: { 'retry-after-ms': '250' } }))
        .retryAfterMs,
    ).toBe(250);
    const date = new Date(Date.now() + 10_000).toUTCString();
    const fromDate = classifyModelError(
      apiError(429, { responseHeaders: { 'retry-after': date } }),
    ).retryAfterMs;
    expect(fromDate).toBeGreaterThan(8000);
    expect(fromDate).toBeLessThanOrEqual(10_000);
    expect(
      classifyModelError(apiError(429, { responseHeaders: { 'retry-after': 'soon' } }))
        .retryAfterMs,
    ).toBeUndefined();
    expect(classifyModelError(apiError(429)).retryAfterMs).toBeUndefined();
  });

  it('truncates long messages', () => {
    expect(classifyModelError(new Error('x'.repeat(2000))).message).toHaveLength(500);
  });
});

describe('OpenAI-style error names', () => {
  // The same payload as it arrives mid-stream (an `error` chunk) and as an HTTP error body.
  const NAMES = [
    ['rate_limit_exceeded', 'rate_limit'],
    ['server_error', 'server'],
    ['insufficient_quota', 'auth'],
    ['context_length_exceeded', 'context_overflow'],
    ['invalid_request_error', 'invalid_request'],
    ['invalid_api_key', 'auth'],
    ['authentication_error', 'auth'],
  ] as const;
  const payload = (extra: Record<string, unknown>) => ({ message: 'boom', ...extra });
  const fromStream = async (error: Record<string, unknown>) => {
    const events = await collect(modelOf([{ type: 'error', error }]));
    return events[0] as Extract<ModelStreamEvent, { type: 'error' }>;
  };
  const fromHttp = (status: number | undefined, error: Record<string, unknown>, headers = {}) =>
    classifyModelError(
      apiError(status, {
        responseBody: JSON.stringify({ error }),
        responseHeaders: headers,
      }),
    );

  it.each(NAMES)('reads the code %s mid-stream and in an HTTP body', async (name, code) => {
    expect((await fromStream(payload({ code: name }))).code).toBe(code);
    // The name wins over what the status alone would say.
    expect(fromHttp(418, payload({ code: name })).code).toBe(code);
    expect(fromHttp(400, payload({ code: name })).code).toBe(code);
  });

  it.each(NAMES)('reads the type %s mid-stream and in an HTTP body', async (name, code) => {
    expect((await fromStream(payload({ type: name }))).code).toBe(code);
    expect(fromHttp(418, payload({ type: name })).code).toBe(code);
  });

  it('lets the code decide when the type is only the generic invalid_request_error', async () => {
    const key = payload({ type: 'invalid_request_error', code: 'invalid_api_key' });
    expect((await fromStream(key)).code).toBe('auth');
    expect(fromHttp(401, key).code).toBe('auth');
    const long = payload({ type: 'invalid_request_error', code: 'context_length_exceeded' });
    expect((await fromStream(long)).code).toBe('context_overflow');
    expect(fromHttp(400, long).code).toBe('context_overflow');
  });

  it('falls back to the status when neither field is a known name', async () => {
    expect(fromHttp(503, payload({ type: 'weird', code: 'weirder' })).code).toBe('server');
    expect(fromHttp(429, payload({ type: 'weird' })).code).toBe('rate_limit');
    expect((await fromStream(payload({ type: 'weird', code: 503 }))).code).toBe('server');
  });

  it('recognizes Anthropic and Google RPC error names', async () => {
    expect((await fromStream(payload({ type: 'overloaded_error' }))).code).toBe('server');
    expect((await fromStream(payload({ type: 'api_error' }))).code).toBe('server');
    expect(fromHttp(418, payload({ type: 'rate_limit_error' })).code).toBe('rate_limit');
    expect(fromHttp(403, payload({ type: 'permission_error' })).code).toBe('auth');
    expect(fromHttp(400, payload({ type: 'billing_error' })).code).toBe('auth');
    expect(fromHttp(404, payload({ type: 'not_found_error' })).code).toBe('invalid_request');
    expect(
      fromHttp(
        429,
        payload({
          type: 'rate_limit_error',
          message: 'Your credit balance is too low to access the Anthropic API.',
        }),
      ).code,
    ).toBe('auth');
    expect((await fromStream(payload({ status: 'RESOURCE_EXHAUSTED' }))).code).toBe('rate_limit');
    expect((await fromStream(payload({ status: 'UNAUTHENTICATED' }))).code).toBe('auth');
  });

  describe('retryable', () => {
    it('is passed on exactly as the provider says it, mid-stream and in an HTTP body', async () => {
      for (const retryable of [true, false]) {
        const body = payload({ code: 'server_error', retryable });
        expect((await fromStream(body)).retryable).toBe(retryable);
        expect(fromHttp(500, body).retryable).toBe(retryable);
      }
    });

    it('is absent when the provider did not say, or said something else', async () => {
      expect('retryable' in (await fromStream(payload({ code: 'server_error' })))).toBe(false);
      expect('retryable' in fromHttp(500, payload({ code: 'server_error' }))).toBe(false);
      expect('retryable' in (await fromStream(payload({ retryable: 'false' })))).toBe(false);
      expect('retryable' in fromHttp(500, payload({ retryable: 0 }))).toBe(false);
      expect('retryable' in classifyModelError(apiError(500, { responseBody: 'not json' }))).toBe(
        false,
      );
    });

    it('is not taken from the SDK, whose isRetryable cannot tell "no" from "not said"', async () => {
      // 400: the SDK says isRetryable false although the provider said nothing.
      expect('retryable' in (await fromStream(payload({ statusCode: 400 })))).toBe(false);
      expect('retryable' in classifyModelError(apiError(500, { isRetryable: true }))).toBe(false);
    });
  });

  describe('retry_after', () => {
    it('is the wait in seconds, mid-stream and in an HTTP body', async () => {
      const body = payload({ code: 'rate_limit_exceeded', retry_after: 2.5 });
      expect((await fromStream(body)).retryAfterMs).toBe(2500);
      expect(fromHttp(429, body).retryAfterMs).toBe(2500);
      expect(fromHttp(429, payload({ retry_after: 0 })).retryAfterMs).toBe(0);
    });

    it('is ignored unless it is a non-negative finite number', async () => {
      for (const bad of [-1, '3', null, Number.POSITIVE_INFINITY, Number.NaN]) {
        const body = payload({ code: 'rate_limit_exceeded', retry_after: bad });
        expect((await fromStream(body)).retryAfterMs).toBeUndefined();
        expect(fromHttp(429, body).retryAfterMs).toBeUndefined();
      }
    });

    it('yields to a Retry-After header', () => {
      const body = payload({ code: 'rate_limit_exceeded', retry_after: 9 });
      expect(fromHttp(429, body, { 'retry-after': '4' }).retryAfterMs).toBe(4000);
      expect(fromHttp(429, body, { 'retry-after-ms': '250' }).retryAfterMs).toBe(250);
      expect(fromHttp(429, body, { 'retry-after': 'soon' }).retryAfterMs).toBe(9000);
    });
  });
});

describe('toJsonSchema', () => {
  it('expands a zod object into JSON Schema', () => {
    expect(toJsonSchema(z.object({ q: z.string(), n: z.number().optional() }))).toMatchObject({
      type: 'object',
      properties: { q: { type: 'string' }, n: { type: 'number' } },
      required: ['q'],
    });
  });
});

describe('classifyModelError of a validation failure', () => {
  it('keeps the reason even when the offending event is long', () => {
    const value = { type: 'response.output_item.done', text: 'x'.repeat(800) };
    const error = new TypeValidationError({ value, cause: new Error('missing output_index') });
    const { code, message } = classifyModelError(error);
    expect(code).toBe('transport');
    expect(message).toContain('missing output_index');
    expect(message.indexOf('missing output_index')).toBeLessThan(message.indexOf('Value:'));
    expect(message).toContain('x'.repeat(100));
  });
});
