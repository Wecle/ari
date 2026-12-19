import { spawn } from 'node:child_process';
import type {
  AfterStepResult,
  AgentEvent,
  BeforeStopResult,
  BeforeToolCallResult,
  BeforeTurnInput,
  BeforeTurnResult,
  Hooks,
  PrepareStepState,
  StepInfo,
  StepPatch,
  ToolCallInfo,
  ToolResult,
} from '@wecle/ari-kernel';
import type { UIMessage } from 'ai';
import type { AriExternalHookRule, AriSettingsHooks, LoadedAriSettings } from './settings';

export const DEFAULT_EXTERNAL_HOOK_TIMEOUT_MS = 10_000;
export const MAX_EXTERNAL_HOOK_TIMEOUT_MS = 60_000;
export const MAX_EXTERNAL_HOOK_STDIO_BYTES = 64 * 1024;
const KILL_ESCALATION_MS = 500;

const SENSITIVE_HOOK_ENV_RE =
  /(?:^|_)(?:API_?KEY|ACCESS_?KEY|SECRET(?:_?KEY)?|TOKEN|PASSWORD|PASSWD|PRIVATE_?KEY|CREDENTIALS?|PAT|COOKIE|AUTH|AUTHORIZATION|BEARER|DSN|CONNECTION_STRING|DATABASE_URL|REDIS_URL|MONGODB_URI)$/i;

const LOOPBACK_HTTP_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export interface ExternalHookPayload {
  event: 'PreToolUse' | 'PostToolUse';
  toolName: string;
  input: unknown;
  output?: string;
  isError?: boolean;
  cwd: string;
  sessionId?: string;
}

export interface RunPreToolUseHooksOptions {
  rules: readonly AriExternalHookRule[];
  toolName: string;
  input: unknown;
  cwd: string;
  sessionId?: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

export interface RunPostToolUseHooksOptions {
  rules: readonly AriExternalHookRule[];
  toolName: string;
  input: unknown;
  output?: string;
  isError?: boolean;
  cwd: string;
  sessionId?: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

export interface CreateSettingsHooksAdapterOptions<TCtx> {
  /** Active external hooks object or dynamic getter (e.g. `settings.hooks` or `() => currentSettings.hooks`). */
  hooks?: AriSettingsHooks | undefined | ((ctx: TCtx) => AriSettingsHooks | undefined);
  /** Convenience alternative to `hooks`: pass `LoadedAriSettings` (or getter); only active `settings.hooks` run. */
  settings?:
    | Pick<LoadedAriSettings, 'hooks'>
    | undefined
    | ((ctx: TCtx) => Pick<LoadedAriSettings, 'hooks'> | undefined);
  /** Working directory string or context resolver (falls back to `ctx.cwd` or `process.cwd()`). */
  cwd?: string | ((ctx: TCtx) => string);
  /** Context working directory resolver. */
  getCwd?: (ctx: TCtx) => string;
  /** Optional session ID string or context resolver (falls back to `ctx.sessionId`). */
  sessionId?: string | ((ctx: TCtx) => string | undefined);
  /** Context session ID resolver. */
  getSessionId?: (ctx: TCtx) => string | undefined;
  /** Optional base environment override (scrubbed before command execution). */
  env?: NodeJS.ProcessEnv;
  /** Optional fetch implementation override for webhook tests. */
  fetchImpl?: typeof fetch;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

function clampHookTimeoutMs(timeoutMs: number | undefined): number {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return DEFAULT_EXTERNAL_HOOK_TIMEOUT_MS;
  }
  return Math.min(MAX_EXTERNAL_HOOK_TIMEOUT_MS, Math.max(1, Math.trunc(timeoutMs)));
}

/**
 * Matches a hook `matcher` pattern against `toolName`.
 * Supports `*` (or omitted/empty), exact name (`bash`), pipe alternatives (`write_file|edit_file`),
 * and wildcard globs (`mcp__*`).
 */
export function matchesHookTool(matcher: string | undefined, toolName: string): boolean {
  if (matcher === undefined) return true;
  const trimmed = matcher.trim();
  if (trimmed === '' || trimmed === '*') return true;

  const alternatives = trimmed
    .split('|')
    .map((part) => part.trim())
    .filter(Boolean);
  if (alternatives.length === 0) return false;

  for (const alt of alternatives) {
    if (alt === '*') return true;
    if (!alt.includes('*') && !alt.includes('?')) {
      if (alt === toolName) return true;
      continue;
    }
    let pattern = '^';
    for (let i = 0; i < alt.length; i += 1) {
      const ch = alt[i] as string;
      if (ch === '*') pattern += '.*';
      else if (ch === '?') pattern += '.';
      else pattern += escapeRegExp(ch);
    }
    pattern += '$';
    if (new RegExp(pattern).test(toolName)) return true;
  }
  return false;
}

/**
 * Scrubs sensitive credential variables (`*_API_KEY`, `*_TOKEN`, `*_SECRET`, `*_PASSWORD`,
 * `AUTHORIZATION`, etc.) from an environment dictionary before spawning external hook commands.
 */
export function scrubHookEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (SENSITIVE_HOOK_ENV_RE.test(key)) continue;
    clean[key] = value;
  }
  return clean;
}

