import { resolve } from 'node:path';
import { loadMcpConfig, McpManager } from '@wecle/ari-mcp';
import { resolveAriHome } from '@wecle/ari-runtime/auth';
import { createSkillProvider } from '@wecle/ari-skills';
import { loadSkillRegistry } from '@wecle/ari-skills/fs';
import { createAriWebServer } from './server';

async function main() {
  const port = Number(process.env.PORT ?? 3456);
  const cwd = process.cwd();
  const ariHome = resolveAriHome();
  const allowMcpTools = process.env.ARI_WEB_ALLOW_MCP === '1';
  const skillsDir = process.env.ARI_SKILLS_DIR
    ? resolve(cwd, process.env.ARI_SKILLS_DIR)
    : resolve(cwd, 'skills');
  const registry = await loadSkillRegistry(skillsDir);
  const skills = registry.all().length > 0 ? createSkillProvider(registry) : undefined;

  const mcp = new McpManager();
  const mcpConfig = await loadMcpConfig({ cwd, ariHome }).catch(() => ({ mcpServers: {} }));
  if (Object.keys(mcpConfig.mcpServers).length > 0) {
    await mcp.connectAll(mcpConfig.mcpServers);
  }

  const { server, loginManager } = createAriWebServer({
    workspaceCwd: cwd,
    mcp,
    allowMcpTools,
    ...(skills ? { skills } : {}),
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.close();
    server.closeAllConnections?.();
    void Promise.allSettled([loginManager.close(), mcp.close()]).finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  server.listen(port, '127.0.0.1', () => {
    const mcpCount = mcp.status().filter((s) => s.status === 'connected').length;
    console.log(
      `Ari Web listening on http://127.0.0.1:${port} (mcp servers: ${mcpCount}, mcp tools enabled: ${allowMcpTools})`,
    );
    console.log(
      'Sessions are saved as JSONL under ~/.ari/sessions. Open Settings & Auth in the UI to configure keys or OAuth.',
    );
  });
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
