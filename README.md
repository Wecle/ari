# Ari

Open-source, stateless, cache-aware Agent execution kernel, skills parser, and runtime toolkit — designed for AgentOS backends, Web workspaces, and terminal CLIs.

## Packages

| Package              | Description                                                                                                                                                                                                       | Exports                     |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `@wecle/ari-kernel`  | Stateless Agent Turn loop, prompt pipeline, 3-level cache-aware compaction, loop guards, retries, hooks, and AI SDK UI stream adapter. Depends only on `ai` and `zod` (zero Node IO).                             | `.`, `./parts`, `./testing` |
| `@wecle/ari-skills`  | Pure `SKILL.md` frontmatter + `references/*.md` parser, registry, `SkillProvider` adapter, and optional Node filesystem loader.                                                                                   | `.`, `./fs`                 |
| `@wecle/ari-runtime` | Replayable `BroadcastChannel`, generic `RunRegistry<T>`, `ModelLimiter`, `PrefixDriftTracker`, `PgRunCancelBus`, `SessionStore`, plus `./auth` (0600 credential store, OAuth PKCE & Device Flow, `LoginManager`). | `.`, `./auth`               |

## Install

```bash
pnpm add @wecle/ari-kernel @wecle/ari-skills @wecle/ari-runtime ai zod
```

## Workspace Layout

```text
ari/
├─ packages/
│  ├─ kernel/      # @wecle/ari-kernel
│  ├─ skills/      # @wecle/ari-skills
│  ├─ runtime/     # @wecle/ari-runtime (+ ./auth)
│  └─ tsconfig/    # internal shared tsconfig
├─ apps/
│  ├─ tui/         # interactive terminal CLI agent (zero env vars required)
│  └─ web/         # HTTP + AI SDK SSE web workspace with Settings & OAuth UI
└─ scripts/
   ├─ pack-check.mjs        # validates pnpm pack tarballs & resolved manifests
   └─ publish-packages.mjs  # publishes packages publicly in topological order
```

## Quickstart (TUI & Web, Zero Env Vars Needed)

Credentials are stored separately from non-secret config in `~/.ari/auth.json` (`0600` atomic writes, lockfile-serialized, never hoisted into `process.env`), with non-secret defaults in `~/.ari/config.json`.

Resolution precedence: per-request override → `~/.ari/auth.json` → process env (`DEEPSEEK_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `ARI_API_KEY`, …) → `<cwd>/.env` → `~/.ari/.env`.

```bash
pnpm install

# TUI: auto-launches interactive API Key / OpenRouter OAuth setup on first run
pnpm dev:tui
pnpm dev:tui login        # configure provider credentials directly
pnpm dev:tui auth         # show masked credential status

# Web: starts on http://127.0.0.1:3456; click "Settings & Auth" to configure
pnpm dev:web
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

Automated publishing is also wired via `.github/workflows/publish.yml` (push a tag `v0.1.0` after setting `NPM_TOKEN` in GitHub repository secrets).

## License

MIT © Wecle
