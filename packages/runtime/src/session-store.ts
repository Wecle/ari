import type { InitialTokenAnchor } from '@wecle/ari-kernel';
import type { UIMessage } from 'ai';

export interface ForkSessionOptions {
  /** Inclusive cutoff message ID (copies messages from start through this ID; omits to copy all). */
  upToMessageId?: string;
  /** Optional title for the forked session (defaults to `<sourceTitle> (fork)`). */
  title?: string;
}

export interface RewindSessionResult {
  rewoundTurns: number;
  /** Real user-turn starting message IDs removed by this rewind, in chronological order. */
  removedUserMessageIds: string[];
  remainingMessages: number;
}

/** Minimal persistent state required to resume a multi-turn session with `@wecle/ari-kernel`. */
export interface SessionState {
  id: string;
  /** Optional display title for the session. */
  title?: string;
  /** Frozen system prompt built once at session creation (preserved across Turns for KV-cache). */
  systemPrompt: string;
  /** Full effective message history (user messages, step assistant messages, compaction markers). */
  messages: UIMessage[];
  /** Optional provider-reported token anchor from the last completed step. */
  anchor?: InitialTokenAnchor;
  /** Source session ID when created via `fork()`. */
  parentSessionId?: string;
  /** Last copied message ID from `parentSessionId` when created via `fork()`. */
  forkedFromMessageId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface SessionStore {
  get(id: string): Promise<SessionState | null>;
  create(id: string, systemPrompt: string): Promise<SessionState>;
  append(id: string, messages: readonly UIMessage[], anchor?: InitialTokenAnchor): Promise<void>;
  fork(sourceId: string, newId: string, options?: ForkSessionOptions): Promise<SessionState>;
  rewind(id: string, turns?: number): Promise<RewindSessionResult>;
  clear(id: string): Promise<void>;
  list(): Promise<SessionState[]>;
}

/**
 * True only for genuine user turn-start messages, excluding kernel-injected synthetic
 * `role: 'user'` messages containing solely `data-compaction` or `data-notice` parts.
 */
export function isUserTurnMessage(msg: UIMessage): boolean {
  if (msg.role !== 'user' || msg.parts.length === 0) return false;
  return !msg.parts.every((p) => p.type === 'data-compaction' || p.type === 'data-notice');
}

/**
 * In-memory `SessionStore` for local CLIs, tests, and single-process web prototypes.
 * Returns shallow copies of `messages` arrays so callers do not accidentally mutate stored history.
 */
export function createMemorySessionStore(): SessionStore {
  const sessions = new Map<string, SessionState>();
  const anchorHistories = new Map<string, Map<string, InitialTokenAnchor>>();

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
      anchorHistories.set(id, new Map());
      return { ...state, messages: [] };
    },
    async append(id, messages, anchor) {
      const s = sessions.get(id);
      if (!s) throw new Error(`Session ${id} not found.`);
      s.messages.push(...messages);
      if (anchor !== undefined) {
        s.anchor = anchor;
        let hist = anchorHistories.get(id);
        if (!hist) {
          hist = new Map();
          anchorHistories.set(id, hist);
        }
        hist.set(anchor.afterMessageId, anchor);
      }
      s.updatedAt = Date.now();
    },
    async fork(sourceId, newId, options = {}) {
      const source = sessions.get(sourceId);
      if (!source) throw new Error(`Session "${sourceId}" not found.`);
      if (sessions.has(newId)) throw new Error(`Session "${newId}" already exists.`);

      let copiedMessages: UIMessage[];
      if (options.upToMessageId) {
        const idx = source.messages.findIndex((m) => m.id === options.upToMessageId);
        if (idx < 0) {
          throw new Error(
            `Unknown upToMessageId "${options.upToMessageId}" in session "${sourceId}".`,
          );
        }
        copiedMessages = structuredClone(source.messages.slice(0, idx + 1));
      } else {
        copiedMessages = structuredClone(source.messages);
      }

      const validAnchor =
        source.anchor && copiedMessages.some((m) => m.id === source.anchor?.afterMessageId)
          ? structuredClone(source.anchor)
          : undefined;
      const now = Date.now();
      const forkedFromMessageId = copiedMessages.at(-1)?.id;
      const next: SessionState = {
        id: newId,
        systemPrompt: source.systemPrompt,
        messages: copiedMessages,
        ...(validAnchor ? { anchor: validAnchor } : {}),
        parentSessionId: sourceId,
        ...(forkedFromMessageId ? { forkedFromMessageId } : {}),
        createdAt: now,
        updatedAt: now,
      };
      sessions.set(newId, next);
      const nextHist = new Map<string, InitialTokenAnchor>();
      if (validAnchor) nextHist.set(validAnchor.afterMessageId, validAnchor);
      anchorHistories.set(newId, nextHist);
      return { ...next, messages: [...next.messages] };
    },
    async rewind(id, turns = 1) {
      const s = sessions.get(id);
      if (!s) throw new Error(`Session "${id}" not found.`);
      const userTurnIndices: number[] = [];
      for (let i = 0; i < s.messages.length; i += 1) {
        const m = s.messages[i];
        if (m && isUserTurnMessage(m)) userTurnIndices.push(i);
      }
      const requested = Math.max(0, Math.floor(turns));
      if (requested === 0 || userTurnIndices.length === 0) {
        return {
          rewoundTurns: 0,
          removedUserMessageIds: [],
          remainingMessages: s.messages.length,
        };
      }
      const removeCount = Math.min(requested, userTurnIndices.length);
      const removedIndices = userTurnIndices.slice(userTurnIndices.length - removeCount);
      const cutIdx = removedIndices[0] as number;
      const removedUserMessageIds = removedIndices.map((idx) => (s.messages[idx] as UIMessage).id);

      s.messages.length = cutIdx;
      const hist = anchorHistories.get(id);
      let restoredAnchor: InitialTokenAnchor | undefined;
      if (hist) {
        for (let i = s.messages.length - 1; i >= 0; i -= 1) {
          const msg = s.messages[i];
          if (msg && hist.has(msg.id)) {
            restoredAnchor = hist.get(msg.id);
            break;
          }
        }
      }
      if (restoredAnchor) s.anchor = restoredAnchor;
      else delete s.anchor;
      s.updatedAt = Date.now();

      return {
        rewoundTurns: removeCount,
        removedUserMessageIds,
        remainingMessages: s.messages.length,
      };
    },
    async clear(id) {
      sessions.delete(id);
      anchorHistories.delete(id);
    },
    async list() {
      return [...sessions.values()].map((s) => ({ ...s, messages: [...s.messages] }));
    },
  };
}
