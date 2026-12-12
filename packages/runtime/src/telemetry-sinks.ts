import { randomBytes } from 'node:crypto';
import { appendFile, chmod, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  type Attrs,
  type EventName,
  nullTelemetry,
  type SpanName,
  type TelemetrySink,
  type TelemetrySpan,
} from '@wecle/ari-kernel';
import type { AriTelemetryConfig, AuthContext } from './auth/types';

const IDENTIFIER_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
const INVALID_IDENTIFIER_PLACEHOLDER = 'invalid_identifier';
const ZERO_TRACE_ID = '00000000000000000000000000000000';
const ZERO_SPAN_ID = '0000000000000000';
const DEFAULT_OTLP_TIMEOUT_MS = 5_000;
const DEFAULT_SERVICE_NAME = 'ari';

export type SanitizedAttrValue = number | boolean | string;
export type SanitizedAttrs = Record<string, SanitizedAttrValue>;

export type FlushingTelemetrySink = TelemetrySink & {
  flush(): Promise<void>;
};

export interface JsonlTelemetrySpanRecord {
  ts: number;
  name: SpanName;
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  durationMs: number;
  attrs: SanitizedAttrs;
}

export interface JsonlTelemetrySinkOptions {
  filePath: string;
  clock?: () => number;
  onError?: (err: unknown) => void;
}

export interface OtlpHttpTelemetrySinkOptions {
  endpoint: string;
  serviceName?: string;
  headers?: Record<string, string>;
  fetch?: typeof fetch;
  timeoutMs?: number;
  clock?: () => number;
  onError?: (err: unknown) => void;
}

export type OtlpAnyValue =
  | { intValue: number }
  | { doubleValue: number }
  | { boolValue: boolean }
  | { stringValue: string };

export interface OtlpKeyValue {
  key: string;
  value: OtlpAnyValue;
}

export interface OtlpSpanEvent {
  timeUnixNano: string;
  name: string;
  attributes: OtlpKeyValue[];
}

export interface OtlpSpanPayload {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: SpanName;
  kind: 1;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpKeyValue[];
  events?: OtlpSpanEvent[];
  status: { code: 1 | 2 };
}

export interface OtlpExportTraceServiceRequest {
  resourceSpans: [
    {
      resource: {
        attributes: OtlpKeyValue[];
      };
      scopeSpans: [
        {
          scope: { name: string };
          spans: OtlpSpanPayload[];
        },
      ];
    },
  ];
}

export interface CreateTelemetrySinkFromConfigOptions {
  telemetry?: AriTelemetryConfig;
  env?: Record<string, string | undefined>;
  defaultServiceName?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  clock?: () => number;
  onError?: (err: unknown) => void;
}

function generateTraceId(): string {
  let id = randomBytes(16).toString('hex');
  while (id === ZERO_TRACE_ID) {
    id = randomBytes(16).toString('hex');
  }
  return id;
}

function generateSpanId(): string {
  let id = randomBytes(8).toString('hex');
  while (id === ZERO_SPAN_ID) {
    id = randomBytes(8).toString('hex');
  }
  return id;
}

function safeOnError(onError: ((err: unknown) => void) | undefined, err: unknown): void {
  if (!onError) return;
  try {
    onError(err);
  } catch {
    // Never allow an error observer to disrupt a Turn.
  }
}

/**
 * Runtime defense-in-depth sanitizer enforcing Ari's Zero-PII telemetry invariant even if an
 * untyped JavaScript caller bypasses `Attrs` compile-time branding.
 */
