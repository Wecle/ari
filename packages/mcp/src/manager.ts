import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { ToolAttachment, ToolDef, ToolResult } from '@wecle/ari-kernel';
import {
  expandServerEnv,
  interpolateEnv,
  isRemoteServerConfig,
  type McpServerConfig,
} from './config';
import { jsonSchemaToZod } from './schema';

export interface DiscoveredMcpTool {
  serverName: string;
  rawName: string;
  kernelName: string;
  description: string;
  inputSchema: unknown;
}

export interface McpServerStatus {
  name: string;
  transport: 'stdio' | 'streamable-http' | 'sse' | 'custom';
  status: 'connected' | 'error' | 'disabled';
  toolCount: number;
  tools: string[];
  error?: string;
}

interface ConnectedServer {
  name: string;
  transportKind: McpServerStatus['transport'];
  client: Client;
  tools: DiscoveredMcpTool[];
  timeoutMs?: number;
}

export interface McpManagerOptions {
  clientName?: string;
  clientVersion?: string;
  defaultTimeoutMs?: number;
  /** Inherit sensitive host env vars into stdio MCP children. Defaults to `false` (scrubbed). */
  inheritSensitiveEnv?: boolean;
}

const SENSITIVE_ENV_KEY_RE =
  /(?:^|_)(?:API_?KEY|ACCESS_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_?KEY|CREDENTIALS?|PAT|COOKIE|AUTH|DSN|CONNECTION_STRING|DATABASE_URL|REDIS_URL|MONGODB_URI)$/i;

function sanitizeToolSegment(segment: string): string {
  const cleaned = segment.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned || 'tool';
}

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 8);
}

function makeKernelToolName(serverName: string, rawName: string, prefix = 'mcp'): string {
  const full = `${sanitizeToolSegment(prefix)}__${sanitizeToolSegment(serverName)}__${sanitizeToolSegment(rawName)}`;
  if (full.length <= 64) return full;
  return `${full.slice(0, 55)}_${shortHash(`${serverName}\0${rawName}`)}`;
}

function buildStdioEnv(
  explicit: Record<string, string> | undefined,
  inheritSensitive: boolean,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (!inheritSensitive && SENSITIVE_ENV_KEY_RE.test(k)) continue;
    out[k] = v;
  }
  if (explicit) Object.assign(out, explicit);
  return out;
}

function formatMcpCallResult(result: unknown): ToolResult {
  if (typeof result !== 'object' || result === null) {
    return { content: String(result ?? '') };
  }
  const record = result as {
    content?: unknown[];
    isError?: boolean;
    structuredContent?: unknown;
  };
  const texts: string[] = [];
  const attachments: ToolAttachment[] = [];

  for (const item of Array.isArray(record.content) ? record.content : []) {
    if (typeof item !== 'object' || item === null) continue;
    const part = item as Record<string, unknown>;
    if (part.type === 'text' && typeof part.text === 'string') {
      texts.push(part.text);
    } else if (
      part.type === 'image' &&
      typeof part.data === 'string' &&
      typeof part.mimeType === 'string'
    ) {
      attachments.push({
        url: `data:${part.mimeType};base64,${part.data}`,
        mediaType: part.mimeType,
      });
    } else if (part.type === 'resource' && typeof part.resource === 'object' && part.resource) {
      const res = part.resource as Record<string, unknown>;
      if (typeof res.text === 'string') {
        texts.push(res.uri ? `[resource ${String(res.uri)}]\n${res.text}` : res.text);
      } else if (typeof res.uri === 'string') {
        texts.push(`[resource ${res.uri}]`);
      }
    }
  }

  if (texts.length === 0 && record.structuredContent !== undefined) {
    texts.push(JSON.stringify(record.structuredContent, null, 2));
  }

  const content = texts.join('\n\n') || (record.isError ? 'MCP tool returned an error.' : '(ok)');
  return {
    content,
    ...(record.isError ? { isError: true } : {}),
    ...(!record.isError && attachments.length > 0 ? { attachments } : {}),
  };
}

/**
 * Manages connections to multiple MCP servers (stdio, Streamable HTTP, SSE, or custom in-memory
 * transports) and exposes discovered tools as `@wecle/ari-kernel` `ToolDef` entries.
 */
export class McpManager {
  private readonly clientName: string;
  private readonly clientVersion: string;
  private readonly defaultTimeoutMs: number;
  private readonly inheritSensitiveEnv: boolean;
  private readonly connected = new Map<string, ConnectedServer>();
  private readonly statuses = new Map<string, McpServerStatus>();

  constructor(options: McpManagerOptions = {}) {
    this.clientName = options.clientName ?? 'ari-mcp-client';
    this.clientVersion = options.clientVersion ?? '0.1.0';
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
    this.inheritSensitiveEnv = options.inheritSensitiveEnv ?? false;
  }

