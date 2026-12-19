import { lstat, open, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { resolveAriHome } from './auth/config-store';
import { findGitRoot } from './project-rules';
import { isWorkspaceTrusted } from './settings';

export const CUSTOM_AGENT_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const DEFAULT_CUSTOM_AGENT_MAX_STEPS = 12;
export const MIN_CUSTOM_AGENT_MAX_STEPS = 1;
export const MAX_CUSTOM_AGENT_MAX_STEPS = 40;
export const DEFAULT_CUSTOM_AGENT_MAX_CHARS = 16_000;
export const MAX_CUSTOM_AGENT_PROMPT_BYTES = 32 * 1024;
const MAX_CUSTOM_AGENT_FILE_BYTES = 64 * 1024;

const TOOL_NAME_PATTERN = /^[A-Za-z0-9_:-]+$/;
const KNOWN_FRONTMATTER_KEYS = new Set([
  'name',
  'description',
  'tools',
  'readOnly',
  'model',
  'maxSteps',
  'maxChars',
]);

export type CustomAgentScope = 'user' | 'project';

export interface ParsedCustomAgent {
  name: string;
  description: string;
  tools?: string[];
  readOnly: boolean;
  model?: string;
  maxSteps: number;
  maxChars: number;
  systemPrompt: string;
}

export interface CustomAgentDefinition {
  name: string;
  description: string;
  tools?: readonly string[];
  readOnly?: boolean;
  model?: string;
  maxSteps?: number;
  maxChars?: number;
  systemPrompt: string;
  scope?: CustomAgentScope;
  filePath?: string;
  displayPath?: string;
}

export interface LoadedCustomAgent extends ParsedCustomAgent {
  scope: CustomAgentScope;
  filePath: string;
  displayPath: string;
}

export interface ClampedCustomAgent {
  name: string;
  model: string;
  scope: 'project';
  path: string;
  displayPath: string;
}

export interface SkippedCustomAgentFile {
  displayPath: string;
  reason:
    | 'symlink_escape'
    | 'binary'
    | 'not_regular_file'
    | 'too_large'
    | 'parse_error'
    | 'read_error';
  message?: string;
}

export interface LoadedCustomAgents {
  repoRoot: string | null;
  workspaceTrusted: boolean;
  agents: LoadedCustomAgent[];
  clampedAgents: ClampedCustomAgent[];
  skipped: SkippedCustomAgentFile[];
}

export interface ParseCustomAgentOptions {
  /** Fallback agent name when `name` is omitted from frontmatter (typically filename stem). */
  defaultName?: string;
  /** Optional source file path used to derive filename stem and error messages. */
  filePath?: string;
}

export interface LoadCustomAgentsOptions {
  cwd: string;
  ariHome?: string;
  workspaceTrusted?: boolean;
}

export class CustomAgentParseError extends Error {
  override name = 'CustomAgentParseError';
  constructor(
    message: string,
    readonly origin?: string,
  ) {
    super(origin ? `Invalid custom agent (${origin}): ${message}` : message);
  }
}

function stripYamlInlineComment(raw: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] as string;
    if (quote === '"') {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && raw[i + 1] === "'") {
        i += 1;
        continue;
      }
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || raw[i - 1] === ' ' || raw[i - 1] === '\t')) {
      return raw.slice(0, i).trimEnd();
    }
  }
  if (quote !== null) {
    throw new Error('Unterminated quote in YAML value.');
  }
  return raw.trimEnd();
}

