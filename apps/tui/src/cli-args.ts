import { type AriConfig, getEffectiveProvider } from '@wecle/ari-runtime/auth';

export type OutputFormat = 'text' | 'json';

export type ParsedCliCommand =
  | { kind: 'help' }
  | { kind: 'version' }
  | { kind: 'auth' }
  | { kind: 'login'; providerId?: string }
  | { kind: 'logout'; providerId?: string }
  | {
      kind: 'print';
      prompt?: string;
      outputFormat: OutputFormat;
      model?: string;
      sessionId?: string;
      cwd?: string;
      autoApprove: boolean;
      readOnly: boolean;
    }
  | {
      kind: 'interactive';
      resumeSessionId?: string;
      model?: string;
      cwd?: string;
      autoApprove: boolean;
      readOnly: boolean;
    }
  | {
      kind: 'serve';
      port?: number;
      host?: string;
      cwd?: string;
      readOnly: boolean;
      autoApprove: boolean;
    }
  | {
      kind: 'acp';
      cwd?: string;
      model?: string;
      readOnly: boolean;
      autoApprove: boolean;
    };

export type ParseCliResult = { ok: true; command: ParsedCliCommand } | { ok: false; error: string };

const SUBCOMMANDS = new Set(['auth', 'status', 'login', 'logout', 'resume', 'serve', 'acp']);

function takeOptionValue(
  argv: readonly string[],
  index: number,
  flag: string,
  inlineValue: string | undefined,
): { ok: true; value: string; nextIndex: number } | { ok: false; error: string } {
  if (inlineValue !== undefined) {
    return { ok: true, value: inlineValue, nextIndex: index };
  }
  const next = argv[index + 1];
  if (next === undefined || next.startsWith('-')) {
    return { ok: false, error: `Missing value for option "${flag}".` };
  }
  return { ok: true, value: next, nextIndex: index + 1 };
}

/**
 * Parses `ari` CLI arguments while keeping full backwards compatibility with
 * `ari`, `ari auth`, `ari status`, `ari login [provider]`, `ari logout [provider]`,
 * and `ari resume <id>`.
 */
