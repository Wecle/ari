import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

export const JSONRPC_PARSE_ERROR = -32700;
export const JSONRPC_INVALID_REQUEST = -32600;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INVALID_PARAMS = -32602;
export const JSONRPC_INTERNAL_ERROR = -32603;
export const JSONRPC_RESOURCE_NOT_FOUND = -32002;

export type JsonRpcId = string | number | null;

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcRequestMessage {
  jsonrpc: '2.0';
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotificationMessage {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  error: JsonRpcErrorObject;
}

export type JsonRpcResponseMessage = JsonRpcSuccessResponse | JsonRpcErrorResponse;
export type JsonRpcMessage =
  | JsonRpcRequestMessage
  | JsonRpcNotificationMessage
  | JsonRpcResponseMessage;

export class JsonRpcError extends Error {
  override name = 'JsonRpcError';
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    if (data !== undefined) {
      this.data = data;
    }
  }
}

export type AcpRequestHandler = (
  method: string,
  params: unknown,
  id: JsonRpcId,
) => Promise<unknown>;
export type AcpNotificationHandler = (method: string, params: unknown) => Promise<void> | void;

export interface SendJsonRpcRequestOptions {
  signal?: AbortSignal;
}

export interface CreateAcpConnectionOptions {
  /** Optional diagnostic callback invoked on transport or handler errors (never writes to output). */
  onError?: (error: unknown) => void;
  /** Maximum single JSON-RPC line length in UTF-16 code units (default 16 MiB). */
  maxLineChars?: number;
}

export interface AcpConnection {
  /** Registers the handler for inbound JSON-RPC requests (`id` present). */
  onRequest(handler: AcpRequestHandler): void;
  /** Registers the handler for inbound JSON-RPC notifications (`id` absent). */
  onNotification(handler: AcpNotificationHandler): void;
  /** Registers a listener invoked once when the connection closes. */
  onClose(listener: () => void): void;
  /** Sends an outbound JSON-RPC request (e.g. `session/request_permission`) and awaits the peer's response. */
  sendRequest<TResult = unknown>(
    method: string,
    params?: unknown,
    options?: SendJsonRpcRequestOptions,
  ): Promise<TResult>;
  /** Sends a one-way JSON-RPC notification (e.g. `session/update`). */
  sendNotification(method: string, params?: unknown): void;
  /** Closes the connection, detaches stream listeners, and rejects any pending outbound requests. */
  close(): void;
  /** Resolves when the input stream ends or `close()` is invoked. */
  readonly closed: Promise<void>;
  /** Whether the connection has already closed. */
  readonly isClosed: boolean;
}

