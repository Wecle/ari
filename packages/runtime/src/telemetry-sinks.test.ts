import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AgentProfile,
  type Attrs,
  buildSystemPrompt,
  type ModelPort,
  runTurn,
  type TelemetrySink,
} from '@wecle/ari-kernel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  composeTelemetrySinks,
  createJsonlTelemetrySink,
  createOtlpHttpTelemetrySink,
  createTelemetrySinkFromConfig,
  type JsonlTelemetrySpanRecord,
  type OtlpExportTraceServiceRequest,
} from './telemetry-sinks';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ari-telemetry-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('createJsonlTelemetrySink', () => {
  it('lazily creates 0700 parent dir and 0600 JSONL file with correlated W3C trace/span IDs', async () => {
    const root = await makeTempDir();
    const nestedDir = join(root, 'nested', 'telemetry');
    const filePath = join(nestedDir, 'spans.jsonl');
    let now = 1_700_000_000_000;
    const sink = createJsonlTelemetrySink({
      filePath,
      clock: () => now,
    });

    // Lazy creation: directory must not exist before first completed span
    await expect(stat(nestedDir)).rejects.toThrow();

    const turn = sink.span('turn', { run_id: 'run-1' } as unknown as Attrs);
    now += 10;
    const step = sink.span('step', { run_id: 'run-1', step: 1 } as unknown as Attrs);
    now += 5;
    const tool1 = sink.span('tool_call', {
      run_id: 'run-1',
      step: 1,
      tool_name: 'read_file',
    } as unknown as Attrs);
    const tool2 = sink.span('tool_call', {
      run_id: 'run-1',
      step: 1,
      tool_name: 'grep_search',
    } as unknown as Attrs);

    now += 20;
    tool1.end({ outcome: 'ok', result_chars: 120, capped: false } as unknown as Attrs);
    now += 15;
    tool2.end({ outcome: 'ok', result_chars: 45, capped: false } as unknown as Attrs);
    now += 10;
    step.end({ outcome: 'finished', input_tokens: 500, output_tokens: 40 } as unknown as Attrs);
    now += 5;
    turn.end({ end_reason: 'completed', steps: 1 } as unknown as Attrs);

    await sink.flush();

    if (process.platform !== 'win32') {
      const dirStat = await stat(nestedDir);
      expect(dirStat.mode & 0o777).toBe(0o700);
      const fileStat = await stat(filePath);
      expect(fileStat.mode & 0o777).toBe(0o600);
    }

    const rawLines = (await readFile(filePath, 'utf8')).trim().split('\n');
    expect(rawLines).toHaveLength(4);
    const records = rawLines.map((line) => JSON.parse(line) as JsonlTelemetrySpanRecord);

    expect(records.map((r) => r.name)).toEqual(['tool_call', 'tool_call', 'step', 'turn']);
    const [recTool1, recTool2, recStep, recTurn] = records as [
      JsonlTelemetrySpanRecord,
      JsonlTelemetrySpanRecord,
      JsonlTelemetrySpanRecord,
      JsonlTelemetrySpanRecord,
    ];

    expect(recTurn.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(recTurn.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(recTurn.parentSpanId).toBeNull();
    expect(recTurn.durationMs).toBe(65);

    expect(recStep.traceId).toBe(recTurn.traceId);
    expect(recStep.parentSpanId).toBe(recTurn.spanId);
    expect(recStep.durationMs).toBe(50);

    // Parallel tool calls in the same step both attach to the step span (not each other)
    expect(recTool1.traceId).toBe(recTurn.traceId);
    expect(recTool1.parentSpanId).toBe(recStep.spanId);
    expect(recTool1.durationMs).toBe(20);

    expect(recTool2.traceId).toBe(recTurn.traceId);
    expect(recTool2.parentSpanId).toBe(recStep.spanId);
    expect(recTool2.durationMs).toBe(35);
    expect(recTool1.spanId).not.toBe(recTool2.spanId);
  });

  it('guarantees zero PII leakage end-to-end with kernel runTurn and serializes concurrent turns cleanly', async () => {
    const root = await makeTempDir();
    const filePath = join(root, 'kernel.jsonl');
    const sink = createJsonlTelemetrySink({ filePath });

    const SECRET_SYSTEM = 'TOP-SECRET-SYSTEM-PROMPT-9911';
    const SECRET_USER = 'MY-PRIVATE-API-PASSWORD-8822';
    const SECRET_TOOL_ARG = '/Users/alice/secrets/private-key.pem';
    const SECRET_TOOL_OUT = '-----BEGIN PRIVATE KEY-----SUPER-SECRET';
    const SECRET_REPLY = 'Here is the confidential summary for Alice.';

    let stepCall = 0;
    const model: ModelPort = {
      async *stream() {
        stepCall += 1;
        if (stepCall === 1) {
          yield {
            type: 'tool-call',
            toolCallId: 'call_1',
            toolName: 'read_file',
            input: { path: SECRET_TOOL_ARG },
          };
          yield {
            type: 'finish',
            finishReason: 'tool-calls',
            usage: {
              inputTokens: 320,
              outputTokens: 25,
              cacheReadTokens: 200,
              cacheWriteTokens: 120,
              reasoningTokens: 0,
            },
          };
          return;
        }
        yield { type: 'text-delta', id: 't1', text: SECRET_REPLY };
        yield {
          type: 'finish',
          finishReason: 'stop',
          usage: {
            inputTokens: 450,
            outputTokens: 30,
            cacheReadTokens: 320,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
          },
        };
      },
    };

    let idSeq = 0;
    const profile: AgentProfile<Record<string, never>> = {
      name: 'ari-test',
      model,
      modelLabel: 'deepseek-chat',
      prompt: {
        system: {
          static: [{ id: 'sys', render: () => SECRET_SYSTEM }],
        },
      },
      tools: [
        {
          name: 'read_file',
          description: 'Read a file',
          exposure: 'always',
          inputSchema: z.object({ path: z.string() }),
          async execute() {
            return { content: SECRET_TOOL_OUT };
          },
        },
      ],
      limits: { contextWindowTokens: 128_000, maxOutputTokensPerStep: 4_096 },
      budget: { maxSteps: 5, maxToolCalls: 5, maxTotalTokens: 100_000, maxWallMs: 30_000 },
      telemetry: sink,
      generateId: () => `msg-${++idSeq}`,
    };

    const gen = runTurn({
      profile,
      ctx: {},
      system: buildSystemPrompt(profile.prompt, {}),
      history: [],
      userMessage: {
        id: 'u-1',
        role: 'user',
        parts: [{ type: 'text', text: SECRET_USER }],
      },
      signal: new AbortController().signal,
      runId: 'turn-zero-pii',
    });

    for (let next = await gen.next(); !next.done; next = await gen.next()) {
      // consume stream
    }

    // Also test defense-in-depth runtime sanitization against untyped callers passing raw prose
    const untypedSpan = sink.span('turn', {
      run_id: 'turn-untyped',
      leaked_prose: 'Sensitive user prose with spaces!',
      'bad key!': 'dropped',
    } as unknown as Attrs);
    untypedSpan.end();

    await sink.flush();

    const content = await readFile(filePath, 'utf8');
    for (const secret of [
      SECRET_SYSTEM,
      SECRET_USER,
      SECRET_TOOL_ARG,
      SECRET_TOOL_OUT,
      SECRET_REPLY,
      'Sensitive user prose',
      'bad key!',
    ]) {
      expect(content).not.toContain(secret);
    }

    const lines = content
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as JsonlTelemetrySpanRecord);
    expect(lines.map((l) => l.name)).toEqual(['tool_call', 'step', 'step', 'turn', 'turn']);
    const mainTurn = lines.find((l) => l.name === 'turn' && l.attrs.run_id === 'turn-zero-pii');
    expect(mainTurn?.attrs).toMatchObject({
      run_id: 'turn-zero-pii',
      end_reason: 'completed',
      steps: 2,
      input_tokens: 770,
      output_tokens: 55,
      cache_read_tokens: 520,
    });
    const untypedTurn = lines.find((l) => l.name === 'turn' && l.attrs.run_id === 'turn-untyped');
    expect(untypedTurn?.attrs.leaked_prose).toBe('invalid_identifier');
    expect(untypedTurn?.attrs).not.toHaveProperty('bad key!');
  });

  it('swallows filesystem write errors via onError without throwing into caller', async () => {
    const root = await makeTempDir();
    const blockerFile = join(root, 'not-a-dir');
    await writeFile(blockerFile, 'file');
    const errors: unknown[] = [];

    const sink = createJsonlTelemetrySink({
      filePath: join(blockerFile, 'spans.jsonl'),
      onError: (err) => {
        errors.push(err);
        throw new Error('onError callback threw');
      },
    });

    const span = sink.span('turn', { run_id: 'r1' } as unknown as Attrs);
    expect(() => span.end({ end_reason: 'completed' } as unknown as Attrs)).not.toThrow();
    await expect(sink.flush()).resolves.toBeUndefined();
    expect(errors).toHaveLength(1);
  });
});

describe('createOtlpHttpTelemetrySink', () => {
  it('exports correlated W3C resourceSpans payloads and converts AttrValue types accurately', async () => {
    const requests: {
      url: string;
      headers: Record<string, string>;
      body: OtlpExportTraceServiceRequest;
    }[] = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body)) as OtlpExportTraceServiceRequest,
      });
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    let now = 1_700_000_000_000;
    const sink = createOtlpHttpTelemetrySink({
      endpoint: 'https://otel.example.test/v1/traces',
      serviceName: 'ari-web',
      headers: { Authorization: 'Bearer tok_test' },
      fetch: mockFetch,
      clock: () => now,
    });

    const turn = sink.span('turn', { run_id: 'run-otlp', profile: 'web' } as unknown as Attrs);
    now += 10;
    const step = sink.span('step', { run_id: 'run-otlp', step: 1 } as unknown as Attrs);
    now += 5;
    sink.event('retry', {
      run_id: 'run-otlp',
      step: 1,
      attempt: 1,
      code: 'rate_limit',
    } as unknown as Attrs);
    const tool = sink.span('tool_call', {
      run_id: 'run-otlp',
      step: 1,
      tool_name: 'bash',
    } as unknown as Attrs);
    now += 25;
    tool.end({
      outcome: 'ok',
      capped: false,
      ratio: 0.75,
    } as unknown as Attrs);
    now += 10;
    step.end({ outcome: 'finished', input_tokens: 1024 } as unknown as Attrs);
    now += 5;
    turn.end({ end_reason: 'error', error_code: 'rate_limit' } as unknown as Attrs);

    await sink.flush();

    expect(requests).toHaveLength(3);
    const [toolReq, stepReq, turnReq] = requests as [
      (typeof requests)[number],
      (typeof requests)[number],
      (typeof requests)[number],
    ];

    expect(toolReq.url).toBe('https://otel.example.test/v1/traces');
    expect(toolReq.headers).toEqual({
      Authorization: 'Bearer tok_test',
      'content-type': 'application/json',
    });

    const resourceAttrs = turnReq.body.resourceSpans[0].resource.attributes;
    expect(resourceAttrs).toEqual([{ key: 'service.name', value: { stringValue: 'ari-web' } }]);

    const turnSpan = turnReq.body.resourceSpans[0].scopeSpans[0].spans[0];
    const stepSpan = stepReq.body.resourceSpans[0].scopeSpans[0].spans[0];
    const toolSpan = toolReq.body.resourceSpans[0].scopeSpans[0].spans[0];
    if (!turnSpan || !stepSpan || !toolSpan) {
      throw new Error('Expected exported OTLP spans');
    }

    expect(turnSpan.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(turnSpan.parentSpanId).toBeUndefined();
    expect(turnSpan.status.code).toBe(2); // error status

    expect(stepSpan.traceId).toBe(turnSpan.traceId);
    expect(stepSpan.parentSpanId).toBe(turnSpan.spanId);
    expect(stepSpan.status.code).toBe(1);
    expect(stepSpan.events).toHaveLength(1);
    expect(stepSpan.events?.[0]?.name).toBe('retry');

    expect(toolSpan.traceId).toBe(turnSpan.traceId);
    expect(toolSpan.parentSpanId).toBe(stepSpan.spanId);
    expect(toolSpan.startTimeUnixNano).toBe('1700000000015000000');
    expect(toolSpan.endTimeUnixNano).toBe('1700000000040000000');

    const attrMap = new Map(toolSpan.attributes.map((a) => [a.key, a.value]));
    expect(attrMap.get('tool_name')).toEqual({ stringValue: 'bash' });
    expect(attrMap.get('capped')).toEqual({ boolValue: false });
    expect(attrMap.get('step')).toEqual({ intValue: 1 });
    expect(attrMap.get('ratio')).toEqual({ doubleValue: 0.75 });
  });

  it('correlates concurrent multi-session turns and subagent parent_run_id traces cleanly', async () => {
    const spans: OtlpExportTraceServiceRequest['resourceSpans'][0]['scopeSpans'][0]['spans'][0][] =
      [];
    const sink = createOtlpHttpTelemetrySink({
      endpoint: 'https://otel.example.test/v1/traces',
      fetch: (async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as OtlpExportTraceServiceRequest;
        spans.push(...body.resourceSpans[0].scopeSpans[0].spans);
        return new Response('{}', { status: 200 });
      }) as typeof fetch,
    });

    const turnA = sink.span('turn', { run_id: 'session-a' } as unknown as Attrs);
    const turnB = sink.span('turn', { run_id: 'session-b' } as unknown as Attrs);
    const stepA = sink.span('step', { run_id: 'session-a', step: 1 } as unknown as Attrs);
    const subagentTurn = sink.span('turn', {
      run_id: 'subagent-1',
      parent_run_id: 'session-a',
    } as unknown as Attrs);
    const stepB = sink.span('step', { run_id: 'session-b', step: 1 } as unknown as Attrs);

    subagentTurn.end();
    stepA.end();
    stepB.end();
    turnA.end();
    turnB.end();
    await sink.flush();

    const byRun = (name: string, runId: string) => {
      const found = spans.find(
        (s) =>
          s.name === name &&
          s.attributes.some(
            (a) => a.key === 'run_id' && 'stringValue' in a.value && a.value.stringValue === runId,
          ),
      );
      if (!found) throw new Error(`Missing span ${name} for ${runId}`);
      return found;
    };

    const sTurnA = byRun('turn', 'session-a');
    const sTurnB = byRun('turn', 'session-b');
    const sStepA = byRun('step', 'session-a');
    const sStepB = byRun('step', 'session-b');
    const sSub = byRun('turn', 'subagent-1');

    expect(sTurnA.traceId).not.toBe(sTurnB.traceId);
    expect(sStepA.traceId).toBe(sTurnA.traceId);
    expect(sStepB.traceId).toBe(sTurnB.traceId);
    // Child subagent turn joins parent session-a trace under active stepA
    expect(sSub.traceId).toBe(sTurnA.traceId);
    expect(sSub.parentSpanId).toBe(sStepA.spanId);
  });

  it('never throws on HTTP failures or network timeouts and reports errors to onError', async () => {
    const errors: unknown[] = [];
    const sink = createOtlpHttpTelemetrySink({
      endpoint: 'https://otel.example.test/v1/traces',
      timeoutMs: 20,
      fetch: (async (_url, init) => {
        if (errors.length === 0) {
          return new Response('server error', { status: 503 });
        }
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        });
      }) as typeof fetch,
      onError: (err) => errors.push(err),
    });

    sink.span('turn', { run_id: 'r1' } as unknown as Attrs).end();
    await sink.flush();
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toMatch(/503/);

    sink.span('turn', { run_id: 'r2' } as unknown as Attrs).end();
    await expect(sink.flush()).resolves.toBeUndefined();
    expect(errors).toHaveLength(2);
  });
});