function unquoteYamlScalar(raw: string, origin?: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('!!') || trimmed.startsWith('!<')) {
    throw new CustomAgentParseError('YAML type tags are forbidden.', origin);
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    const inner = trimmed.slice(1, -1);
    let out = '';
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i] as string;
      if (ch !== '\\') {
        out += ch;
        continue;
      }
      i += 1;
      if (i >= inner.length) {
        throw new CustomAgentParseError('Trailing backslash in double-quoted string.', origin);
      }
      const esc = inner[i] as string;
      if (esc === '"' || esc === '\\' || esc === '/') out += esc;
      else if (esc === 'n') out += '\n';
      else if (esc === 'r') out += '\r';
      else if (esc === 't') out += '\t';
      else if (esc === '0' || esc === 'x' || esc === 'u') {
        if (
          esc === '0' ||
          (esc === 'x' && inner.slice(i + 1, i + 3) === '00') ||
          (esc === 'u' && inner.slice(i + 1, i + 5) === '0000')
        ) {
          throw new CustomAgentParseError('NUL bytes are not allowed in custom agents.', origin);
        }
        out += `\\${esc}`;
      } else {
        out += esc;
      }
    }
    return out;
  }
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    throw new CustomAgentParseError('Mismatched quotes in YAML scalar.', origin);
  }
  return trimmed;
}

function splitQuoteAwareCommas(raw: string, origin?: string): string[] {
  const parts: string[] = [];
  let quote: '"' | "'" | null = null;
  let start = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] as string;
    if (quote === '"') {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && raw[i + 1] === "'") {
        i += 1;
        continue;
      }
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ',') {
      parts.push(raw.slice(start, i));
      start = i + 1;
    }
  }
  if (quote !== null) {
    throw new CustomAgentParseError('Unterminated quote in tools list.', origin);
  }
  parts.push(raw.slice(start));
  return parts;
}

function normalizeToolsList(items: readonly string[], origin?: string): string[] {
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const clean = item.trim();
    if (!clean) continue;
    if (!TOOL_NAME_PATTERN.test(clean)) {
      throw new CustomAgentParseError(`Invalid tool identifier "${clean}" in "tools".`, origin);
    }
    if (!seen.has(clean)) {
      seen.add(clean);
      deduped.push(clean);
    }
  }
  return deduped;
}

function parsePositiveIntegerField(raw: string, fieldName: string, origin?: string): number {
  const unquoted = unquoteYamlScalar(raw, origin).trim();
  if (!/^\d+$/.test(unquoted)) {
    throw new CustomAgentParseError(`Field "${fieldName}" must be a positive integer.`, origin);
  }
  const num = Number(unquoted);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new CustomAgentParseError(`Field "${fieldName}" must be a positive integer.`, origin);
  }
  return num;
}

function deriveFilenameStem(filePath: string | undefined): string | undefined {
  if (!filePath) return undefined;
  const base = basename(filePath);
  const stem = base.replace(/\.md$/i, '');
  return stem || undefined;
}

/**
 * Zero-eval, RCE-safe YAML-subset frontmatter + Markdown body parser for `.ari/agents/*.md`.
 */
