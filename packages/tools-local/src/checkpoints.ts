import { randomBytes } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export interface FileSnapshotEntry {
  relPath: string;
  existed: boolean;
  /** Exact pre-turn bytes (base64) preserving CRLF/BOM/encoding when `existed === true`. */
  contentBase64?: string;
  sizeBytes: number;
  mode?: number;
  skippedReason?: 'too_large';
}

export interface TurnCheckpointManifest {
  version: 1;
  sessionId: string;
  userMessageId: string;
  cwd: string;
  createdAt: number;
  files: FileSnapshotEntry[];
}

export interface TurnCheckpointRecorder {
  /** Captures the pre-turn baseline for `targetPath` before mutation (First-Write-Wins per turn). */
  captureBeforeWrite(cwd: string, targetPath: string): Promise<void>;
}

export interface RestoreCheckpointsResult {
  restoredFiles: string[];
  deletedFiles: string[];
  skippedFiles: { relPath: string; reason: string }[];
}

export interface FileCheckpointStore {
  readonly dir: string;
  beginTurn(sessionId: string, userMessageId: string, cwd: string): TurnCheckpointRecorder;
  restoreTurns(
    sessionId: string,
    userMessageIds: readonly string[],
    cwd: string,
  ): Promise<RestoreCheckpointsResult>;
  listTurns(sessionId: string): Promise<TurnCheckpointManifest[]>;
  clearSession(sessionId: string): Promise<void>;
}

export interface CreateFileCheckpointStoreOptions {
  /** Directory for checkpoint manifests. Defaults to `$ARI_HOME/checkpoints` or `~/.ari/checkpoints`. */
  dir?: string;
  maxFileBytes?: number;
  maxTurnTotalBytes?: number;
  maxTurnsPerSession?: number;
}

const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_TURN_TOTAL_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_TURNS_PER_SESSION = 50;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function defaultCheckpointsDir(): string {
  const custom = process.env.ARI_HOME?.trim();
  const base = custom ? resolve(custom) : join(homedir(), '.ari');
  return join(base, 'checkpoints');
}

function sanitizeSegment(raw: string, fallbackPrefix: string): string {
  if (SAFE_SEGMENT.test(raw) && !raw.includes('..')) return raw;
  const cleaned = raw
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/\.\.+/g, '_')
    .slice(0, 96);
  return cleaned && SAFE_SEGMENT.test(cleaned)
    ? cleaned
    : `${fallbackPrefix}-${randomBytes(4).toString('hex')}`;
}

function toPosix(p: string): string {
  return sep === '/' ? p : p.split(sep).join('/');
}

function isWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