export function sanitizeTelemetryAttrs(attrs: Attrs | undefined): SanitizedAttrs {
  const out: SanitizedAttrs = {};
  if (!attrs || typeof attrs !== 'object') return out;
  for (const [key, raw] of Object.entries(attrs as Record<string, unknown>)) {
    if (!IDENTIFIER_PATTERN.test(key)) continue;
    if (typeof raw === 'boolean') {
      out[key] = raw;
    } else if (typeof raw === 'number') {
      if (Number.isFinite(raw)) {
        out[key] = raw;
      }
    } else if (typeof raw === 'string') {
      out[key] = IDENTIFIER_PATTERN.test(raw) ? raw : INVALID_IDENTIFIER_PLACEHOLDER;
    }
  }
  return out;
}

export function attrValueToOtlpAnyValue(value: SanitizedAttrValue): OtlpAnyValue {
  if (typeof value === 'boolean') {
    return { boolValue: value };
  }
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? { intValue: value } : { doubleValue: value };
  }
  return { stringValue: IDENTIFIER_PATTERN.test(value) ? value : INVALID_IDENTIFIER_PLACEHOLDER };
}

function toOtlpAttributes(attrs: SanitizedAttrs): OtlpKeyValue[] {
  return Object.entries(attrs).map(([key, value]) => ({
    key,
    value: attrValueToOtlpAnyValue(value),
  }));
}

function msToUnixNano(ms: number): string {
  const clampedMs = Number.isFinite(ms) ? Math.max(0, Math.trunc(ms)) : 0;
  return (BigInt(clampedMs) * 1_000_000n).toString();
}

function isErrorSpan(attrs: SanitizedAttrs): boolean {
  return attrs.end_reason === 'error' || attrs.outcome === 'error';
}

interface RecordedSpanEvent {
  name: EventName;
  tsMs: number;
  attrs: SanitizedAttrs;
}

interface ActiveStepNode {
  traceId: string;
  spanId: string;
  stepNumber?: number;
  events: RecordedSpanEvent[];
}

interface ActiveTurnNode {
  runId?: string;
  traceId: string;
  spanId: string;
  activeSteps: ActiveStepNode[];
  events: RecordedSpanEvent[];
}

interface CompletedSpanData {
  name: SpanName;
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  startTimeMs: number;
  endTimeMs: number;
  durationMs: number;
  attrs: SanitizedAttrs;
  events: RecordedSpanEvent[];
}

/**
 * Per-sink W3C trace/span correlation tracker supporting both `run_id`/`step`-keyed concurrent
 * turns (e.g. multi-session web servers and subagent `parent_run_id` delegation) and implicit
 * stack correlation when synthetic spans omit `run_id`.
 */
class SpanCorrelationTracker {
  private readonly turnsByRunId = new Map<string, ActiveTurnNode[]>();
  private readonly turnStack: ActiveTurnNode[] = [];
  private readonly orphanSteps: ActiveStepNode[] = [];

  constructor(
    private readonly clock: () => number,
    private readonly hasCustomClock: boolean,
  ) {}

  private findTurn(runId: string | undefined): ActiveTurnNode | undefined {
    if (runId !== undefined) {
      const list = this.turnsByRunId.get(runId);
      return list?.at(-1);
    }
    return this.turnStack.at(-1);
  }

  private removeTurn(node: ActiveTurnNode): void {
    const stackIdx = this.turnStack.lastIndexOf(node);
    if (stackIdx >= 0) {
      this.turnStack.splice(stackIdx, 1);
    }
    if (node.runId !== undefined) {
      const list = this.turnsByRunId.get(node.runId);
      if (list) {
        const idx = list.lastIndexOf(node);
        if (idx >= 0) list.splice(idx, 1);
        if (list.length === 0) this.turnsByRunId.delete(node.runId);
      }
    }
  }

  private findStep(
    turn: ActiveTurnNode | undefined,
    runId: string | undefined,
    stepNumber: number | undefined,
  ): ActiveStepNode | undefined {
    const steps = turn ? turn.activeSteps : runId === undefined ? this.orphanSteps : [];
    if (steps.length === 0) return undefined;
    if (stepNumber !== undefined) {
      for (let i = steps.length - 1; i >= 0; i -= 1) {
        const candidate = steps[i];
        if (candidate && candidate.stepNumber === stepNumber) return candidate;
      }
    }
    return steps.at(-1);
  }