/**
 * Validates that a webhook URL uses `https://` or loopback `http://` (`127.0.0.1`, `localhost`, `[::1]`)
 * so tool payloads are never transmitted in plaintext to remote hosts.
 */
export function isAllowedHookUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol === 'https:') {
    return Boolean(parsed.hostname);
  }
  if (parsed.protocol === 'http:') {
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    return LOOPBACK_HTTP_HOSTS.has(host);
  }
  return false;
}

interface CommandExecutionResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  timedOut: boolean;
  aborted: boolean;
  spawnError?: string;
}

function runHookShellCommand(options: {
  command: string;
  payloadJson: string;
  cwd: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<CommandExecutionResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({
      exitCode: null,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
      aborted: true,
    });
  }

  const isWin = process.platform === 'win32';
  const shell = isWin ? process.env.ComSpec || 'cmd.exe' : '/bin/sh';
  const shellArgs = isWin ? ['/d', '/s', '/c', options.command] : ['-c', options.command];

  return new Promise((resolveResult) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(shell, shellArgs, {
        cwd: options.cwd,
        env: scrubHookEnv(options.env ?? process.env),
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: !isWin,
      });
    } catch (error) {
      resolveResult({
        exitCode: null,
        stdout: '',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
        aborted: false,
        spawnError: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (exitCode: number | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener('abort', onAbort);
      resolveResult({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        stdoutTruncated,
        stderrTruncated,
        timedOut,
        aborted,
        ...(spawnError ? { spawnError } : {}),
      });
    };

    child.stdin?.on('error', () => {
      // Ignore EPIPE when a hook command exits before consuming stdin.
    });
    try {
      child.stdin?.end(options.payloadJson, 'utf8');
    } catch {
      // Ignore write failures on early child termination.
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      const remaining = MAX_EXTERNAL_HOOK_STDIO_BYTES - stdoutBytes;
      if (remaining <= 0) {
        stdoutTruncated = true;
        return;
      }
      if (chunk.length > remaining) {
        stdoutChunks.push(chunk.subarray(0, remaining));
        stdoutBytes += remaining;
        stdoutTruncated = true;
      } else {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      const remaining = MAX_EXTERNAL_HOOK_STDIO_BYTES - stderrBytes;
      if (remaining <= 0) {
        stderrTruncated = true;
        return;
      }
      if (chunk.length > remaining) {
        stderrChunks.push(chunk.subarray(0, remaining));
        stderrBytes += remaining;
        stderrTruncated = true;
      } else {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });

    const terminateProcessGroup = () => {
      if (settled) return;
      const pid = child.pid;
      if (isWin && pid) {
        const killer = spawn('taskkill', ['/F', '/T', '/PID', String(pid)], {
          stdio: 'ignore',
        });
        killer.on('error', () => {});
      } else if (!isWin && pid) {
        try {
          process.kill(-pid, 'SIGTERM');
        } catch {
          child.kill('SIGTERM');
        }
      } else {
        child.kill('SIGTERM');
      }

      if (!killTimer) {
        killTimer = setTimeout(() => {
          if (!isWin && pid) {
            try {
              process.kill(-pid, 'SIGKILL');
            } catch {
              child.kill('SIGKILL');
            }
          } else {
            child.kill('SIGKILL');
          }
          child.stdin?.destroy();
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(null);
        }, KILL_ESCALATION_MS);
        killTimer.unref?.();
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminateProcessGroup();
    }, options.timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      aborted = true;
      terminateProcessGroup();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    child.once('error', (err) => finish(null, err.message));
    child.once('close', (code) => finish(code));
  });
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      return {
        text: Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8'),
        truncated: true,
      };
    }
    return { text, truncated: false };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated };
}

function evaluatePreToolJsonDecision(
  parsed: Record<string, unknown>,
  defaultDenyReason: string,
): BeforeToolCallResult {
  if (parsed.decision === 'deny') {
    const reason =
      typeof parsed.reason === 'string' && parsed.reason.trim() !== ''
        ? parsed.reason.trim()
        : defaultDenyReason;
    return { type: 'deny', reason };
  }
  if (parsed.decision !== undefined && parsed.decision !== 'allow') {
    return {
      type: 'deny',
      reason: `PreToolUse hook returned unsupported decision "${String(parsed.decision)}".`,
    };
  }
  if (isPlainObject(parsed.updatedInput)) {
    return { type: 'modify', input: parsed.updatedInput };
  }
  if (parsed.updatedInput !== undefined) {
    return {
      type: 'deny',
      reason: 'PreToolUse hook returned non-object "updatedInput".',
    };
  }
  return { type: 'allow' };
}

async function executePreToolWebhook(options: {
  url: string;
  headers?: Record<string, string>;
  payloadJson: string;
  timeoutMs: number;
  signal?: AbortSignal;
  fetchImpl: typeof fetch;
}): Promise<BeforeToolCallResult> {
  if (!isAllowedHookUrl(options.url)) {
    return {
      type: 'deny',
      reason:
        'PreToolUse webhook URL rejected: only https:// or loopback http:// (127.0.0.1, localhost, [::1]) is permitted.',
    };
  }

  const timeoutSignal = AbortSignal.timeout(options.timeoutMs);
  const combinedSignal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  let response: Response;
  try {
    response = await options.fetchImpl(options.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(options.headers ?? {}),
      },
      body: options.payloadJson,
      signal: combinedSignal,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      type: 'deny',
      reason: `PreToolUse webhook failed: ${detail}`,
    };
  }

  let bodyRes: { text: string; truncated: boolean };
  try {
    bodyRes = await readBoundedResponseText(response, MAX_EXTERNAL_HOOK_STDIO_BYTES);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      type: 'deny',
      reason: `PreToolUse webhook response read failed: ${detail}`,
    };
  }

  const trimmed = bodyRes.text.trim();
  if (!response.ok) {
    if (trimmed.startsWith('{') && !bodyRes.truncated) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isPlainObject(parsed) && typeof parsed.reason === 'string' && parsed.reason.trim()) {
          return { type: 'deny', reason: parsed.reason.trim() };
        }
      } catch {
        // Fall through to HTTP status message.
      }
    }
    return {
      type: 'deny',
      reason: `PreToolUse webhook failed with HTTP ${response.status}${trimmed ? `: ${trimmed.slice(0, 200)}` : '.'}`,
    };
  }

  if (!trimmed) {
    return { type: 'allow' };
  }
  if (bodyRes.truncated) {
    return {
      type: 'deny',
      reason: 'PreToolUse webhook response exceeded 64 KiB limit.',
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      type: 'deny',
      reason: 'PreToolUse webhook returned invalid JSON.',
    };
  }
  if (!isPlainObject(parsed)) {
    return {
      type: 'deny',
      reason: 'PreToolUse webhook response must be a JSON object.',
    };
  }
  return evaluatePreToolJsonDecision(parsed, 'Blocked by PreToolUse webhook.');
}