export function parseCustomAgentMarkdown(
  markdown: string,
  options?: ParseCustomAgentOptions,
): ParsedCustomAgent {
  const origin = options?.filePath;
  if (markdown.includes('\0')) {
    throw new CustomAgentParseError('NUL bytes are not allowed in custom agents.', origin);
  }

  const normalized = (markdown.startsWith('\uFEFF') ? markdown.slice(1) : markdown).replace(
    /\r\n?/g,
    '\n',
  );
  const lines = normalized.split('\n');
  const firstLine = lines[0] ?? '';
  if (!/^---[ \t]*$/.test(firstLine)) {
    if (firstLine.startsWith('---')) {
      throw new CustomAgentParseError(
        'Unsupported frontmatter fence; only plain YAML "---" frontmatter is allowed.',
        origin,
      );
    }
    throw new CustomAgentParseError('Missing YAML frontmatter opening "---" delimiter.', origin);
  }

  let closeIndex = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (/^---[ \t]*$/.test(lines[i] as string)) {
      closeIndex = i;
      break;
    }
  }
  if (closeIndex < 0) {
    throw new CustomAgentParseError('Missing YAML frontmatter closing "---" delimiter.', origin);
  }

  const frontmatterLines = lines.slice(1, closeIndex);
  const systemPrompt = lines
    .slice(closeIndex + 1)
    .join('\n')
    .trim();
  if (!systemPrompt) {
    throw new CustomAgentParseError(
      'Custom agent Markdown body (systemPrompt) cannot be empty.',
      origin,
    );
  }
  const promptBytes = Buffer.byteLength(systemPrompt, 'utf8');
  if (promptBytes > MAX_CUSTOM_AGENT_PROMPT_BYTES) {
    throw new CustomAgentParseError(
      `Custom agent systemPrompt exceeds ${MAX_CUSTOM_AGENT_PROMPT_BYTES} byte limit (${promptBytes} bytes).`,
      origin,
    );
  }

  const scalarFields = new Map<string, string>();
  let listTools: string[] | undefined;
  let activeListKey: 'tools' | null = null;

  for (let idx = 0; idx < frontmatterLines.length; idx += 1) {
    const rawLine = frontmatterLines[idx] as string;
    const trimmedLine = rawLine.trim();
    if (!trimmedLine || trimmedLine.startsWith('#')) {
      continue;
    }

    const listMatch = /^[ \t]*-(?:[ \t]+(.*))?$/.exec(rawLine);
    if (listMatch) {
      if (activeListKey !== 'tools') {
        throw new CustomAgentParseError(
          `Unexpected YAML list item on line ${idx + 2} of frontmatter.`,
          origin,
        );
      }
      let itemRaw: string;
      try {
        itemRaw = stripYamlInlineComment(listMatch[1] ?? '');
      } catch (error) {
        throw new CustomAgentParseError(
          error instanceof Error ? error.message : 'Invalid YAML list item.',
          origin,
        );
      }
      const itemVal = unquoteYamlScalar(itemRaw, origin).trim();
      if (!itemVal) {
        throw new CustomAgentParseError('Empty item in "tools" YAML list.', origin);
      }
      listTools?.push(itemVal);
      continue;
    }

    activeListKey = null;
    if (/^[ \t]+/.test(rawLine)) {
      throw new CustomAgentParseError(
        `Unexpected indented YAML line ${idx + 2} (multi-line scalars and nested objects are not supported).`,
        origin,
      );
    }

    const kvMatch = /^([A-Za-z][A-Za-z0-9_]*)[ \t]*:(.*)$/.exec(rawLine);
    if (!kvMatch) {
      throw new CustomAgentParseError(`Malformed YAML frontmatter line ${idx + 2}.`, origin);
    }

    const key = kvMatch[1] as string;
    if (!KNOWN_FRONTMATTER_KEYS.has(key)) {
      throw new CustomAgentParseError(`Unknown frontmatter field "${key}".`, origin);
    }
    if (scalarFields.has(key) || (key === 'tools' && listTools !== undefined)) {
      throw new CustomAgentParseError(`Duplicate frontmatter field "${key}".`, origin);
    }

    let rawValue: string;
    try {
      rawValue = stripYamlInlineComment(kvMatch[2] ?? '').trim();
    } catch (error) {
      throw new CustomAgentParseError(
        error instanceof Error ? error.message : `Invalid YAML value for "${key}".`,
        origin,
      );
    }

    if (key === 'tools' && rawValue === '') {
      listTools = [];
      activeListKey = 'tools';
      continue;
    }

    if (rawValue === '') {
      throw new CustomAgentParseError(`Frontmatter field "${key}" requires a value.`, origin);
    }
    scalarFields.set(key, rawValue);
  }

  if (listTools !== undefined && listTools.length === 0) {
    throw new CustomAgentParseError(
      'Field "tools" has no list items (use "tools: []" for an explicit empty allowlist).',
      origin,
    );
  }

  const rawName = scalarFields.has('name')
    ? unquoteYamlScalar(scalarFields.get('name') as string, origin).trim()
    : (options?.defaultName?.trim() ?? deriveFilenameStem(options?.filePath));
  if (!rawName || !CUSTOM_AGENT_NAME_PATTERN.test(rawName)) {
    throw new CustomAgentParseError(
      `Agent "name" must match ${CUSTOM_AGENT_NAME_PATTERN.source} (got "${rawName ?? ''}").`,
      origin,
    );
  }

  if (!scalarFields.has('description')) {
    throw new CustomAgentParseError('Required field "description" is missing.', origin);
  }
  const description = unquoteYamlScalar(scalarFields.get('description') as string, origin).trim();
  if (!description || /[\r\n]/.test(description)) {
    throw new CustomAgentParseError(
      'Field "description" must be a non-empty single-line summary.',
      origin,
    );
  }

  let tools: string[] | undefined;
  if (listTools !== undefined) {
    tools = normalizeToolsList(listTools, origin);
  } else if (scalarFields.has('tools')) {
    const rawTools = scalarFields.get('tools') as string;
    if (rawTools.startsWith('[') || rawTools.endsWith(']')) {
      if (!rawTools.startsWith('[') || !rawTools.endsWith(']')) {
        throw new CustomAgentParseError('Malformed inline YAML array for "tools".', origin);
      }
      const inner = rawTools.slice(1, -1).trim();
      if (inner === '') {
        tools = [];
      } else {
        const rawItems = splitQuoteAwareCommas(inner, origin);
        if (rawItems.some((p) => p.trim() === '')) {
          throw new CustomAgentParseError('Empty element in inline "tools" array.', origin);
        }
        tools = normalizeToolsList(
          rawItems.map((p) => unquoteYamlScalar(p, origin)),
          origin,
        );
      }
    } else {
      const unquoted = unquoteYamlScalar(rawTools, origin);
      const rawItems = splitQuoteAwareCommas(unquoted, origin);
      tools = normalizeToolsList(
        rawItems.map((p) => unquoteYamlScalar(p, origin)),
        origin,
      );
    }
  }

  let readOnly = true;
  if (scalarFields.has('readOnly')) {
    const rawReadOnly = scalarFields.get('readOnly') as string;
    if (rawReadOnly === 'true') {
      readOnly = true;
    } else if (rawReadOnly === 'false') {
      readOnly = false;
    } else {
      throw new CustomAgentParseError('Field "readOnly" must be boolean true or false.', origin);
    }
  }

  let model: string | undefined;
  if (scalarFields.has('model')) {
    const parsedModel = unquoteYamlScalar(scalarFields.get('model') as string, origin).trim();
    if (!parsedModel || /[\r\n\0]/.test(parsedModel)) {
      throw new CustomAgentParseError(
        'Field "model" must be a non-empty single-line string.',
        origin,
      );
    }
    model = parsedModel;
  }

  let maxSteps = DEFAULT_CUSTOM_AGENT_MAX_STEPS;
  if (scalarFields.has('maxSteps')) {
    const parsedSteps = parsePositiveIntegerField(
      scalarFields.get('maxSteps') as string,
      'maxSteps',
      origin,
    );
    maxSteps = Math.min(
      MAX_CUSTOM_AGENT_MAX_STEPS,
      Math.max(MIN_CUSTOM_AGENT_MAX_STEPS, parsedSteps),
    );
  }

  let maxChars = DEFAULT_CUSTOM_AGENT_MAX_CHARS;
  if (scalarFields.has('maxChars')) {
    maxChars = parsePositiveIntegerField(
      scalarFields.get('maxChars') as string,
      'maxChars',
      origin,
    );
  }

  return {
    name: rawName,
    description,
    ...(tools !== undefined ? { tools } : {}),
    readOnly,
    ...(model !== undefined ? { model } : {}),
    maxSteps,
    maxChars,
    systemPrompt,
  };
}

