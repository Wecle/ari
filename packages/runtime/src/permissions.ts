import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import {
  type BeforeToolCallResult,
  type Hooks,
  LOAD_SKILL_TOOL_NAME,
  READ_SKILL_REFERENCE_TOOL_NAME,
  TOOL_SEARCH_TOOL_NAME,
  type ToolCallInfo,
} from '@wecle/ari-kernel';
import { analyzeShellCommand, matchBashCommandPattern } from './shell-policy';

export type PermissionAction = 'allow' | 'ask' | 'deny';

export type PermissionSource =
  | 'cli-flag'
  | 'hardcoded-guard'
  | 'user-settings'
  | 'project-settings'
  | 'local-settings'
  | 'session'
  | 'default';

export interface ParsedPermissionRule {
  raw: string;
  /** Tool name or wildcard pattern, e.g. `bash`, `mcp__*`, `mcp__github__*`. */
  toolPattern: string;
  /** Optional parenthesized specifier, e.g. `git diff *`, `src/**`, `domain:docs.github.com`. */
  specifier?: string;
}

export interface CompiledPermissionEntry {
  action: PermissionAction;
  rule: ParsedPermissionRule;
  source: PermissionSource;
  /** True when an untrusted config's `allow` rule was clamped down to `ask`. */
  clampedFromAllow?: boolean;
}

export interface PermissionEvaluation {
  decision: PermissionAction;
  reason: string;
  matchedEntry?: CompiledPermissionEntry;
  /** Suggested scoped rule to display in interactive approval drawers. */
  suggestedRule?: string;
}

export interface EvaluatePermissionInput {
  toolName: string;
  input: unknown;
  cwd: string;
  /** `--read-only` denies all non-read-only tools regardless of settings. */
  readOnly?: boolean;
  /** `--auto-approve` or Shift+Tab promotes final `ask` to `allow`, NEVER overriding explicit `deny`. */
  autoApprove?: boolean;
}

/** Tools considered read-only & safe to allow by default unless explicitly denied/asked. */
export const DEFAULT_READONLY_TOOLS: ReadonlySet<string> = new Set([
  'list_dir',
  'read_file',
  'glob_files',
  'grep_search',
  'delegate_explore',
  'delegate_agent',
  'web_search',
  'current_time',
  TOOL_SEARCH_TOOL_NAME,
  LOAD_SKILL_TOOL_NAME,
  READ_SKILL_REFERENCE_TOOL_NAME,
]);

const FILE_TOOLS = new Set([
  'read_file',
  'write_file',
  'edit_file',
  'list_dir',
  'glob_files',
  'grep_search',
]);
const MUTATING_FILE_TOOLS = new Set(['write_file', 'edit_file']);

const SUBCOMMAND_BINARIES = new Set([
  'git',
  'pnpm',
  'npm',
  'yarn',
  'bun',
  'cargo',
  'go',
  'docker',
  'kubectl',
  'uv',
  'pip',
  'gh',
]);

function toPosix(p: string): string {
  return sep === '/' ? p : p.split(sep).join('/');
}

