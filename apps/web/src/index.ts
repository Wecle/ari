import { realpathSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Hooks, SkillProvider } from '@wecle/ari-kernel';
import { loadMcpConfig, McpManager } from '@wecle/ari-mcp';
import { createConsoleLogger, type HostLogger, type RunCancelBus } from '@wecle/ari-runtime';
import { resolveAriHome } from '@wecle/ari-runtime/auth';
import { renderWebHtml } from './html';
import {
  type CreateWebServerOptions,
  createAriWebServer,
  type LiveWebStream,
  type PendingWebApproval,
  type WebAgentContext,
  type WebApprovalDecision,
  type WebTurnFactoryContext,
} from './server';

export {
  type CreateWebServerOptions,
  createAriWebServer,
  type LiveWebStream,
  type PendingWebApproval,
  renderWebHtml,
  type WebAgentContext,
  type WebApprovalDecision,
  type WebTurnFactoryContext,
};

export interface StartAriWebDaemonOptions {
  port?: number;
  host?: string;
  cwd?: string;
  ariHome?: string;
  readOnly?: boolean;
  autoApprove?: boolean;
  enableMutatingTools?: boolean;
  enableWebTools?: boolean;
  allowMcpTools?: boolean;
  includeSubagent?: boolean;
  interactiveApprovals?: boolean;
  skills?: SkillProvider<WebAgentContext>;
  hooks?: Hooks<WebAgentContext>;
  hooksFactory?: CreateWebServerOptions['hooksFactory'];
  extraToolsFactory?: CreateWebServerOptions['extraToolsFactory'];
  cancelBus?: RunCancelBus;
  logger?: HostLogger;
  handleSignals?: boolean;
}

export function parseWebCliArgs(argv: readonly string[]): {
  port?: number;
  host?: string;
  cwd?: string;
  readOnly: boolean;
  autoApprove: boolean;
} {
  let port: number | undefined;
  let host: string | undefined;
  let cwd: string | undefined;
  let readOnly = false;
  let autoApprove = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--read-only') {
      readOnly = true;
    } else if (arg === '--auto-approve') {
      autoApprove = true;
    } else if (arg === '--port' && argv[i + 1]) {
      const parsed = Number.parseInt(argv[i + 1] as string, 10);
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65_535) {
        port = parsed;
      }
      i += 1;
    } else if (arg === '--host' && argv[i + 1]) {
      host = (argv[i + 1] as string).trim();
      i += 1;
    } else if (arg === '--cwd' && argv[i + 1]) {
      cwd = resolve(argv[i + 1] as string);
      i += 1;
    }
  }

  return {
    ...(port !== undefined ? { port } : {}),
    ...(host ? { host } : {}),
    ...(cwd ? { cwd } : {}),
    readOnly,
    autoApprove,
  };
}

export async function startAriWebDaemon(options: StartAriWebDaemonOptions = {}) {
  const logger = options.logger ?? createConsoleLogger('ari-web');
  const port = options.port ?? Number(process.env.PORT ?? 3456);
  const host = options.host ?? process.env.HOST ?? '127.0.0.1';
  const cwd = options.cwd ? resolve(options.cwd) : process.cwd();
  const ariHome = options.ariHome ?? resolveAriHome();
  const readOnly = Boolean(options.readOnly);
  const autoApprove = Boolean(options.autoApprove || process.env.ARI_AUTO_APPROVE === '1');
  const enableMutatingTools = options.enableMutatingTools ?? !readOnly;
  const enableWebTools = options.enableWebTools ?? true;
  const allowMcpTools =
    options.allowMcpTools ?? (process.env.ARI_WEB_ALLOW_MCP === '0' ? false : !readOnly);
  const includeSubagent = options.includeSubagent ?? true;
  const interactiveApprovals = options.interactiveApprovals ?? true;

  const mcp = new McpManager();
  if (!readOnly) {
    const mcpConfig = await loadMcpConfig({ cwd, ariHome }).catch(() => ({ mcpServers: {} }));
    if (Object.keys(mcpConfig.mcpServers).length > 0) {
      await mcp.connectAll(mcpConfig.mcpServers).catch((err) => {
        logger.warn(
          '[ari-web] MCP startup encountered an error; continuing without failed servers',
          {
            error: err instanceof Error ? err.message : String(err),
          },
        );
      });
    }
  }

  const web = createAriWebServer({
    workspaceCwd: cwd,
    ariHome,
    readOnly,
    autoApprove,
    enableMutatingTools,
    enableWebTools,
    allowMcpTools,
    includeSubagent,
    interactiveApprovals,
    mcp,
    allowedHosts: [host],
    logger,
    discoverSkills: !options.skills,
    includeCustomAgents: true,
    ...(options.skills ? { skills: options.skills } : {}),
    ...(options.hooks ? { hooks: options.hooks } : {}),
    ...(options.hooksFactory ? { hooksFactory: options.hooksFactory } : {}),
    ...(options.extraToolsFactory ? { extraToolsFactory: options.extraToolsFactory } : {}),
    ...(options.cancelBus ? { cancelBus: options.cancelBus } : {}),
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    web.server.once('error', rejectListen);
    web.server.listen(port, host, () => {
      web.server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = web.server.address() as AddressInfo | null;
  const boundPort = addr?.port ?? port;
  const displayHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const url = `http://${displayHost}:${boundPort}`;

  let shuttingDown = false;
  const closeAll = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await Promise.allSettled([web.close(), mcp.close()]);
  };

  if (options.handleSignals !== false) {
    const onSignal = () => {
      void closeAll().finally(() => process.exit(0));
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
  }

  return {
    ...web,
    mcp,
    url,
    host,
    port: boundPort,
    close: closeAll,
  };
}

async function main() {
  const cli = parseWebCliArgs(process.argv.slice(2));
  const daemon = await startAriWebDaemon(cli);
  const mcpCount = daemon.mcp.status().filter((s) => s.status === 'connected').length;
  const modeLabel = cli.readOnly
    ? 'read-only'
    : cli.autoApprove
      ? 'auto-approve'
      : 'interactive-approvals';
  console.log(`Ari Web listening on ${daemon.url} (mode: ${modeLabel}, mcp servers: ${mcpCount})`);
  console.log(
    'Sessions are saved as JSONL under ~/.ari/sessions. Open Settings & OAuth in the UI to configure keys or OAuth.',
  );
}

function isDirectEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return fileURLToPath(import.meta.url) === resolve(process.argv[1]);
  }
}

if (isDirectEntrypoint()) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
