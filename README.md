# Ari

Open-source, stateless, cache-aware Agent execution kernel, skills parser, runtime toolkit, and opt-in local/MCP tool packs — designed for AgentOS backends, Web workspaces, and terminal CLIs.

## Packages

Core packages stay lightweight and decoupled; local workspace tools and MCP client support live in opt-in packages so SaaS / Web hosts can consume `@wecle/ari-kernel`, `@wecle/ari-skills`, and `@wecle/ari-runtime` with zero local-tool or MCP dependency bloat.

| Package                  | Description                                                                                                                                                                                                                                                                 | Exports                     |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `@wecle/ari-kernel`      | Stateless Agent Turn loop, prompt pipeline, 3-level cache-aware compaction, loop guards, retries, hooks, and AI SDK UI stream adapter. Depends only on `ai` and `zod` (zero Node IO).                                                                                       | `.`, `./parts`, `./testing` |
| `@wecle/ari-skills`      | Pure `SKILL.md` frontmatter + `references/*.md` parser, registry, `SkillProvider` adapter, and optional Node filesystem loader.                                                                                                                                             | `.`, `./fs`                 |
| `@wecle/ari-runtime`     | Replayable `BroadcastChannel`, generic `RunRegistry<T>`, `ModelLimiter`, `PrefixDriftTracker`, `PgRunCancelBus`, `SessionStore` & append-only JSONL persistence (`createJsonlSessionStore`), plus `./auth` (0600 credential store, OAuth PKCE/Device Flow, `LoginManager`). | `.`, `./auth`               |
| `@wecle/ari-tools-local` | Opt-in local workspace coding tools (`list_dir`, `read_file`, `write_file`, `edit_file`, `glob_files`, `grep_search`, `bash`) with workspace path-escape guards, streaming output, and secret-env scrubbing.                                                                | `.`                         |
| `@wecle/ari-mcp`         | Opt-in MCP client manager (`McpManager`) for `stdio`, Streamable HTTP, and SSE servers, `~/.ari/mcp.json` + `.ari/mcp.json` config loader, JSON Schema → Zod converter, and deferred `@wecle/ari-kernel` tool bridge.                                                       | `.`                         |

## Install

```bash
# Core (for AgentOS / Web / SaaS hosts)
pnpm add @wecle/ari-kernel @wecle/ari-skills @wecle/ari-runtime ai zod

# Optional: local coding tools & MCP client (for TUI / local AgentOS hosts)
pnpm add @wecle/ari-tools-local @wecle/ari-mcp
```

## Workspace Layout

```text
ari/
├─ packages/
│  ├─ kernel/       # @wecle/ari-kernel (pure, ai + zod only)
│  ├─ skills/       # @wecle/ari-skills (+ ./fs)
│  ├─ runtime/      # @wecle/ari-runtime (+ ./auth, JSONL session store)
│  ├─ tools-local/  # @wecle/ari-tools-local (fs + search + bash tools)
│  ├─ mcp/          # @wecle/ari-mcp (MCP client & deferred kernel tool bridge)
│  └─ tsconfig/     # internal shared tsconfig
├─ apps/
│  ├─ tui/          # interactive terminal CLI agent (tools, MCP, JSONL sessions, OAuth)
│  └─ web/          # HTTP + AI SDK SSE web workspace (Settings & OAuth UI, persisted sessions, MCP status)
└─ scripts/
   ├─ pack-check.mjs        # validates pnpm pack tarballs & resolved manifests
   └─ publish-packages.mjs  # publishes packages publicly in topological order
```

## Quickstart (TUI & Web, Zero Env Vars Needed)

Credentials are stored separately from non-secret config in `~/.ari/auth.json` (`0600` atomic writes, lockfile-serialized, never hoisted into `process.env`), with non-secret defaults in `~/.ari/config.json` and append-only JSONL session logs in `~/.ari/sessions/<id>.jsonl`.

Resolution precedence: per-request override → `~/.ari/auth.json` → process env (`DEEPSEEK_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `COPILOT_GITHUB_TOKEN`, `GITHUB_COPILOT_TOKEN`, `OPENAI_CODEX_TOKEN`, `ARI_API_KEY`, …) → `<cwd>/.env` → `~/.ari/.env`.

Built-in OAuth flows:

- **OpenRouter** (`openrouter`) — OAuth PKCE (browser callback or manual paste)
- **GitHub Copilot** (`github-copilot`) — RFC 8628 OAuth Device Flow + Copilot token exchange (supports GitHub Enterprise domains)
- **OpenAI Codex / ChatGPT** (`openai-codex`) — OAuth PKCE (localhost callback or manual paste) + automatic token refresh
- Plus generic `createOAuthDeviceProvider()` for custom RFC 8628 device-flow providers

```bash
pnpm install

# TUI: auto-launches interactive API Key / OAuth setup on first run
pnpm dev:tui
pnpm dev:tui login        # configure API key or OAuth (OpenRouter / GitHub Copilot / OpenAI Codex)
pnpm dev:tui auth         # show masked credential status
```

TUI interactive slash commands: `/sessions`, `/resume <id>`, `/new`, `/compact [focus]`, `/context`, `/mcp`, `/login`, `/auth`, `/model`, `/approve`, `/clear`, `/help`. Mutating tools (`write_file`, `edit_file`, `bash`, and MCP tools) prompt `[y]es / [N]o / [a]lways` before executing.

```bash
# Web: starts on http://127.0.0.1:3456; click "Settings & Auth" to configure
pnpm dev:web
```

### MCP Servers (`~/.ari/mcp.json` or `<cwd>/.ari/mcp.json`)

Project-local `.ari/mcp.json` overrides entries from `~/.ari/mcp.json`, and string values support `${ENV_VAR}` / `$ENV_VAR` expansion:

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]
    },
    "remote-docs": {
      "transport": "http",
      "url": "https://example.com/mcp",
      "headers": {
        "Authorization": "Bearer ${DOCS_MCP_TOKEN}"
      }
    }
  }
}
```

## Development & Publishing to npmjs.org

```bash
pnpm check:static   # build + typecheck + biome lint + dependency-cruiser
pnpm test           # full Vitest suite across all packages and apps
pnpm check:pack     # verify tarballs and resolved dependencies

# Local publish (requires npm login and ownership of the @wecle scope)
pnpm publish:dry-run
pnpm publish:packages
```

Automated publishing is wired via `.github/workflows/publish.yml` using npm OIDC Trusted Publishing (push a `v*` tag after configuring each package's Trusted Publisher on npmjs.org).

## License

MIT © Wecle
