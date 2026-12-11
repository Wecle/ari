import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { call, finish, say, scriptedModel } from '@wecle/ari-kernel/testing';
import { createJsonlSessionStore, noopLogger } from '@wecle/ari-runtime';
import {
  BUILTIN_PROVIDERS,
  createNodeAuthContext,
  MemoryConfigStore,
  MemoryCredentialStore,
  type ProviderDefinition,
  resolveModelMetadata,
} from '@wecle/ari-runtime/auth';
import { afterEach, describe, expect, it } from 'vitest';
import { buildModelPort } from './model-client';
import { createAriWebServer } from './server';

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
});