export function parseCliArgs(argv: readonly string[]): ParseCliResult {
  let printMode = false;
  let outputFormat: OutputFormat = 'text';
  let model: string | undefined;
  let sessionId: string | undefined;
  let port: number | undefined;
  let host: string | undefined;
  let cwd: string | undefined;
  let autoApprove = false;
  let readOnly = false;
  const positionals: string[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i] as string;

    if (afterDoubleDash) {
      positionals.push(raw);
      continue;
    }

    if (raw === '--') {
      afterDoubleDash = true;
      continue;
    }

    if (raw === '-h' || raw === '--help') {
      return { ok: true, command: { kind: 'help' } };
    }
    if (raw === '-v' || raw === '--version') {
      return { ok: true, command: { kind: 'version' } };
    }

    if (raw === '-p' || raw === '--print') {
      printMode = true;
      continue;
    }
    if (raw.startsWith('--print=')) {
      printMode = true;
      positionals.push(raw.slice('--print='.length));
      continue;
    }
    if (raw.startsWith('-p=')) {
      printMode = true;
      positionals.push(raw.slice('-p='.length));
      continue;
    }

    if (raw === '--auto-approve') {
      autoApprove = true;
      continue;
    }
    if (raw === '--read-only') {
      readOnly = true;
      continue;
    }

    if (raw === '--output-format' || raw.startsWith('--output-format=')) {
      const inline = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : undefined;
      const taken = takeOptionValue(argv, i, '--output-format', inline);
      if (!taken.ok) return taken;
      if (taken.value !== 'text' && taken.value !== 'json') {
        return {
          ok: false,
          error: `Invalid --output-format "${taken.value}". Expected "text" or "json".`,
        };
      }
      outputFormat = taken.value;
      i = taken.nextIndex;
      continue;
    }

    if (raw === '-m' || raw === '--model' || raw.startsWith('--model=')) {
      const inline = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : undefined;
      const taken = takeOptionValue(argv, i, '--model', inline);
      if (!taken.ok) return taken;
      model = taken.value;
      i = taken.nextIndex;
      continue;
    }

    if (raw === '-s' || raw === '--session' || raw.startsWith('--session=')) {
      const inline = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : undefined;
      const taken = takeOptionValue(argv, i, '--session', inline);
      if (!taken.ok) return taken;
      sessionId = taken.value;
      i = taken.nextIndex;
      continue;
    }

    if (raw === '--port' || raw.startsWith('--port=')) {
      const inline = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : undefined;
      const taken = takeOptionValue(argv, i, '--port', inline);
      if (!taken.ok) return taken;
      if (!/^\d+$/.test(taken.value)) {
        return {
          ok: false,
          error: `Invalid --port "${taken.value}". Expected an integer between 0 and 65535.`,
        };
      }
      const parsedPort = Number.parseInt(taken.value, 10);
      if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65_535) {
        return {
          ok: false,
          error: `Invalid --port "${taken.value}". Expected an integer between 0 and 65535.`,
        };
      }
      port = parsedPort;
      i = taken.nextIndex;
      continue;
    }

    if (raw === '--host' || raw.startsWith('--host=')) {
      const inline = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : undefined;
      const taken = takeOptionValue(argv, i, '--host', inline);
      if (!taken.ok) return taken;
      const trimmedHost = taken.value.trim();
      if (!trimmedHost) {
        return { ok: false, error: 'Option "--host" requires a non-empty host address.' };
      }
      host = trimmedHost;
      i = taken.nextIndex;
      continue;
    }

    if (raw === '-C' || raw === '--cwd' || raw.startsWith('--cwd=')) {
      const inline = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : undefined;
      const taken = takeOptionValue(argv, i, '--cwd', inline);
      if (!taken.ok) return taken;
      const trimmedCwd = taken.value.trim();
      if (!trimmedCwd) {
        return { ok: false, error: 'Option "--cwd" requires a non-empty directory path.' };
      }
      cwd = trimmedCwd;
      i = taken.nextIndex;
      continue;
    }

    if (raw.startsWith('-') && raw !== '-') {
      return { ok: false, error: `Unknown option "${raw}". Run "ari --help" for usage.` };
    }

    positionals.push(raw);
  }

  if (printMode) {
    if (port !== undefined || host !== undefined) {
      return { ok: false, error: '--port and --host are only supported with "ari serve".' };
    }
    const prompt = positionals.length > 0 ? positionals.join(' ') : undefined;
    return {
      ok: true,
      command: {
        kind: 'print',
        ...(prompt !== undefined ? { prompt } : {}),
        outputFormat,
        ...(model ? { model } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(cwd ? { cwd } : {}),
        autoApprove,
        readOnly,
      },
    };
  }

  const first = positionals[0];
  if (first !== 'serve' && (port !== undefined || host !== undefined)) {
    return { ok: false, error: '--port and --host are only supported with "ari serve".' };
  }

  if (first && SUBCOMMANDS.has(first)) {
    if (first === 'serve') {
      if (positionals.length > 1) {
        return {
          ok: false,
          error: `Unexpected argument "${positionals[1]}" for "ari serve".`,
        };
      }
      return {
        ok: true,
        command: {
          kind: 'serve',
          ...(port !== undefined ? { port } : {}),
          ...(host ? { host } : {}),
          ...(cwd ? { cwd } : {}),
          readOnly,
          autoApprove,
        },
      };
    }
    if (first === 'acp') {
      if (positionals.length > 1) {
        return {
          ok: false,
          error: `Unexpected argument "${positionals[1]}" for "ari acp".`,
        };
      }
      return {
        ok: true,
        command: {
          kind: 'acp',
          ...(cwd ? { cwd } : {}),
          ...(model ? { model } : {}),
          readOnly,
          autoApprove,
        },
      };
    }
    if (first === 'auth' || first === 'status') {
      return { ok: true, command: { kind: 'auth' } };
    }
    if (first === 'login') {
      return {
        ok: true,
        command: { kind: 'login', ...(positionals[1] ? { providerId: positionals[1] } : {}) },
      };
    }
    if (first === 'logout') {
      return {
        ok: true,
        command: { kind: 'logout', ...(positionals[1] ? { providerId: positionals[1] } : {}) },
      };
    }
    if (first === 'resume') {
      const id = positionals[1] ?? sessionId;
      if (!id) {
        return { ok: false, error: 'Usage: ari resume <session-id>' };
      }
      return {
        ok: true,
        command: {
          kind: 'interactive',
          resumeSessionId: id,
          ...(model ? { model } : {}),
          ...(cwd ? { cwd } : {}),
          autoApprove,
          readOnly,
        },
      };
    }
  }

  if (positionals.length > 0) {
    return {
      ok: false,
      error: `Unexpected argument "${positionals[0]}". Use "ari -p \\"${positionals.join(' ')}\\"" for non-interactive print mode, or run "ari --help".`,
    };
  }

  return {
    ok: true,
    command: {
      kind: 'interactive',
      ...(sessionId ? { resumeSessionId: sessionId } : {}),
      ...(model ? { model } : {}),
      ...(cwd ? { cwd } : {}),
      autoApprove,
      readOnly,
    },
  };
}