function escapeRegExp(s: string): string {
  return s.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

function matchSimpleWildcard(pattern: string, value: string): boolean {
  if (pattern === '*') return true;
  if (!pattern.includes('*')) return pattern === value;
  const re = new RegExp(`^${pattern.split('*').map(escapeRegExp).join('.*')}$`);
  return re.test(value);
}

/** Matches a POSIX path against a glob supporting `**`, `*`, and `?`. */
function matchPathGlob(rawPattern: string, relPosix: string): boolean {
  const pattern = rawPattern.trim().replace(/^\.\//, '');
  if (!pattern) return false;
  if (pattern === '*' || pattern === '**') return true;

  let re = '^';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i] as string;
    if (ch === '*' && pattern[i + 1] === '*') {
      if (pattern[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (ch === '*') {
      re += '[^/]*';
    } else if (ch === '?') {
      re += '[^/]';
    } else {
      re += escapeRegExp(ch);
    }
  }
  re += '$';
  return new RegExp(re).test(relPosix);
}

/**
 * Parses a permission rule string such as `bash(git diff *)`, `edit_file(src/**)`,
 * `web_fetch(domain:docs.github.com)`, or `mcp__*`.
 */
export function parsePermissionRule(raw: string): ParsedPermissionRule | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const openIdx = trimmed.indexOf('(');
  if (openIdx < 0) {
    if (!/^[A-Za-z0-9_*:-]+$/.test(trimmed)) return null;
    return { raw: trimmed, toolPattern: trimmed };
  }
  if (!trimmed.endsWith(')')) return null;
  const toolPattern = trimmed.slice(0, openIdx).trim();
  const specifier = trimmed.slice(openIdx + 1, -1).trim();
  if (!toolPattern || !/^[A-Za-z0-9_*:-]+$/.test(toolPattern) || !specifier) return null;
  return { raw: trimmed, toolPattern, specifier };
}

function extractStringField(input: unknown, keys: readonly string[]): string | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined;
  const rec = input as Record<string, unknown>;
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim() !== '') return val;
  }
  return undefined;
}

function normalizeWorkspacePath(
  cwd: string,
  rawPath: string,
): { relPosix: string; escapes: boolean } {
  const root = resolve(cwd);
  const abs = resolve(root, rawPath);
  const rel = relative(root, abs);
  const escapes = rel.startsWith('..') || isAbsolute(rel);
  return { relPosix: toPosix(rel), escapes };
}

function normalizeHostname(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname.toLowerCase().replace(/\.+$/, '');
  } catch {
    return null;
  }
}

