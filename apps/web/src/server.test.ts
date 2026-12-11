import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finish, say, scriptedModel } from '@wecle/ari-kernel/testing';
import { createJsonlSessionStore, noopLogger } from '@wecle/ari-runtime';
import {
  createNodeAuthContext,
  MemoryConfigStore,
  MemoryCredentialStore,
} from '@wecle/ari-runtime/auth';
import { afterEach, describe, expect, it } from 'vitest';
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
});