  startSpan(
    name: SpanName,
    startAttrs: Attrs,
    onComplete: (span: CompletedSpanData) => void,
  ): TelemetrySpan {
    const rawStartTimeMs = this.clock();
    const cleanStart = sanitizeTelemetryAttrs(startAttrs);
    const runId = typeof cleanStart.run_id === 'string' ? cleanStart.run_id : undefined;
    const parentRunId =
      typeof cleanStart.parent_run_id === 'string' ? cleanStart.parent_run_id : undefined;
    const stepNumber = typeof cleanStart.step === 'number' ? cleanStart.step : undefined;

    const spanId = generateSpanId();
    let traceId: string;
    let parentSpanId: string | null = null;
    let turnNode: ActiveTurnNode | undefined;
    let stepNode: ActiveStepNode | undefined;
    let stepContainer: ActiveStepNode[] | undefined;
    const toolEvents: RecordedSpanEvent[] = [];

    if (name === 'turn') {
      const parentTurn = parentRunId !== undefined ? this.findTurn(parentRunId) : undefined;
      if (parentTurn) {
        traceId = parentTurn.traceId;
        parentSpanId = parentTurn.activeSteps.at(-1)?.spanId ?? parentTurn.spanId;
      } else {
        traceId = generateTraceId();
      }
      turnNode = {
        ...(runId !== undefined ? { runId } : {}),
        traceId,
        spanId,
        activeSteps: [],
        events: [],
      };
      this.turnStack.push(turnNode);
      if (runId !== undefined) {
        const existing = this.turnsByRunId.get(runId);
        if (existing) {
          existing.push(turnNode);
        } else {
          this.turnsByRunId.set(runId, [turnNode]);
        }
      }
    } else if (name === 'step') {
      const owningTurn = this.findTurn(runId);
      if (owningTurn) {
        traceId = owningTurn.traceId;
        parentSpanId = owningTurn.spanId;
        stepContainer = owningTurn.activeSteps;
      } else {
        traceId = generateTraceId();
        stepContainer = this.orphanSteps;
      }
      stepNode = {
        traceId,
        spanId,
        ...(stepNumber !== undefined ? { stepNumber } : {}),
        events: [],
      };
      stepContainer.push(stepNode);
    } else {
      const owningTurn = this.findTurn(runId);
      const owningStep = this.findStep(owningTurn, runId, stepNumber);
      if (owningStep) {
        traceId = owningStep.traceId;
        parentSpanId = owningStep.spanId;
      } else if (owningTurn) {
        traceId = owningTurn.traceId;
        parentSpanId = owningTurn.spanId;
      } else {
        traceId = generateTraceId();
      }
    }

    let ended = false;
    return {
      end: (endAttrs?: Attrs) => {
        if (ended) return;
        ended = true;

        if (turnNode) {
          this.removeTurn(turnNode);
        }
        if (stepNode && stepContainer) {
          const idx = stepContainer.lastIndexOf(stepNode);
          if (idx >= 0) stepContainer.splice(idx, 1);
        }

        const endTimeMs = this.clock();
        const mergedAttrs: SanitizedAttrs = {
          ...cleanStart,
          ...sanitizeTelemetryAttrs(endAttrs),
        };

        let durationMs = Math.max(0, endTimeMs - rawStartTimeMs);
        if (
          !this.hasCustomClock &&
          durationMs === 0 &&
          typeof mergedAttrs.duration_ms === 'number' &&
          mergedAttrs.duration_ms > 0
        ) {
          durationMs = mergedAttrs.duration_ms;
        }
        const effectiveStartTimeMs = Math.max(0, endTimeMs - durationMs);
        const events = turnNode ? turnNode.events : stepNode ? stepNode.events : toolEvents;

        onComplete({
          name,
          traceId,
          spanId,
          parentSpanId,
          startTimeMs: effectiveStartTimeMs,
          endTimeMs,
          durationMs,
          attrs: mergedAttrs,
          events,
        });
      },
    };
  }

