import type { Stats } from 'node:fs';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  type CreateSkillRegistryOptions,
  createSkillRegistry,
  parseSkill,
  SkillParseError,
  type SkillRegistry,
  type SkillSource,
} from './index';

const EXCLUDED_SUBDIR_NAMES = new Set(['.git', 'node_modules', 'dist', '.ari']);
const MAX_SUBDIR_WALK_DEPTH = 16;

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isErrno(error: unknown, codes: readonly string[]): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && codes.includes(code);
}

function isRelativeInside(rel: string): boolean {
  if (rel === '') return true;
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isPathInside(rootDir: string, candidatePath: string): boolean {
  return isRelativeInside(relative(rootDir, candidatePath));
}

async function resolveDeepestRealpath(inputPath: string): Promise<string> {
  const target = resolve(inputPath);
  const tail: string[] = [];
  let current = target;

  while (true) {
    try {
      const resolved = await realpath(current);
      return tail.length === 0 ? resolved : join(resolved, ...tail.reverse());
    } catch (error) {
      if (!isErrno(error, ['ENOENT', 'ENOTDIR'])) {
        return target;
      }
      const parent = dirname(current);
      if (parent === current) {
        return target;
      }
      tail.push(basename(current));
      current = parent;
    }
  }
}

async function readUtf8RejectingNul(
  filePath: string,
  origin: string,
  referencePath?: string,
): Promise<string> {
  const buf = await readFile(filePath);
  if (buf.includes(0)) {
    throw new SkillParseError(
      referencePath ? `参考文件 ${referencePath} 包含非法 NUL 字节` : '文件包含非法 NUL 字节',
      origin,
    );
  }
  return buf.toString('utf8');
}

/** The `.md` files directly in `<skill dir>/references`, in name order; none when there is no such folder. */
export async function readReferences(skillDir: string): Promise<{ path: string; text: string }[]> {
  const folder = join(skillDir, 'references');
  const entries = await readdir(folder, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    },
  );
  const names = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => entry.name)
    .sort(compareNames);
  const origin = join(skillDir, 'SKILL.md');
  return Promise.all(
    names.map(async (name) => {
      const refPath = `references/${name}`;
      return {
        path: refPath,
        text: await readUtf8RejectingNul(join(folder, name), origin, refPath),
      };
    }),
  );
}

/**
 * Reads skill files from `dir` for `createSkillRegistry`: `<dir>/<name>/SKILL.md` with its
 * `references/*.md` (one level, by file name), and `<dir>/*.md`. Entries come in name order.
 * A directory that does not exist throws ENOENT.
 */
export async function readSkillSources(dir: string): Promise<SkillSource[]> {
  const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
    compareNames(a.name, b.name),
  );
  const sources: SkillSource[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const file = join(dir, entry.name, 'SKILL.md');
      const text = await readUtf8RejectingNul(file, file).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (text !== null) {
        const references = await readReferences(join(dir, entry.name));
        sources.push({ origin: file, text, ...(references.length > 0 ? { references } : {}) });
      }
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      const file = join(dir, entry.name);
      sources.push({ origin: file, text: await readUtf8RejectingNul(file, file) });
    }
  }
  return sources;
}

/**
 * Loads a `SkillRegistry` from `dir`. Missing directories yield an empty registry; any malformed
 * skill file fails the load with `SkillParseError`.
 */