/**
 * Runs matching external `PreToolUse` hooks sequentially in deterministic rule order.
 * Fails closed (`deny`) on exit 2, any other non-zero exit code, timeout, disallowed URL, or webhook error.
 */
export async function runPreToolUseHooks(
  options: RunPreToolUseHooksOptions,
): Promise<BeforeToolCallResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  let currentInput = options.input;
  let modified = false;

  for (const rule of options.rules) {
    if (!matchesHookTool(rule.matcher, options.toolName)) continue;
    const timeoutMs = clampHookTimeoutMs(rule.timeoutMs);

    if (rule.command) {
      const payload: ExternalHookPayload = {
        event: 'PreToolUse',
        toolName: options.toolName,
        input: currentInput,
        cwd: options.cwd,
        ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      };
      const execRes = await runHookShellCommand({
        command: rule.command,
        payloadJson: JSON.stringify(payload),
        cwd: options.cwd,
        timeoutMs,
        ...(options.env ? { env: options.env } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });

      if (execRes.aborted) {
        return { type: 'deny', reason: 'PreToolUse hook aborted.' };
      }
      if (execRes.timedOut) {
        return {
          type: 'deny',
          reason: `PreToolUse hook timed out after ${timeoutMs}ms.`,
        };
      }
      if (execRes.spawnError) {
        return {
          type: 'deny',
          reason: `PreToolUse hook failed to start: ${execRes.spawnError}`,
        };
      }
      if (execRes.exitCode === 2) {
        const reason =
          execRes.stderr.trim() || execRes.stdout.trim() || 'Blocked by PreToolUse hook.';
        return { type: 'deny', reason };
      }
      if (execRes.exitCode !== 0) {
        const detail = execRes.stderr.trim() || execRes.stdout.trim();
        return {
          type: 'deny',
          reason: `PreToolUse hook failed with exit code ${execRes.exitCode ?? 'signal'}${detail ? `: ${detail}` : '.'}`,
        };
      }

      const trimmedStdout = execRes.stdout.trim();
      if (trimmedStdout) {
        if (execRes.stdoutTruncated && trimmedStdout.startsWith('{')) {
          return {
            type: 'deny',
            reason: 'PreToolUse hook JSON stdout exceeded 64 KiB limit.',
          };
        }
        if (trimmedStdout.startsWith('{')) {
          try {
            const parsed: unknown = JSON.parse(trimmedStdout);
            if (isPlainObject(parsed)) {
              const decision = evaluatePreToolJsonDecision(parsed, 'Blocked by PreToolUse hook.');
              if (decision.type === 'deny') return decision;
              if (decision.type === 'modify') {
                currentInput = decision.input;
                modified = true;
              }
            }
          } catch {
            // Non-JSON informational stdout on exit 0 is permitted.
          }
        }
      }
    }

    if (rule.url) {
      const payload: ExternalHookPayload = {
        event: 'PreToolUse',
        toolName: options.toolName,
        input: currentInput,
        cwd: options.cwd,
        ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      };
      const webhookDecision = await executePreToolWebhook({
        url: rule.url,
        ...(rule.headers ? { headers: rule.headers } : {}),
        payloadJson: JSON.stringify(payload),
        timeoutMs,
        ...(options.signal ? { signal: options.signal } : {}),
        fetchImpl,
      });
      if (webhookDecision.type === 'deny') return webhookDecision;
      if (webhookDecision.type === 'modify') {
        currentInput = webhookDecision.input;
        modified = true;
      }
    }
  }

  return modified ? { type: 'modify', input: currentInput } : { type: 'allow' };
}