  recordEvent(name: EventName, attrs: Attrs): void {
    const clean = sanitizeTelemetryAttrs(attrs);
    const runId = typeof clean.run_id === 'string' ? clean.run_id : undefined;
    const stepNumber = typeof clean.step === 'number' ? clean.step : undefined;
    const turn = this.findTurn(runId);
    const step = this.findStep(turn, runId, stepNumber);
    const target = step ?? turn;
    if (!target) return;
    target.events.push({
      name,
      tsMs: this.clock(),
      attrs: clean,
    });
  }
}

/**
 * Appends completed `turn`, `step`, and `tool_call` zero-PII span records as JSON lines to
 * `options.filePath`. Lazily creates the parent directory (`0700`) and file (`0600`) and
 * serializes writes on an internal promise chain so spans never interleave or block the Turn loop.
 */
export function createJsonlTelemetrySink(
  options: JsonlTelemetrySinkOptions,
): FlushingTelemetrySink {
  const clock = options.clock ?? Date.now;
  const tracker = new SpanCorrelationTracker(clock, options.clock !== undefined);
  let writeChain: Promise<void> = Promise.resolve();
  let dirReady = false;
  let permissionsApplied = false;

  const enqueueLine = (record: JsonlTelemetrySpanRecord): void => {
    const line = `${JSON.stringify(record)}\n`;
    writeChain = writeChain.then(async () => {
      try {
        if (!dirReady) {
          await mkdir(dirname(options.filePath), { recursive: true, mode: 0o700 });
          dirReady = true;
        }
        await appendFile(options.filePath, line, { encoding: 'utf8', mode: 0o600 });
        if (!permissionsApplied && process.platform !== 'win32') {
          await chmod(options.filePath, 0o600).catch(() => {});
          permissionsApplied = true;
        }
      } catch (err) {
        dirReady = false;
        safeOnError(options.onError, err);
      }
    });
  };

  return {
    span(name: SpanName, attrs: Attrs): TelemetrySpan {
      try {
        return tracker.startSpan(name, attrs, (completed) => {
          enqueueLine({
            ts: completed.endTimeMs,
            name: completed.name,
            traceId: completed.traceId,
            spanId: completed.spanId,
            parentSpanId: completed.parentSpanId,
            durationMs: completed.durationMs,
            attrs: completed.attrs,
          });
        });
      } catch (err) {
        safeOnError(options.onError, err);
        return { end() {} };
      }
    },
    event(name: EventName, attrs: Attrs): void {
      try {
        tracker.recordEvent(name, attrs);
      } catch (err) {
        safeOnError(options.onError, err);
      }
    },
    async flush(): Promise<void> {
      await writeChain;
    },
  };
}

/**
 * Zero-dependency OTLP/HTTP JSON (`v1/traces` `resourceSpans` payload) exporter with W3C 32-hex
 * `traceId` and 16-hex `spanId` correlation across `turn`, `step`, and `tool_call` spans.
 */
