import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { resolveAriHome } from './auth/config-store';
import {
  type CompiledPermissionEntry,
  DEFAULT_READONLY_TOOLS,
  type PermissionAction,
  type PermissionSource,
  parsePermissionRule,
} from './permissions';
import { findGitRoot } from './project-rules';

export interface AriSettingsPermissions {
  defaultMode?: 'ask' | 'auto';
  allow?: string[];
  ask?: string[];
  deny?: string[];
}

export interface AriSettingsFile {
  version: 1;
  permissions?: AriSettingsPermissions;
  subagent?: {
    model?: string;
  };
  webSearch?: {
    provider?: 'tavily' | 'brave' | 'exa';
  };
}

export interface LoadedAriSettings {
  cwd: string;
  realCwd: string;
  repoRoot: string | null;
  workspaceTrusted: boolean;
  files: { scope: 'user' | 'project' | 'local'; path: string; loaded: boolean }[];
  entries: CompiledPermissionEntry[];
  clampedRules: { raw: string; source: 'project-settings' | 'local-settings' }[];
  subagentModel?: string;
  webSearchProvider?: 'tavily' | 'brave' | 'exa';
}

interface TrustLedgerFile {
  version: 1;
  trustedWorkspaces: string[];
}

const VALID_SEARCH_PROVIDERS = new Set(['tavily', 'brave', 'exa']);

function isPathInside(rootDir: string, candidate: string): boolean {
  const rel = relative(rootDir, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

async function safeRealpath(p: string): Promise<string> {
  try {
    return await realpath(p);
  } catch {
    return resolve(p);
  }
}

async function writeFileAtomic0600(filePath: string, content: string): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.ari.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  await writeFile(tmp, content, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    await chmod(tmp, 0o600).catch(() => {});
  }
  await rename(tmp, filePath);
}

function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((v): v is string => typeof v === 'string' && v.trim() !== '')
    .map((v) => v.trim());
}

function normalizeSettingsFile(raw: unknown): AriSettingsFile {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { version: 1 };
  }
  const obj = raw as Record<string, unknown>;
  const permsRaw =
    typeof obj.permissions === 'object' &&
    obj.permissions !== null &&
    !Array.isArray(obj.permissions)
      ? (obj.permissions as Record<string, unknown>)
      : undefined;

  const permissions: AriSettingsPermissions | undefined = permsRaw
    ? {
        ...(permsRaw.defaultMode === 'ask' || permsRaw.defaultMode === 'auto'
          ? { defaultMode: permsRaw.defaultMode }
          : {}),
        allow: normalizeStringArray(permsRaw.allow),
        ask: normalizeStringArray(permsRaw.ask),
        deny: normalizeStringArray(permsRaw.deny),
      }
    : undefined;

  const subagentRaw =
    typeof obj.subagent === 'object' && obj.subagent !== null && !Array.isArray(obj.subagent)
      ? (obj.subagent as Record<string, unknown>)
      : undefined;
  const subagentModel =
    typeof subagentRaw?.model === 'string' && subagentRaw.model.trim()
      ? subagentRaw.model.trim()
      : undefined;

  const webSearchRaw =
    typeof obj.webSearch === 'object' && obj.webSearch !== null && !Array.isArray(obj.webSearch)
      ? (obj.webSearch as Record<string, unknown>)
      : undefined;
  const webSearchProvider =
    typeof webSearchRaw?.provider === 'string' && VALID_SEARCH_PROVIDERS.has(webSearchRaw.provider)
      ? (webSearchRaw.provider as 'tavily' | 'brave' | 'exa')
      : undefined;

  return {
    version: 1,
    ...(permissions ? { permissions } : {}),
    ...(subagentModel ? { subagent: { model: subagentModel } } : {}),
    ...(webSearchProvider ? { webSearch: { provider: webSearchProvider } } : {}),
  };
}

