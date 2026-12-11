import type { HostLogger } from './logger';

export const AGENT_RUN_CANCEL_CHANNEL = 'agent_run_cancel';
export const AGENT_RUN_CANCEL_ACK_CHANNEL = 'agent_run_cancel_ack';
const DEFAULT_STOP_ACK_TIMEOUT_MS = 400;

export type RemoteCancelCause = 'stopped' | 'canceled';

export interface RemoteCancelMessage {
  runId: string;
  cause: RemoteCancelCause;
}

/**
 * Cross-instance signaling for aborting active Agent Turns (e.g. when a load balancer routes `/stop`
 * or takeover to a different replica than the one streaming the Turn).
 */
export interface RunCancelBus {
  /** Ensures the cancel listener is attached (best-effort). */
  ready?(): Promise<void>;
  /**
   * Subscribes this instance to incoming remote cancel requests. The handler returns `true` if
   * this process owns the run and aborted it (triggering an ACK when requested).
   */
  subscribe(handler: (message: RemoteCancelMessage) => boolean): () => void;
  /**
   * Broadcasts a stop request for `runId` and waits briefly for the owning instance to ACK that it
   * aborted the Turn in memory. Returns `true` if another instance ACKed, `false` on timeout/error.
   */
  requestStop(runId: string, timeoutMs?: number): Promise<boolean>;
  /** Broadcasts an immediate abort for runs already canceled in storage (e.g. takeover). */
  notifyAbort(runIds: readonly string[], cause: RemoteCancelCause): Promise<void>;
  /** Releases underlying listeners (for clean shutdown / tests). */
  close(): Promise<void>;
}

/** Minimal slice of `postgres.Sql` needed for LISTEN / NOTIFY. */
export interface PgListenClient {
  listen(
    channel: string,
    onnotify: (value: string) => void,
  ): Promise<{ unlisten(): Promise<void> }>;
  notify(channel: string, payload: string): Promise<unknown>;
}

interface WireCancelPayload {
  runId: string;
  cause: RemoteCancelCause;
  ack?: boolean;
}

function parseWirePayload(raw: string): WireCancelPayload | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.runId !== 'string' || record.runId.length === 0) return null;
    if (record.cause !== 'stopped' && record.cause !== 'canceled') return null;
    return {
      runId: record.runId,
      cause: record.cause,
      ...(record.ack === true ? { ack: true } : {}),
    };
  } catch {
    return null;
  }
}

export interface PgRunCancelBusOptions {
  logger?: HostLogger;
  ackTimeoutMs?: number;
  cancelChannel?: string;
  ackChannel?: string;
}

export function createPgRunCancelBus(
  client: PgListenClient,
  options: PgRunCancelBusOptions = {},
): RunCancelBus {
  const logger = options.logger;
  const defaultTimeoutMs = options.ackTimeoutMs ?? DEFAULT_STOP_ACK_TIMEOUT_MS;
  const cancelChannel = options.cancelChannel ?? AGENT_RUN_CANCEL_CHANNEL;
  const ackChannel = options.ackChannel ?? AGENT_RUN_CANCEL_ACK_CHANNEL;
  const handlers = new Set<(message: RemoteCancelMessage) => boolean>();
  const ackWaiters = new Map<string, Set<() => void>>();

  let cancelSub: Promise<{ unlisten(): Promise<void> }> | undefined;
  let ackSub: Promise<{ unlisten(): Promise<void> }> | undefined;
  let closed = false;

  const ensureCancelListener = () => {
    if (closed) return Promise.resolve();
    cancelSub ??= client
      .listen(cancelChannel, (raw) => {
        const msg = parseWirePayload(raw);
        if (!msg) return;
        let owned = false;
        for (const handler of handlers) {
          try {
            if (handler({ runId: msg.runId, cause: msg.cause })) owned = true;
          } catch (error) {
            logger?.warn('[ari.runtime] cancel handler failed', {
              runId: msg.runId,
              error: String(error),
            });
          }
        }
        if (owned && msg.ack) {
          void client.notify(ackChannel, msg.runId).catch((error) => {
            logger?.warn('[ari.runtime] cancel ack notify failed', {
              runId: msg.runId,
              error: String(error),
            });
          });
        }
      })
      .catch((error) => {
        cancelSub = undefined;
        logger?.warn('[ari.runtime] failed to subscribe to cancel channel', {
          error: String(error),
        });
        throw error;
      });
    return cancelSub.then(
      () => undefined,
      () => undefined,
    );
  };

  const ensureAckListener = () => {
    if (closed) return Promise.resolve(false);
    ackSub ??= client
      .listen(ackChannel, (runId) => {
        const waiters = ackWaiters.get(runId);
        if (!waiters) return;
        ackWaiters.delete(runId);
        for (const resolve of waiters) resolve();
      })
      .catch((error) => {
        ackSub = undefined;
        logger?.warn('[ari.runtime] failed to subscribe to cancel ack channel', {
          error: String(error),
        });
        throw error;
      });
    return ackSub.then(
      () => true,
      () => false,
    );
  };

  return {
    ready() {
      return ensureCancelListener();
    },

    subscribe(handler) {
      handlers.add(handler);
      void ensureCancelListener();
      return () => {
        handlers.delete(handler);
      };
    },

    async requestStop(runId, timeoutMs = defaultTimeoutMs) {
      if (closed) return false;
      const listening = await ensureAckListener();
      if (!listening) return false;

      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let wake: (() => void) | undefined;

      const waitForAck = new Promise<boolean>((resolve) => {
        wake = () => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          resolve(true);
        };
        let set = ackWaiters.get(runId);
        if (!set) {
          set = new Set();
          ackWaiters.set(runId, set);
        }
        set.add(wake);
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          const current = ackWaiters.get(runId);
          if (current && wake) {
            current.delete(wake);
            if (current.size === 0) ackWaiters.delete(runId);
          }
          resolve(false);
        }, timeoutMs);
      });

      try {
        await client.notify(
          cancelChannel,
          JSON.stringify({ runId, cause: 'stopped', ack: true } satisfies WireCancelPayload),
        );
      } catch (error) {
        logger?.warn('[ari.runtime] cancel notify failed', { runId, error: String(error) });
        if (timer !== undefined) clearTimeout(timer);
        if (wake) {
          const current = ackWaiters.get(runId);
          current?.delete(wake);
          if (current?.size === 0) ackWaiters.delete(runId);
        }
        return false;
      }

      return waitForAck;
    },

    async notifyAbort(runIds, cause) {
      if (closed || runIds.length === 0) return;
      await Promise.all(
        runIds.map((runId) =>
          client
            .notify(cancelChannel, JSON.stringify({ runId, cause } satisfies WireCancelPayload))
            .catch((error) => {
              logger?.warn('[ari.runtime] abort notify failed', { runId, error: String(error) });
            }),
        ),
      );
    },

    async close() {
      closed = true;
      handlers.clear();
      for (const waiters of ackWaiters.values()) {
        for (const resolve of waiters) resolve();
      }
      ackWaiters.clear();
      const subs = [cancelSub, ackSub];
      cancelSub = undefined;
      ackSub = undefined;
      await Promise.all(
        subs.map(async (sub) => {
          const handle = await sub?.catch(() => undefined);
          await handle?.unlisten().catch(() => undefined);
        }),
      );
    },
  };
}