/**
 * Runs matching external `PostToolUse` hooks best-effort after tool execution.
 * Returns an optional feedback notice string when a hook emits `{ appendNotice: string }` or exits `2` with `stderr`.
 */
export async function runPostToolUseHooks(
  options: RunPostToolUseHooksOptions,
): Promise<string | undefined> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const notices: string[] = [];

  const payload: ExternalHookPayload = {
    event: 'PostToolUse',
    toolName: options.toolName,
    input: options.input,
    ...(options.output !== undefined ? { output: options.output } : {}),
    ...(options.isError !== undefined ? { isError: options.isError } : {}),
    cwd: options.cwd,
    ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
  };
  const payloadJson = JSON.stringify(payload);

  for (const rule of options.rules) {
    if (!matchesHookTool(rule.matcher, options.toolName)) continue;
    if (options.signal?.aborted) break;
    const timeoutMs = clampHookTimeoutMs(rule.timeoutMs);

    if (rule.command) {
      const execRes = await runHookShellCommand({
        command: rule.command,
        payloadJson,
        cwd: options.cwd,
        timeoutMs,
        ...(options.env ? { env: options.env } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      }).catch(() => null);

      if (execRes && !execRes.timedOut && !execRes.aborted && !execRes.spawnError) {
        const trimmedStdout = execRes.stdout.trim();
        let extractedFromJson = false;
        if (trimmedStdout.startsWith('{') && !execRes.stdoutTruncated) {
          try {
            const parsed: unknown = JSON.parse(trimmedStdout);
            if (
              isPlainObject(parsed) &&
              typeof parsed.appendNotice === 'string' &&
              parsed.appendNotice.trim() !== ''
            ) {
              notices.push(parsed.appendNotice.trim());
              extractedFromJson = true;
            }
          } catch {
            // Best-effort ignore malformed stdout.
          }
        }
        if (!extractedFromJson && execRes.exitCode === 2) {
          const stderrNotice = execRes.stderr.trim();
          if (stderrNotice) {
            notices.push(stderrNotice);
          }
        }
      }
    }

    if (rule.url && isAllowedHookUrl(rule.url)) {
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const combinedSignal = options.signal
        ? AbortSignal.any([options.signal, timeoutSignal])
        : timeoutSignal;
      try {
        const response = await fetchImpl(rule.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(rule.headers ?? {}),
          },
          body: payloadJson,
          signal: combinedSignal,
        });
        if (response.ok) {
          const bodyRes = await readBoundedResponseText(response, MAX_EXTERNAL_HOOK_STDIO_BYTES);
          const trimmed = bodyRes.text.trim();
          if (trimmed.startsWith('{') && !bodyRes.truncated) {
            const parsed: unknown = JSON.parse(trimmed);
            if (
              isPlainObject(parsed) &&
              typeof parsed.appendNotice === 'string' &&
              parsed.appendNotice.trim() !== ''
            ) {
              notices.push(parsed.appendNotice.trim());
            }
          }
        }
      } catch {
        // PostToolUse webhooks are strictly best-effort.
      }
    }
  }

  return notices.length > 0 ? notices.join('\n') : undefined;
}