  /** Connects a server using a pre-constructed MCP `Transport` (useful for tests or custom transports). */
  async connectTransport(
    name: string,
    transport: Transport,
    transportKind: McpServerStatus['transport'] = 'custom',
    timeoutMs?: number,
  ): Promise<McpServerStatus> {
    await this.disconnectServer(name);
    const client = new Client({ name: this.clientName, version: this.clientVersion });
    try {
      await client.connect(transport);
      const listed = await client.listTools();
      const usedNames = new Set<string>();
      const tools: DiscoveredMcpTool[] = (listed.tools ?? []).map((t) => {
        let kernelName = makeKernelToolName(name, t.name);
        if (usedNames.has(kernelName)) {
          kernelName = `${kernelName.slice(0, 55)}_${shortHash(`${name}\0${t.name}\0${usedNames.size}`)}`;
        }
        usedNames.add(kernelName);
        return {
          serverName: name,
          rawName: t.name,
          kernelName,
          description: t.description ?? `MCP tool "${t.name}" from server "${name}".`,
          inputSchema: t.inputSchema,
        };
      });
      this.connected.set(name, {
        name,
        transportKind,
        client,
        tools,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      const status: McpServerStatus = {
        name,
        transport: transportKind,
        status: 'connected',
        toolCount: tools.length,
        tools: tools.map((t) => t.kernelName),
      };
      this.statuses.set(name, status);
      return status;
    } catch (error) {
      await client.close().catch(() => {});
      const status: McpServerStatus = {
        name,
        transport: transportKind,
        status: 'error',
        toolCount: 0,
        tools: [],
        error: error instanceof Error ? error.message : String(error),
      };
      this.statuses.set(name, status);
      return status;
    }
  }

  /** Connects a single configured MCP server (stdio, Streamable HTTP, or SSE). Failures are isolated to status. */
  async connectServer(name: string, config: McpServerConfig): Promise<McpServerStatus> {
    if (config.disabled) {
      await this.disconnectServer(name);
      const remoteTransport = isRemoteServerConfig(config)
        ? config.transport === 'sse'
          ? 'sse'
          : 'streamable-http'
        : 'stdio';
      const status: McpServerStatus = {
        name,
        transport: remoteTransport,
        status: 'disabled',
        toolCount: 0,
        tools: [],
      };
      this.statuses.set(name, status);
      return status;
    }

    if (isRemoteServerConfig(config)) {
      const expandedUrl = interpolateEnv(config.url);
      const url = new URL(expandedUrl);
      const headers = expandServerEnv(config.headers);
      const kind: 'sse' | 'streamable-http' =
        config.transport === 'sse' ? 'sse' : 'streamable-http';
      const transport =
        kind === 'sse'
          ? new SSEClientTransport(url, headers ? { requestInit: { headers } } : undefined)
          : new StreamableHTTPClientTransport(
              url,
              headers ? { requestInit: { headers } } : undefined,
            );
      return this.connectTransport(name, transport, kind, config.timeoutMs);
    }

    const env = expandServerEnv(config.env);
    const mergedEnv = buildStdioEnv(env, this.inheritSensitiveEnv);

    const transport = new StdioClientTransport({
      command: interpolateEnv(config.command),
      args: (config.args ?? []).map((arg) => interpolateEnv(arg)),
      env: mergedEnv,
      ...(config.cwd ? { cwd: interpolateEnv(config.cwd) } : {}),
    });
    return this.connectTransport(name, transport, 'stdio', config.timeoutMs);
  }

  /** Connects all servers in a `mcpServers` config map in parallel, isolating per-server errors. */
  async connectAll(servers: Readonly<Record<string, McpServerConfig>>): Promise<McpServerStatus[]> {
    return Promise.all(
      Object.entries(servers).map(([name, config]) => this.connectServer(name, config)),
    );
  }

  async disconnectServer(name: string): Promise<void> {
    const existing = this.connected.get(name);
    if (existing) {
      this.connected.delete(name);
      await existing.client.close().catch(() => {});
    }
  }

  status(): McpServerStatus[] {
    return [...this.statuses.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Builds `@wecle/ari-kernel` `ToolDef` wrappers for every tool discovered across connected MCP
   * servers. Defaults to `exposure: 'deferred'` so mounting many MCP tools keeps prompt prefixes
   * lean and lets the model activate tools on demand via `tool_search`.
   */
  toKernelTools<TCtx = unknown>(
    options: { exposure?: 'always' | 'deferred'; timeoutMs?: number } = {},
  ): ToolDef<TCtx>[] {
    const exposure = options.exposure ?? 'deferred';
    const fallbackTimeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const out: ToolDef<TCtx>[] = [];
    const globalNames = new Set<string>();

    for (const server of this.connected.values()) {
      const effectiveTimeoutMs = server.timeoutMs ?? fallbackTimeoutMs;
      for (const tool of server.tools) {
        let name = tool.kernelName;
        if (globalNames.has(name)) {
          name = `${name.slice(0, 55)}_${shortHash(`${server.name}\0${tool.rawName}\0${globalNames.size}`)}`;
        }
        globalNames.add(name);
        out.push({
          name,
          description: `[MCP:${server.name}] ${tool.description}`,
          inputSchema: jsonSchemaToZod(tool.inputSchema),
          exposure,
          concurrency: 'exclusive',
          timeoutMs: effectiveTimeoutMs,
          searchHints: [server.name, tool.rawName, 'mcp'],
          async execute(input, { signal, report }) {
            signal.throwIfAborted();
            report(`Calling MCP ${server.name}/${tool.rawName}...`);
            const args =
              typeof input === 'object' && input !== null && !Array.isArray(input)
                ? (input as Record<string, unknown>)
                : {};
            const result = await server.client.callTool(
              {
                name: tool.rawName,
                arguments: args,
              },
              undefined,
              { signal, timeout: effectiveTimeoutMs },
            );
            return formatMcpCallResult(result);
          },
        });
      }
    }
    return out;
  }

  async close(): Promise<void> {
    await Promise.all([...this.connected.keys()].map((name) => this.disconnectServer(name)));
  }
}