export function createOtlpHttpTelemetrySink(
  options: OtlpHttpTelemetrySinkOptions,
): FlushingTelemetrySink {
  const clock = options.clock ?? Date.now;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const serviceName = options.serviceName?.trim() || DEFAULT_SERVICE_NAME;
  const timeoutMs =
    typeof options.timeoutMs === 'number' &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_OTLP_TIMEOUT_MS;
  const tracker = new SpanCorrelationTracker(clock, options.clock !== undefined);
  const inFlight = new Set<Promise<void>>();

  const buildHeaders = (): Record<string, string> => {
    const merged: Record<string, string> = {};
    let hasContentType = false;
    for (const [k, v] of Object.entries(options.headers ?? {})) {
      if (k.toLowerCase() === 'content-type') hasContentType = true;
      merged[k] = v;
    }
    if (!hasContentType) {
      merged['content-type'] = 'application/json';
    }
    return merged;
  };

  const exportSpan = (completed: CompletedSpanData): void => {
    const otlpSpan: OtlpSpanPayload = {
      traceId: completed.traceId,
      spanId: completed.spanId,
      ...(completed.parentSpanId ? { parentSpanId: completed.parentSpanId } : {}),
      name: completed.name,
      kind: 1,
      startTimeUnixNano: msToUnixNano(completed.startTimeMs),
      endTimeUnixNano: msToUnixNano(completed.endTimeMs),
      attributes: toOtlpAttributes(completed.attrs),
      ...(completed.events.length > 0
        ? {
            events: completed.events.map((ev) => ({
              timeUnixNano: msToUnixNano(ev.tsMs),
              name: ev.name,
              attributes: toOtlpAttributes(ev.attrs),
            })),
          }
        : {}),
      status: { code: isErrorSpan(completed.attrs) ? 2 : 1 },
    };

    const payload: OtlpExportTraceServiceRequest = {
      resourceSpans: [
        {
          resource: {
            attributes: [{ key: 'service.name', value: { stringValue: serviceName } }],
          },
          scopeSpans: [
            {
              scope: { name: '@wecle/ari-runtime' },
              spans: [otlpSpan],
            },
          ],
        },
      ],
    };

    const task = (async () => {
      if (typeof fetchImpl !== 'function') {
        throw new Error('Global fetch is unavailable for OTLP HTTP telemetry export.');
      }
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(new Error('OTLP export timed out')),
        timeoutMs,
      );
      timer.unref?.();
      try {
        const res = await fetchImpl(options.endpoint, {
          method: 'POST',
          headers: buildHeaders(),
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          throw new Error(`OTLP HTTP export failed with status ${res.status}`);
        }
      } finally {
        clearTimeout(timer);
      }
    })().catch((err) => {
      safeOnError(options.onError, err);
    });

    inFlight.add(task);
    void task.finally(() => {
      inFlight.delete(task);
    });
  };

  return {
    span(name: SpanName, attrs: Attrs): TelemetrySpan {
      try {
        return tracker.startSpan(name, attrs, exportSpan);
      } catch (err) {
        safeOnError(options.onError, err);
        return { end() {} };
      }
    },
    event(name: EventName, attrs: Attrs): void {
      try {
        tracker.recordEvent(name, attrs);
      } catch (err) {
        safeOnError(options.onError, err);
      }
    },
    async flush(): Promise<void> {
      while (inFlight.size > 0) {
        await Promise.all([...inFlight]);
      }
    },
  };
}

function isFlushable(sink: TelemetrySink): sink is FlushingTelemetrySink {
  return typeof (sink as Partial<FlushingTelemetrySink>).flush === 'function';
}

/**
 * Fans out `span`, `span.end`, `event`, and optional `flush` calls across multiple
 * `TelemetrySink` instances while isolating failures so one broken sink cannot affect siblings.
 */
export function composeTelemetrySinks(sinks: readonly TelemetrySink[]): FlushingTelemetrySink {
  const activeSinks = [...sinks];
  if (activeSinks.length === 0) {
    return {
      span: nullTelemetry.span,
      event: nullTelemetry.event,
      async flush() {},
    };
  }

  return {
    span(name: SpanName, attrs: Attrs): TelemetrySpan {
      const childSpans: TelemetrySpan[] = [];
      for (const sink of activeSinks) {
        try {
          childSpans.push(sink.span(name, attrs));
        } catch {
          // Isolate faulty sink from remaining sinks and Turn loop.
        }
      }
      let ended = false;
      return {
        end(endAttrs?: Attrs) {
          if (ended) return;
          ended = true;
          for (const child of childSpans) {
            try {
              child.end(endAttrs);
            } catch {
              // Isolate faulty sink from remaining sinks and Turn loop.
            }
          }
        },
      };
    },
    event(name: EventName, attrs: Attrs): void {
      for (const sink of activeSinks) {
        try {
          sink.event(name, attrs);
        } catch {
          // Isolate faulty sink from remaining sinks and Turn loop.
        }
      }
    },
    async flush(): Promise<void> {
      const flushes: Promise<unknown>[] = [];
      for (const sink of activeSinks) {
        if (isFlushable(sink)) {
          flushes.push(sink.flush().catch(() => {}));
        }
      }
      if (flushes.length > 0) {
        await Promise.all(flushes);
      }
    },
  };
}

