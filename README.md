# Ari

Open-source, stateless, cache-aware Agent execution kernel, skills parser, runtime toolkit, and opt-in local/MCP tool packs — designed for AgentOS backends, Web workspaces, and terminal CLIs.

## Packages

Core packages stay lightweight and decoupled; local workspace tools and MCP client support live in opt-in packages so SaaS / Web hosts can consume `@wecle/ari-kernel`, `@wecle/ari-skills`, and `@wecle/ari-runtime` with zero local-tool or MCP dependency bloat.

| Package                  | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Exports                     |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `@wecle/ari-kernel`      | Stateless Agent Turn loop, prompt pipeline, 3-level cache-aware compaction, loop guards, retries, hooks, and AI SDK UI stream adapter. Depends only on `ai` and `zod` (zero Node IO).                                                                                                                                                                                                                                                                                                                                                                                                                    | `.`, `./parts`, `./testing` |
| `@wecle/ari-skills`      | Pure `SKILL.md` frontmatter + `references/*.md` parser, registry, `SkillProvider` adapter, and optional Node filesystem loader.                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `.`, `./fs`                 |
| `@wecle/ari-runtime`     | Replayable `BroadcastChannel`, generic `RunRegistry<T>`, `ModelLimiter`, `PrefixDriftTracker`, `PgRunCancelBus`, `SessionStore` & append-only JSONL persistence (`createJsonlSessionStore`, `/fork`, `/rewind`), `AGENTS.md`/`ARI.md` project rules loader (`loadProjectRules`, `projectRulesPipe`), layered permission policy & shell analyzer (`loadAriSettings`, `evaluatePermissionPolicy`), read-only explore subagent factory (`createExploreSubagentTool`), plus `./auth` (0600 credential store, OAuth PKCE/Device Flow, `LoginManager`, 11 built-in providers & model context-window registry). | `.`, `./auth`               |
| `@wecle/ari-providers`   | Protocol-aware AI SDK `ModelPort` builder (`buildModelPort` / `createProviderModelPort`) with per-request locked OAuth refresh, dynamic auth headers (`x-api-key`, `x-goog-api-key`, `Bearer`, GitHub Copilot initiator/vision headers, OpenAI Codex `store: false`), Anthropic ephemeral prompt caching, Gemini 2.5+/3/4 streaming thoughts, and protocol replay defaults (`resolveReasoningReplay`, `resolveToolResultMedia`).                                                                                                                                                                         | `.`                         |
| `@wecle/ari-tools-local` | Opt-in local workspace coding tools (`list_dir`, `read_file`, `write_file`, `edit_file`, `glob_files`, `grep_search`, `bash`) with workspace path-escape guards, bounded unified diff previews (`computeUnifiedDiff`, `previewToolFileDiff`), atomic First-Write-Wins file checkpoints (`createFileCheckpointStore`), streaming output, and secret-env scrubbing.                                                                                                                                                                                                                                        | `.`                         |
| `@wecle/ari-tools-web`   | Opt-in SSRF-hardened web tools (`web_fetch` with DNS-rebinding pinned lookup, private/metadata IP blocking, redirect checks, bounded decompression & HTML→Markdown extraction; `web_search` for Tavily / Brave / Exa via native `fetch`). Zero third-party runtime dependencies.                                                                                                                                                                                                                                                                                                                         | `.`                         |
| `@wecle/ari-mcp`         | Opt-in MCP client manager (`McpManager`) for `stdio`, Streamable HTTP, and SSE servers, `~/.ari/mcp.json` + `.ari/mcp.json` config loader, JSON Schema → Zod converter, and deferred `@wecle/ari-kernel` tool bridge.                                                                                                                                                                                                                                                                                                                                                                                    | `.`                         |
| `@wecle/ari-acp`         | Agent Client Protocol (ACP v1) bidirectional JSON-RPC 2.0 stdio/stream server (`createAcpConnection`, `createAcpServer`, `runAcpStdioServer`) with streaming thoughts/messages/tool diffs, FIFO `session/request_permission` bridge, `session/load` replay, per-session MCP servers, and shared daemon-grade KV-cache & checkpoint stores for Paseo, Zed, and ACP IDEs.                                                                                                                                                                                                                                  | `.`                         |

