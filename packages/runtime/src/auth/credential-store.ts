import { randomBytes } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { maskSecret } from './mask';
import type {
  AuthOperationOptions,
  Credential,
  CredentialMetadata,
  CredentialStore,
} from './types';

type StoredCredentialsMap = Record<string, Credential>;

const LOCK_RETRY_MS = 25;
const LOCK_TIMEOUT_MS = 10_000;
const STALE_LOCK_MS = 30_000;

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseCredentialsJson(raw: string | undefined): StoredCredentialsMap {
  if (raw === undefined || raw.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(raw));
  } catch {
    throw new Error('Invalid auth.json syntax');
  }
  if (!isPlainObject(parsed)) {
    throw new Error('Invalid auth.json: expected a JSON object');
  }
  const out: StoredCredentialsMap = {};
  for (const [providerId, entry] of Object.entries(parsed)) {
    if (!providerId || !isPlainObject(entry)) {
      throw new Error(`Invalid auth.json credential entry for "${providerId}"`);
    }
    if (entry.type === 'api_key') {
      if (typeof entry.key !== 'string' || entry.key.trim() === '') {
        throw new Error(`Invalid api_key credential for "${providerId}": key must be non-empty`);
      }
      if (entry.env !== undefined) {
        if (
          !isPlainObject(entry.env) ||
          !Object.values(entry.env).every((v) => typeof v === 'string')
        ) {
          throw new Error(`Invalid api_key credential for "${providerId}": env must be string map`);
        }
      }
      out[providerId] = {
        type: 'api_key',
        key: entry.key,
        ...(entry.env ? { env: { ...(entry.env as Record<string, string>) } } : {}),
        ...(typeof entry.updatedAt === 'number' ? { updatedAt: entry.updatedAt } : {}),
      };
      continue;
    }
    if (entry.type === 'oauth') {
      if (
        typeof entry.access !== 'string' ||
        entry.access.trim() === '' ||
        typeof entry.refresh !== 'string' ||
        typeof entry.expires !== 'number' ||
        !Number.isFinite(entry.expires)
      ) {
        throw new Error(`Invalid oauth credential for "${providerId}"`);
      }
      out[providerId] = {
        type: 'oauth',
        access: entry.access,
        refresh: entry.refresh,
        expires: entry.expires,
        ...(typeof entry.accountId === 'string' ? { accountId: entry.accountId } : {}),
        ...(typeof entry.email === 'string' ? { email: entry.email } : {}),
        ...(isPlainObject(entry.extra) ? { extra: structuredClone(entry.extra) } : {}),
        ...(typeof entry.updatedAt === 'number' ? { updatedAt: entry.updatedAt } : {}),
      };
      continue;
    }
    throw new Error(`Unsupported credential type for "${providerId}"`);
  }
  return out;
}

function toMetadata(providerId: string, credential: Credential): CredentialMetadata {
  if (credential.type === 'api_key') {
    const isEnvRef = /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(credential.key.trim());
    return {
      providerId,
      type: 'api_key',
      masked: isEnvRef ? credential.key.trim() : maskSecret(credential.key),
      ...(credential.updatedAt !== undefined ? { updatedAt: credential.updatedAt } : {}),
    };
  }
  return {
    providerId,
    type: 'oauth',
    masked: maskSecret(credential.access),
    ...(credential.expires < Number.MAX_SAFE_INTEGER ? { expiresAt: credential.expires } : {}),
    ...(credential.accountId ? { accountId: credential.accountId } : {}),
    ...(credential.email ? { email: credential.email } : {}),
    ...(credential.updatedAt !== undefined ? { updatedAt: credential.updatedAt } : {}),
  };
}

/**
 * Resolves a stored `api_key` string: supports literal keys as well as `$ENV_VAR` / `${ENV_VAR}`
 * references. Never runs shell commands.
 */
export function extractEnvVarReference(rawKey: string): string | undefined {
  const match = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(rawKey.trim());
  return match?.[1];
}