function resolveAdapterHooks<TCtx>(
  options: CreateSettingsHooksAdapterOptions<TCtx>,
  ctx: TCtx,
): AriSettingsHooks | undefined {
  if (options.hooks !== undefined) {
    return typeof options.hooks === 'function' ? options.hooks(ctx) : options.hooks;
  }
  if (options.settings !== undefined) {
    const loaded =
      typeof options.settings === 'function' ? options.settings(ctx) : options.settings;
    return loaded?.hooks;
  }
  return undefined;
}

function resolveAdapterCwd<TCtx>(
  options: CreateSettingsHooksAdapterOptions<TCtx>,
  ctx: TCtx,
): string {
  if (options.getCwd) return options.getCwd(ctx);
  if (typeof options.cwd === 'function') return options.cwd(ctx);
  if (typeof options.cwd === 'string' && options.cwd.trim() !== '') return options.cwd;
  if (isPlainObject(ctx) && typeof ctx.cwd === 'string' && ctx.cwd.trim() !== '') {
    return ctx.cwd;
  }
  return process.cwd();
}

function resolveAdapterSessionId<TCtx>(
  options: CreateSettingsHooksAdapterOptions<TCtx>,
  ctx: TCtx,
): string | undefined {
  if (options.getSessionId) return options.getSessionId(ctx);
  if (typeof options.sessionId === 'function') return options.sessionId(ctx);
  if (typeof options.sessionId === 'string' && options.sessionId.trim() !== '') {
    return options.sessionId;
  }
  if (isPlainObject(ctx) && typeof ctx.sessionId === 'string' && ctx.sessionId.trim() !== '') {
    return ctx.sessionId;
  }
  return undefined;
}

/**
 * Adapts active `.ari/settings.json` external `PreToolUse` / `PostToolUse` hooks into `@wecle/ari-kernel` `Hooks<TCtx>`.
 */