const DEFAULT_MAX_LINE_CHARS = 16 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidJsonRpcId(value: unknown): value is JsonRpcId {
  return (
    value === null ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

function pendingKeyOf(id: string | number): string {
  return typeof id === 'number' ? `n:${id}` : `s:${id}`;
}

interface PendingOutboundRequest {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  cleanup: () => void;
}

/**
 * Creates a bidirectional, newline-delimited JSON-RPC 2.0 connection over arbitrary Node
 * `Readable` and `Writable` streams.
 *
 * Inbound requests, notifications, and responses are dispatched asynchronously so long-running
 * `session/prompt` turns can issue outbound `session/request_permission` requests and receive
 * concurrent `session/cancel` notifications without deadlocking.
 */
export function createAcpConnection(
  input: Readable,
  output: Writable,
  options: CreateAcpConnectionOptions = {},
): AcpConnection {
  const maxLineChars = options.maxLineChars ?? DEFAULT_MAX_LINE_CHARS;
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let closed = false;
  let nextOutboundId = 1;

  let requestHandler: AcpRequestHandler | null = null;
  let notificationHandler: AcpNotificationHandler | null = null;
  const closeListeners = new Set<() => void>();
  const pendingOutbound = new Map<string, PendingOutboundRequest>();

  let resolveClosed!: () => void;
  const closedPromise = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const reportError = (error: unknown) => {
    try {
      options.onError?.(error);
    } catch {
      // Never let error observers break the JSON-RPC transport.
    }
  };

  const writeFrame = (message: JsonRpcMessage) => {
    if (closed || output.destroyed || output.writableEnded) return;
    try {
      const line = `${JSON.stringify(message)}\n`;
      output.write(line, 'utf8', (err) => {
        if (err) reportError(err);
      });
    } catch (error) {
      reportError(error);
    }
  };

  const handleInboundRequest = async (id: JsonRpcId, method: string, params: unknown) => {
    if (!requestHandler) {
      writeFrame({
        jsonrpc: '2.0',
        id,
        error: {
          code: JSONRPC_METHOD_NOT_FOUND,
          message: `Method not found: ${method}`,
        },
      });
      return;
    }

    try {
      const result = await requestHandler(method, params, id);
      writeFrame({
        jsonrpc: '2.0',
        id,
        result: result === undefined ? {} : result,
      });
    } catch (error) {
      if (error instanceof JsonRpcError) {
        writeFrame({
          jsonrpc: '2.0',
          id,
          error: {
            code: error.code,
            message: error.message,
            ...(error.data !== undefined ? { data: error.data } : {}),
          },
        });
        return;
      }
      reportError(error);
      writeFrame({
        jsonrpc: '2.0',
        id,
        error: {
          code: JSONRPC_INTERNAL_ERROR,
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  };

  const handleInboundNotification = async (method: string, params: unknown) => {
    if (!notificationHandler) return;
    try {
      await notificationHandler(method, params);
    } catch (error) {
      reportError(error);
    }
  };

  const dispatchParsedMessage = (rawMsg: unknown) => {
    if (!isRecord(rawMsg) || rawMsg.jsonrpc !== '2.0') {
      const fallbackId = isRecord(rawMsg) && isValidJsonRpcId(rawMsg.id) ? rawMsg.id : null;
      writeFrame({
        jsonrpc: '2.0',
        id: fallbackId,
        error: {
          code: JSONRPC_INVALID_REQUEST,
          message: 'Invalid JSON-RPC 2.0 message',
        },
      });
      return;
    }

    const hasMethod = 'method' in rawMsg;
    const hasId = 'id' in rawMsg && rawMsg.id !== undefined;

    if (hasMethod) {
      if (typeof rawMsg.method !== 'string' || rawMsg.method.length === 0) {
        const fallbackId = hasId && isValidJsonRpcId(rawMsg.id) ? rawMsg.id : null;
        writeFrame({
          jsonrpc: '2.0',
          id: fallbackId,
          error: {
            code: JSONRPC_INVALID_REQUEST,
            message: 'Invalid JSON-RPC method',
          },
        });
        return;
      }

      if (hasId) {
        if (!isValidJsonRpcId(rawMsg.id)) {
          writeFrame({
            jsonrpc: '2.0',
            id: null,
            error: {
              code: JSONRPC_INVALID_REQUEST,
              message: 'Invalid JSON-RPC request id',
            },
          });
          return;
        }
        void handleInboundRequest(rawMsg.id, rawMsg.method, rawMsg.params);
        return;
      }

      void handleInboundNotification(rawMsg.method, rawMsg.params);
      return;
    }

    // Response to one of our outbound requests (or an id:null parse/invalid-request error from peer)
    if (hasId && isValidJsonRpcId(rawMsg.id) && ('result' in rawMsg || 'error' in rawMsg)) {
      if (rawMsg.id === null) {
        if ('error' in rawMsg && isRecord(rawMsg.error)) {
          const code =
            typeof rawMsg.error.code === 'number' ? rawMsg.error.code : JSONRPC_INTERNAL_ERROR;
          const message =
            typeof rawMsg.error.message === 'string' ? rawMsg.error.message : 'JSON-RPC error';
          reportError(new JsonRpcError(code, message, rawMsg.error.data));
        }
        return;
      }
      const key = pendingKeyOf(rawMsg.id);
      const pending = pendingOutbound.get(key);
      if (!pending) return;
      pendingOutbound.delete(key);
      pending.cleanup();
      if ('error' in rawMsg && isRecord(rawMsg.error)) {
        const code =
          typeof rawMsg.error.code === 'number' ? rawMsg.error.code : JSONRPC_INTERNAL_ERROR;
        const message =
          typeof rawMsg.error.message === 'string' ? rawMsg.error.message : 'JSON-RPC error';
        pending.reject(new JsonRpcError(code, message, rawMsg.error.data));
      } else {
        pending.resolve(rawMsg.result);
      }
      return;
    }

    const fallbackId = hasId && isValidJsonRpcId(rawMsg.id) ? rawMsg.id : null;
    writeFrame({
      jsonrpc: '2.0',
      id: fallbackId,
      error: {
        code: JSONRPC_INVALID_REQUEST,
        message: 'Invalid JSON-RPC 2.0 payload',
      },
    });
  };

  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.trim() === '') return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      writeFrame({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: JSONRPC_PARSE_ERROR,
          message: 'Parse error',
        },
      });
      return;
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        writeFrame({
          jsonrpc: '2.0',
          id: null,
          error: {
            code: JSONRPC_INVALID_REQUEST,
            message: 'Empty JSON-RPC batch',
          },
        });
        return;
      }
      for (const item of parsed) {
        dispatchParsedMessage(item);
      }
      return;
    }

    dispatchParsedMessage(parsed);
  };

  const drainLines = () => {
    let newlineIdx = buffer.indexOf('\n');
    while (newlineIdx >= 0) {
      const line = buffer.slice(0, newlineIdx);
      buffer = buffer.slice(newlineIdx + 1);
      processLine(line);
      newlineIdx = buffer.indexOf('\n');
    }
    if (buffer.length > maxLineChars) {
      buffer = '';
      writeFrame({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: JSONRPC_INVALID_REQUEST,
          message: `JSON-RPC frame exceeded ${maxLineChars} character limit`,
        },
      });
    }
  };

  const onData = (chunk: Buffer | string) => {
    if (closed) return;
    buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    drainLines();
  };

  const onEnd = () => {
    if (!closed) {
      const tail = decoder.end();
      if (tail) buffer += tail;
      if (buffer.trim().length > 0) {
        const remaining = buffer;
        buffer = '';
        processLine(remaining);
      }
    }
    close();
  };

  const onStreamError = (err: Error) => {
    reportError(err);
  };

  const close = () => {
    if (closed) return;
    closed = true;
    input.off('data', onData);
    input.off('end', onEnd);
    input.off('close', onEnd);
    input.off('error', onStreamError);
    output.off('error', onStreamError);

    const remaining = [...pendingOutbound.values()];
    pendingOutbound.clear();
    const closedErr = new JsonRpcError(JSONRPC_INTERNAL_ERROR, 'ACP connection closed');
    for (const pending of remaining) {
      pending.cleanup();
      pending.reject(closedErr);
    }

    for (const listener of closeListeners) {
      try {
        listener();
      } catch (err) {
        reportError(err);
      }
    }
    closeListeners.clear();
    resolveClosed();
  };

  input.on('data', onData);
  input.on('end', onEnd);
  input.on('close', onEnd);
  input.on('error', onStreamError);
  output.on('error', onStreamError);

  return {
    onRequest(handler) {
      requestHandler = handler;
    },
    onNotification(handler) {
      notificationHandler = handler;
    },
    onClose(listener) {
      if (closed) {
        listener();
        return;
      }
      closeListeners.add(listener);
    },
    sendRequest<TResult = unknown>(
      method: string,
      params?: unknown,
      reqOptions: SendJsonRpcRequestOptions = {},
    ): Promise<TResult> {
      if (closed) {
        return Promise.reject(new JsonRpcError(JSONRPC_INTERNAL_ERROR, 'ACP connection is closed'));
      }
      if (reqOptions.signal?.aborted) {
        return Promise.reject(new JsonRpcError(JSONRPC_INTERNAL_ERROR, 'Request aborted'));
      }

      const id = nextOutboundId;
      nextOutboundId += 1;
      const key = pendingKeyOf(id);

      return new Promise<TResult>((resolve, reject) => {
        const onAbort = () => {
          if (!pendingOutbound.has(key)) return;
          pendingOutbound.delete(key);
          cleanup();
          reject(new JsonRpcError(JSONRPC_INTERNAL_ERROR, 'Request aborted'));
        };

        const cleanup = () => {
          reqOptions.signal?.removeEventListener('abort', onAbort);
        };

        reqOptions.signal?.addEventListener('abort', onAbort, { once: true });
        pendingOutbound.set(key, {
          resolve: resolve as (value: unknown) => void,
          reject,
          cleanup,
        });

        writeFrame({
          jsonrpc: '2.0',
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        });
      });
    },
    sendNotification(method: string, params?: unknown) {
      writeFrame({
        jsonrpc: '2.0',
        method,
        ...(params !== undefined ? { params } : {}),
      });
    },
    close,
    get closed() {
      return closedPromise;
    },
    get isClosed() {
      return closed;
    },
  };
}
