import {
  APICallError,
  EmptyResponseBodyError,
  InvalidResponseDataError,
  type JSONSchema7,
  jsonSchema,
  type LanguageModel,
  type LanguageModelUsage,
  type ProviderMetadata,
  StreamProviderError,
  streamText,
  TypeValidationError,
  zodSchema,
} from 'ai';
import type { z } from 'zod';
import type {
  JsonSchema,
  ModelErrorCode,
  ModelFinishReason,
  ModelPort,
  ModelRequest,
  ModelStreamEvent,
  Usage,
} from './model-port';

type StreamTextOptions = Parameters<typeof streamText>[0];

export interface ClassifiedError {
  code: ModelErrorCode;
  message: string;
  retryAfterMs?: number;
  /** What the provider said about retrying; absent when it said nothing. */
  retryable?: boolean;
}

const CONTEXT_OVERFLOW =
  /context[_ ]?(length|window)|prompt is too long|too many tokens|maximum context|token limit|input length|exceeds? the (model|max)/i;

// A 429 that no amount of waiting fixes: the account is out of quota or balance.
const QUOTA_EXHAUSTED =
  /insufficient[_ ](?:user[_ ])?quota|exceeded_current_quota|insufficient[_ ](balance|funds)|billing[_ ]hard[_ ]limit|account balance|credit balance is too low/i;

const TIMED_OUT = /TIMEDOUT|TIMEOUT/i;

const MAX_MESSAGE_CHARS = 500;
// A validation error carries the whole offending event; the reason (which field failed) is what is worth keeping.
const MAX_VALIDATION_MESSAGE_CHARS = 2000;

export function toJsonSchema(schema: z.ZodType): JsonSchema {
  return zodSchema(schema).jsonSchema as JsonSchema;
}

function header(headers: Record<string, string> | undefined, name: string) {
  if (!headers) return undefined;
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key === undefined ? undefined : headers[key];
}