## Install

```bash
# Core (for AgentOS / Web / SaaS hosts)
pnpm add @wecle/ari-kernel @wecle/ari-skills @wecle/ari-runtime @wecle/ari-providers ai zod

# Optional: local coding tools, SSRF-safe web tools, MCP client & ACP server (for TUI / IDE / AgentOS hosts)
pnpm add @wecle/ari-tools-local @wecle/ari-tools-web @wecle/ari-mcp @wecle/ari-acp
```

## Workspace Layout

```text
ari/
├─ packages/
│  ├─ kernel/       # @wecle/ari-kernel (pure, ai + zod only)
│  ├─ skills/       # @wecle/ari-skills (+ ./fs)
│  ├─ runtime/      # @wecle/ari-runtime (+ ./auth, JSONL sessions/fork/rewind, permissions, explore subagent)
│  ├─ providers/    # @wecle/ari-providers (protocol-aware AI SDK model ports & ReasoningReplay defaults)
│  ├─ tools-local/  # @wecle/ari-tools-local (fs + search + bash tools + file checkpoints)
│  ├─ tools-web/    # @wecle/ari-tools-web (SSRF-hardened web_fetch + pluggable web_search)
│  ├─ mcp/          # @wecle/ari-mcp (MCP client & deferred kernel tool bridge)
│  ├─ acp/          # @wecle/ari-acp (Agent Client Protocol JSON-RPC 2.0 server for Paseo & Zed)
│  └─ tsconfig/     # internal shared tsconfig
├─ apps/
│  ├─ tui/          # interactive terminal CLI agent (tools, web, subagent, permissions, checkpoints, MCP, OAuth)
│  └─ web/          # HTTP + AI SDK SSE web workspace (Settings & OAuth UI, persisted/forkable sessions, MCP status)
└─ scripts/
   ├─ pack-check.mjs        # validates pnpm pack tarballs & resolved manifests
   └─ publish-packages.mjs  # publishes packages publicly in topological order
```

## Quickstart (TUI & Web, Zero Env Vars Needed)

Credentials are stored separately from non-secret config in `~/.ari/auth.json` (`0600` atomic writes, lockfile-serialized, never hoisted into `process.env`), with non-secret defaults in `~/.ari/config.json` and append-only JSONL session logs in `~/.ari/sessions/<id>.jsonl`.

