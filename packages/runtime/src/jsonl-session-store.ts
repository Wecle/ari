import { randomBytes } from 'node:crypto';
import {
  appendFile,
  chmod,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { InitialTokenAnchor } from '@wecle/ari-kernel';
import type { UIMessage } from 'ai';
import type { SessionState, SessionStore } from './session-store';

const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

type JsonlRecord =
  | {
      type: 'session';
      version: 1;
      id: string;
      systemPrompt: string;
      title?: string;
      createdAt: number;
    }
  | { type: 'message'; message: UIMessage; at: number }
  | { type: 'anchor'; anchor: InitialTokenAnchor; at: number }
  | { type: 'meta'; title: string; updatedAt: number };

export interface JsonlSessionStoreOptions {
  /** Directory holding `<sessionId>.jsonl` files. Defaults to `$ARI_HOME/sessions` or `~/.ari/sessions`. */
  dir?: string;
}

export interface JsonlSessionState extends SessionState {
  title?: string;
}

export interface JsonlSessionStore extends SessionStore {
  readonly dir: string;
  get(id: string): Promise<JsonlSessionState | null>;
  create(id: string, systemPrompt: string, title?: string): Promise<JsonlSessionState>;
  list(): Promise<JsonlSessionState[]>;
  setTitle(id: string, title: string): Promise<void>;
  pathOf(id: string): string;
}

function defaultSessionsDir(): string {
  const custom = process.env.ARI_HOME?.trim();
  const base = custom ? resolve(custom) : join(homedir(), '.ari');
  return join(base, 'sessions');
}

function assertSafeId(id: string): void {
  if (!SAFE_SESSION_ID.test(id) || id.includes('..')) {
    throw new Error(
      `Invalid session id "${id}": must match ${SAFE_SESSION_ID.source} without ".."`,
    );
  }
}

function extractTitleFromMessages(messages: readonly UIMessage[]): string | undefined {
  for (const msg of messages) {
    if (msg.role !== 'user') continue;
    for (const part of msg.parts) {
      if (part.type === 'text' && part.text.trim()) {
        const line = part.text.trim().replace(/\s+/g, ' ');
        return line.length > 60 ? `${line.slice(0, 60)}…` : line;
      }
    }
  }
  return undefined;
}

function parseJsonlSession(raw: string): JsonlSessionState | null {
  let header: { id: string; systemPrompt: string; title?: string; createdAt: number } | undefined;
  const messages: UIMessage[] = [];
  let anchor: InitialTokenAnchor | undefined;
  let title: string | undefined;
  let updatedAt = 0;

  for (const rawLine of raw.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: JsonlRecord;
    try {
      parsed = JSON.parse(line) as JsonlRecord;
    } catch {
      // Tolerate a truncated trailing line after an abrupt crash.
      continue;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    if (parsed.type === 'session') {
      header = {
        id: parsed.id,
        systemPrompt: parsed.systemPrompt,
        ...(parsed.title ? { title: parsed.title } : {}),
        createdAt: parsed.createdAt,
      };
      if (parsed.title) title = parsed.title;
      updatedAt = Math.max(updatedAt, parsed.createdAt);
    } else if (parsed.type === 'message' && parsed.message) {
      messages.push(parsed.message);
      if (typeof parsed.at === 'number') updatedAt = Math.max(updatedAt, parsed.at);
    } else if (parsed.type === 'anchor' && parsed.anchor) {
      anchor = parsed.anchor;
      if (typeof parsed.at === 'number') updatedAt = Math.max(updatedAt, parsed.at);
    } else if (parsed.type === 'meta') {
      if (parsed.title) title = parsed.title;
      if (typeof parsed.updatedAt === 'number') updatedAt = Math.max(updatedAt, parsed.updatedAt);
    }
  }

  if (!header) return null;
  const derivedTitle = title ?? extractTitleFromMessages(messages);
  return {
    id: header.id,
    systemPrompt: header.systemPrompt,
    messages,
    ...(anchor ? { anchor } : {}),
    ...(derivedTitle ? { title: derivedTitle } : {}),
    createdAt: header.createdAt,
    updatedAt: updatedAt || header.createdAt,
  };
}

async function assertSessionFileExists(file: string, id: string): Promise<void> {
  const fh = await open(file, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!fh) {
    throw new Error(`Session "${id}" not found`);
  }
  try {
    const info = await fh.stat();
    if (info.size === 0) {
      throw new Error(`Session "${id}" has no header`);
    }
    const probe = Buffer.alloc(Math.min(info.size, 512));
    const { bytesRead } = await fh.read(probe, 0, probe.length, 0);
    const firstLine = probe.subarray(0, bytesRead).toString('utf8').split('\n', 1)[0]?.trim() ?? '';
    if (!firstLine.includes('"type":"session"')) {
      throw new Error(`Session "${id}" has an invalid header`);
    }
  } finally {
    await fh.close();
  }
}

async function appendJsonlLines(file: string, lines: readonly string[]): Promise<void> {
  if (lines.length === 0) return;
  let prefix = '';
  const fh = await open(file, 'r').catch(() => null);
  if (fh) {
    try {
      const info = await fh.stat();
      if (info.size > 0) {
        const buf = Buffer.alloc(1);
        await fh.read(buf, 0, 1, info.size - 1);
        if (buf[0] !== 0x0a) prefix = '\n';
      }
    } finally {
      await fh.close();
    }
  }
  await appendFile(file, `${prefix}${lines.join('\n')}\n`, 'utf8');
}

/**
 * Append-only JSONL file-backed `SessionStore` (one `<sessionId>.jsonl` per session).
 * Crash-resilient, zero external dependencies, human-readable, and compatible with `@wecle/ari-kernel`.
 */
export function createJsonlSessionStore(options: JsonlSessionStoreOptions = {}): JsonlSessionStore {
  const dir = resolve(options.dir ?? defaultSessionsDir());
  const pathOf = (id: string) => {
    assertSafeId(id);
    return join(dir, `${id}.jsonl`);
  };

  let queue: Promise<unknown> = Promise.resolve();
  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  };
  const listCache = new Map<string, { mtimeMs: number; size: number; state: JsonlSessionState }>();

  return {
    dir,
    pathOf,

    async get(id) {
      const file = pathOf(id);
      const raw = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (raw === null) return null;
      return parseJsonlSession(raw);
    },

    async create(id, systemPrompt, title) {
      return serialize(async () => {
        const file = pathOf(id);
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const now = Date.now();
        const header: JsonlRecord = {
          type: 'session',
          version: 1,
          id,
          systemPrompt,
          ...(title ? { title } : {}),
          createdAt: now,
        };
        const tmp = join(dir, `.${id}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
        await writeFile(tmp, `${JSON.stringify(header)}\n`, { encoding: 'utf8', mode: 0o600 });
        if (process.platform !== 'win32') {
          await chmod(tmp, 0o600).catch(() => {});
        }
        await rename(tmp, file);
        listCache.delete(`${id}.jsonl`);
        return {
          id,
          systemPrompt,
          messages: [],
          ...(title ? { title } : {}),
          createdAt: now,
          updatedAt: now,
        };
      });
    },

    async append(id, messages, anchor) {
      await serialize(async () => {
        const file = pathOf(id);
        await assertSessionFileExists(file, id);
        const now = Date.now();
        const lines: string[] = [];
        for (const message of messages) {
          lines.push(JSON.stringify({ type: 'message', message, at: now } satisfies JsonlRecord));
        }
        if (anchor !== undefined) {
          lines.push(JSON.stringify({ type: 'anchor', anchor, at: now } satisfies JsonlRecord));
        }
        if (lines.length === 0) return;
        await appendJsonlLines(file, lines);
        listCache.delete(`${id}.jsonl`);
      });
    },

    async setTitle(id, title) {
      await serialize(async () => {
        const file = pathOf(id);
        await assertSessionFileExists(file, id);
        const rec: JsonlRecord = { type: 'meta', title: title.trim(), updatedAt: Date.now() };
        await appendJsonlLines(file, [JSON.stringify(rec)]);
        listCache.delete(`${id}.jsonl`);
      });
    },

    async clear(id) {
      await serialize(async () => {
        const file = pathOf(id);
        await unlink(file).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
        listCache.delete(`${id}.jsonl`);
      });
    },

    async list() {
      const entries = await readdir(dir, { withFileTypes: true }).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return [];
          throw error;
        },
      );
      const seen = new Set<string>();
      const sessions: JsonlSessionState[] = [];
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
        seen.add(entry.name);
        const fullPath = join(dir, entry.name);
        const info = await stat(fullPath).catch(() => null);
        if (!info) continue;
        const cached = listCache.get(entry.name);
        if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
          sessions.push(structuredClone(cached.state));
          continue;
        }
        const raw = await readFile(fullPath, 'utf8').catch(() => null);
        if (!raw) continue;
        const parsed = parseJsonlSession(raw);
        if (parsed) {
          listCache.set(entry.name, { mtimeMs: info.mtimeMs, size: info.size, state: parsed });
          sessions.push(structuredClone(parsed));
        }
      }
      for (const key of listCache.keys()) {
        if (!seen.has(key)) listCache.delete(key);
      }
      sessions.sort((a, b) => b.updatedAt - a.updatedAt);
      return sessions;
    },
  };
}