export function resolveStoredKeyValue(
  rawKey: string,
  envLookup: (name: string) => string | undefined = (name) => process.env[name],
): string | undefined {
  const trimmed = rawKey.trim();
  if (!trimmed) return undefined;
  const envName = extractEnvVarReference(trimmed);
  if (envName) {
    const value = envLookup(envName)?.trim();
    return value ? value : undefined;
  }
  return trimmed;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw signal.reason ?? new Error('Aborted');
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function checkStrictPermissions(filePath: string): Promise<void> {
  if (process.platform === 'win32') return;
  const info = await stat(filePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!info) return;
  if ((info.mode & 0o077) !== 0) {
    throw new Error(
      `Refusing to load "${filePath}": file permissions ${(info.mode & 0o777).toString(8)} are too open. Run: chmod 600 "${filePath}"`,
    );
  }
}

export interface FileCredentialStoreOptions {
  /** Enforce owner-only `0o600` permissions on POSIX reads. Default `true`. */
  strictPermissions?: boolean;
  /** Custom env lookup used when resolving `$ENV_VAR` references in stored `api_key` values. */
  envLookup?: (name: string) => string | undefined;
}

/**
 * File-backed credential store (`~/.ari/auth.json`) with:
 * - `0o700` parent directory and atomic `0o600` temp-file + rename writes
 * - POSIX permission enforcement on reads (`chmod 600` diagnostic)
 * - In-process + cross-process lockfile serialization around `modify()` and `delete()`
 * - Zero writes to `process.env`
 */
export class FileCredentialStore implements CredentialStore {
  private readonly strictPermissions: boolean;
  private readonly envLookup: (name: string) => string | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly filePath: string,
    options: FileCredentialStoreOptions = {},
  ) {
    this.strictPermissions = options.strictPermissions ?? true;
    this.envLookup = options.envLookup ?? ((name) => process.env[name]);
  }

  private async withFileLock<T>(fn: () => Promise<T>, options?: AuthOperationOptions): Promise<T> {
    const run = async (): Promise<T> => {
      options?.signal?.throwIfAborted();
      const dir = dirname(this.filePath);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const lockPath = `${this.filePath}.lock`;
      const lockToken = randomBytes(12).toString('hex');
      const deadline = Date.now() + LOCK_TIMEOUT_MS;
      let acquired = false;

      while (!acquired) {
        options?.signal?.throwIfAborted();
        try {
          const handle = await open(lockPath, 'wx', 0o600);
          try {
            await handle.writeFile(
              JSON.stringify({ pid: process.pid, at: Date.now(), token: lockToken }),
              'utf8',
            );
          } finally {
            await handle.close();
          }
          acquired = true;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== 'EEXIST') throw error;
          // Reclaim stale lock left behind by a crashed/dead process.
          const lockStat = await stat(lockPath).catch(() => null);
          if (lockStat) {
            const rawLock = await readFile(lockPath, 'utf8').catch(() => '');
            let ownerPid: number | undefined;
            let ownerToken: string | undefined;
            try {
              const parsed = JSON.parse(rawLock) as { pid?: unknown; token?: unknown };
              if (typeof parsed.pid === 'number') ownerPid = parsed.pid;
              if (typeof parsed.token === 'string') ownerToken = parsed.token;
            } catch {
              // Corrupted/partial lock payload; fall back to mtime age check.
            }
            const ageMs = Date.now() - lockStat.mtimeMs;
            const deadOwner = ownerPid !== undefined && !isPidAlive(ownerPid) && ageMs > 200;
            const staleByTime = ageMs > STALE_LOCK_MS;
            if (deadOwner || staleByTime) {
              // Re-check lock identity before unlinking to minimize concurrent reclaim races.
              const confirmRaw = await readFile(lockPath, 'utf8').catch(() => null);
              if (
                confirmRaw !== null &&
                (ownerToken === undefined || confirmRaw.includes(ownerToken))
              ) {
                await unlink(lockPath).catch(() => {});
                continue;
              }
            }
          }
          if (Date.now() >= deadline) {
            throw new Error(`Timed out waiting for credential lock "${lockPath}"`);
          }
          await sleep(LOCK_RETRY_MS, options?.signal);
        }
      }

      try {
        return await fn();
      } finally {
        const currentRaw = await readFile(lockPath, 'utf8').catch(() => null);
        if (currentRaw?.includes(lockToken)) {
          await unlink(lockPath).catch(() => {});
        }
      }
    };

    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  private async readMap(): Promise<StoredCredentialsMap> {
    if (this.strictPermissions) {
      await checkStrictPermissions(this.filePath);
    }
    const raw = await readFile(this.filePath, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    return parseCredentialsJson(raw);
  }

  private async writeMapAtomic(data: StoredCredentialsMap): Promise<void> {
    const dir = dirname(this.filePath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, `.auth.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    const serialized = `${JSON.stringify(data, null, 2)}\n`;
    await writeFile(tmp, serialized, { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      await chmod(tmp, 0o600).catch(() => {});
    }
    await rename(tmp, this.filePath);
  }

  async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    const map = await this.readMap();
    const stored = Object.hasOwn(map, providerId) ? map[providerId] : undefined;
    if (!stored) return undefined;
    const copy = structuredClone(stored);
    if (copy.type === 'api_key') {
      const resolved = resolveStoredKeyValue(copy.key, this.envLookup);
      if (resolved) {
        return { ...copy, key: resolved };
      }
      // Preserve unresolved $ENV_VAR references so resolveProviderAuth can look them up via AuthContext (.env / ~/.ari/.env).
      if (extractEnvVarReference(copy.key)) {
        return copy;
      }
      return undefined;
    }
    return copy;
  }

  async list(options?: AuthOperationOptions): Promise<readonly CredentialMetadata[]> {
    options?.signal?.throwIfAborted();
    const map = await this.readMap();
    return Object.entries(map).map(([providerId, cred]) => toMetadata(providerId, cred));
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    return this.withFileLock(async () => {
      const map = await this.readMap();
      const current = Object.hasOwn(map, providerId) ? structuredClone(map[providerId]) : undefined;
      const candidate = await fn(current);
      if (candidate === undefined) {
        return current;
      }
      const stamped: Credential = { ...candidate, updatedAt: candidate.updatedAt ?? Date.now() };
      const validated = parseCredentialsJson(JSON.stringify({ ...map, [providerId]: stamped }));
      await this.writeMapAtomic(validated);
      return structuredClone(validated[providerId]);
    }, options);
  }

  async delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
    await this.withFileLock(async () => {
      const map = await this.readMap();
      if (!Object.hasOwn(map, providerId)) return;
      const next: StoredCredentialsMap = {};
      for (const [key, value] of Object.entries(map)) {
        if (key !== providerId) next[key] = value;
      }
      await this.writeMapAtomic(next);
    }, options);
  }
}

/** In-memory `CredentialStore` with serialized `modify()` for tests and ephemeral hosts. */
export class MemoryCredentialStore implements CredentialStore {
  private readonly data = new Map<string, Credential>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(initial?: Record<string, Credential>) {
    if (initial) {
      for (const [k, v] of Object.entries(initial)) {
        this.data.set(k, structuredClone(v));
      }
    }
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => {});
    return next;
  }

  async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    const found = this.data.get(providerId);
    return found ? structuredClone(found) : undefined;
  }

  async list(options?: AuthOperationOptions): Promise<readonly CredentialMetadata[]> {
    options?.signal?.throwIfAborted();
    return [...this.data.entries()].map(([providerId, cred]) => toMetadata(providerId, cred));
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    return this.serialize(async () => {
      options?.signal?.throwIfAborted();
      const current = this.data.get(providerId);
      const next = await fn(current ? structuredClone(current) : undefined);
      if (next !== undefined) {
        const stamped = { ...structuredClone(next), updatedAt: next.updatedAt ?? Date.now() };
        this.data.set(providerId, stamped);
        return structuredClone(stamped);
      }
      return current ? structuredClone(current) : undefined;
    });
  }

  async delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
    await this.serialize(async () => {
      options?.signal?.throwIfAborted();
      this.data.delete(providerId);
    });
  }
}
