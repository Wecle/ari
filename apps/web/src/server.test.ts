import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Script } from 'node:vm';
import type { ToolDef } from '@wecle/ari-kernel';
import { call, finish, say, scriptedModel, think } from '@wecle/ari-kernel/testing';
import {
  createJsonlSessionStore,
  createPgRunCancelBus,
  noopLogger,
  type PgListenClient,
} from '@wecle/ari-runtime';
import {
  BUILTIN_PROVIDERS,
  createNodeAuthContext,
  MemoryConfigStore,
  MemoryCredentialStore,
  type ProviderDefinition,
  resolveModelMetadata,
} from '@wecle/ari-runtime/auth';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { renderWebHtml } from './html';
import { parseWebCliArgs } from './index';
import { buildModelPort } from './model-client';
import { createAriWebServer, type PendingWebApproval, type WebAgentContext } from './server';

let closeServer: (() => Promise<void>) | undefined;
const dirs: string[] = [];

afterEach(async () => {
  if (closeServer) {
    await closeServer();
    closeServer = undefined;
  }
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe('@wecle/ari-web server', () => {
  it('streams AI SDK UI chunks from POST /api/chat, persists JSONL sessions, and serves GET /api/sessions/:id', async () => {
    const sessionDir = await mkdtemp(join(tmpdir(), 'ari-web-sessions-'));
    dirs.push(sessionDir);
    const summaryText = [
      '## 目标',
      '打招呼',
      '## 已确认的事实与决定',
      '已回应用户',
      '## 未完成事项',
      '无',
      '## 重要的引用 ID',
      'demo',
    ].join('\n');
    const model = scriptedModel([
      [say('Hello '), say('Ari!'), finish('stop')],
      [say(summaryText), finish('stop')],
    ]);
    const { server, csrfToken } = createAriWebServer({
      model,
      modelLabel: 'scripted',
      store: createJsonlSessionStore({ dir: sessionDir }),
      logger: noopLogger,
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closeServer = () =>
      new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    const health = await fetch(`${base}/api/health`).then((r) => r.json());
    expect(health).toMatchObject({ status: 'ok', activeRuns: 0 });

    const mcpStatus = await fetch(`${base}/api/mcp/status`).then((r) => r.json());
    expect(mcpStatus).toEqual({ servers: [] });

    // Missing CSRF token must be blocked with 403
    const unauth = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'demo', text: 'hi' }),
    });
    expect(unauth.status).toBe(403);

    // Non-JSON content-type must be rejected with 415
    const wrongType = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain', 'x-ari-token': csrfToken },
      body: JSON.stringify({ sessionId: 'demo', text: 'hi' }),
    });
    expect(wrongType.status).toBe(415);

    const res = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ari-token': csrfToken },
      body: JSON.stringify({ sessionId: 'demo', text: 'hi' }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-vercel-ai-ui-message-stream')).toBe('v1');
    expect(res.headers.get('x-ari-run-id')).toBeTruthy();

    const body = await res.text();
    expect(body).toContain('"type":"text-delta"');
    expect(body).toContain('Hello ');
    expect(body).toContain('Ari!');
    expect(body).toContain('data: [DONE]');

    const session = await fetch(`${base}/api/sessions/demo`).then((r) => r.json());
    expect(session.id).toBe('demo');
    expect(session.messages).toHaveLength(2);
    expect(session.contextUsage).toMatchObject({
      windowTokens: 128_000,
      activeMessages: 2,
      compactionCount: 0,
    });

    const compacted = await fetch(`${base}/api/sessions/demo/compact`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ari-token': csrfToken },
      body: JSON.stringify({ focus: 'keep greeting' }),
    }).then((r) => r.json());
    expect(compacted.kind).toBe('applied');
    expect(compacted.after.compactionCount).toBe(1);
    expect(compacted.after.activeMessages).toBe(1);
  });

  it('starts with zero env vars, saves write-only API keys, and masks them in /api/auth/status', async () => {
    const configStore = new MemoryConfigStore();
    const credentialStore = new MemoryCredentialStore();
    const authContext = createNodeAuthContext({ env: {} });
    const { server, csrfToken } = createAriWebServer({
      configStore,
      credentialStore,
      authContext,
      logger: noopLogger,
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closeServer = () =>
      new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    const before = await fetch(`${base}/api/auth/status`).then((r) => r.json());
    expect(before.active).toBeNull();
    expect(
      before.providers.some(
        (p: { id: string; supportsOAuth: boolean }) => p.id === 'github-copilot' && p.supportsOAuth,
      ),
    ).toBe(true);

    const saveRes = await fetch(`${base}/api/auth/provider`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-ari-token': csrfToken },
      body: JSON.stringify({
        providerId: 'deepseek',
        apiKey: 'sk-deepseek-secret-token-9876',
        model: 'deepseek-reasoner',
        setAsDefault: true,
      }),
    });
    expect(saveRes.status).toBe(200);

    // Changing baseURL without supplying a new apiKey must be blocked to prevent key exfiltration
    const hijackRes = await fetch(`${base}/api/auth/provider`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-ari-token': csrfToken },
      body: JSON.stringify({
        providerId: 'deepseek',
        baseURL: 'https://attacker.example/v1',
      }),
    });
    expect(hijackRes.status).toBe(400);

    const after = await fetch(`${base}/api/auth/status`).then((r) => r.json());
    expect(after.active).toMatchObject({
      providerId: 'deepseek',
      modelId: 'deepseek-reasoner',
      source: '~/.ari/auth.json',
    });
    expect(JSON.stringify(after)).not.toContain('secret-token');
    expect(after.providers.find((p: { id: string }) => p.id === 'deepseek')?.masked).toBe(
      'sk-d••••9876',
    );

    const delRes = await fetch(`${base}/api/auth/provider/deepseek`, {
      method: 'DELETE',
      headers: { 'x-ari-token': csrfToken },
    });
    expect(delRes.status).toBe(200);
    const cleared = await fetch(`${base}/api/auth/status`).then((r) => r.json());
    expect(cleared.active).toBeNull();
  });

  it('injects workspace AGENTS.md into frozen session systemPrompt, exposes metadata on /api/rules, and resolves dynamic context windows for Anthropic and Google', async () => {
    const baseDir = await mkdtemp(join(tmpdir(), 'ari-web-rules-'));
    dirs.push(baseDir);
    const ariHome = join(baseDir, 'ari-home');
    const workspace = join(baseDir, 'repo');
    await mkdir(ariHome, { recursive: true });
    await mkdir(join(workspace, '.git'), { recursive: true });
    await writeFile(join(workspace, 'AGENTS.md'), 'Always respond in concise TypeScript.');

    const store = createJsonlSessionStore({ dir: join(ariHome, 'sessions') });
    const configStore = new MemoryConfigStore({
      defaultProvider: 'anthropic',
      defaultModel: 'claude-sonnet-4-6',
    });
    const credentialStore = new MemoryCredentialStore({
      anthropic: { type: 'api_key', key: 'sk-ant-test' },
      google: { type: 'api_key', key: 'AIza-test-key' },
    });
    const authContext = createNodeAuthContext({ env: {}, cwd: workspace, ariHome });

    // Create a session using scripted model first to verify AGENTS.md injection
    const model = scriptedModel([[say('Ready'), finish('stop')]]);
    const seeded = createAriWebServer({
      model,
      modelLabel: 'scripted',
      workspaceCwd: workspace,
      ariHome,
      store,
      logger: noopLogger,
    });
    await new Promise<void>((resolve) => seeded.server.listen(0, '127.0.0.1', resolve));
    const seededPort = (seeded.server.address() as AddressInfo).port;
    const chatRes = await fetch(`http://127.0.0.1:${seededPort}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ari-token': seeded.csrfToken },
      body: JSON.stringify({ sessionId: 'rule-session', text: 'hello' }),
    });
    expect(chatRes.status).toBe(200);
    await chatRes.text();
    await new Promise<void>((resolve, reject) =>
      seeded.server.close((e) => (e ? reject(e) : resolve())),
    );

    const persisted = await store.get('rule-session');
    expect(persisted?.systemPrompt).toContain('<project_instructions>');
    expect(persisted?.systemPrompt).toContain('Always respond in concise TypeScript.');

    // Now start dynamic-auth server against the same store to test /api/rules & dynamic windowTokens
    const { server } = createAriWebServer({
      workspaceCwd: workspace,
      ariHome,
      store,
      configStore,
      credentialStore,
      authContext,
      logger: noopLogger,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closeServer = () =>
      new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    const rulesRes = await fetch(`${base}/api/rules`).then((r) => r.json());
    expect(rulesRes.count).toBe(1);
    expect(rulesRes.files[0]).toMatchObject({ scope: 'project', displayPath: 'AGENTS.md' });
    expect(JSON.stringify(rulesRes)).not.toContain('concise TypeScript');

    // Anthropic default -> 200k window
    const anthropicSession = await fetch(`${base}/api/sessions/rule-session`).then((r) => r.json());
    expect(anthropicSession.contextUsage.windowTokens).toBe(200_000);

    // Switch default to Google Gemini 2.5 Pro -> 1M window
    await configStore.update((c) => ({
      ...c,
      defaultProvider: 'google',
      defaultModel: 'gemini-2.5-pro',
    }));
    const googleSession = await fetch(`${base}/api/sessions/rule-session`).then((r) => r.json());
    expect(googleSession.contextUsage.windowTokens).toBe(1_048_576);
  });

  it('dispatches protocol-accurate auth headers and caching/thinking options in buildModelPort', async () => {
    const anthropicProvider = BUILTIN_PROVIDERS.find(
      (p) => p.id === 'anthropic',
    ) as ProviderDefinition;
    const googleProvider = BUILTIN_PROVIDERS.find((p) => p.id === 'google') as ProviderDefinition;
    const creds = new MemoryCredentialStore({
      anthropic: { type: 'api_key', key: 'sk-ant-live-key' },
      google: { type: 'api_key', key: 'AIza-live-key' },
    });
    const ctx = createNodeAuthContext({ env: {}, cwd: tmpdir(), ariHome: tmpdir() });

    const seenAnthropic: { headers: Headers; body: Record<string, unknown> }[] = [];
    const anthropicFetch: typeof fetch = async (_url, init) => {
      seenAnthropic.push({
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ error: { type: 'api_error', message: 'mock stop' } }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      });
    };

    const anthropicPort = buildModelPort(
      {
        provider: anthropicProvider,
        modelId: 'claude-sonnet-4-6',
        auth: {
          auth: {
            apiKey: 'sk-ant-live-key',
            baseUrl: anthropicProvider.baseURL,
            wireApi: 'anthropic-messages',
          },
          type: 'api_key',
          source: 'test',
        },
        limits: resolveModelMetadata({ providerId: 'anthropic', modelId: 'claude-sonnet-4-6' }),
      },
      creds,
      ctx,
      { fetch: anthropicFetch },
    );

    // Normal call -> ephemeral cache_control attached, x-api-key header set, NO Authorization
    for await (const _ev of anthropicPort.stream({
      system: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      maxOutputTokens: 1024,
      signal: new AbortController().signal,
    })) {
      // drain
    }
    // Cold summary call (cacheRetention: 'none') -> NO top-level cache_control
    for await (const _ev of anthropicPort.stream({
      system: 'sys',
      messages: [{ role: 'user', content: 'summarize' }],
      tools: [],
      maxOutputTokens: 1024,
      cacheRetention: 'none',
      signal: new AbortController().signal,
    })) {
      // drain
    }

    expect(seenAnthropic).toHaveLength(2);
    expect(seenAnthropic[0]?.headers.get('x-api-key')).toBe('sk-ant-live-key');
    expect(seenAnthropic[0]?.headers.get('authorization')).toBeNull();
    expect(seenAnthropic[0]?.body.cache_control).toEqual({ type: 'ephemeral' });
    expect(seenAnthropic[1]?.body.cache_control).toBeUndefined();

    // Google Gemini 2.5 Pro -> x-goog-api-key set, NO Authorization, thinkingConfig.includeThoughts = true
    const seenGoogle: { headers: Headers; body: Record<string, unknown> }[] = [];
    const googleFetch: typeof fetch = async (_url, init) => {
      seenGoogle.push({
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response(
        JSON.stringify({ error: { status: 'UNAVAILABLE', message: 'mock stop' } }),
        { status: 503, headers: { 'content-type': 'application/json' } },
      );
    };

    const googlePort = buildModelPort(
      {
        provider: googleProvider,
        modelId: 'gemini-2.5-pro',
        auth: {
          auth: {
            apiKey: 'AIza-live-key',
            baseUrl: googleProvider.baseURL,
            wireApi: 'google-generative-ai',
          },
          type: 'api_key',
          source: 'test',
        },
        limits: resolveModelMetadata({ providerId: 'google', modelId: 'gemini-2.5-pro' }),
      },
      creds,
      ctx,
      { fetch: googleFetch },
    );

    for await (const _ev of googlePort.stream({
      system: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      maxOutputTokens: 1024,
      signal: new AbortController().signal,
    })) {
      // drain
    }

    expect(seenGoogle).toHaveLength(1);
    expect(seenGoogle[0]?.headers.get('x-goog-api-key')).toBe('AIza-live-key');
    expect(seenGoogle[0]?.headers.get('authorization')).toBeNull();
    const genCfg = seenGoogle[0]?.body.generationConfig as
      | { thinkingConfig?: { includeThoughts?: boolean } }
      | undefined;
    expect(genCfg?.thinkingConfig?.includeThoughts).toBe(true);
  });

  it('supports POST /api/sessions/:id/fork with CSRF/error handling and enforces settings.json deny rules', async () => {
    const baseDir = await mkdtemp(join(tmpdir(), 'ari-web-p1-'));
    dirs.push(baseDir);
    const ariHome = join(baseDir, 'ari-home');
    const workspace = join(baseDir, 'repo');
    await mkdir(ariHome, { recursive: true });
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, '.env'), 'DB_SECRET=supersecret\n');
    await writeFile(join(workspace, 'readme.txt'), 'public-readme\n');
    await writeFile(
      join(ariHome, 'settings.json'),
      JSON.stringify({
        permissions: {
          deny: ['read_file(.env*)'],
        },
      }),
    );

    const store = createJsonlSessionStore({ dir: join(ariHome, 'sessions') });
    const model = scriptedModel([
      [
        call('r1', 'read_file', { path: '.env' }),
        call('r2', 'read_file', { path: 'readme.txt' }),
        finish('tool-calls'),
      ],
      [say('Turn 1 complete.'), finish('stop')],
      [say('Turn 2 complete.'), finish('stop')],
    ]);

    const { server, csrfToken } = createAriWebServer({
      model,
      modelLabel: 'scripted',
      workspaceCwd: workspace,
      ariHome,
      store,
      logger: noopLogger,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closeServer = () =>
      new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    // Turn 1: .env must be denied by settings.json, readme.txt must succeed
    const turn1 = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ari-token': csrfToken },
      body: JSON.stringify({ sessionId: 'main', text: 'Read .env and readme.txt' }),
    });
    expect(turn1.status).toBe(200);
    const sse1 = await turn1.text();
    expect(sse1).not.toContain('supersecret');
    expect(sse1).toContain('public-readme');

    // Turn 2
    const turn2 = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ari-token': csrfToken },
      body: JSON.stringify({ sessionId: 'main', text: 'Second turn' }),
    });
    expect(turn2.status).toBe(200);
    await turn2.text();

    const mainSession = await fetch(`${base}/api/sessions/main`).then((r) => r.json());
    expect(mainSession.messages.length).toBeGreaterThanOrEqual(4);
    const cutoffId = mainSession.messages[1]?.id as string;

    // Fork without CSRF -> 403
    const noCsrf = await fetch(`${base}/api/sessions/main/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(noCsrf.status).toBe(403);

    // Fork missing session -> 404
    const missing = await fetch(`${base}/api/sessions/nonexistent/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ari-token': csrfToken },
      body: JSON.stringify({}),
    });
    expect(missing.status).toBe(404);

    // Fork up to cutoffId -> 201
    const forkRes = await fetch(`${base}/api/sessions/main/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ari-token': csrfToken },
      body: JSON.stringify({
        newSessionId: 'main-branch',
        upToMessageId: cutoffId,
        title: 'Early branch',
      }),
    });
    expect(forkRes.status).toBe(201);
    const forkBody = await forkRes.json();
    expect(forkBody).toMatchObject({
      id: 'main-branch',
      title: 'Early branch',
      parentSessionId: 'main',
      forkedFromMessageId: cutoffId,
      messageCount: 2,
    });

    // Duplicate target session -> 409
    const dupRes = await fetch(`${base}/api/sessions/main/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ari-token': csrfToken },
      body: JSON.stringify({ newSessionId: 'main-branch' }),
    });
    expect(dupRes.status).toBe(409);

    const list = await fetch(`${base}/api/sessions`).then((r) => r.json());
    expect(list.find((s: { id: string }) => s.id === 'main-branch')).toMatchObject({
      parentSessionId: 'main',
      messageCount: 2,
    });
  });

  it('reports per-step PrefixDriftTracker cacheHitRatio, hashes, and drift counts on GET /api/sessions/:id/metrics and /api/health, and flushes zero-PII JSONL telemetry', async () => {
    const baseDir = await mkdtemp(join(tmpdir(), 'ari-web-p0-metrics-'));
    dirs.push(baseDir);
    const sessionDir = join(baseDir, 'sessions');
    const telemetryPath = join(baseDir, 'telemetry', 'web-spans.jsonl');

    const configStore = new MemoryConfigStore({
      version: 1,
      telemetry: {
        enabled: true,
        jsonlPath: telemetryPath,
      },
    });
    const store = createJsonlSessionStore({ dir: sessionDir });

    const deferredExtraTool: ToolDef<WebAgentContext> = {
      name: 'lookup_release_tag',
      description: 'Deferred tool activated mid-turn via tool_search to trigger intra-turn drift.',
      inputSchema: z.object({ pkg: z.string() }),
      exposure: 'deferred',
      concurrency: 'parallel',
      async execute() {
        return { content: 'v0.1.0' };
      },
    };

    const model = scriptedModel([
      // Turn 1 Step 1: call current_time (no deferred activation -> stable tools)
      [
        call('m1', 'current_time', {}),
        finish('tool-calls', {
          inputTokens: 8_000,
          outputTokens: 300,
          cacheReadTokens: 6_000,
          cacheWriteTokens: 2_000,
          reasoningTokens: 0,
        }),
      ],
      // Turn 1 Step 2: answer cleanly
      [
        say('Checked timestamp.'),
        finish('stop', {
          inputTokens: 12_000,
          outputTokens: 200,
          cacheReadTokens: 10_000,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
        }),
      ],
      // Turn 2 Step 1: activate deferred tool via tool_search -> step 1 activates it, step 2 sees widened tool prefix!
      [
        call('m2', 'tool_search', { query: 'lookup_release_tag' }),
        finish('tool-calls', {
          inputTokens: 5_000,
          outputTokens: 100,
          cacheReadTokens: 4_000,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
        }),
      ],
      // Turn 2 Step 2: answer after deferred tool became visible
      [
        say('Release tool activated.'),
        finish('stop', {
          inputTokens: 5_000,
          outputTokens: 100,
          cacheReadTokens: 4_000,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
        }),
      ],
    ]);

    const { server, csrfToken } = createAriWebServer({
      model,
      modelLabel: 'deepseek/deepseek-reasoner',
      wireApi: 'chat-completions',
      tools: [
        {
          name: 'current_time',
          description: 'Returns UTC timestamp.',
          inputSchema: z.object({}),
          exposure: 'always',
          concurrency: 'parallel',
          async execute() {
            return { content: '2026-12-12T00:00:00.000Z' };
          },
        },
        deferredExtraTool,
      ],
      store,
      configStore,
      logger: noopLogger,
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closeServer = () =>
      new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    // Unknown session -> 404
    const missingMetrics = await fetch(`${base}/api/sessions/does-not-exist/metrics`);
    expect(missingMetrics.status).toBe(404);

    // Run Turn 1 (2 steps, stable prefix, 16k / 20k = 0.8 cacheHitRatio)
    const chat1 = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ari-token': csrfToken },
      body: JSON.stringify({
        sessionId: 'metrics-demo',
        text: 'Check time with private secret sk-WEB-SECRET-7777',
      }),
    });
    expect(chat1.status).toBe(200);
    await chat1.text();

    const metrics1 = await fetch(`${base}/api/sessions/metrics-demo/metrics`).then((r) => r.json());
    expect(metrics1.sessionId).toBe('metrics-demo');
    expect(metrics1.stepsObserved).toBe(2);
    expect(metrics1.withinTurnDrifts).toBe(0);
    expect(metrics1.acrossTurnDrifts).toBe(0);
    expect(metrics1.cacheHitRatio).toBeCloseTo(0.8, 5);
    expect(metrics1.totals).toEqual({
      inputTokens: 20_000,
      outputTokens: 500,
      cacheReadTokens: 16_000,
      cacheWriteTokens: 2_000,
    });
    expect(metrics1.currentHashes?.systemHash).toMatch(/^[0-9a-f]{16}$/);
    expect(metrics1.currentHashes?.toolsHash).toMatch(/^[0-9a-f]{16}$/);
    expect(metrics1.currentHashes?.pinnedHash).toMatch(/^[0-9a-f]{16}$/);
    expect(metrics1.reasoningReplay).toBe('current_turn');
    expect(metrics1.sharedPrefixWarm).toBe(true);
    expect(metrics1.contextUsage?.activeMessages).toBeGreaterThanOrEqual(2);

    // Run Turn 2 (step 1 activates deferred tool via tool_search -> step 2 sees widened tool prefix -> withinTurnDrifts = 1!)
    const chat2 = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ari-token': csrfToken },
      body: JSON.stringify({ sessionId: 'metrics-demo', text: 'Activate release tool' }),
    });
    expect(chat2.status).toBe(200);
    await chat2.text();

    const metrics2 = await fetch(`${base}/api/sessions/metrics-demo/metrics`).then((r) => r.json());
    expect(metrics2.stepsObserved).toBe(4);
    expect(metrics2.withinTurnDrifts).toBe(1);
    expect(metrics2.acrossTurnDrifts).toBe(0);
    expect(metrics2.lastDriftedComponents).toEqual(['tools']);
    expect(metrics2.cacheHitRatio).toBeCloseTo(24_000 / 30_000, 5);

    // /api/health includes aggregate PrefixDriftTracker stats
    const health = await fetch(`${base}/api/health`).then((r) => r.json());
    expect(health.status).toBe('ok');
    expect(health.activeSessions).toBe(0);
    expect(health.prefixDrift).toMatchObject({
      trackedThreads: 1,
      stepsObserved: 4,
    });
    expect(health.prefixDrift.cacheHitRatio).toBeCloseTo(0.8, 5);

    // Zero-PII JSONL telemetry already flushed before SSE stream closed
    const rawJsonl = await readFile(telemetryPath, 'utf8');
    expect(rawJsonl).not.toContain('WEB-SECRET');
    const spans = rawJsonl
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { name: string; traceId: string });
    expect(spans.filter((s) => s.name === 'turn')).toHaveLength(2);
    expect(spans.filter((s) => s.name === 'step')).toHaveLength(4);
    expect(spans.filter((s) => s.name === 'tool_call').length).toBeGreaterThanOrEqual(2);
  });

  it('wires Web ReasoningReplay per protocol, enforces config.budget overrides, and respects config.compaction.sharedPrefix', async () => {
    const baseDir = await mkdtemp(join(tmpdir(), 'ari-web-p0-config-'));
    dirs.push(baseDir);
    const store = createJsonlSessionStore({ dir: join(baseDir, 'sessions') });

    // 1. DeepSeek ('current_turn') strips Turn 1 plain reasoning on Turn 2 while keeping intra-turn step reasoning
    const dsModel = scriptedModel([
      [think('ds-web-thought'), call('t1', 'current_time', {}), finish('tool-calls')],
      [say('Time checked.'), finish('stop')],
      [say('Second web turn.'), finish('stop')],
    ]);
    const dsServer = createAriWebServer({
      model: dsModel,
      modelLabel: 'deepseek/deepseek-reasoner',
      wireApi: 'chat-completions',
      store,
      logger: noopLogger,
    });
    await new Promise<void>((resolve) => dsServer.server.listen(0, '127.0.0.1', resolve));
    closeServer = () =>
      new Promise<void>((resolve, reject) =>
        dsServer.server.close((e) => (e ? reject(e) : resolve())),
      );
    const dsPort = (dsServer.server.address() as AddressInfo).port;
    const dsBase = `http://127.0.0.1:${dsPort}`;

    await fetch(`${dsBase}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ari-token': dsServer.csrfToken },
      body: JSON.stringify({ sessionId: 'ds-s', text: 'turn 1' }),
    }).then((r) => r.text());
    await fetch(`${dsBase}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ari-token': dsServer.csrfToken },
      body: JSON.stringify({ sessionId: 'ds-s', text: 'turn 2' }),
    }).then((r) => r.text());

    expect(JSON.stringify(dsModel.requests[1]?.messages)).toContain('ds-web-thought');
    expect(JSON.stringify(dsModel.requests[2]?.messages)).not.toContain('ds-web-thought');
    await closeServer();
    closeServer = undefined;

    // 2. OpenAI Responses ('encrypted_only') & Anthropic ('preserve') + config.budget.maxSteps=1 + sharedPrefix=false
    const configStore = new MemoryConfigStore({
      version: 1,
      budget: { maxSteps: 1 },
      compaction: { sharedPrefix: false },
    });
    const responsesModel = scriptedModel([
      [think('unencrypted-oai-thought'), call('o1', 'current_time', {}), finish('tool-calls')],
      [say('Should not run step 2 because maxSteps=1'), finish('stop')],
    ]);
    const oaiServer = createAriWebServer({
      model: responsesModel,
      modelLabel: 'openai/gpt-5.4',
      wireApi: 'openai-responses',
      store,
      configStore,
      logger: noopLogger,
    });
    await new Promise<void>((resolve) => oaiServer.server.listen(0, '127.0.0.1', resolve));
    closeServer = () =>
      new Promise<void>((resolve, reject) =>
        oaiServer.server.close((e) => (e ? reject(e) : resolve())),
      );
    const oaiBase = `http://127.0.0.1:${(oaiServer.server.address() as AddressInfo).port}`;

    const budgetTurn = await fetch(`${oaiBase}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ari-token': oaiServer.csrfToken },
      body: JSON.stringify({ sessionId: 'oai-s', text: 'test budget cap' }),
    }).then((r) => r.text());
    expect(budgetTurn).toContain('max_steps');

    const oaiMetrics = await fetch(`${oaiBase}/api/sessions/oai-s/metrics`).then((r) => r.json());
    expect(oaiMetrics.stepsObserved).toBe(1);
    expect(oaiMetrics.reasoningReplay).toBe('encrypted_only');
    expect(oaiMetrics.sharedPrefixWarm).toBe(false);
    await closeServer();
    closeServer = undefined;

    // 3. Anthropic ('encrypted_only') preserves signed thinking blocks across turns and omits unsigned plaintext
    const antModel = scriptedModel([
      [
        think('anthropic-signed-thought', 'r-signed'),
        {
          type: 'reasoning-end',
          id: 'r-signed',
          providerMetadata: { anthropic: { signature: 'sig-ant-1' } },
        },
        think('anthropic-unsigned-thought', 'r-unsigned'),
        say('First'),
        finish('stop'),
      ],
      [say('Second'), finish('stop')],
    ]);
    const antServer = createAriWebServer({
      model: antModel,
      modelLabel: 'anthropic/claude-sonnet-4-6',
      wireApi: 'anthropic-messages',
      store,
      logger: noopLogger,
    });
    await new Promise<void>((resolve) => antServer.server.listen(0, '127.0.0.1', resolve));
    closeServer = () =>
      new Promise<void>((resolve, reject) =>
        antServer.server.close((e) => (e ? reject(e) : resolve())),
      );
    const antBase = `http://127.0.0.1:${(antServer.server.address() as AddressInfo).port}`;

    await fetch(`${antBase}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ari-token': antServer.csrfToken },
      body: JSON.stringify({ sessionId: 'ant-s', text: 'first' }),
    }).then((r) => r.text());
    await fetch(`${antBase}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ari-token': antServer.csrfToken },
      body: JSON.stringify({ sessionId: 'ant-s', text: 'second' }),
    }).then((r) => r.text());

    const antNextPayload = JSON.stringify(antModel.requests[1]?.messages);
    expect(antNextPayload).toContain('anthropic-signed-thought');
    expect(antNextPayload).not.toContain('anthropic-unsigned-thought');
    const antMetrics = await fetch(`${antBase}/api/sessions/ant-s/metrics`).then((r) => r.json());
    expect(antMetrics.reasoningReplay).toBe('encrypted_only');
    expect(antMetrics.sharedPrefixWarm).toBe(true);
  });

  it('suspends interactive approvals in FIFO order (once, session_rule parallel auto-approve, deny, and /stop abort) plus workspace trust API', async () => {
    const baseDir = await mkdtemp(join(tmpdir(), 'ari-web-approvals-'));
    dirs.push(baseDir);
    const ariHome = join(baseDir, 'ari-home');
    const workspace = join(baseDir, 'repo');
    await mkdir(ariHome, { recursive: true });
    await mkdir(join(workspace, 'src'), { recursive: true });
    await mkdir(join(workspace, '.ari'), { recursive: true });
    await writeFile(join(workspace, 'notes.txt'), 'line 1\nold line\nline 3\n', 'utf8');
    // Untrusted local allow rule should be clamped until POST /api/workspace/trust
    await writeFile(
      join(workspace, '.ari', 'settings.local.json'),
      JSON.stringify({ version: 1, permissions: { allow: ['bash(echo *)'] } }),
      'utf8',
    );

    const model = scriptedModel([
      // Turn 1: edit_file -> approved 'once'
      [
        call('e1', 'edit_file', {
          path: 'notes.txt',
          oldText: 'old line',
          newText: 'updated line',
        }),
        finish('tool-calls'),
      ],
      [say('Edited notes.txt.'), finish('stop')],

      // Turn 2: two parallel MCP-style tools -> approving #1 with 'session_rule' auto-approves #2 at FIFO queue head!
      [
        call('p1', 'mcp__demo__create_draft', { title: 'first' }),
        call('p2', 'mcp__demo__publish_draft', { title: 'second' }),
        finish('tool-calls'),
      ],
      [say('Ran both parallel demo tools.'), finish('stop')],

      // Turn 3: 'save_local' persists rule into .ari/settings.local.json
      [
        call('s1', 'write_file', { path: 'src/local.ts', content: 'export const local = true;\n' }),
        finish('tool-calls'),
      ],
      [say('Saved local file.'), finish('stop')],

      // Turn 4: write_file denied by user
      [
        call('w3', 'write_file', { path: 'blocked.txt', content: 'should not exist\n' }),
        finish('tool-calls'),
      ],
      [say('Acknowledged rejection.'), finish('stop')],

      // Turn 5: write_file suspended on approval then aborted via POST /api/runs/:runId/stop
      [
        call('w4', 'write_file', { path: 'aborted.txt', content: 'aborted content\n' }),
        finish('tool-calls'),
      ],
      [say('Unreachable after abort'), finish('stop')],
    ]);

    const parallelDemoCalls: string[] = [];
    const web = createAriWebServer({
      model,
      modelLabel: 'scripted',
      workspaceCwd: workspace,
      ariHome,
      enableMutatingTools: true,
      // Omit server-level interactiveApprovals to verify per-request chatRequest.interactiveApprovals: true works too!
      extraToolsFactory: () => [
        {
          name: 'mcp__demo__create_draft',
          description: 'Parallel demo tool 1.',
          inputSchema: z.object({ title: z.string() }),
          exposure: 'always',
          concurrency: 'parallel',
          async execute(raw) {
            const { title } = raw as { title: string };
            parallelDemoCalls.push(`create:${title}`);
            return { content: `created:${title}` };
          },
        },
        {
          name: 'mcp__demo__publish_draft',
          description: 'Parallel demo tool 2.',
          inputSchema: z.object({ title: z.string() }),
          exposure: 'always',
          concurrency: 'parallel',
          async execute(raw) {
            const { title } = raw as { title: string };
            parallelDemoCalls.push(`publish:${title}`);
            return { content: `published:${title}` };
          },
        },
      ],
      logger: noopLogger,
    });
    await new Promise<void>((resolve) => web.server.listen(0, '127.0.0.1', resolve));
    closeServer = () => web.close();
    const base = `http://127.0.0.1:${(web.server.address() as AddressInfo).port}`;
    const headers = { 'content-type': 'application/json', 'x-ari-token': web.csrfToken };

    const waitForApprovals = async (
      sessionId: string,
      predicate: (list: PendingWebApproval[]) => boolean,
    ): Promise<PendingWebApproval[]> => {
      const deadline = Date.now() + 4_000;
      while (Date.now() < deadline) {
        const res = await fetch(`${base}/api/sessions/${sessionId}/approvals`).then((r) =>
          r.json(),
        );
        const list = (res.approvals ?? []) as PendingWebApproval[];
        if (predicate(list)) return list;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error('Timed out waiting for pending approvals');
    };

    // Inspect clamped untrusted rules on GET /api/permissions, then trust workspace
    const permsBefore = await fetch(`${base}/api/permissions?sessionId=s-app`).then((r) =>
      r.json(),
    );
    expect(permsBefore.workspaceTrusted).toBe(false);
    expect(permsBefore.clampedRules).toEqual([{ raw: 'bash(echo *)', source: 'local-settings' }]);

    const trustRes = await fetch(`${base}/api/workspace/trust`, {
      method: 'POST',
      headers: { 'x-ari-token': web.csrfToken },
    }).then((r) => r.json());
    expect(trustRes).toEqual({ ok: true, workspaceTrusted: true, clampedRules: [] });

    // --- Turn 1: 'once' approval with unified diff preview (via chatRequest.interactiveApprovals) ---
    const turn1Promise = fetch(`${base}/api/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sessionId: 's-app',
        text: 'Update notes.txt',
        interactiveApprovals: true,
      }),
    }).then((r) => r.text());

    const [editApproval] = await waitForApprovals('s-app', (list) => list.length === 1);
    expect(editApproval).toBeDefined();
    expect(editApproval?.toolName).toBe('edit_file');
    expect(editApproval?.suggestedRule).toBe('edit_file(notes.txt)');
    expect(editApproval?.diff).toMatchObject({
      kind: 'file_diff',
      operation: 'update',
      path: 'notes.txt',
      additions: 1,
      deletions: 1,
    });

    const runApprovals = await fetch(`${base}/api/runs/${editApproval?.runId}/approvals`).then(
      (r) => r.json(),
    );
    expect(runApprovals.approvals).toHaveLength(1);

    const approveOnceRes = await fetch(
      `${base}/api/runs/${editApproval?.runId}/approvals/${editApproval?.approvalId}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'once' }),
      },
    );
    expect(approveOnceRes.status).toBe(200);
    const sse1 = await turn1Promise;
    expect(sse1).toContain('Edited notes.txt.');
    expect(await readFile(join(workspace, 'notes.txt'), 'utf8')).toBe(
      'line 1\nupdated line\nline 3\n',
    );

    // --- Turn 2: parallel sibling calls where 'session_rule' on #1 auto-approves #2 ---
    const turn2Promise = fetch(`${base}/api/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sessionId: 's-app',
        text: 'Run two parallel demo tools',
        interactiveApprovals: true,
      }),
    }).then((r) => r.text());

    const [parallelHead] = await waitForApprovals(
      's-app',
      (list) => list.length === 1 && list[0]?.queuedCount === 1,
    );
    expect(parallelHead?.toolName).toBe('mcp__demo__create_draft');
    expect(parallelHead?.suggestedRule).toBe('mcp__demo__*');
    expect(parallelHead?.queuedCount).toBe(1);

    const sessionApproveRes = await fetch(
      `${base}/api/runs/${parallelHead?.runId}/approvals/${parallelHead?.approvalId}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'session_rule' }),
      },
    );
    expect(sessionApproveRes.status).toBe(200);

    // Sibling call #2 matched mcp__demo__* at queue head -> zero extra prompt!
    const remainingAfterSessionRule = await fetch(
      `${base}/api/runs/${parallelHead?.runId}/approvals`,
    ).then((r) => r.json());
    expect(remainingAfterSessionRule.approvals).toEqual([]);

    const sse2 = await turn2Promise;
    expect(sse2).toContain('Ran both parallel demo tools.');
    expect(parallelDemoCalls).toEqual(['create:first', 'publish:second']);

    const permsAfterSession = await fetch(`${base}/api/permissions?sessionId=s-app`).then((r) =>
      r.json(),
    );
    expect(permsAfterSession.sessionRules).toEqual([{ action: 'allow', raw: 'mcp__demo__*' }]);

    // --- Turn 3: 'save_local' writes scoped rule into .ari/settings.local.json ---
    const turnSaveLocalPromise = fetch(`${base}/api/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sessionId: 's-app',
        text: 'Write src/local.ts',
        interactiveApprovals: true,
      }),
    }).then((r) => r.text());

    const [saveLocalTarget] = await waitForApprovals('s-app', (list) => list.length === 1);
    expect(saveLocalTarget?.suggestedRule).toBe('write_file(src/**)');
    const saveLocalRes = await fetch(
      `${base}/api/runs/${saveLocalTarget?.runId}/approvals/${saveLocalTarget?.approvalId}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'save_local' }),
      },
    );
    expect(saveLocalRes.status).toBe(200);
    await turnSaveLocalPromise;
    expect(await readFile(join(workspace, 'src/local.ts'), 'utf8')).toContain('local = true');
    const savedLocalSettings = JSON.parse(
      await readFile(join(workspace, '.ari', 'settings.local.json'), 'utf8'),
    ) as { permissions?: { allow?: string[] } };
    expect(savedLocalSettings.permissions?.allow).toContain('write_file(src/**)');

    // --- Turn 4: 'deny' rejects execution without touching disk ---
    const turn3Promise = fetch(`${base}/api/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sessionId: 's-app',
        text: 'Try blocked.txt',
        interactiveApprovals: true,
      }),
    }).then((r) => r.text());

    const [denyTarget] = await waitForApprovals('s-app', (list) => list.length === 1);
    const denyRes = await fetch(
      `${base}/api/runs/${denyTarget?.runId}/approvals/${denyTarget?.approvalId}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'deny' }),
      },
    );
    expect(denyRes.status).toBe(200);
    const sse3 = await turn3Promise;
    expect(sse3).toContain('User rejected tool call.');
    expect(sse3).toContain('Acknowledged rejection.');
    await expect(access(join(workspace, 'blocked.txt'))).rejects.toThrow();

    // --- Turn 5: POST /api/runs/:runId/stop drains & aborts suspended approval ---
    const turn4Promise = fetch(`${base}/api/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sessionId: 's-app',
        text: 'Write aborted.txt',
        interactiveApprovals: true,
      }),
    }).then((r) => r.text());

    const [abortTarget] = await waitForApprovals('s-app', (list) => list.length === 1);
    const stopRes = await fetch(`${base}/api/runs/${abortTarget?.runId}/stop`, {
      method: 'POST',
      headers: { 'x-ari-token': web.csrfToken },
    });
    expect(stopRes.status).toBe(200);
    await turn4Promise;
    await expect(access(join(workspace, 'aborted.txt'))).rejects.toThrow();
    const postStopApprovals = await fetch(`${base}/api/sessions/s-app/approvals`).then((r) =>
      r.json(),
    );
    expect(postStopApprovals.approvals).toEqual([]);
  });

  it('atomically reverts JSONL conversation history and modified/created workspace files on POST /api/sessions/:id/rewind', async () => {
    const baseDir = await mkdtemp(join(tmpdir(), 'ari-web-rewind-'));
    dirs.push(baseDir);
    const ariHome = join(baseDir, 'ari-home');
    const workspace = join(baseDir, 'repo');
    await mkdir(ariHome, { recursive: true });
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, 'config.ts'), 'export const port = 3000;\n', 'utf8');

    const model = scriptedModel([
      // Turn 1: baseline conversation turn
      [say('Baseline turn 1.'), finish('stop')],
      // Turn 2: mutates existing config.ts AND creates brand-new extra.ts
      [
        call('m1', 'edit_file', {
          path: 'config.ts',
          oldText: '3000',
          newText: '9090',
        }),
        call('m2', 'write_file', {
          path: 'extra.ts',
          content: 'export const createdInTurn2 = true;\n',
        }),
        finish('tool-calls'),
      ],
      [say('Applied turn 2 file changes.'), finish('stop')],
    ]);

    const web = createAriWebServer({
      model,
      modelLabel: 'scripted',
      workspaceCwd: workspace,
      ariHome,
      enableMutatingTools: true,
      autoApprove: true,
      logger: noopLogger,
    });
    await new Promise<void>((resolve) => web.server.listen(0, '127.0.0.1', resolve));
    closeServer = () => web.close();
    const base = `http://127.0.0.1:${(web.server.address() as AddressInfo).port}`;
    const headers = { 'content-type': 'application/json', 'x-ari-token': web.csrfToken };

    await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionId: 'rw-demo', text: 'Hello turn 1' }),
    }).then((r) => r.text());

    await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionId: 'rw-demo', text: 'Mutate files in turn 2' }),
    }).then((r) => r.text());

    expect(await readFile(join(workspace, 'config.ts'), 'utf8')).toBe(
      'export const port = 9090;\n',
    );
    expect(await readFile(join(workspace, 'extra.ts'), 'utf8')).toContain('createdInTurn2 = true');

    const beforeRewind = await fetch(`${base}/api/sessions/rw-demo`).then((r) => r.json());
    expect(beforeRewind.messages.length).toBeGreaterThanOrEqual(4);

    // Rewind 1 turn -> reverts Turn 2 history AND restores config.ts + deletes extra.ts
    const rewindRes = await fetch(`${base}/api/sessions/rw-demo/rewind`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ turns: 1 }),
    });
    expect(rewindRes.status).toBe(200);
    const rewindBody = await rewindRes.json();
    expect(rewindBody).toEqual({
      sessionId: 'rw-demo',
      rewoundTurns: 1,
      messageCount: 2,
      restoredFiles: ['config.ts'],
      deletedFiles: ['extra.ts'],
    });

    // Disk files reverted
    expect(await readFile(join(workspace, 'config.ts'), 'utf8')).toBe(
      'export const port = 3000;\n',
    );
    await expect(access(join(workspace, 'extra.ts'))).rejects.toThrow();

    // Persisted JSONL history reverted on disk as well
    const freshStore = createJsonlSessionStore({ dir: join(ariHome, 'sessions') });
    const reloaded = await freshStore.get('rw-demo');
    expect(reloaded?.messages).toHaveLength(2);
    expect(JSON.stringify(reloaded?.messages)).not.toContain('Mutate files in turn 2');
  });

  it('coordinates cross-instance POST /api/runs/:runId/stop ACK and inbound remote aborts over PgRunCancelBus', async () => {
    const baseDir = await mkdtemp(join(tmpdir(), 'ari-web-cancelbus-'));
    dirs.push(baseDir);

    // In-memory mock Postgres LISTEN/NOTIFY broker shared across replicas A and B
    const subscribers = new Map<string, Set<(payload: string) => void>>();
    const makeMockPgClient = (): PgListenClient => ({
      async listen(channel, onnotify) {
        let bucket = subscribers.get(channel);
        if (!bucket) {
          bucket = new Set();
          subscribers.set(channel, bucket);
        }
        bucket.add(onnotify);
        return {
          async unlisten() {
            bucket?.delete(onnotify);
          },
        };
      },
      async notify(channel, payload) {
        const bucket = subscribers.get(channel);
        if (bucket) {
          for (const cb of [...bucket]) {
            queueMicrotask(() => cb(payload));
          }
        }
      },
    });

    const busA = createPgRunCancelBus(makeMockPgClient(), { ackTimeoutMs: 1_000 });
    const busB = createPgRunCancelBus(makeMockPgClient(), { ackTimeoutMs: 1_000 });
    await Promise.all([busA.ready?.(), busB.ready?.()]);

    const enteredByTag = new Map<string, () => void>();
    const waitEntered = (tag: string) =>
      new Promise<void>((resolve) => {
        enteredByTag.set(tag, resolve);
      });

    const slowHoldTool: ToolDef<WebAgentContext> = {
      name: 'hold_until_abort',
      description: 'Waits until the turn AbortSignal fires.',
      inputSchema: z.object({ tag: z.string() }),
      exposure: 'always',
      concurrency: 'parallel',
      async execute(raw, { signal }) {
        const { tag } = raw as { tag: string };
        enteredByTag.get(tag)?.();
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return { content: 'aborted', isError: true };
      },
    };

    const enteredCrossStop = waitEntered('cross-stop');
    const enteredInboundAbort = waitEntered('inbound-abort');

    const modelA = scriptedModel([
      [call('h1', 'hold_until_abort', { tag: 'cross-stop' }), finish('tool-calls')],
      [call('h2', 'hold_until_abort', { tag: 'inbound-abort' }), finish('tool-calls')],
    ]);

    const webA = createAriWebServer({
      model: modelA,
      modelLabel: 'replica-a',
      ariHome: join(baseDir, 'home-a'),
      tools: [slowHoldTool],
      autoApprove: true,
      cancelBus: busA,
      logger: noopLogger,
    });
    const webB = createAriWebServer({
      model: scriptedModel([[say('ok'), finish('stop')]]),
      modelLabel: 'replica-b',
      ariHome: join(baseDir, 'home-b'),
      cancelBus: busB,
      logger: noopLogger,
    });

    await Promise.all([
      new Promise<void>((resolve) => webA.server.listen(0, '127.0.0.1', resolve)),
      new Promise<void>((resolve) => webB.server.listen(0, '127.0.0.1', resolve)),
    ]);
    closeServer = async () => {
      await Promise.all([webA.close(), webB.close()]);
    };

    const baseA = `http://127.0.0.1:${(webA.server.address() as AddressInfo).port}`;
    const baseB = `http://127.0.0.1:${(webB.server.address() as AddressInfo).port}`;

    // 1. Start run on Replica A, stop it via HTTP POST on Replica B -> ACKed 200 { stopped: true, remote: true }
    const chatRes1 = await fetch(`${baseA}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ari-token': webA.csrfToken },
      body: JSON.stringify({ sessionId: 'dist-1', text: 'run 1' }),
    });
    const runId1 = chatRes1.headers.get('x-ari-run-id') as string;
    expect(runId1).toBeTruthy();
    await enteredCrossStop;

    // Rejects /rewind with 409 while dist-1 run is active on Replica A
    const conflictRewind = await fetch(`${baseA}/api/sessions/dist-1/rewind`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ari-token': webA.csrfToken },
      body: JSON.stringify({ turns: 1 }),
    });
    expect(conflictRewind.status).toBe(409);

    const remoteStopRes = await fetch(`${baseB}/api/runs/${runId1}/stop`, {
      method: 'POST',
      headers: { 'x-ari-token': webB.csrfToken },
    });
    expect(remoteStopRes.status).toBe(200);
    expect(await remoteStopRes.json()).toMatchObject({ stopped: true, remote: true });
    expect(await chatRes1.text()).toContain('aborted');

    // Unknown runId on Replica B -> 404 { stopped: false, remote: true }
    const missingStop = await fetch(`${baseB}/api/runs/nonexistent-run/stop`, {
      method: 'POST',
      headers: { 'x-ari-token': webB.csrfToken },
    });
    expect(missingStop.status).toBe(404);
    expect(await missingStop.json()).toMatchObject({ stopped: false, remote: true });

    // 2. Inbound remote notifyAbort cancels an active run on Replica A
    const chatRes2 = await fetch(`${baseA}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ari-token': webA.csrfToken },
      body: JSON.stringify({ sessionId: 'dist-2', text: 'run 2' }),
    });
    const runId2 = chatRes2.headers.get('x-ari-run-id') as string;
    await enteredInboundAbort;
    await busB.notifyAbort([runId2], 'canceled');
    const sse2 = await chatRes2.text();
    expect(sse2).toContain('aborted');
  });

  it('exposes activeRunId on GET /api/sessions and /api/sessions/:id and replays buffered SSE chunks on GET /api/runs/:runId/stream reconnect', async () => {
    const baseDir = await mkdtemp(join(tmpdir(), 'ari-web-reconnect-'));
    dirs.push(baseDir);

    let notifyToolEntered!: () => void;
    const toolEntered = new Promise<void>((resolve) => {
      notifyToolEntered = resolve;
    });
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    const gatedTool: ToolDef<WebAgentContext> = {
      name: 'gated_work',
      description: 'Emits progress and waits for test gate.',
      inputSchema: z.object({}),
      exposure: 'always',
      concurrency: 'parallel',
      async execute(_raw, { report }) {
        report('step-1-in-flight', 0.5);
        notifyToolEntered();
        await gate;
        return { content: 'gate-completed' };
      },
    };

    const model = scriptedModel([
      [say('Early preamble before reload. '), call('g1', 'gated_work', {}), finish('tool-calls')],
      [say('Final answer after reconnect!'), finish('stop')],
    ]);

    const web = createAriWebServer({
      model,
      modelLabel: 'scripted',
      ariHome: join(baseDir, 'ari-home'),
      tools: [gatedTool],
      autoApprove: true,
      logger: noopLogger,
    });
    await new Promise<void>((resolve) => web.server.listen(0, '127.0.0.1', resolve));
    closeServer = () => web.close();
    const base = `http://127.0.0.1:${(web.server.address() as AddressInfo).port}`;

    // Simulate browser tab 1 starting POST /api/chat and then disconnecting mid-turn (page reload)
    const chatRes = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ari-token': web.csrfToken },
      body: JSON.stringify({ sessionId: 'reload-s', text: 'Start long task' }),
    });
    const runId = chatRes.headers.get('x-ari-run-id') as string;
    expect(runId).toBeTruthy();

    await toolEntered;

    // Inspect GET /api/sessions and GET /api/sessions/reload-s while run is active
    const listDuring = await fetch(`${base}/api/sessions`).then((r) => r.json());
    expect(listDuring.find((s: { id: string }) => s.id === 'reload-s')).toMatchObject({
      id: 'reload-s',
      activeRunId: runId,
    });

    const sessionDuring = await fetch(`${base}/api/sessions/reload-s`).then((r) => r.json());
    expect(sessionDuring.activeRunId).toBe(runId);
    expect(sessionDuring.pendingUserMessage?.parts?.[0]).toMatchObject({
      type: 'text',
      text: 'Start long task',
    });

    // Drop tab 1's SSE stream reader without stopping the server-side turn
    await chatRes.body?.cancel().catch(() => {});

    // Reconnect via GET /api/runs/:runId/stream (simulating reloaded page)
    const reconnectPromise = fetch(`${base}/api/runs/${runId}/stream`).then(async (r) => {
      expect(r.status).toBe(200);
      expect(r.headers.get('x-ari-run-id')).toBe(runId);
      return r.text();
    });

    // Release gated tool so Step 1 finishes and Step 2 streams to completion
    releaseGate();
    const replayedSse = await reconnectPromise;

    expect(replayedSse).toContain('Early preamble before reload. ');
    expect(replayedSse).toContain('gate-completed');
    expect(replayedSse).toContain('Final answer after reconnect!');
    expect(replayedSse).toContain('data: [DONE]');

    // Once finished, activeRunId returns to null and messages are persisted
    const sessionAfter = await fetch(`${base}/api/sessions/reload-s`).then((r) => r.json());
    expect(sessionAfter.activeRunId).toBeNull();
    expect(sessionAfter.messages.length).toBeGreaterThanOrEqual(2);
  });

  it('serves zero-CDN XSS-escaped workspace HTML with valid inline JS, mounts subagent + extraToolsFactory, and parses Web CLI args', async () => {
    const html = renderWebHtml('csrf"><script>alert(1)</script>');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('content="csrf&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"');
    expect(html).not.toMatch(/<(?:script|link)\b[^>]+(?:src|href)=["']https?:\/\//i);
    expect(html).toContain('approvalDrawer');
    expect(html).toContain('rewindBtn');
    expect(html).toContain('cacheHudBadge');
    expect(html).not.toContain('innerHTML');
    expect(html).not.toContain('turn-num');
    expect(html).toContain('createElementNS');
    expect(html).toContain('data-theme="light"');
    expect(html).toContain('[data-theme="dark"]');

    // Compile extracted inline JS module body via node:vm Script to guard against template escaping regressions
    const scriptMatch = /<script type="module">([\s\S]*?)<\/script>/.exec(html);
    expect(scriptMatch?.[1]).toBeTruthy();
    expect(() => new Script(scriptMatch?.[1] as string)).not.toThrow();

    expect(
      parseWebCliArgs(['--port', '4010', '--host', '127.0.0.1', '--read-only', '--auto-approve']),
    ).toEqual({
      port: 4010,
      host: '127.0.0.1',
      readOnly: true,
      autoApprove: true,
    });

    // Verify includeSubagent + extraToolsFactory seam in createAriWebServer
    const baseDir = await mkdtemp(join(tmpdir(), 'ari-web-subagent-'));
    dirs.push(baseDir);
    const workspace = join(baseDir, 'repo');
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, 'hello.ts'), 'export const greeting = "hi-from-repo";\n');

    const model = scriptedModel([
      // Parent calls delegate_explore AND custom extraToolsFactory tool
      [
        call('s1', 'delegate_explore', { task: 'Read hello.ts', thoroughness: 'quick' }),
        call('c1', 'custom_agent_ping', { name: 'reviewer' }),
        finish('tool-calls'),
      ],
      // Child subagent step 1 & 2
      [call('child-r1', 'read_file', { path: 'hello.ts' }), finish('tool-calls')],
      [say('Found greeting hi-from-repo in hello.ts:1.'), finish('stop')],
      // Parent final answer
      [say('Exploration and custom agent complete.'), finish('stop')],
    ]);

    const web = createAriWebServer({
      model,
      modelLabel: 'scripted',
      workspaceCwd: workspace,
      ariHome: join(baseDir, 'ari-home'),
      includeSubagent: true,
      autoApprove: true,
      extraToolsFactory: ({ readOnly }) => [
        {
          name: 'custom_agent_ping',
          description: 'Custom agent seam test tool.',
          inputSchema: z.object({ name: z.string() }),
          exposure: 'always',
          concurrency: 'parallel',
          async execute(raw) {
            const { name } = raw as { name: string };
            return { content: `custom:${name}:ro=${readOnly}` };
          },
        },
      ],
      logger: noopLogger,
    });
    await new Promise<void>((resolve) => web.server.listen(0, '127.0.0.1', resolve));
    closeServer = () => web.close();
    const base = `http://127.0.0.1:${(web.server.address() as AddressInfo).port}`;

    const sse = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ari-token': web.csrfToken },
      body: JSON.stringify({ sessionId: 'sub-s', text: 'Explore and ping' }),
    }).then((r) => r.text());

    expect(sse).toContain('hi-from-repo');
    expect(sse).toContain('custom:reviewer:ro=false');
    expect(sse).toContain('Exploration and custom agent complete.');
  });
});