function isSelfModificationPath(relPosix: string): boolean {
  const clean = relPosix.replace(/^\.\//, '');
  if (clean === '.git' || clean.startsWith('.git/')) return true;
  if (
    clean === '.ari/settings.json' ||
    clean === '.ari/settings.local.json' ||
    clean === '.ari/mcp.json'
  ) {
    return true;
  }
  return false;
}

function matchEntry(
  entry: CompiledPermissionEntry,
  req: EvaluatePermissionInput,
  mode: 'allow' | 'deny_or_ask',
): boolean {
  const { toolPattern, specifier } = entry.rule;
  if (!matchSimpleWildcard(toolPattern, req.toolName)) return false;
  if (specifier === undefined) return true;

  if (req.toolName === 'bash') {
    const cmd = extractStringField(req.input, ['command']);
    if (!cmd) return false;
    const analysis = analyzeShellCommand(cmd);
    return matchBashCommandPattern(specifier, analysis, mode);
  }

  if (FILE_TOOLS.has(req.toolName)) {
    const rawPath = extractStringField(req.input, ['path', 'dir']);
    if (!rawPath) return false;
    const { relPosix, escapes } = normalizeWorkspacePath(req.cwd, rawPath);
    // Paths escaping workspace can NEVER match an allow rule.
    if (escapes && mode === 'allow') return false;
    if (matchPathGlob(specifier, relPosix)) return true;
    // For deny/ask rules, also match against bare basename (e.g. `read_file(.env)` vs `sub/.env` if `**/.env` omitted)
    if (mode === 'deny_or_ask') {
      const base = basename(relPosix);
      if (!specifier.includes('/') && matchPathGlob(specifier, base)) return true;
    }
    return false;
  }

  if (req.toolName === 'web_fetch') {
    const rawUrl = extractStringField(req.input, ['url']);
    if (!rawUrl) return false;
    const host = normalizeHostname(rawUrl);
    if (!host) return false;
    if (specifier.toLowerCase().startsWith('domain:')) {
      const domainPat = specifier.slice('domain:'.length).trim().toLowerCase().replace(/\.+$/, '');
      if (!domainPat) return false;
      if (domainPat.startsWith('*.')) {
        const suffix = domainPat.slice(2);
        return host === suffix || host.endsWith(`.${suffix}`);
      }
      return host === domainPat;
    }
    return matchSimpleWildcard(specifier, rawUrl);
  }

  // Generic fallback specifier matching against JSON input
  const serialized = typeof req.input === 'string' ? req.input : JSON.stringify(req.input ?? '');
  return matchSimpleWildcard(specifier, serialized);
}

/**
 * Generates a concise, safe rule suggestion for interactive approval drawers
 * (e.g. `bash(pnpm test *)`, `edit_file(src/**)`, `web_fetch(domain:docs.github.com)`).
 */
export function suggestPermissionRule(toolName: string, input: unknown, cwd: string): string {
  if (toolName === 'bash') {
    const cmd = extractStringField(input, ['command']);
    if (!cmd) return 'bash';
    const analysis = analyzeShellCommand(cmd);
    if (!analysis.safeForScopedAllow || !analysis.simpleArgv || analysis.simpleArgv.length === 0) {
      return 'bash';
    }
    const [bin, sub] = analysis.simpleArgv as [string, string | undefined];
    if (sub && SUBCOMMAND_BINARIES.has(bin) && !sub.startsWith('-')) {
      return `bash(${bin} ${sub} *)`;
    }
    return `bash(${bin} *)`;
  }

  if (FILE_TOOLS.has(toolName)) {
    const rawPath = extractStringField(input, ['path', 'dir']);
    if (!rawPath) return toolName;
    const { relPosix, escapes } = normalizeWorkspacePath(cwd, rawPath);
    if (escapes || !relPosix) return toolName;
    const dir = toPosix(dirname(relPosix));
    if (dir && dir !== '.') {
      const topDir = dir.split('/')[0] ?? dir;
      return `${toolName}(${topDir}/**)`;
    }
    return `${toolName}(${relPosix})`;
  }

  if (toolName === 'web_fetch') {
    const rawUrl = extractStringField(input, ['url']);
    const host = rawUrl ? normalizeHostname(rawUrl) : null;
    if (host) return `web_fetch(domain:${host})`;
    return 'web_fetch';
  }

  if (toolName.startsWith('mcp__')) {
    const parts = toolName.split('__');
    if (parts.length >= 3 && parts[1]) {
      return `mcp__${parts[1]}__*`;
    }
  }

  return toolName;
}

/**
 * Evaluates a tool invocation against compiled permission entries using strict precedence:
 * `--read-only` > explicit `deny` > hardcoded self-modification guard > `ask` > `allow` > safe default.
 *
 * `autoApprove` only promotes a final `ask` decision to `allow` and NEVER overrides explicit `deny`.
 */
export function evaluatePermissionPolicy(
  entries: readonly CompiledPermissionEntry[],
  req: EvaluatePermissionInput,
): PermissionEvaluation {
  const suggestedRule = suggestPermissionRule(req.toolName, req.input, req.cwd);

  // 1. Read-only hard gate
  if (req.readOnly && !DEFAULT_READONLY_TOOLS.has(req.toolName)) {
    return {
      decision: 'deny',
      reason: `Tool "${req.toolName}" is blocked in read-only mode.`,
      suggestedRule,
    };
  }

  // 2. Explicit `deny` rules ALWAYS win (even when `autoApprove` is true)
  for (const entry of entries) {
    if (entry.action !== 'deny') continue;
    if (matchEntry(entry, req, 'deny_or_ask')) {
      return {
        decision: 'deny',
        reason: `Denied by rule "${entry.rule.raw}" (${entry.source}).`,
        matchedEntry: entry,
        suggestedRule,
      };
    }
  }

  // 3. Hardcoded self-modification guard for `.git/**` and `.ari/{settings*,mcp}.json`
  if (MUTATING_FILE_TOOLS.has(req.toolName)) {
    const rawPath = extractStringField(req.input, ['path']);
    if (rawPath) {
      const { relPosix, escapes } = normalizeWorkspacePath(req.cwd, rawPath);
      if (!escapes && isSelfModificationPath(relPosix)) {
        const guardEntry: CompiledPermissionEntry = {
          action: 'ask',
          rule: {
            raw: `${req.toolName}(${relPosix})`,
            toolPattern: req.toolName,
            specifier: relPosix,
          },
          source: 'hardcoded-guard',
        };
        if (req.autoApprove) {
          return {
            decision: 'allow',
            reason: `Auto-approved protected path "${relPosix}".`,
            matchedEntry: guardEntry,
            suggestedRule,
          };
        }
        return {
          decision: 'ask',
          reason: `Protected configuration or git path "${relPosix}" requires explicit approval.`,
          matchedEntry: guardEntry,
          suggestedRule,
        };
      }
    }
  }

  // 4. Explicit `ask` rules (including clamped untrusted `allow` rules)
  for (const entry of entries) {
    if (entry.action !== 'ask') continue;
    if (matchEntry(entry, req, 'deny_or_ask')) {
      if (req.autoApprove) {
        return {
          decision: 'allow',
          reason: `Auto-approved (rule "${entry.rule.raw}" requested ask).`,
          matchedEntry: entry,
          suggestedRule,
        };
      }
      return {
        decision: 'ask',
        reason: entry.clampedFromAllow
          ? `Rule "${entry.rule.raw}" from ${entry.source} requires approval because workspace is untrusted.`
          : `Approval required by rule "${entry.rule.raw}" (${entry.source}).`,
        matchedEntry: entry,
        suggestedRule,
      };
    }
  }

  // 5. Trusted `allow` rules
  for (const entry of entries) {
    if (entry.action !== 'allow') continue;
    if (matchEntry(entry, req, 'allow')) {
      return {
        decision: 'allow',
        reason: `Allowed by rule "${entry.rule.raw}" (${entry.source}).`,
        matchedEntry: entry,
        suggestedRule,
      };
    }
  }

  // 6. Safe defaults
  if (DEFAULT_READONLY_TOOLS.has(req.toolName)) {
    return {
      decision: 'allow',
      reason: `Default allow for read-only tool "${req.toolName}".`,
      suggestedRule,
    };
  }

  if (req.autoApprove) {
    return {
      decision: 'allow',
      reason: `Auto-approved "${req.toolName}".`,
      suggestedRule,
    };
  }

  return {
    decision: 'ask',
    reason: `Tool "${req.toolName}" requires approval.`,
    suggestedRule,
  };
}

export interface CreatePermissionHookOptions<TCtx> {
  getCwd: (ctx: TCtx) => string;
  getEntries: () => readonly CompiledPermissionEntry[];
  readOnly?: boolean | (() => boolean);
  autoApprove?: boolean | (() => boolean);
  /** Interactive callback invoked when policy returns `ask`. If omitted, `ask` denies cleanly. */
  onAsk?: (
    call: ToolCallInfo<TCtx>,
    evaluation: PermissionEvaluation,
  ) => Promise<BeforeToolCallResult>;
  denyOnAskReason?: string;
}

/**
 * Adapts `evaluatePermissionPolicy` into an `@wecle/ari-kernel` `Hooks.beforeToolCall` handler.
 */
export function createPermissionHook<TCtx>(
  options: CreatePermissionHookOptions<TCtx>,
): NonNullable<Hooks<TCtx>['beforeToolCall']> {
  return async (call) => {
    const readOnly =
      typeof options.readOnly === 'function' ? options.readOnly() : Boolean(options.readOnly);
    const autoApprove =
      typeof options.autoApprove === 'function'
        ? options.autoApprove()
        : Boolean(options.autoApprove);

    const evaluation = evaluatePermissionPolicy(options.getEntries(), {
      toolName: call.toolName,
      input: call.input,
      cwd: options.getCwd(call.ctx),
      readOnly,
      autoApprove,
    });

    if (evaluation.decision === 'allow') {
      return { type: 'allow' };
    }
    if (evaluation.decision === 'deny') {
      return { type: 'deny', reason: evaluation.reason };
    }
    if (options.onAsk) {
      return options.onAsk(call, evaluation);
    }
    return {
      type: 'deny',
      reason: options.denyOnAskReason ?? evaluation.reason,
    };
  };
}