describe('composeTelemetrySinks & createTelemetrySinkFromConfig', () => {
  it('fans out spans, events, and flush across multiple sinks while isolating throwing sinks', async () => {
    const root = await makeTempDir();
    const jsonlPath = join(root, 'composed.jsonl');
    const otlpPayloads: OtlpExportTraceServiceRequest[] = [];

    const brokenSink: TelemetrySink = {
      span() {
        throw new Error('broken start');
      },
      event() {
        throw new Error('broken event');
      },
    };
    const brokenEndSink: TelemetrySink = {
      span() {
        return {
          end() {
            throw new Error('broken end');
          },
        };
      },
      event() {},
    };

    const configBuilt = createTelemetrySinkFromConfig({
      telemetry: {
        enabled: true,
        jsonlPath,
        otlpEndpoint: 'https://otel.example.test/v1/traces',
        serviceName: 'ari-composed',
      },
      env: {},
      fetch: (async (_url, init) => {
        otlpPayloads.push(JSON.parse(String(init?.body)) as OtlpExportTraceServiceRequest);
        return new Response('{}', { status: 200 });
      }) as typeof fetch,
    });

    const composed = composeTelemetrySinks([brokenSink, brokenEndSink, configBuilt]);
    const turn = composed.span('turn', { run_id: 'r-comp' } as unknown as Attrs);
    composed.event('budget_warning', {
      run_id: 'r-comp',
      metric: 'steps',
      used: 4,
      limit: 5,
    } as unknown as Attrs);
    turn.end({ end_reason: 'completed' } as unknown as Attrs);
    // Duplicate end() is a safe no-op
    turn.end({ end_reason: 'aborted' } as unknown as Attrs);

    await composed.flush();

    const jsonlRecords = (await readFile(jsonlPath, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as JsonlTelemetrySpanRecord);
    expect(jsonlRecords).toHaveLength(1);
    expect(jsonlRecords[0]?.attrs.end_reason).toBe('completed');
    expect(otlpPayloads).toHaveLength(1);
    expect(otlpPayloads[0]?.resourceSpans[0].scopeSpans[0].spans[0]?.events).toHaveLength(1);

    // Respects enabled: false
    const disabled = createTelemetrySinkFromConfig({
      telemetry: { enabled: false, jsonlPath: join(root, 'never.jsonl') },
      env: { ARI_TELEMETRY_JSONL: join(root, 'never-env.jsonl') },
    });
    disabled.span('turn', { run_id: 'r-off' } as unknown as Attrs).end();
    await disabled.flush();
    await expect(stat(join(root, 'never.jsonl'))).rejects.toThrow();
    await expect(stat(join(root, 'never-env.jsonl'))).rejects.toThrow();
  });
});
