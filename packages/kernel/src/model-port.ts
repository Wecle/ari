import type { ModelMessage, ProviderMetadata } from 'ai';

export type JsonSchema = Record<string, unknown>;

/** A tool as the model sees it: schema already expanded to JSON Schema. */
export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

export type ModelErrorCode =
  | 'rate_limit'
  | 'server'
  | 'timeout'
  | 'transport'
  | 'context_overflow'
  | 'invalid_request'
  | 'auth'
  | 'unknown';

export interface Usage {
  /** Incomplete provider usage must not be presented as a measured zero. */
  usageSource?: 'unknown';
  totalTokens?: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
}

export type ModelFinishReason =
  | 'stop'
  | 'length'
  | 'tool-calls'
  | 'content-filter'
  | 'error'
  | 'other';

/**
 * A tool call's provider metadata (the `thought_signature` a Gemini gateway needs back) travels
 * with its event and is stored verbatim in the UIMessage part; it must be replayed unchanged
 * (design §10.2).
 */
export type ModelStreamEvent =
  | { type: 'text-delta'; id: string; text: string }
  | { type: 'reasoning-delta'; id: string; text: string }
  | { type: 'reasoning-end'; id: string; providerMetadata?: ProviderMetadata }
  | { type: 'tool-input-start'; toolCallId: string; toolName: string }
  | { type: 'tool-input-delta'; toolCallId: string; delta: string }
  | { type: 'tool-input-end'; toolCallId: string }
  | {
      type: 'tool-call';
      toolCallId: string;
      toolName: string;
      input: unknown;
      /** Set when the arguments were not valid JSON; `input` is then meaningless. */
      inputError?: string;
      providerMetadata?: ProviderMetadata;
    }
  /**
   * Connection-level sign of life (e.g. an upstream SSE keep-alive heartbeat) while no substantive
   * output has arrived yet. It refreshes the per-event liveness wait without extending past the
   * substantive-output deadlines (`firstOutputTimeoutMs` before the first real event, `idleTimeoutMs`
   * thereafter). It still marks the stream as started for abandoned-call estimation (design §13).
   */
  | { type: 'activity' }
  | { type: 'finish'; finishReason: ModelFinishReason; usage: Usage }
  | {
      type: 'error';
      code: ModelErrorCode;
      message: string;
      retryAfterMs?: number;
      /**
       * What the provider itself said about retrying. It outranks the kernel's own idea of what is
       * worth retrying for `code`; absent when the provider said nothing.
       */
      retryable?: boolean;
    };

export interface ModelRequest {
  system: string;
  messages: ModelMessage[];
  /** Tools visible to this step. */
  tools: ToolSpec[];
  maxOutputTokens: number;
  signal: AbortSignal;
  /** Opaque pass-through to the provider, e.g. reasoning options. */
  providerOptions?: Record<string, Record<string, unknown>>;
  /**
   * Cache hint for host ModelPort adapters: `'none'` indicates a cold one-off call (such as an
   * isolated summary compaction) that should skip prompt cache keys and cache breakpoints.
   */
  cacheRetention?: 'default' | 'none';
}

/**
 * Contract: `stream` never throws. Every failure is a terminal `error` event, and a stream that
 * completes normally ends with `finish`. On abort the stream may simply end.
 */
export interface ModelPort {
  stream(req: ModelRequest): AsyncIterable<ModelStreamEvent>;
}
