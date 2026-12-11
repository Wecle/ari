import type { AddressInfo } from 'node:net';
import { finish, say, scriptedModel } from '@wecle/ari-kernel/testing';
import { noopLogger } from '@wecle/ari-runtime';
import {
  createNodeAuthContext,
  MemoryConfigStore,
  MemoryCredentialStore,
} from '@wecle/ari-runtime/auth';
import { afterEach, describe, expect, it } from 'vitest';
import { createAriWebServer } from './server';

let closeServer: (() => Promise<void>) | undefined;

afterEach(async () => {
  if (closeServer) {
    await closeServer();
    closeServer = undefined;
  }
});

describe('@wecle/ari-web server', () => {
  it('streams AI SDK UI chunks from POST /api/chat and exposes /api/health', async () => {
    const model = scriptedModel([[say('Hello '), say('Ari!'), finish('stop')]]);
    const { server, store } = createAriWebServer({
      model,
      modelLabel: 'scripted',
      logger: noopLogger,
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closeServer = () =>
      new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    const health = await fetch(`${base}/api/health`).then((r) => r.json());
    expect(health).toMatchObject({ status: 'ok', activeRuns: 0 });

    const res = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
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

    const session = await store.get('demo');
    expect(session?.messages).toHaveLength(2);
  });

  it('starts with zero env vars, saves write-only API keys, and masks them in /api/auth/status', async () => {
    const configStore = new MemoryConfigStore();
    const credentialStore = new MemoryCredentialStore();
    const authContext = createNodeAuthContext({ env: {} });
    const { server } = createAriWebServer({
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

    const saveRes = await fetch(`${base}/api/auth/provider`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providerId: 'deepseek',
        apiKey: 'sk-deepseek-secret-token-9876',
        model: 'deepseek-reasoner',
        setAsDefault: true,
      }),
    });
    expect(saveRes.status).toBe(200);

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

    const delRes = await fetch(`${base}/api/auth/provider/deepseek`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    const cleared = await fetch(`${base}/api/auth/status`).then((r) => r.json());
    expect(cleared.active).toBeNull();
  });
});
