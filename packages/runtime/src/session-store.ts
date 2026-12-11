import type { InitialTokenAnchor } from '@wecle/ari-kernel';
import type { UIMessage } from 'ai';

/** Minimal persistent state required to resume a multi-turn session with `@wecle/ari-kernel`. */
export interface SessionState {
  id: string;
  /** Frozen system prompt built once at session creation (preserved across Turns for KV-cache). */
  systemPrompt: string;
  /** Full append-only message history (user messages, step assistant messages, compaction markers). */
  messages: UIMessage[];
  /** Optional provider-reported token anchor from the last completed step. */
  anchor?: InitialTokenAnchor;
  createdAt: number;
  updatedAt: number;
}

export interface SessionStore {
  get(id: string): Promise<SessionState | null>;
  create(id: string, systemPrompt: string): Promise<SessionState>;
  append(id: string, messages: readonly UIMessage[], anchor?: InitialTokenAnchor): Promise<void>;
  clear(id: string): Promise<void>;
  list(): Promise<SessionState[]>;
}

/**
 * In-memory `SessionStore` for local CLIs, tests, and single-process web prototypes.
 * Returns shallow copies of `messages` arrays so callers do not accidentally mutate stored history.
 */
export function createMemorySessionStore(): SessionStore {
  const sessions = new Map<string, SessionState>();

  return {
    async get(id) {
      const s = sessions.get(id);
      if (!s) return null;
      return { ...s, messages: [...s.messages] };
    },
    async create(id, systemPrompt) {
      const now = Date.now();
      const state: SessionState = {
        id,
        systemPrompt,
        messages: [],
        createdAt: now,
        updatedAt: now,
      };
      sessions.set(id, state);
      return { ...state, messages: [] };
    },
    async append(id, messages, anchor) {
      const s = sessions.get(id);
      if (!s) throw new Error(`Session ${id} not found.`);
      s.messages.push(...messages);
      if (anchor !== undefined) s.anchor = anchor;
      s.updatedAt = Date.now();
    },
    async clear(id) {
      sessions.delete(id);
    },
    async list() {
      return [...sessions.values()].map((s) => ({ ...s, messages: [...s.messages] }));
    },
  };
}