function isErrno(error: unknown, codes: readonly string[]): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && codes.includes(code);
}

function isPathInside(rootDir: string, candidatePath: string): boolean {
  const rel = relative(rootDir, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function toPosixPath(p: string): string {
  return sep === '/' ? p : p.split(sep).join('/');
}

async function safeRealpath(p: string): Promise<string> {
  try {
    return await realpath(p);
  } catch {
    return resolve(p);
  }
}

function collectAncestorChain(repoRoot: string, cwd: string): string[] {
  const dirs: string[] = [];
  let current = cwd;
  while (true) {
    dirs.push(current);
    if (current === repoRoot) break;
    const parent = dirname(current);
    if (parent === current || !isPathInside(repoRoot, parent)) break;
    current = parent;
  }
  return dirs.reverse();
}

function formatAgentDisplayPath(
  scope: CustomAgentScope,
  candidatePath: string,
  ariHome: string,
  projectBase: string,
): string {
  if (scope === 'user') {
    const rel = toPosixPath(relative(ariHome, candidatePath));
    const homeAri = resolve(join(homedir(), '.ari'));
    if (resolve(ariHome) === homeAri) {
      return `~/.ari/${rel}`;
    }
    return toPosixPath(candidatePath);
  }
  const rel = toPosixPath(relative(projectBase, candidatePath));
  return rel || toPosixPath(candidatePath);
}

async function readBoundedAgentFile(
  filePath: string,
): Promise<{ content: string } | { error: 'binary' | 'too_large' }> {
  const handle = await open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(MAX_CUSTOM_AGENT_FILE_BYTES + 1);
    let totalRead = 0;
    while (totalRead < buf.length) {
      const { bytesRead } = await handle.read(buf, totalRead, buf.length - totalRead, totalRead);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }
    for (let i = 0; i < totalRead; i += 1) {
      if (buf[i] === 0) return { error: 'binary' };
    }
    if (totalRead > MAX_CUSTOM_AGENT_FILE_BYTES) {
      return { error: 'too_large' };
    }
    return { content: buf.subarray(0, totalRead).toString('utf8') };
  } finally {
    await handle.close();
  }
}

/**
 * Discovers and loads custom declarative subagents from `~/.ari/agents/*.md` (`scope: 'user'`)
 * followed by `<gitRoot..cwd>/.ari/agents/*.md` (`scope: 'project'`, overriding earlier scopes by `name`).
 *
 * Enforces `realpath` containment inside `repoRoot ?? realCwd` for project files, and strips `model`
 * overrides from untrusted project definitions (`workspaceTrusted !== true`), recording them in `clampedAgents`.
 */
export async function loadCustomAgents(
  options: LoadCustomAgentsOptions,
): Promise<LoadedCustomAgents> {
  const ariHome = resolve(options.ariHome ?? resolveAriHome());
  const realCwd = await safeRealpath(options.cwd);
  const repoRoot = await findGitRoot(realCwd);
  const projectBoundary = repoRoot ?? realCwd;

  const workspaceTrusted =
    options.workspaceTrusted !== undefined
      ? options.workspaceTrusted === true
      : await isWorkspaceTrusted({ cwd: realCwd, ariHome });

  const userAgentsDir = join(ariHome, 'agents');
  const searchDirs: { scope: CustomAgentScope; dirPath: string }[] = [
    { scope: 'user', dirPath: userAgentsDir },
  ];

  const projectDirs = repoRoot ? collectAncestorChain(repoRoot, realCwd) : [realCwd];
  for (const dir of projectDirs) {
    const candidateDir = join(dir, '.ari', 'agents');
    if (resolve(candidateDir) === resolve(userAgentsDir)) continue;
    searchDirs.push({ scope: 'project', dirPath: candidateDir });
  }

  const byName = new Map<string, LoadedCustomAgent>();
  const clampedAgents: ClampedCustomAgent[] = [];
  const skipped: SkippedCustomAgentFile[] = [];
  const seenDirs = new Set<string>();

  for (const { scope, dirPath } of searchDirs) {
    let dirLinkStat: Awaited<ReturnType<typeof lstat>>;
    try {
      dirLinkStat = await lstat(dirPath);
    } catch (error) {
      if (isErrno(error, ['ENOENT', 'ENOTDIR'])) continue;
      skipped.push({
        displayPath: formatAgentDisplayPath(scope, dirPath, ariHome, projectBoundary),
        reason: 'read_error',
      });
      continue;
    }

    let realDir: string;
    try {
      realDir = await realpath(dirPath);
    } catch (error) {
      if (isErrno(error, ['ENOENT', 'ENOTDIR'])) continue;
      skipped.push({
        displayPath: formatAgentDisplayPath(scope, dirPath, ariHome, projectBoundary),
        reason: 'read_error',
      });
      continue;
    }

    if (scope === 'project' && !isPathInside(projectBoundary, realDir)) {
      skipped.push({
        displayPath: formatAgentDisplayPath(scope, dirPath, ariHome, projectBoundary),
        reason: 'symlink_escape',
      });
      continue;
    }

    const dirStat = dirLinkStat.isSymbolicLink()
      ? await stat(realDir).catch(() => null)
      : dirLinkStat;
    if (!dirStat?.isDirectory()) continue;

    const dirDedupKey = `${scope}:${realDir}`;
    if (seenDirs.has(dirDedupKey)) continue;
    seenDirs.add(dirDedupKey);

    let entryNames: string[];
    try {
      entryNames = await readdir(dirPath);
    } catch {
      skipped.push({
        displayPath: formatAgentDisplayPath(scope, dirPath, ariHome, projectBoundary),
        reason: 'read_error',
      });
      continue;
    }

    const mdNames = entryNames
      .filter((n) => !n.startsWith('.') && /\.md$/i.test(n))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    for (const fileName of mdNames) {
      const candidatePath = join(dirPath, fileName);
      const displayPath = formatAgentDisplayPath(scope, candidatePath, ariHome, projectBoundary);

      let linkStat: Awaited<ReturnType<typeof lstat>>;
      try {
        linkStat = await lstat(candidatePath);
      } catch (error) {
        if (isErrno(error, ['ENOENT', 'ENOTDIR'])) continue;
        skipped.push({ displayPath, reason: 'read_error' });
        continue;
      }

      let realFilePath: string;
      try {
        realFilePath = await realpath(candidatePath);
      } catch (error) {
        if (isErrno(error, ['ENOENT', 'ENOTDIR'])) continue;
        skipped.push({ displayPath, reason: 'read_error' });
        continue;
      }

      if (scope === 'project' && !isPathInside(projectBoundary, realFilePath)) {
        skipped.push({ displayPath, reason: 'symlink_escape' });
        continue;
      }

      let fileStat: Awaited<ReturnType<typeof stat>>;
      try {
        fileStat = linkStat.isSymbolicLink() ? await stat(realFilePath) : linkStat;
      } catch (error) {
        if (isErrno(error, ['ENOENT', 'ENOTDIR'])) continue;
        skipped.push({ displayPath, reason: 'read_error' });
        continue;
      }

      if (!fileStat.isFile()) {
        skipped.push({ displayPath, reason: 'not_regular_file' });
        continue;
      }

      let readRes: Awaited<ReturnType<typeof readBoundedAgentFile>>;
      try {
        readRes = await readBoundedAgentFile(realFilePath);
      } catch {
        skipped.push({ displayPath, reason: 'read_error' });
        continue;
      }

      if ('error' in readRes) {
        skipped.push({ displayPath, reason: readRes.error });
        continue;
      }

      let parsed: ParsedCustomAgent;
      try {
        parsed = parseCustomAgentMarkdown(readRes.content, { filePath: candidatePath });
      } catch (error) {
        skipped.push({
          displayPath,
          reason: 'parse_error',
          ...(error instanceof Error ? { message: error.message } : {}),
        });
        continue;
      }

      let effectiveModel = parsed.model;
      if (scope === 'project' && !workspaceTrusted && effectiveModel !== undefined) {
        clampedAgents.push({
          name: parsed.name,
          model: effectiveModel,
          scope: 'project',
          path: realFilePath,
          displayPath,
        });
        effectiveModel = undefined;
      }

      const loadedAgent: LoadedCustomAgent = {
        name: parsed.name,
        description: parsed.description,
        ...(parsed.tools !== undefined ? { tools: parsed.tools } : {}),
        readOnly: parsed.readOnly,
        ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
        maxSteps: parsed.maxSteps,
        maxChars: parsed.maxChars,
        systemPrompt: parsed.systemPrompt,
        scope,
        filePath: realFilePath,
        displayPath,
      };

      byName.set(loadedAgent.name, loadedAgent);
    }
  }

  return {
    repoRoot,
    workspaceTrusted,
    agents: [...byName.values()],
    clampedAgents,
    skipped,
  };
}