export interface ResolveHostTelemetrySinkOptions extends CreateTelemetrySinkFromConfigOptions {
  authContext?: AuthContext;
}

/**
 * Resolves `ARI_TELEMETRY_JSONL` and `ARI_OTLP_ENDPOINT` through `AuthContext` (supporting
 * isolated test environments and `.env` files without mutating `process.env`) and constructs a
 * zero-PII `FlushingTelemetrySink` from `AriConfig.telemetry`.
 */
export async function resolveHostTelemetrySink(
  options: ResolveHostTelemetrySinkOptions = {},
): Promise<FlushingTelemetrySink> {
  if (options.telemetry?.enabled === false) {
    return composeTelemetrySinks([]);
  }
  const baseEnv = options.env ?? process.env;
  if (!options.authContext) {
    return createTelemetrySinkFromConfig({ ...options, env: baseEnv });
  }
  const [jsonlLookup, otlpLookup] = await Promise.all([
    options.authContext.env('ARI_TELEMETRY_JSONL').catch(() => undefined),
    options.authContext.env('ARI_OTLP_ENDPOINT').catch(() => undefined),
  ]);
  return createTelemetrySinkFromConfig({
    ...options,
    env: {
      ...baseEnv,
      ARI_TELEMETRY_JSONL: jsonlLookup?.value ?? baseEnv.ARI_TELEMETRY_JSONL,
      ARI_OTLP_ENDPOINT: otlpLookup?.value ?? baseEnv.ARI_OTLP_ENDPOINT,
    },
  });
}
/**
 * Builds a zero-PII `FlushingTelemetrySink` from `AriConfig.telemetry` and optional environment
 * overrides (`ARI_TELEMETRY_JSONL`, `ARI_OTLP_ENDPOINT`).
 */
export function createTelemetrySinkFromConfig(
  options: CreateTelemetrySinkFromConfigOptions = {},
): FlushingTelemetrySink {
  if (options.telemetry?.enabled === false) {
    return composeTelemetrySinks([]);
  }
  const env = options.env ?? process.env;
  const jsonlPath = env.ARI_TELEMETRY_JSONL?.trim() || options.telemetry?.jsonlPath?.trim();
  const otlpEndpoint = env.ARI_OTLP_ENDPOINT?.trim() || options.telemetry?.otlpEndpoint?.trim();

  const sinks: FlushingTelemetrySink[] = [];
  if (jsonlPath) {
    sinks.push(
      createJsonlTelemetrySink({
        filePath: jsonlPath,
        ...(options.clock ? { clock: options.clock } : {}),
        ...(options.onError ? { onError: options.onError } : {}),
      }),
    );
  }
  if (otlpEndpoint) {
    const serviceName = options.telemetry?.serviceName ?? options.defaultServiceName;
    sinks.push(
      createOtlpHttpTelemetrySink({
        endpoint: otlpEndpoint,
        ...(serviceName ? { serviceName } : {}),
        ...(options.telemetry?.otlpHeaders ? { headers: options.telemetry.otlpHeaders } : {}),
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.clock ? { clock: options.clock } : {}),
        ...(options.onError ? { onError: options.onError } : {}),
      }),
    );
  }
  return composeTelemetrySinks(sinks);
}