function parseRetryAfterMs(headers: Record<string, string> | undefined): number | undefined {
  const rawMs = header(headers, 'retry-after-ms')?.trim();
  if (rawMs) {
    const ms = Number(rawMs);
    if (Number.isFinite(ms) && ms >= 0) return ms;
  }
  const value = header(headers, 'retry-after')?.trim();
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

function codeFromStatus(status: number): ModelErrorCode {
  if (status === 401 || status === 402 || status === 403) return 'auth';
  if (status === 408) return 'timeout';
  if (status === 429) return 'rate_limit';
  if (status === 400 || status === 413 || status === 422 || status === 404)
    return 'invalid_request';
  if (status >= 500) return 'server';
  return 'unknown';
}

// What a provider error calls itself, in its `code`, `type`, or Google RPC `status` field.
const ERROR_NAME_CODES: Record<string, ModelErrorCode> = {
  // OpenAI / OpenAI-compatible
  rate_limit_exceeded: 'rate_limit',
  server_error: 'server',
  // Out of quota is a 429 that waiting does not fix.
  insufficient_quota: 'auth',
  insufficient_user_quota: 'auth',
  context_length_exceeded: 'context_overflow',
  invalid_request_error: 'invalid_request',
  invalid_api_key: 'auth',
  authentication_error: 'auth',
  // Anthropic Messages API
  overloaded_error: 'server',
  api_error: 'server',
  rate_limit_error: 'rate_limit',
  billing_error: 'auth',
  permission_error: 'auth',
  not_found_error: 'invalid_request',
  request_too_large: 'invalid_request',
  // Google Generative AI (RPC status)
  RESOURCE_EXHAUSTED: 'rate_limit',
  UNAUTHENTICATED: 'auth',
  PERMISSION_DENIED: 'auth',
  UNAVAILABLE: 'server',
  DEADLINE_EXCEEDED: 'timeout',
  INVALID_ARGUMENT: 'invalid_request',
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The error object itself, whether `value` is it or wraps it as `{ error: {...} }`. */
function errorObject(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  return isRecord(value.error) ? value.error : value;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * What the provider's error object says about itself. The `code` is read before the `type`:
 * OpenAI files a bad key and an oversized prompt under the generic type `invalid_request_error`
 * and tells them apart by the code.
 */
function readErrorObject(object: Record<string, unknown> | undefined) {
  if (!object) return {};
  const names = [object.code, object.type, object.status].filter(
    (name): name is string => typeof name === 'string',
  );
  const byName = names.map((name) => ERROR_NAME_CODES[name]).find((code) => code !== undefined);
  const retryAfter = object.retry_after;
  return {
    ...(byName === undefined ? {} : { byName }),
    ...(typeof object.retryable === 'boolean' ? { retryable: object.retryable } : {}),
    ...(typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter >= 0
      ? { retryAfterMs: retryAfter * 1000 }
      : {}),
  };
}

// Providers word an oversized prompt differently and report it as a plain bad request, and
// report an empty account the same way as a busy one.
function refine(code: ModelErrorCode, text: string): ModelErrorCode {
  const generic = code === 'invalid_request' || code === 'unknown';
  if (generic && CONTEXT_OVERFLOW.test(text)) return 'context_overflow';
  if (code === 'rate_limit' && QUOTA_EXHAUSTED.test(text)) return 'auth';
  return code;
}

function errorName(error: unknown) {
  return typeof error === 'object' && error !== null && 'name' in error ? String(error.name) : '';
}

function causeCode(error: unknown): string {
  const cause =
    typeof error === 'object' && error !== null ? (error as { cause?: unknown }).cause : undefined;
  return typeof cause === 'object' && cause !== null && 'code' in cause ? String(cause.code) : '';
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (typeof error === 'object' && error !== null) {
    const nested = (error as { error?: { message?: unknown } }).error?.message;
    if (typeof nested === 'string') return nested;
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return 'Unknown model error';
}

/**
 * The SDK words a validation failure as `Type validation failed: Value: <event>.\nError message: <reason>`; the
 * event can fill the whole cap and cut the reason off, so the reason goes first.
 */
function validationMessage(error: TypeValidationError): string {
  const marker = '\nError message: ';
  const at = error.message.indexOf(marker);
  if (at < 0) return error.message.slice(0, MAX_VALIDATION_MESSAGE_CHARS);
  const reason = error.message.slice(at + marker.length);
  return `Type validation failed: ${reason}\n${error.message.slice(0, at)}`.slice(
    0,
    MAX_VALIDATION_MESSAGE_CHARS,
  );
}

/** Sorts anything a model call can throw or emit into the closed code set the kernel handles. */
export function classifyModelError(error: unknown): ClassifiedError {
  const message = TypeValidationError.isInstance(error)
    ? validationMessage(error)
    : messageOf(error).slice(0, MAX_MESSAGE_CHARS);
  if (APICallError.isInstance(error)) {
    const body = typeof error.responseBody === 'string' ? error.responseBody : '';
    const said = readErrorObject(errorObject(parseJson(body)));
    const retryAfterMs = parseRetryAfterMs(error.responseHeaders) ?? said.retryAfterMs;
    const code =
      said.byName ??
      (error.statusCode === undefined ? undefined : codeFromStatus(error.statusCode));
    const result: ClassifiedError =
      error.statusCode === undefined && code === undefined
        ? { code: TIMED_OUT.test(causeCode(error)) ? 'timeout' : 'transport', message }
        : { code: refine(code ?? 'unknown', `${error.message} ${body}`), message };
    if (retryAfterMs !== undefined) result.retryAfterMs = retryAfterMs;
    if (said.retryable !== undefined) result.retryable = said.retryable;
    return result;
  }
  if (StreamProviderError.isInstance(error)) {
    const text = `${error.message} ${String(error.code ?? '')} ${JSON.stringify(error.data) ?? ''}`;
    const said = readErrorObject(errorObject(error.data));
    const byStatus = error.statusCode === undefined ? undefined : codeFromStatus(error.statusCode);
    const result: ClassifiedError = {
      code: refine(said.byName ?? byStatus ?? 'unknown', text),
      message,
    };
    if (said.retryAfterMs !== undefined) result.retryAfterMs = said.retryAfterMs;
    if (said.retryable !== undefined) result.retryable = said.retryable;
    return result;
  }
  // The openai-compatible provider reports a stream that ended without a finish reason this way.
  if (InvalidResponseDataError.isInstance(error) || EmptyResponseBodyError.isInstance(error)) {
    return { code: 'transport', message };
  }
  // A gateway that sends a stream event the SDK's schema refuses (a `response.created` with no model, say)
  // has glitched for this call; the same request usually goes through the next time.
  if (TypeValidationError.isInstance(error)) return { code: 'transport', message };
  // A provider error payload that reached us as it was, without the SDK wrapping it.
  const said = readErrorObject(errorObject(error));
  if (said.byName !== undefined) {
    return {
      code: said.byName,
      message,
      ...(said.retryAfterMs === undefined ? {} : { retryAfterMs: said.retryAfterMs }),
      ...(said.retryable === undefined ? {} : { retryable: said.retryable }),
    };
  }
  const name = errorName(error);
  if (name === 'TimeoutError' || TIMED_OUT.test(causeCode(error)))
    return { code: 'timeout', message };
  if (name === 'AbortError') return { code: 'transport', message };
  if (
    /ECONN|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR/i.test(causeCode(error)) ||
    /fetch failed|network|socket/i.test(message)
  ) {
    return { code: 'transport', message };
  }
  return { code: 'unknown', message };
}

function toUsage(usage: LanguageModelUsage): Usage {
  return {
    ...(usage.inputTokens === undefined || usage.outputTokens === undefined
      ? { usageSource: 'unknown' as const }
      : {}),
    ...(usage.totalTokens === undefined ? {} : { totalTokens: usage.totalTokens }),
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
    cacheReadTokens: usage.inputTokenDetails.cacheReadTokens ?? 0,
    cacheWriteTokens: usage.inputTokenDetails.cacheWriteTokens ?? 0,
    reasoningTokens: usage.outputTokenDetails.reasoningTokens ?? 0,
  };
}

// Providers take only a JSON object as tool input, so whatever else the model produced is replaced by `{}` and reported as an error for the model.
function normalizeToolInput(
  raw: unknown,
  invalid: boolean,
): { input: object; inputError?: string } {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) return { input: raw };
  if (invalid && typeof raw === 'string') {
    return { input: {}, inputError: `参数不是合法的 JSON：${raw.slice(0, 200)}` };
  }
  return { input: {}, inputError: '参数必须是 JSON 对象' };
}

function normalizeFinishReason(reason: string): ModelFinishReason {
  switch (reason) {
    case 'stop':
    case 'length':
    case 'tool-calls':
    case 'content-filter':
    case 'error':
      return reason;
    default:
      return 'other';
  }
}

/**
 * Wraps an AI SDK language model as a ModelPort. Retries are off (`maxRetries: 0`, no stream
 * retries): the kernel owns the retry policy.
 */
export function fromAiSdk(model: Exclude<LanguageModel, string>): ModelPort {
  return {
    async *stream(req: ModelRequest): AsyncGenerator<ModelStreamEvent> {
      try {
        const tools = Object.fromEntries(
          req.tools.map((spec) => [
            spec.name,
            {
              description: spec.description,
              inputSchema: jsonSchema(spec.inputSchema as JSONSchema7),
            },
          ]),
        );
        const result = streamText({
          model,
          instructions: req.system,
          messages: req.messages,
          ...(req.tools.length > 0 ? { tools } : {}),
          maxOutputTokens: req.maxOutputTokens,
          abortSignal: req.signal,
          providerOptions: req.providerOptions as StreamTextOptions['providerOptions'],
          maxRetries: 0,
          onError: () => {},
        });
        const reasoningMeta = new Map<string, ProviderMetadata>();
        for await (const part of result.fullStream) {
          switch (part.type) {
            case 'text-delta':
              yield { type: 'text-delta', id: part.id, text: part.text };
              break;
            case 'reasoning-start':
              if (part.providerMetadata) reasoningMeta.set(part.id, part.providerMetadata);
              break;
            case 'reasoning-delta':
              if (part.providerMetadata) reasoningMeta.set(part.id, part.providerMetadata);
              if (part.text.length > 0) {
                yield { type: 'reasoning-delta', id: part.id, text: part.text };
              }
              break;
            case 'reasoning-end': {
              const providerMetadata = part.providerMetadata ?? reasoningMeta.get(part.id);
              reasoningMeta.delete(part.id);
              yield {
                type: 'reasoning-end',
                id: part.id,
                ...(providerMetadata ? { providerMetadata } : {}),
              };
              break;
            }
            case 'tool-input-start':
              yield { type: 'tool-input-start', toolCallId: part.id, toolName: part.toolName };
              break;
            case 'tool-input-delta':
              yield { type: 'tool-input-delta', toolCallId: part.id, delta: part.delta };
              break;
            case 'tool-input-end':
              yield { type: 'tool-input-end', toolCallId: part.id };
              break;
            case 'tool-call': {
              const { input, inputError } = normalizeToolInput(part.input, part.invalid === true);
              yield {
                type: 'tool-call',
                toolCallId: part.toolCallId,
                toolName: part.toolName,
                input,
                ...(inputError === undefined ? {} : { inputError }),
                ...(part.providerMetadata ? { providerMetadata: part.providerMetadata } : {}),
              };
              break;
            }
            case 'finish':
              yield {
                type: 'finish',
                finishReason: normalizeFinishReason(part.finishReason),
                usage: toUsage(part.totalUsage),
              };
              return;
            case 'error':
              yield { type: 'error', ...classifyModelError(part.error) };
              return;
            case 'abort':
              return;
          }
        }
      } catch (error) {
        yield { type: 'error', ...classifyModelError(error) };
      }
    },
  };
}