Resolution precedence: per-request override → `~/.ari/auth.json` → process env (`ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`, `DEEPSEEK_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `COPILOT_GITHUB_TOKEN`, `GITHUB_COPILOT_TOKEN`, `OPENAI_CODEX_TOKEN`, `ARI_API_KEY`, …) → `<cwd>/.env` → `~/.ari/.env`.

Native protocol support: Anthropic Messages (with automatic ephemeral prompt caching), Google Generative AI (Gemini 2.5+/3/4 with streaming thoughts), OpenAI Responses, and OpenAI-Compatible Chat Completions. Context windows and per-step output limits resolve automatically per provider/model (with custom overrides in `~/.ari/config.json`).

Built-in OAuth flows:

- **OpenRouter** (`openrouter`) — OAuth PKCE (browser callback or manual paste)
- **GitHub Copilot** (`github-copilot`) — RFC 8628 OAuth Device Flow + Copilot token exchange (supports GitHub Enterprise domains)
- **OpenAI Codex / ChatGPT** (`openai-codex`) — OAuth PKCE (localhost callback or manual paste) + automatic token refresh
- Plus generic `createOAuthDeviceProvider()` for custom RFC 8628 device-flow providers

```bash
pnpm install

# TUI: auto-launches interactive API Key / OAuth setup on first run
pnpm dev:tui
pnpm dev:tui login        # configure API key or OAuth (Anthropic / Google / OpenAI / DeepSeek / OpenRouter / Copilot / Codex)
pnpm dev:tui auth         # show masked credential status

# Non-interactive Print / Pipe mode (safe default denies mutating tools unless --auto-approve is passed)
git diff | pnpm dev:tui -- -p "review this diff"
pnpm dev:tui -- -p "summarize package layout" --read-only --output-format json

# Web & HTTP/SSE workspace daemon (interactive approvals, file checkpoints/rewind, diff viewer, reconnect)
pnpm dev:tui -- serve --port 3456 --host 127.0.0.1

# ACP v1 JSON-RPC 2.0 stdio server for Paseo, Zed & ACP IDEs
pnpm dev:tui -- acp
```

TUI interactive features & slash commands:

- **Slash commands**: `/sessions`, `/resume <id>`, `/fork [title]`, `/rewind [n]`, `/new`, `/compact [focus]`, `/context`, `/permissions [trust|allow|deny]`, `/rules [reload]`, `/model [provider/model]`, `/login`, `/auth`, `/approve`, `/mouse [on|off]`, `/mcp`, `/skills`, `/clear`, `/help`.
- **Fine-grained permissions**: layered `~/.ari/settings.json`, `<repo>/.ari/settings.json`, and `<cwd>/.ari/settings.local.json` (`deny > ask > allow`) with asymmetric POSIX shell inspection, `.git/**` and `.ari/{settings*,mcp}.json` self-modification protection, workspace trust ledger (`~/.ari/trust.json`) clamping untrusted repo `allow` rules to `ask`, and a 4-key inline approval drawer (`[y]` once / `[a]` session rule / `[s]` save local / `[n]` deny).
- **Read-only explore subagent & web tools**: `delegate_explore` spawns an isolated, stateless read-only subagent with inherited parent permission checks (`ask` downgraded to `deny` headlessly); `web_fetch` and `web_search` (Tavily / Brave / Exa via `TAVILY_API_KEY`, `BRAVE_API_KEY`, or `EXA_API_KEY`) run with SSRF defense and DNS-rebinding pinned sockets.
- **Checkpoints & branching**: `write_file`/`edit_file` record First-Write-Wins pre-turn file baselines under `~/.ari/checkpoints/`, enabling `/rewind [n]` to roll back both JSONL turns and modified workspace files; `/fork [title]` (and Web `POST /api/sessions/:id/fork`) creates independent conversation branches.
- **Workspace UX**: type `@` for fuzzy workspace file mention autocomplete (injected as bounded `data-context`), colored unified diff previews in both inline tool approval drawers and chat history, `Ctrl+O` to expand/collapse thinking blocks and verbose tool outputs, framed Markdown code blocks, interactive `/model` picker modal, and SGR mouse scroll/sidebar click (`Shift+drag` or `/mouse off` for native text selection, or `ARI_NO_MOUSE=1`).
- **Hierarchical skills, custom `.ari/agents/*.md`, & external hooks**: discovers `SKILL.md` skills across `~/.ari/skills` → `<repo>/skills` → `<repo>/.ari/skills` → `$ARI_SKILLS_DIR` (plus monorepo subdirectory `.ari/skills`), declarative `.ari/agents/*.md` & `~/.ari/agents/*.md` specialized subagents (`delegate_agent` with non-escalating parent permissions and untrusted-workspace model clamping), and trust-gated `.ari/settings.json` `PreToolUse`/`PostToolUse` command & webhook hooks across TUI, `ari serve`, and `ari acp`.
- **Project rules**: automatically discovers `~/.ari/AGENTS.md`, `~/.ari/ARI.md`, and `AGENTS.md` / `ARI.md` / `.ari/*.md` from git root down to `cwd`, freezing them into the session system prompt for KV-cache prefix stability.

```bash
# Web: starts on http://127.0.0.1:3456 via `ari serve` or `@wecle/ari-web` directly
ari serve --port 3456
pnpm dev:web
```

### ACP Server (`@wecle/ari-acp` for Paseo, Zed & ACP IDEs)

`@wecle/ari-acp` exposes Ari over newline-delimited JSON-RPC 2.0 stdio (`runAcpStdioServer`) or custom streams (`createAcpConnection` + `createAcpServer`), implementing official ACP v1 (`initialize`, `authenticate`, `session/new`, `session/load`, `session/set_mode`, `session/prompt`, `session/cancel`, `session/update`, and bidirectional `session/request_permission`). In Paseo provider plugins, register Ari directly via `runAcpProvider({ id: 'ari', label: 'Ari', command: ['ari', 'acp'] })`.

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