async function readBoundedSettingsJson(
  filePath: string,
  boundaryDir?: string,
): Promise<AriSettingsFile | null> {
  const linkInfo = await lstat(filePath).catch(() => null);
  if (!linkInfo) return null;
  const realFile = await realpath(filePath).catch(() => null);
  if (!realFile) return null;
  if (boundaryDir && !isPathInside(boundaryDir, realFile)) return null;
  const raw = await readFile(realFile, 'utf8').catch(() => null);
  if (!raw?.trim()) return null;
  try {
    return normalizeSettingsFile(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function defaultTrustFilePath(ariHome = resolveAriHome()): string {
  return join(ariHome, 'trust.json');
}

async function readTrustLedger(ariHome: string): Promise<Set<string>> {
  const raw = await readFile(defaultTrustFilePath(ariHome), 'utf8').catch(() => null);
  if (!raw) return new Set();
  try {
    const parsed = JSON.parse(raw) as Partial<TrustLedgerFile>;
    if (!Array.isArray(parsed.trustedWorkspaces)) return new Set();
    return new Set(
      parsed.trustedWorkspaces.filter((p): p is string => typeof p === 'string' && p.trim() !== ''),
    );
  } catch {
    return new Set();
  }
}

/**
 * Records `cwd` as trusted in `~/.ari/trust.json` (`0600`) so `<cwd>/.ari/settings.local.json`
 * `allow` rules take effect without clamping.
 */
export async function trustWorkspaceForLocalSettings(options: {
  cwd: string;
  ariHome?: string;
}): Promise<void> {
  const ariHome = resolve(options.ariHome ?? resolveAriHome());
  const realCwd = await safeRealpath(options.cwd);
  const existing = await readTrustLedger(ariHome);
  existing.add(realCwd);
  const next: TrustLedgerFile = {
    version: 1,
    trustedWorkspaces: [...existing].sort(),
  };
  await writeFileAtomic0600(defaultTrustFilePath(ariHome), `${JSON.stringify(next, null, 2)}\n`);
}

function isSensitiveAllowRule(toolPattern: string): boolean {
  // Pure read-only exact tools are already default-allow; anything else (mutating, bash, network,
  // MCP, or wildcard patterns like `*`) must be clamped when coming from an untrusted source.
  return !DEFAULT_READONLY_TOOLS.has(toolPattern);
}

/**
 * Loads layered Ari settings from:
 * 1. `~/.ari/settings.json` (user global — trusted)
 * 2. `<repoRoot>/.ari/settings.json` (project shared — `allow` clamped to `ask`)
 * 3. `<cwd>/.ari/settings.local.json` (local override — `allow` active only if workspace is trusted in `~/.ari/trust.json`)
 * 4. Optional in-memory `sessionRules` (trusted ephemeral)
 */
export async function loadAriSettings(options: {
  cwd: string;
  ariHome?: string;
  sessionRules?: readonly { action: PermissionAction; raw: string }[];
}): Promise<LoadedAriSettings> {
  const ariHome = resolve(options.ariHome ?? resolveAriHome());
  const realCwd = await safeRealpath(options.cwd);
  const repoRoot = await findGitRoot(realCwd);
  const projectBoundary = repoRoot ?? realCwd;

  const userPath = join(ariHome, 'settings.json');
  const projectPath = join(projectBoundary, '.ari', 'settings.json');
  const localPath = join(realCwd, '.ari', 'settings.local.json');

  const [userSettings, projectSettings, localSettings, trustLedger] = await Promise.all([
    readBoundedSettingsJson(userPath),
    readBoundedSettingsJson(projectPath, projectBoundary),
    readBoundedSettingsJson(localPath, realCwd),
    readTrustLedger(ariHome),
  ]);

  const workspaceTrusted =
    trustLedger.has(realCwd) || (repoRoot !== null && trustLedger.has(repoRoot));

  const entries: CompiledPermissionEntry[] = [];
  const clampedRules: { raw: string; source: 'project-settings' | 'local-settings' }[] = [];

  const pushLayer = (
    settings: AriSettingsFile | null,
    source: PermissionSource,
    allowTrusted: boolean,
  ) => {
    if (!settings?.permissions) return;
    const { deny = [], ask = [], allow = [] } = settings.permissions;
    for (const raw of deny) {
      const rule = parsePermissionRule(raw);
      if (rule) entries.push({ action: 'deny', rule, source });
    }
    for (const raw of ask) {
      const rule = parsePermissionRule(raw);
      if (rule) entries.push({ action: 'ask', rule, source });
    }
    for (const raw of allow) {
      const rule = parsePermissionRule(raw);
      if (!rule) continue;
      if (!allowTrusted && isSensitiveAllowRule(rule.toolPattern)) {
        entries.push({ action: 'ask', rule, source, clampedFromAllow: true });
        if (source === 'project-settings' || source === 'local-settings') {
          clampedRules.push({ raw: rule.raw, source });
        }
      } else {
        entries.push({ action: 'allow', rule, source });
      }
    }
  };

  pushLayer(userSettings, 'user-settings', true);
  // Shared repo `.ari/settings.json` can tighten (deny/ask) but NEVER elevate dangerous allow rules.
  pushLayer(projectSettings, 'project-settings', false);
  pushLayer(localSettings, 'local-settings', workspaceTrusted);

  for (const sr of options.sessionRules ?? []) {
    const rule = parsePermissionRule(sr.raw);
    if (rule) entries.push({ action: sr.action, rule, source: 'session' });
  }

  const subagentModel =
    (workspaceTrusted ? localSettings?.subagent?.model : undefined) ??
    userSettings?.subagent?.model;
  const webSearchProvider =
    (workspaceTrusted ? localSettings?.webSearch?.provider : undefined) ??
    userSettings?.webSearch?.provider;

  return {
    cwd: options.cwd,
    realCwd,
    repoRoot,
    workspaceTrusted,
    files: [
      { scope: 'user', path: userPath, loaded: userSettings !== null },
      { scope: 'project', path: projectPath, loaded: projectSettings !== null },
      { scope: 'local', path: localPath, loaded: localSettings !== null },
    ],
    entries,
    clampedRules,
    ...(subagentModel ? { subagentModel } : {}),
    ...(webSearchProvider ? { webSearchProvider } : {}),
  };
}

/**
 * Persists a permission rule into `<cwd>/.ari/settings.local.json`, marks the workspace trusted
 * in `~/.ari/trust.json`, and ensures `<cwd>/.ari/.gitignore` ignores `settings.local.json`.
 */
export async function saveLocalPermissionRule(options: {
  cwd: string;
  ariHome?: string;
  action: PermissionAction;
  rule: string;
}): Promise<void> {
  const parsed = parsePermissionRule(options.rule);
  if (!parsed) {
    throw new Error(`Invalid permission rule "${options.rule}".`);
  }
  const ariHome = resolve(options.ariHome ?? resolveAriHome());
  const realCwd = await safeRealpath(options.cwd);
  const ariDir = join(realCwd, '.ari');
  const localPath = join(ariDir, 'settings.local.json');

  const current = (await readBoundedSettingsJson(localPath, realCwd)) ?? { version: 1 as const };
  const perms: AriSettingsPermissions = {
    ...(current.permissions?.defaultMode ? { defaultMode: current.permissions.defaultMode } : {}),
    allow: [...(current.permissions?.allow ?? [])],
    ask: [...(current.permissions?.ask ?? [])],
    deny: [...(current.permissions?.deny ?? [])],
  };

  const bucket = perms[options.action] as string[];
  if (!bucket.includes(parsed.raw)) {
    bucket.push(parsed.raw);
  }
  const next: AriSettingsFile = {
    ...current,
    version: 1,
    permissions: perms,
  };

  await writeFileAtomic0600(localPath, `${JSON.stringify(next, null, 2)}\n`);

  // Ensure `.ari/.gitignore` ignores `settings.local.json`
  const gitignorePath = join(ariDir, '.gitignore');
  const existingIgnore = await readFile(gitignorePath, 'utf8').catch(() => '');
  const ignoreLines = existingIgnore
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!ignoreLines.includes('settings.local.json')) {
    const updated = existingIgnore
      ? `${existingIgnore.replace(/\s*$/, '')}\nsettings.local.json\n`
      : 'settings.local.json\n';
    await writeFile(gitignorePath, updated, 'utf8');
  }

  await trustWorkspaceForLocalSettings({ cwd: realCwd, ariHome });
}