async function resolveSafeParent(realRoot: string, absTarget: string): Promise<boolean> {
  if (!isWithinRoot(realRoot, absTarget)) return false;
  let cur = dirname(absTarget);
  while (true) {
    const realCur = await realpath(cur).catch(() => null);
    if (realCur !== null) {
      return isWithinRoot(realRoot, realCur);
    }
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

async function writeAtomic0600(
  filePath: string,
  data: string | Buffer,
  mode = 0o600,
): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.ari-cp.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  await writeFile(tmp, data, { mode });
  if (process.platform !== 'win32') {
    await chmod(tmp, mode).catch(() => {});
  }
  await rename(tmp, filePath);
}

/**
 * Lightweight, atomic per-turn workspace file checkpoint store backing `/rewind`.
 * Captures each mutated file's pre-turn bytes once per turn (First-Write-Wins) and restores
 * atomically via `rename` so mid-turn symlink swaps can never write outside the workspace.
 */
export function createFileCheckpointStore(
  options: CreateFileCheckpointStoreOptions = {},
): FileCheckpointStore {
  const dir = resolve(options.dir ?? defaultCheckpointsDir());
  const maxFileBytes = Math.max(1_024, options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES);
  const maxTurnTotalBytes = Math.max(
    maxFileBytes,
    options.maxTurnTotalBytes ?? DEFAULT_MAX_TURN_TOTAL_BYTES,
  );
  const maxTurnsPerSession = Math.max(
    1,
    options.maxTurnsPerSession ?? DEFAULT_MAX_TURNS_PER_SESSION,
  );

  const sessionDirOf = (sessionId: string) => join(dir, sanitizeSegment(sessionId, 'session'));
  const manifestPathOf = (sessionId: string, userMessageId: string) =>
    join(sessionDirOf(sessionId), `${sanitizeSegment(userMessageId, 'turn')}.json`);

  async function pruneOldManifests(sessionId: string): Promise<void> {
    const sDir = sessionDirOf(sessionId);
    const names = await readdir(sDir).catch(() => []);
    const jsonNames = names.filter((n) => n.endsWith('.json'));
    if (jsonNames.length <= maxTurnsPerSession) return;
    const loaded: { path: string; createdAt: number }[] = [];
    for (const name of jsonNames) {
      const p = join(sDir, name);
      const raw = await readFile(p, 'utf8').catch(() => null);
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as Partial<TurnCheckpointManifest>;
        loaded.push({ path: p, createdAt: parsed.createdAt ?? 0 });
      } catch {
        loaded.push({ path: p, createdAt: 0 });
      }
    }
    loaded.sort((a, b) => a.createdAt - b.createdAt);
    const excess = loaded.length - maxTurnsPerSession;
    for (let i = 0; i < excess; i += 1) {
      const item = loaded[i];
      if (item) await unlink(item.path).catch(() => {});
    }
  }

  return {
    dir,

    beginTurn(sessionId, userMessageId, cwd) {
      const captured = new Set<string>();
      const files: FileSnapshotEntry[] = [];
      let totalCapturedBytes = 0;
      const createdAt = Date.now();
      let queue: Promise<void> = Promise.resolve();

      return {
        captureBeforeWrite(callCwd, targetPath) {
          const next = queue.then(async () => {
            const realRoot = await realpath(resolve(callCwd || cwd)).catch(() =>
              resolve(callCwd || cwd),
            );
            const absTarget = resolve(realRoot, targetPath);
            if (!(await resolveSafeParent(realRoot, absTarget))) return;
            const relPath = toPosix(relative(realRoot, absTarget));
            if (!relPath || relPath.startsWith('..') || captured.has(relPath)) return;
            captured.add(relPath);

            const info = await lstat(absTarget).catch((error: NodeJS.ErrnoException) => {
              if (error.code === 'ENOENT') return null;
              throw error;
            });

            if (!info) {
              files.push({ relPath, existed: false, sizeBytes: 0 });
            } else if (info.isFile()) {
              if (info.size > maxFileBytes || totalCapturedBytes + info.size > maxTurnTotalBytes) {
                files.push({
                  relPath,
                  existed: true,
                  sizeBytes: info.size,
                  skippedReason: 'too_large',
                });
              } else {
                const buf = await readFile(absTarget);
                totalCapturedBytes += buf.length;
                files.push({
                  relPath,
                  existed: true,
                  contentBase64: buf.toString('base64'),
                  sizeBytes: buf.length,
                  mode: info.mode & 0o777,
                });
              }
            } else {
              // Do not snapshot symlinks or directories
              return;
            }

            const manifest: TurnCheckpointManifest = {
              version: 1,
              sessionId,
              userMessageId,
              cwd: realRoot,
              createdAt,
              files,
            };
            await writeAtomic0600(
              manifestPathOf(sessionId, userMessageId),
              `${JSON.stringify(manifest)}\n`,
              0o600,
            );
            await pruneOldManifests(sessionId);
          });
          queue = next.catch(() => {});
          return next;
        },
      };
    },

    async restoreTurns(sessionId, userMessageIds, cwd) {
      const restoredFiles: string[] = [];
      const deletedFiles: string[] = [];
      const skippedFiles: { relPath: string; reason: string }[] = [];
      if (userMessageIds.length === 0) {
        return { restoredFiles, deletedFiles, skippedFiles };
      }

      const realRoot = await realpath(resolve(cwd)).catch(() => resolve(cwd));
      const baselineByPath = new Map<string, FileSnapshotEntry>();
      const consumedPaths: string[] = [];

      // Earliest-turn-wins across the rewound turns so create-then-edit deletes cleanly.
      for (const userMsgId of userMessageIds) {
        const mPath = manifestPathOf(sessionId, userMsgId);
        const raw = await readFile(mPath, 'utf8').catch(() => null);
        if (!raw) continue;
        consumedPaths.push(mPath);
        try {
          const parsed = JSON.parse(raw) as TurnCheckpointManifest;
          if (!Array.isArray(parsed.files)) continue;
          for (const entry of parsed.files) {
            if (!entry || typeof entry.relPath !== 'string') continue;
            if (!baselineByPath.has(entry.relPath)) {
              baselineByPath.set(entry.relPath, entry);
            }
          }
        } catch {
          // ignore malformed manifest
        }
      }

      for (const entry of baselineByPath.values()) {
        const absTarget = resolve(realRoot, entry.relPath);
        if (!isWithinRoot(realRoot, absTarget) || !(await resolveSafeParent(realRoot, absTarget))) {
          skippedFiles.push({ relPath: entry.relPath, reason: 'path_escapes_workspace' });
          continue;
        }

        if (!entry.existed) {
          const curStat = await lstat(absTarget).catch(() => null);
          if (!curStat) continue;
          if (curStat.isDirectory()) {
            skippedFiles.push({ relPath: entry.relPath, reason: 'target_is_directory' });
            continue;
          }
          // `unlink` safely removes regular files OR symlinks without touching symlink targets.
          await unlink(absTarget);
          deletedFiles.push(entry.relPath);
          continue;
        }

        if (entry.skippedReason || entry.contentBase64 === undefined) {
          skippedFiles.push({
            relPath: entry.relPath,
            reason: entry.skippedReason ?? 'missing_snapshot_data',
          });
          continue;
        }

        const curStat = await lstat(absTarget).catch(() => null);
        if (curStat?.isDirectory()) {
          skippedFiles.push({ relPath: entry.relPath, reason: 'target_is_directory' });
          continue;
        }

        // Atomic rename replaces regular file OR symlink node itself (never follows symlink target!).
        const originalBytes = Buffer.from(entry.contentBase64, 'base64');
        await mkdir(dirname(absTarget), { recursive: true });
        const mode = entry.mode !== undefined ? entry.mode : 0o644;
        const tmp = join(
          dirname(absTarget),
          `.ari-restore.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
        );
        await writeFile(tmp, originalBytes, { mode });
        if (process.platform !== 'win32') {
          await chmod(tmp, mode).catch(() => {});
        }
        await rename(tmp, absTarget);
        restoredFiles.push(entry.relPath);
      }

      for (const p of consumedPaths) {
        await unlink(p).catch(() => {});
      }

      return { restoredFiles, deletedFiles, skippedFiles };
    },

    async listTurns(sessionId) {
      const sDir = sessionDirOf(sessionId);
      const names = await readdir(sDir).catch(() => []);
      const manifests: TurnCheckpointManifest[] = [];
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        const raw = await readFile(join(sDir, name), 'utf8').catch(() => null);
        if (!raw) continue;
        try {
          const parsed = JSON.parse(raw) as TurnCheckpointManifest;
          if (parsed && parsed.version === 1 && Array.isArray(parsed.files)) {
            manifests.push(parsed);
          }
        } catch {
          // ignore malformed
        }
      }
      manifests.sort((a, b) => a.createdAt - b.createdAt);
      return manifests;
    },

    async clearSession(sessionId) {
      await rm(sessionDirOf(sessionId), { recursive: true, force: true });
    },
  };
}