export async function loadSkillRegistry<TKind extends string = string>(
  dir: string,
  options?: CreateSkillRegistryOptions<TKind>,
): Promise<SkillRegistry<TKind>> {
  const sources = await readSkillSources(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return createSkillRegistry(sources, options);
}

/**
 * Walks ancestors from `startDir` looking for a `.git` directory or worktree/submodule `.git` file,
 * refusing `$HOME/.git` so a home-directory dotfiles repo is never treated as a project workspace.
 */
export async function findGitRootForSkills(
  startDir: string,
  options?: { homeDir?: string },
): Promise<string | null> {
  const realStart = await resolveDeepestRealpath(startDir);
  const rawHome = options?.homeDir?.trim() ? options.homeDir.trim() : homedir();
  const realHome = await resolveDeepestRealpath(rawHome);
  let current = realStart;

  while (true) {
    if (current === realHome) {
      return null;
    }

    const gitEntry = join(current, '.git');
    try {
      const info = await lstat(gitEntry);
      if (info.isDirectory() || info.isFile() || info.isSymbolicLink()) {
        return current;
      }
    } catch (error) {
      if (!isErrno(error, ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'])) {
        return null;
      }
    }

    const parent = dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

export interface DiscoverSkillSourcesOptions {
  cwd: string;
  ariHome?: string;
  homeDir?: string;
  extraDirs?: readonly string[];
  includeSubdirs?: boolean;
}

export type DiscoverSkillRegistryOptions<TKind extends string = string> =
  DiscoverSkillSourcesOptions & CreateSkillRegistryOptions<TKind>;

export interface DiscoverSubdirSkillSourcesOptions {
  rootDir: string;
  targetPath: string;
}

interface ScopedDirCandidate {
  dir: string;
  boundaryDir?: string;
}

function collectAncestorChain(rootDir: string, cwd: string): string[] {
  const dirs: string[] = [];
  let current = cwd;
  while (true) {
    dirs.push(current);
    if (current === rootDir) break;
    const parent = dirname(current);
    if (parent === current || !isPathInside(rootDir, parent)) break;
    current = parent;
  }
  return dirs.reverse();
}

async function resolveContainedRegularFile(
  diskPath: string,
  boundaryDir?: string,
): Promise<string | null> {
  let linkInfo: Stats;
  try {
    linkInfo = await lstat(diskPath);
  } catch (error) {
    if (isErrno(error, ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'])) return null;
    throw error;
  }

  if (linkInfo.isSymbolicLink()) {
    let realFile: string;
    try {
      realFile = await realpath(diskPath);
    } catch (error) {
      if (isErrno(error, ['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'])) return null;
      throw error;
    }
    if (boundaryDir !== undefined && !isPathInside(boundaryDir, realFile)) {
      return null;
    }
    let targetInfo: Stats;
    try {
      targetInfo = await stat(realFile);
    } catch (error) {
      if (isErrno(error, ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'])) return null;
      throw error;
    }
    return targetInfo.isFile() ? realFile : null;
  }

  if (!linkInfo.isFile()) return null;
  if (boundaryDir !== undefined && !isPathInside(boundaryDir, diskPath)) return null;
  return diskPath;
}

async function readContainedReferences(
  realSkillDir: string,
  logicalSkillOrigin: string,
  boundaryDir?: string,
): Promise<{ path: string; text: string }[]> {
  const refsDiskPath = join(realSkillDir, 'references');
  let refsLink: Stats;
  try {
    refsLink = await lstat(refsDiskPath);
  } catch (error) {
    if (isErrno(error, ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'])) return [];
    throw error;
  }

  let realRefsDir: string;
  if (refsLink.isSymbolicLink()) {
    try {
      realRefsDir = await realpath(refsDiskPath);
    } catch (error) {
      if (isErrno(error, ['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'])) return [];
      throw error;
    }
    if (boundaryDir !== undefined && !isPathInside(boundaryDir, realRefsDir)) {
      return [];
    }
    let refsStat: Stats;
    try {
      refsStat = await stat(realRefsDir);
    } catch (error) {
      if (isErrno(error, ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'])) return [];
      throw error;
    }
    if (!refsStat.isDirectory()) return [];
  } else {
    if (!refsLink.isDirectory()) return [];
    if (boundaryDir !== undefined && !isPathInside(boundaryDir, refsDiskPath)) return [];
    realRefsDir = refsDiskPath;
  }

  const entries = (await readdir(realRefsDir, { withFileTypes: true }))
    .filter((entry) => entry.name.endsWith('.md'))
    .sort((a, b) => compareNames(a.name, b.name));

  const refs: { path: string; text: string }[] = [];
  for (const entry of entries) {
    const realRefFile = await resolveContainedRegularFile(
      join(realRefsDir, entry.name),
      boundaryDir,
    );
    if (realRefFile === null) continue;
    const refPath = `references/${entry.name}`;
    const text = await readUtf8RejectingNul(realRefFile, logicalSkillOrigin, refPath);
    refs.push({ path: refPath, text });
  }
  return refs;
}

async function readScopedSkillSourcesFromDir(
  candidateDir: string,
  boundaryDir: string | undefined,
  seenDirs: Set<string>,
): Promise<SkillSource[] | null> {
  let realDir: string;
  try {
    realDir = await realpath(candidateDir);
  } catch (error) {
    if (isErrno(error, ['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'])) return null;
    throw error;
  }

  if (boundaryDir !== undefined && !isPathInside(boundaryDir, realDir)) {
    return null;
  }

  let dirStat: Stats;
  try {
    dirStat = await stat(realDir);
  } catch (error) {
    if (isErrno(error, ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'])) return null;
    throw error;
  }
  if (!dirStat.isDirectory()) return null;

  const inodeKey = dirStat.ino !== 0 ? `${dirStat.dev}:${dirStat.ino}` : realDir;
  if (seenDirs.has(inodeKey) || seenDirs.has(realDir)) {
    return null;
  }
  seenDirs.add(inodeKey);
  seenDirs.add(realDir);

  const entries = (await readdir(realDir, { withFileTypes: true })).sort((a, b) =>
    compareNames(a.name, b.name),
  );

  const sources: SkillSource[] = [];
  for (const entry of entries) {
    let realEntryPath: string;
    let isDir = false;
    let isFile = false;

    if (entry.isSymbolicLink()) {
      try {
        realEntryPath = await realpath(join(realDir, entry.name));
      } catch (error) {
        if (isErrno(error, ['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'])) continue;
        throw error;
      }
      if (boundaryDir !== undefined && !isPathInside(boundaryDir, realEntryPath)) {
        continue;
      }
      let targetStat: Stats;
      try {
        targetStat = await stat(realEntryPath);
      } catch (error) {
        if (isErrno(error, ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'])) continue;
        throw error;
      }
      isDir = targetStat.isDirectory();
      isFile = targetStat.isFile();
    } else {
      realEntryPath = join(realDir, entry.name);
      isDir = entry.isDirectory();
      isFile = entry.isFile();
    }

    if (isDir) {
      const logicalOrigin = join(candidateDir, entry.name, 'SKILL.md');
      const realSkillFile = await resolveContainedRegularFile(
        join(realEntryPath, 'SKILL.md'),
        boundaryDir,
      );
      if (realSkillFile !== null) {
        const text = await readUtf8RejectingNul(realSkillFile, logicalOrigin);
        const references = await readContainedReferences(realEntryPath, logicalOrigin, boundaryDir);
        sources.push({
          origin: logicalOrigin,
          text,
          ...(references.length > 0 ? { references } : {}),
        });
      }
    } else if (isFile && entry.name.endsWith('.md')) {
      const logicalOrigin = join(candidateDir, entry.name);
      if (boundaryDir !== undefined && !isPathInside(boundaryDir, realEntryPath)) {
        continue;
      }
      const text = await readUtf8RejectingNul(realEntryPath, logicalOrigin);
      sources.push({ origin: logicalOrigin, text });
    }
  }

  return sources;
}

async function mergeScopedSources(
  candidates: readonly ScopedDirCandidate[],
): Promise<SkillSource[]> {
  const seenDirs = new Set<string>();
  const byName = new Map<string, SkillSource>();

  for (const candidate of candidates) {
    const dirSources = await readScopedSkillSourcesFromDir(
      candidate.dir,
      candidate.boundaryDir,
      seenDirs,
    );
    if (!dirSources) continue;

    const inDirOrigins = new Map<string, string>();
    for (const source of dirSources) {
      const validated = createSkillRegistry([source]).all()[0];
      const name = validated
        ? validated.name
        : parseSkill(source.text, { origin: source.origin }).name;

      const duplicateInDir = inDirOrigins.get(name);
      if (duplicateInDir !== undefined) {
        throw new SkillParseError(
          `名称「${name}」与 ${duplicateInDir} 重复（${source.origin}）`,
          source.origin,
        );
      }
      inDirOrigins.set(name, source.origin);
      byName.set(name, source);
    }
  }

  return [...byName.values()];
}

async function collectEagerSubdirSkillDirs(
  startDir: string,
  boundaryDir: string,
): Promise<string[]> {
  const discovered: string[] = [];
  const visited = new Set<string>();

  const markVisited = async (dirPath: string): Promise<string | null> => {
    let realDir: string;
    try {
      realDir = await realpath(dirPath);
    } catch (error) {
      if (isErrno(error, ['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'])) return null;
      throw error;
    }
    if (!isPathInside(boundaryDir, realDir)) return null;
    let info: Stats;
    try {
      info = await stat(realDir);
    } catch (error) {
      if (isErrno(error, ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'])) return null;
      throw error;
    }
    if (!info.isDirectory()) return null;
    const key = info.ino !== 0 ? `${info.dev}:${info.ino}` : realDir;
    if (visited.has(key) || visited.has(realDir)) return null;
    visited.add(key);
    visited.add(realDir);
    return realDir;
  };

  const walk = async (currentRealDir: string, depth: number): Promise<void> => {
    if (depth >= MAX_SUBDIR_WALK_DEPTH) return;
    const entries = await readdir(currentRealDir, { withFileTypes: true }).catch(
      (error: unknown) => {
        if (isErrno(error, ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'])) return [];
        throw error;
      },
    );
    entries.sort((a, b) => compareNames(a.name, b.name));

    for (const entry of entries) {
      if (EXCLUDED_SUBDIR_NAMES.has(entry.name)) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;

      const childRealDir = await markVisited(join(currentRealDir, entry.name));
      if (!childRealDir) continue;

      discovered.push(join(childRealDir, '.ari', 'skills'));
      await walk(childRealDir, depth + 1);
    }
  };

  const rootReal = await markVisited(startDir);
  if (rootReal) {
    await walk(rootReal, 0);
  }
  return discovered;
}

/**
 * Discovers `SkillSource`s in ascending precedence order (higher scopes override earlier scopes
 * with the same parsed skill `name`):
 * 1. User global: `<ariHome>/skills` (default `~/.ari/skills`).
 * 2. Ancestor chain from `repoRoot ?? realCwd` down to `realCwd`: `<ancestor>/skills` then `<ancestor>/.ari/skills`.
 * 3. Optional subdirectories strictly beneath `realCwd` (`<subdir>/.ari/skills`) when `includeSubdirs` is true.
 * 4. Explicit `extraDirs` (e.g. `$ARI_SKILLS_DIR`), ignoring empty strings and missing directories.
 */
export async function discoverSkillSources(
  options: DiscoverSkillSourcesOptions,
): Promise<SkillSource[]> {
  const explicitHome = options.homeDir?.trim();
  const resolvedHomeDir = explicitHome ? resolve(explicitHome) : homedir();
  const explicitAriHome = options.ariHome?.trim();
  const envAriHome = !explicitHome ? process.env.ARI_HOME?.trim() : undefined;
  const resolvedAriHome = explicitAriHome
    ? resolve(explicitAriHome)
    : envAriHome
      ? resolve(envAriHome)
      : join(resolvedHomeDir, '.ari');

  const realCwd = await resolveDeepestRealpath(options.cwd);
  const repoRoot = await findGitRootForSkills(realCwd, { homeDir: resolvedHomeDir });
  const projectBoundary = repoRoot ?? realCwd;

  const candidates: ScopedDirCandidate[] = [{ dir: join(resolvedAriHome, 'skills') }];

  const ancestors = collectAncestorChain(projectBoundary, realCwd);
  for (const ancestor of ancestors) {
    candidates.push({ dir: join(ancestor, 'skills'), boundaryDir: projectBoundary });
    candidates.push({ dir: join(ancestor, '.ari', 'skills'), boundaryDir: projectBoundary });
  }

  if (options.includeSubdirs) {
    const subdirSkillDirs = await collectEagerSubdirSkillDirs(realCwd, projectBoundary);
    for (const dir of subdirSkillDirs) {
      candidates.push({ dir, boundaryDir: projectBoundary });
    }
  }

  for (const rawExtra of options.extraDirs ?? []) {
    const trimmed = rawExtra.trim();
    if (!trimmed) continue;
    candidates.push({ dir: resolve(options.cwd, trimmed) });
  }

  return mergeScopedSources(candidates);
}

/**
 * Discovers hierarchical skill sources and builds a validated `SkillRegistry`.
 */
export async function discoverSkillRegistry<TKind extends string = string>(
  options: DiscoverSkillRegistryOptions<TKind>,
): Promise<SkillRegistry<TKind>> {
  const sources = await discoverSkillSources(options);
  return createSkillRegistry(sources, options);
}

/**
 * Monorepo on-demand lazy discovery: checks intermediate subdirectories strictly beneath `rootDir`
 * down to `targetPath` (excluding `.git`, `node_modules`, and `dist`) for `<subdir>/.ari/skills`,
 * verifying `realpath` containment inside `rootDir`.
 */
export async function discoverSubdirSkillSources(
  options: DiscoverSubdirSkillSourcesOptions,
): Promise<SkillSource[]> {
  let realRoot: string;
  try {
    realRoot = await realpath(options.rootDir);
  } catch (error) {
    if (isErrno(error, ['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'])) return [];
    throw error;
  }

  let rootStat: Stats;
  try {
    rootStat = await stat(realRoot);
  } catch (error) {
    if (isErrno(error, ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'])) return [];
    throw error;
  }
  if (!rootStat.isDirectory()) return [];

  const rawRootResolved = resolve(options.rootDir);
  const rawTargetResolved = isAbsolute(options.targetPath)
    ? resolve(options.targetPath)
    : resolve(rawRootResolved, options.targetPath);

  let relLogical = relative(rawRootResolved, rawTargetResolved);
  if (!isRelativeInside(relLogical)) {
    const realTarget = await resolveDeepestRealpath(rawTargetResolved);
    relLogical = relative(realRoot, realTarget);
    if (!isRelativeInside(relLogical)) {
      return [];
    }
  }

  if (relLogical === '') {
    return [];
  }

  const realTargetFromRoot = await resolveDeepestRealpath(resolve(realRoot, relLogical));
  if (!isPathInside(realRoot, realTargetFromRoot) || realTargetFromRoot === realRoot) {
    return [];
  }

  const segments = relLogical.split(sep).filter(Boolean);
  const candidates: ScopedDirCandidate[] = [];
  let current = realRoot;

  for (const segment of segments) {
    if (EXCLUDED_SUBDIR_NAMES.has(segment)) {
      break;
    }

    const nextCandidate = join(current, segment);
    let realNext: string;
    try {
      realNext = await realpath(nextCandidate);
    } catch (error) {
      if (isErrno(error, ['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'])) break;
      throw error;
    }

    if (!isPathInside(realRoot, realNext) || realNext === realRoot) {
      break;
    }

    let nextStat: Stats;
    try {
      nextStat = await stat(realNext);
    } catch (error) {
      if (isErrno(error, ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'])) break;
      throw error;
    }
    if (!nextStat.isDirectory()) {
      break;
    }

    candidates.push({ dir: join(realNext, '.ari', 'skills'), boundaryDir: realRoot });
    current = realNext;
  }

  return mergeScopedSources(candidates);
}
