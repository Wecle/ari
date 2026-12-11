import { randomUUID } from 'node:crypto';
import type { ConfigStore } from './config-store';
import type {
  AuthInteraction,
  AuthNotice,
  AuthPrompt,
  CredentialStore,
  OAuthProvider,
} from './types';

export interface ActiveLoginPrompt {
  id: string;
  prompt: Omit<AuthPrompt, 'signal'>;
}

export interface LoginAttemptSnapshot {
  attemptId: string;
  providerId: string;
  status: 'working' | 'succeeded' | 'cancelled' | 'error';
  notices: readonly AuthNotice[];
  prompt: ActiveLoginPrompt | null;
  error?: string;
}

interface InternalAttempt {
  snapshot: LoginAttemptSnapshot;
  controller: AbortController;
  pendingPrompt?: {
    id: string;
    resolve: (value: string) => void;
    reject: (error: Error) => void;
  };
  waiters: Set<() => void>;
  cleanupTimer?: ReturnType<typeof setTimeout>;
  done: Promise<void>;
}

const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const TERMINAL_RETENTION_MS = 5 * 60 * 1000;
const MAX_STORED_ATTEMPTS = 100;

/**
 * Orchestrates interactive OAuth logins across HTTP, Web, and AgentOS surfaces.
 */
export class LoginManager {
  private readonly attempts = new Map<string, InternalAttempt>();

  constructor(
    private readonly credentials: CredentialStore,
    private readonly config?: ConfigStore,
    private readonly timeoutMs = DEFAULT_LOGIN_TIMEOUT_MS,
  ) {}

  private notifyWaiters(internal: InternalAttempt): void {
    for (const wake of internal.waiters) wake();
    internal.waiters.clear();
  }

  private evictIfNeeded(): void {
    if (this.attempts.size <= MAX_STORED_ATTEMPTS) return;
    for (const [id, attempt] of this.attempts) {
      if (attempt.snapshot.status !== 'working') {
        if (attempt.cleanupTimer) clearTimeout(attempt.cleanupTimer);
        this.attempts.delete(id);
      }
      if (this.attempts.size <= MAX_STORED_ATTEMPTS) break;
    }
  }

  startOAuth(
    provider: OAuthProvider,
    options: { setAsDefault?: boolean } = {},
  ): LoginAttemptSnapshot {
    const attemptId = randomUUID();
    const controller = new AbortController();
    const snapshot: LoginAttemptSnapshot = {
      attemptId,
      providerId: provider.id,
      status: 'working',
      notices: [],
      prompt: null,
    };

    const internal: InternalAttempt = {
      snapshot,
      controller,
      waiters: new Set(),
      done: Promise.resolve(),
    };
    this.attempts.set(attemptId, internal);
    this.evictIfNeeded();

    const timer = setTimeout(() => {
      controller.abort(new Error('Login timed out'));
    }, this.timeoutMs);
    timer.unref?.();

    const interaction: AuthInteraction = {
      notify: (notice) => {
        snapshot.notices = [...snapshot.notices, notice];
        this.notifyWaiters(internal);
      },
      prompt: (prompt) => {
        return new Promise<string>((resolve, reject) => {
          const promptId = randomUUID();
          const { signal: promptSignal, ...rest } = prompt;
          const cleanup = () => {
            if (internal.pendingPrompt?.id === promptId) {
              internal.pendingPrompt = undefined;
              snapshot.prompt = null;
            }
            promptSignal?.removeEventListener('abort', onPromptAbort);
            controller.signal.removeEventListener('abort', onFlowAbort);
          };
          const onPromptAbort = () => {
            cleanup();
            reject(new Error('Prompt superseded'));
          };
          const onFlowAbort = () => {
            cleanup();
            reject(new Error('Login cancelled'));
          };

          if (promptSignal?.aborted) {
            reject(new Error('Prompt superseded'));
            return;
          }
          if (controller.signal.aborted) {
            reject(new Error('Login cancelled'));
            return;
          }

          promptSignal?.addEventListener('abort', onPromptAbort, { once: true });
          controller.signal.addEventListener('abort', onFlowAbort, { once: true });

          snapshot.prompt = { id: promptId, prompt: rest };
          internal.pendingPrompt = {
            id: promptId,
            resolve(value) {
              cleanup();
              resolve(value);
            },
            reject(error) {
              cleanup();
              reject(error);
            },
          };
          this.notifyWaiters(internal);
        });
      },
    };

    internal.done = (async () => {
      try {
        const credential = await provider.login(interaction, controller.signal);
        await this.credentials.modify(provider.id, async () => credential);
        if (options.setAsDefault && this.config) {
          await this.config.update((current) => ({
            ...current,
            defaultProvider: provider.id,
          }));
        }
        snapshot.status = 'succeeded';
        snapshot.prompt = null;
      } catch (error) {
        snapshot.prompt = null;
        if (controller.signal.aborted) {
          snapshot.status = 'cancelled';
        } else {
          snapshot.status = 'error';
          snapshot.error = error instanceof Error ? error.message : String(error);
        }
      } finally {
        clearTimeout(timer);
        this.notifyWaiters(internal);
        internal.cleanupTimer = setTimeout(() => {
          this.attempts.delete(attemptId);
        }, TERMINAL_RETENTION_MS);
        internal.cleanupTimer.unref?.();
      }
    })();

    return structuredClone(snapshot);
  }

  /**
   * Waits until an attempt emits at least one notice/prompt or reaches a terminal status,
   * bounded by `timeoutMs`. Avoids brittle fixed sleeps after `startOAuth()`.
   */
  async waitForInitialState(
    attemptId: string,
    timeoutMs = 1_500,
  ): Promise<LoginAttemptSnapshot | null> {
    const attempt = this.attempts.get(attemptId);
    if (!attempt) return null;
    if (
      attempt.snapshot.notices.length > 0 ||
      attempt.snapshot.prompt !== null ||
      attempt.snapshot.status !== 'working'
    ) {
      return structuredClone(attempt.snapshot);
    }
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        attempt.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref?.();
      attempt.waiters.add(done);
    });
    const latest = this.attempts.get(attemptId);
    return latest ? structuredClone(latest.snapshot) : null;
  }

  get(attemptId: string): LoginAttemptSnapshot | null {
    const found = this.attempts.get(attemptId);
    return found ? structuredClone(found.snapshot) : null;
  }

  answer(attemptId: string, promptId: string, value: string): boolean {
    const attempt = this.attempts.get(attemptId);
    if (!attempt?.pendingPrompt || attempt.pendingPrompt.id !== promptId) return false;
    attempt.pendingPrompt.resolve(value);
    return true;
  }

  async cancel(attemptId: string): Promise<boolean> {
    const attempt = this.attempts.get(attemptId);
    if (!attempt) return false;
    attempt.controller.abort(new Error('Cancelled by user'));
    await attempt.done;
    return true;
  }

  async close(): Promise<void> {
    for (const attempt of this.attempts.values()) {
      if (attempt.cleanupTimer) clearTimeout(attempt.cleanupTimer);
      attempt.controller.abort(new Error('Shutdown'));
    }
    await Promise.all([...this.attempts.values()].map((a) => a.done));
    this.attempts.clear();
  }
}
