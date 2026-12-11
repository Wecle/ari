# Ari

Agent foundation monorepo extracted for reuse across AgentOS, Web apps, CLIs, and Brightroom.

## Workspace Layout

```text
ari/
├─ packages/
│  ├─ kernel/      # @ari/kernel — stateless Agent execution loop (AI SDK + Zod only; zero Node IO)
│  │               #   Exports: ".", "./parts", "./testing"
│  ├─ skills/      # @ari/skills — pure SKILL.md parser, registry & SkillProvider + "./fs" Node loader
│  ├─ runtime/     # @ari/runtime — BroadcastChannel, RunRegistry<T>, ModelLimiter, PrefixDriftTracker,
│  │               #   PgRunCancelBus, HostTimers, HostLogger, SessionStore
│  │               #   Subpath "./auth": FileCredentialStore (0600), FileConfigStore, OAuth PKCE /
│  │               #   Device Flow, LoginManager, layered env/.env auth resolution
│  └─ tsconfig/    # @ari/tsconfig (internal)
├─ apps/
│  ├─ tui/         # @ari/tui — interactive CLI agent with /login, /logout, /model, /auth (zero env needed)
│  └─ web/         # @ari/web — HTTP + AI SDK SSE web workspace with Settings & OAuth UI (zero env needed)
└─ scripts/
   ├─ pack-check.mjs        # validates pnpm pack tarballs & resolved manifests
   └─ publish-packages.mjs  # publishes packages in topological order (kernel -> skills -> runtime)
```

## Authentication & Credentials (Zero Env Vars Needed)

Following patterns from `earendil-works/pi` and `deepseek-ai/deepseek-harness`:

- **Secrets (`~/.ari/auth.json`)**: Stored separately from non-secret config with strict `0600` POSIX permissions (atomic write + lockfile serialization; never hoisted into `process.env`).
- **Config (`~/.ari/config.json`)**: Stores `defaultProvider`, `defaultModel`, and optional custom `baseURL` overrides.
- **Precedence**: Per-request override → `~/.ari/auth.json` → process environment (`DEEPSEEK_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `ARI_API_KEY`, …) → project `.env` → `~/.ari/.env`.
- **OAuth**: Supports PKCE + loopback callback server raced against manual paste (SSH/headless friendly), RFC 8628 Device Flow, locked single-flight token refresh, and built-in OpenRouter OAuth browser login.

### Run TUI or Web locally (no env vars required)

```bash
pnpm install

# TUI: auto-launches interactive login wizard on first run; supports /login, /logout, /model, /auth
pnpm dev:tui
pnpm dev:tui login        # configure API key or OpenRouter OAuth directly
pnpm dev:tui auth         # show masked credential status

# Web: starts immediately on http://127.0.0.1:3456; click "Settings & Auth" to add key or OAuth login
pnpm dev:web
```

## Development & Publishing (Verdaccio / Private Registry)

```bash
pnpm check:static   # build + typecheck + biome lint + dependency-cruiser
pnpm test           # full Vitest suite across all packages and apps
pnpm check:pack     # pack all 3 publishable packages and verify tarballs

# Publish in order: @ari/kernel -> @ari/skills -> @ari/runtime
pnpm publish:dry-run --registry http://<your-verdaccio>
pnpm publish:packages --registry http://<your-verdaccio>
```
