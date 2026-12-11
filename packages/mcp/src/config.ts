import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export interface McpStdioServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  disabled?: boolean;
  timeoutMs?: number;
}

export interface McpRemoteServerConfig {
  url: string;
  transport?: 'streamable-http' | 'sse' | 'http';
  headers?: Record<string, string>;
  disabled?: boolean;
  timeoutMs?: number;
}

export type McpServerConfig = McpStdioServerConfig | McpRemoteServerConfig;

export interface McpConfigFile {
  mcpServers: Record<string, McpServerConfig>;
}

export function isRemoteServerConfig(config: McpServerConfig): config is McpRemoteServerConfig {
  return 'url' in config && typeof config.url === 'string';
}

export function interpolateEnv(
  text: string,
  env: Record<string, string | undefined> = process.env,
): string {
  return text.replace(
    /\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g,
    (_match, name: string) => env[name] ?? '',
  );
}

export function expandServerEnv(
  record: Record<string, string> | undefined,
  env: Record<string, string | undefined> = process.env,
): Record<string, string> | undefined {
  if (!record) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) {
    out[k] = interpolateEnv(v, env);
  }
  return out;
}

async function readMcpJsonFile(filePath: string): Promise<Record<string, McpServerConfig>> {
  const raw = await readFile(filePath, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (raw === null || raw.trim() === '') return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Invalid MCP config "${filePath}": expected a JSON object`);
  }
  const servers = (parsed as { mcpServers?: unknown }).mcpServers;
  if (servers === undefined) return {};
  if (typeof servers !== 'object' || servers === null || Array.isArray(servers)) {
    throw new Error(`Invalid MCP config "${filePath}": "mcpServers" must be an object`);
  }
  const out: Record<string, McpServerConfig> = {};
  for (const [name, entry] of Object.entries(servers as Record<string, unknown>)) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    if (typeof obj.command === 'string' && obj.command.trim()) {
      out[name] = {
        command: obj.command.trim(),
        ...(Array.isArray(obj.args) ? { args: obj.args.map(String) } : {}),
        ...(typeof obj.env === 'object' && obj.env !== null && !Array.isArray(obj.env)
          ? {
              env: Object.fromEntries(
                Object.entries(obj.env as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
              ),
            }
          : {}),
        ...(typeof obj.cwd === 'string' && obj.cwd.trim() ? { cwd: obj.cwd.trim() } : {}),
        ...(typeof obj.disabled === 'boolean' ? { disabled: obj.disabled } : {}),
        ...(typeof obj.timeoutMs === 'number' ? { timeoutMs: obj.timeoutMs } : {}),
      };
    } else if (typeof obj.url === 'string' && obj.url.trim()) {
      const normalizedTransport =
        obj.transport === 'sse'
          ? 'sse'
          : obj.transport === 'streamable-http' || obj.transport === 'http'
            ? 'streamable-http'
            : undefined;
      out[name] = {
        url: obj.url.trim(),
        ...(normalizedTransport ? { transport: normalizedTransport } : {}),
        ...(typeof obj.headers === 'object' && obj.headers !== null && !Array.isArray(obj.headers)
          ? {
              headers: Object.fromEntries(
                Object.entries(obj.headers as Record<string, unknown>).map(([k, v]) => [
                  k,
                  String(v),
                ]),
              ),
            }
          : {}),
        ...(typeof obj.disabled === 'boolean' ? { disabled: obj.disabled } : {}),
        ...(typeof obj.timeoutMs === 'number' ? { timeoutMs: obj.timeoutMs } : {}),
      };
    }
  }
  return out;
}

export interface LoadMcpConfigOptions {
  cwd?: string;
  ariHome?: string;
}

/**
 * Loads MCP server definitions by merging `~/.ari/mcp.json` with project `<cwd>/.ari/mcp.json`
 * (project definitions override home definitions per server name).
 */
export async function loadMcpConfig(options: LoadMcpConfigOptions = {}): Promise<McpConfigFile> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const envHome = process.env.ARI_HOME?.trim();
  const ariHome = resolve(options.ariHome ?? (envHome ? envHome : join(homedir(), '.ari')));

  const homeServers = await readMcpJsonFile(join(ariHome, 'mcp.json'));
  const projectServers = await readMcpJsonFile(join(cwd, '.ari', 'mcp.json'));

  return {
    mcpServers: {
      ...homeServers,
      ...projectServers,
    },
  };
}