export function createSettingsHooksAdapter<TCtx>(
  options: CreateSettingsHooksAdapterOptions<TCtx>,
): Hooks<TCtx> {
  return {
    async beforeToolCall(call: ToolCallInfo<TCtx>): Promise<BeforeToolCallResult> {
      const activeHooks = resolveAdapterHooks(options, call.ctx);
      const rules = activeHooks?.preToolUse ?? [];
      if (rules.length === 0) return { type: 'allow' };
      const sessionId = resolveAdapterSessionId(options, call.ctx);
      return runPreToolUseHooks({
        rules,
        toolName: call.toolName,
        input: call.input,
        cwd: resolveAdapterCwd(options, call.ctx),
        ...(sessionId !== undefined ? { sessionId } : {}),
        signal: call.signal,
        ...(options.env ? { env: options.env } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
    },
    async afterToolCall(
      call: ToolCallInfo<TCtx>,
      result: ToolResult,
    ): Promise<ToolResult | undefined> {
      const activeHooks = resolveAdapterHooks(options, call.ctx);
      const rules = activeHooks?.postToolUse ?? [];
      if (rules.length === 0) return undefined;
      const sessionId = resolveAdapterSessionId(options, call.ctx);
      const notice = await runPostToolUseHooks({
        rules,
        toolName: call.toolName,
        input: call.input,
        output: result.content,
        isError: result.isError === true,
        cwd: resolveAdapterCwd(options, call.ctx),
        ...(sessionId !== undefined ? { sessionId } : {}),
        signal: call.signal,
        ...(options.env ? { env: options.env } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
      if (!notice) return undefined;
      const formattedNotice = `[PostToolUse hook notice]\n${notice}`;
      return {
        ...result,
        content: result.content ? `${result.content}\n\n${formattedNotice}` : formattedNotice,
      };
    },
  };
}

/**
 * Deterministically composes multiple `@wecle/ari-kernel` `Hooks<TCtx>` instances in order
 * (e.g. chaining permission evaluation with external `PreToolUse` / `PostToolUse` hooks).
 *
 * Only attaches hook methods defined by at least one input `Hooks<TCtx>` so unused kernel hook phases
 * retain their zero-clone fast path.
 */
export function composeHooks<TCtx>(
  ...hooksList: (Hooks<TCtx> | undefined | null | false)[]
): Hooks<TCtx> {
  const active = hooksList.filter((h): h is Hooks<TCtx> => Boolean(h));
  if (active.length === 0) return {};
  if (active.length === 1) return active[0] as Hooks<TCtx>;

  const beforeTurnFns = active
    .filter(
      (h): h is Hooks<TCtx> & { beforeTurn: NonNullable<Hooks<TCtx>['beforeTurn']> } =>
        typeof h.beforeTurn === 'function',
    )
    .map((h) => h.beforeTurn.bind(h));

  const prepareStepFns = active
    .filter(
      (h): h is Hooks<TCtx> & { prepareStep: NonNullable<Hooks<TCtx>['prepareStep']> } =>
        typeof h.prepareStep === 'function',
    )
    .map((h) => h.prepareStep.bind(h));

  const beforeToolFns = active
    .filter(
      (h): h is Hooks<TCtx> & { beforeToolCall: NonNullable<Hooks<TCtx>['beforeToolCall']> } =>
        typeof h.beforeToolCall === 'function',
    )
    .map((h) => h.beforeToolCall.bind(h));

  const afterToolFns = active
    .filter(
      (h): h is Hooks<TCtx> & { afterToolCall: NonNullable<Hooks<TCtx>['afterToolCall']> } =>
        typeof h.afterToolCall === 'function',
    )
    .map((h) => h.afterToolCall.bind(h));

  const afterStepFns = active
    .filter(
      (h): h is Hooks<TCtx> & { afterStep: NonNullable<Hooks<TCtx>['afterStep']> } =>
        typeof h.afterStep === 'function',
    )
    .map((h) => h.afterStep.bind(h));

  const beforeStopFns = active
    .filter(
      (h): h is Hooks<TCtx> & { beforeStop: NonNullable<Hooks<TCtx>['beforeStop']> } =>
        typeof h.beforeStop === 'function',
    )
    .map((h) => h.beforeStop.bind(h));

  const onEventFns = active
    .filter(
      (h): h is Hooks<TCtx> & { onEvent: NonNullable<Hooks<TCtx>['onEvent']> } =>
        typeof h.onEvent === 'function',
    )
    .map((h) => h.onEvent.bind(h));

  const composed: Hooks<TCtx> = {};

  if (beforeTurnFns.length > 0) {
    composed.beforeTurn = async (input: BeforeTurnInput<TCtx>): Promise<BeforeTurnResult> => {
      let currentUserMessage = input.userMessage;
      let rewrittenParts: UIMessage['parts'] | undefined;
      for (const fn of beforeTurnFns) {
        const res = await fn({ ...input, userMessage: currentUserMessage });
        if (!res || res.type === 'allow') continue;
        if (res.type === 'block') return res;
        if (res.type === 'rewrite') {
          rewrittenParts = res.parts;
          currentUserMessage = { ...currentUserMessage, parts: res.parts };
        }
      }
      return rewrittenParts ? { type: 'rewrite', parts: rewrittenParts } : { type: 'allow' };
    };
  }

  if (prepareStepFns.length > 0) {
    composed.prepareStep = async (
      state: PrepareStepState<TCtx>,
    ): Promise<StepPatch | undefined> => {
      let anyPatch = false;
      const messages: string[] = [];
      const userMessages: NonNullable<StepPatch['userMessages']> = [];
      let currentTools = state.tools;
      let toolsOverride: string[] | undefined;
      let modelOverride: StepPatch['model'];
      let modelLabelOverride: StepPatch['modelLabel'];
      let providerOptionsOverride: StepPatch['providerOptions'];

      for (const fn of prepareStepFns) {
        const patch = await fn({ ...state, tools: currentTools });
        if (!patch) continue;
        anyPatch = true;
        if (patch.messages?.length) messages.push(...patch.messages);
        if (patch.userMessages?.length) userMessages.push(...patch.userMessages);
        if (patch.tools !== undefined) {
          toolsOverride = patch.tools;
          currentTools = patch.tools;
        }
        if (patch.model !== undefined) {
          modelOverride = patch.model;
          modelLabelOverride = patch.modelLabel;
        } else if (patch.modelLabel !== undefined) {
          modelLabelOverride = patch.modelLabel;
        }
        if (patch.providerOptions !== undefined) {
          providerOptionsOverride = {
            ...(providerOptionsOverride ?? {}),
            ...patch.providerOptions,
          };
        }
      }

      if (!anyPatch) return undefined;
      return {
        ...(messages.length > 0 ? { messages } : {}),
        ...(userMessages.length > 0 ? { userMessages } : {}),
        ...(toolsOverride !== undefined ? { tools: toolsOverride } : {}),
        ...(modelOverride !== undefined ? { model: modelOverride } : {}),
        ...(modelLabelOverride !== undefined ? { modelLabel: modelLabelOverride } : {}),
        ...(providerOptionsOverride !== undefined
          ? { providerOptions: providerOptionsOverride }
          : {}),
      };
    };
  }

  if (beforeToolFns.length > 0) {
    composed.beforeToolCall = async (call: ToolCallInfo<TCtx>): Promise<BeforeToolCallResult> => {
      let currentInput = call.input;
      let modified = false;
      for (const fn of beforeToolFns) {
        const res = await fn({ ...call, input: currentInput });
        if (!res || res.type === 'allow') continue;
        if (res.type === 'deny') return res;
        if (res.type === 'modify') {
          currentInput = res.input;
          modified = true;
        }
      }
      return modified ? { type: 'modify', input: currentInput } : { type: 'allow' };
    };
  }

  if (afterToolFns.length > 0) {
    composed.afterToolCall = async (
      call: ToolCallInfo<TCtx>,
      result: ToolResult,
    ): Promise<ToolResult | undefined> => {
      let currentResult = result;
      let changed = false;
      for (const fn of afterToolFns) {
        const next = await fn(call, currentResult);
        if (next !== undefined) {
          currentResult = next;
          changed = true;
        }
      }
      return changed ? currentResult : undefined;
    };
  }

  if (afterStepFns.length > 0) {
    composed.afterStep = async (step: StepInfo<TCtx>): Promise<AfterStepResult | undefined> => {
      for (const fn of afterStepFns) {
        const res = await fn(step);
        if (res?.type === 'block') return res;
      }
      return undefined;
    };
  }

  if (beforeStopFns.length > 0) {
    composed.beforeStop = async (step: StepInfo<TCtx>): Promise<BeforeStopResult | undefined> => {
      for (const fn of beforeStopFns) {
        const res = await fn(step);
        if (res !== undefined) return res;
      }
      return undefined;
    };
  }

  if (onEventFns.length > 0) {
    composed.onEvent = async (event: AgentEvent): Promise<void> => {
      for (const fn of onEventFns) {
        await fn(event);
      }
    };
  }

  return composed;
}