/**
 * Splits `--model <provider/model | model>` without breaking multi-slash OpenRouter model IDs
 * such as `openrouter/anthropic/claude-sonnet-4`.
 */
export function parseModelOverride(
  raw: string,
  config: AriConfig,
): { providerId?: string; modelId: string } {
  const trimmed = raw.trim();
  const slash = trimmed.indexOf('/');
  if (slash <= 0) {
    return { modelId: trimmed };
  }
  const head = trimmed.slice(0, slash);
  const tail = trimmed.slice(slash + 1);
  if (getEffectiveProvider(head, config)) {
    return { providerId: head, modelId: tail };
  }
  // Treat explicit `unknown/model` as explicit provider so caller reports an accurate unknown-provider error.
  return { providerId: head, modelId: tail };
}

export function formatCliHelp(version: string): string {
  return [
    `Ari CLI v${version} — Terminal AI coding assistant`,
    '',
    'Usage:',
    '  ari                                Launch full-screen interactive TUI',
    '  ari -p "<prompt>" [options]        Non-interactive single-turn print / pipe mode',
    '  git diff | ari -p "review this"    Pipe stdin context into non-interactive mode',
    '  ari serve [options]                Launch Ari Web & HTTP/SSE workspace daemon',
    '  ari acp [options]                  Launch ACP v1 JSON-RPC 2.0 stdio server (Paseo / Zed)',
    '  ari resume <session-id>            Resume a saved JSONL session in the TUI',
    '  ari login [provider]               Configure API key or OAuth credentials',
    '  ari logout [provider]              Remove stored credentials for a provider',
    '  ari auth | status                  Show configured providers & masked credentials',
    '',
    'Options:',
    '  -p, --print [prompt]               Run one non-interactive turn and exit',
    '  --output-format <text|json>        Output format for -p mode (default: text)',
    '  -m, --model <provider/model>       Override provider/model for this invocation',
    '  -s, --session <id>                 Use or resume a specific JSONL session ID',
    '  -C, --cwd <dir>                    Working directory for workspace tools & rules',
    '  --port <n>                         HTTP listen port for `ari serve` (default: 3456)',
    '  --host <addr>                      HTTP listen address for `ari serve` (default: 127.0.0.1)',
    '  --auto-approve                     Allow mutating & MCP tools without interactive prompts',
    '  --read-only                        Mount only read-only workspace tools (overrides --auto-approve)',
    '  -h, --help                         Show this help message',
    '  -v, --version                      Print version',
    '',
    'Exit codes (-p mode):',
    '  0   Completed cleanly',
    '  1   Turn error / budget / step limit / loop / hook blocked',
    '  2   Invalid CLI arguments or invalid/empty stdin input',
    '  3   Missing credentials or provider auth failure',
    '  130 Aborted (SIGINT)',
  ].join('\n');
}
