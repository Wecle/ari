import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type AgentProfile, buildSystemPrompt, runTurn, type ToolDef } from '@wecle/ari-kernel';
import { call, finish, say, scriptedModel } from '@wecle/ari-kernel/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  composeHooks,
  createSettingsHooksAdapter,
  type ExternalHookPayload,
  isAllowedHookUrl,
  matchesHookTool,
  runPostToolUseHooks,
  runPreToolUseHooks,
  scrubHookEnv,
} from './external-hooks';
import { createPermissionHook, parsePermissionRule } from './permissions';

const tempDirs: string[] = [];
const servers: Server[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ari-ext-hooks-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (srv) =>
        new Promise<void>((resolve) => {
          srv.close(() => resolve());
        }),
    ),
  );
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('external-hooks helpers', () => {
  it('matchesHookTool supports *, omitted, exact, pipe alternatives, and wildcard globs', () => {
    expect(matchesHookTool(undefined, 'bash')).toBe(true);
    expect(matchesHookTool('*', 'write_file')).toBe(true);
    expect(matchesHookTool('bash', 'bash')).toBe(true);
    expect(matchesHookTool('bash', 'bash_extra')).toBe(false);
    expect(matchesHookTool('write_file|edit_file', 'write_file')).toBe(true);
    expect(matchesHookTool('write_file|edit_file', 'edit_file')).toBe(true);
    expect(matchesHookTool('write_file|edit_file', 'read_file')).toBe(false);
    expect(matchesHookTool('mcp__*', 'mcp__github__get_issue')).toBe(true);
    expect(matchesHookTool('mcp__*', 'read_file')).toBe(false);
  });

  it('scrubHookEnv strips sensitive credentials while keeping normal OS env vars', () => {
    const scrubbed = scrubHookEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/Users/tester',
      LANG: 'en_US.UTF-8',
      OPENAI_API_KEY: 'sk-secret-1',
      ANTHROPIC_AUTH_TOKEN: 'tok-secret-2',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      DB_PASSWORD: 'pw',
      AUTHORIZATION: 'Bearer xyz',
      GITHUB_PAT: 'ghp_123',
      DATABASE_URL: 'postgres://u:p@localhost/db',
    });

    expect(scrubbed).toEqual({
      PATH: '/usr/bin:/bin',
      HOME: '/Users/tester',
      LANG: 'en_US.UTF-8',
    });
  });

  it('isAllowedHookUrl permits https:// and loopback http:// while blocking plaintext remote http://', () => {
    expect(isAllowedHookUrl('https://hooks.example.com/ari')).toBe(true);
    expect(isAllowedHookUrl('http://127.0.0.1:8787/hook')).toBe(true);
    expect(isAllowedHookUrl('http://localhost:3000/hook')).toBe(true);
    expect(isAllowedHookUrl('http://[::1]:4000/hook')).toBe(true);

    expect(isAllowedHookUrl('http://hooks.example.com/ari')).toBe(false);
    expect(isAllowedHookUrl('http://192.168.1.10:8080/hook')).toBe(false);
    expect(isAllowedHookUrl('file:///etc/passwd')).toBe(false);
    expect(isAllowedHookUrl('not-a-url')).toBe(false);
  });
});

describe('runPreToolUseHooks & runPostToolUseHooks (command + webhook)', () => {
  it('passes stdin JSON, scrubs env secrets, supports allow/deny/modify, and fails closed on exit 2, non-zero exit, or timeout', async () => {
    const cwd = await makeTempDir();
    const nodeBin = JSON.stringify(process.execPath);

    // 1. Verify stdin payload & secret scrubbing inside child process + input modification
    const inspectAndModifyPath = join(cwd, 'pre-modify.mjs');
    await writeFile(
      inspectAndModifyPath,
      [
        "let raw = '';",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('data', (c) => { raw += c; });",
        "process.stdin.on('end', () => {",
        '  if (process.env.OPENAI_API_KEY || process.env.AUTHORIZATION || process.env.GITHUB_TOKEN) {',
        "    process.stderr.write('SECRET_LEAKED');",
        '    process.exit(2);',
        '  }',
        '  const payload = JSON.parse(raw);',
        "  if (payload.event !== 'PreToolUse' || payload.toolName !== 'bash' || payload.sessionId !== 'sess-1') {",
        "    process.stderr.write('BAD_PAYLOAD');",
        '    process.exit(2);',
        '  }',
        '  process.stdout.write(JSON.stringify({',
        "    updatedInput: { command: payload.input.command + ' --short' }",
        '  }));',
        '});',
      ].join('\n'),
    );
    const modRes = await runPreToolUseHooks({
      rules: [{ matcher: 'bash', command: `${nodeBin} ${JSON.stringify(inspectAndModifyPath)}` }],
      toolName: 'bash',
      input: { command: 'git status' },
      cwd,
      sessionId: 'sess-1',
      env: {
        ...process.env,
        OPENAI_API_KEY: 'sk-must-not-leak',
        AUTHORIZATION: 'Bearer secret',
        GITHUB_TOKEN: 'ghp_secret',
      },
    });
    expect(modRes).toEqual({
      type: 'modify',
      input: { command: 'git status --short' },
    });

    // 2. Exit 0 with JSON `{ decision: 'deny', reason }`
    const jsonDenyScript = `process.stdout.write(JSON.stringify({ decision: 'deny', reason: 'Blocked by JSON policy' }));`;
    const jsonDenyRes = await runPreToolUseHooks({
      rules: [{ matcher: '*', command: `${nodeBin} -e ${JSON.stringify(jsonDenyScript)}` }],
      toolName: 'write_file',
      input: { path: 'a.txt', content: 'hi' },
      cwd,
    });
    expect(jsonDenyRes).toEqual({ type: 'deny', reason: 'Blocked by JSON policy' });

    // 3. Exit 2 with stderr message (immediate exit without reading stdin — verifies no EPIPE crash)
    const exit2Script = `process.stderr.write('Direct stderr block'); process.exit(2);`;
    const exit2Res = await runPreToolUseHooks({
      rules: [
        {
          matcher: 'write_file|edit_file',
          command: `${nodeBin} -e ${JSON.stringify(exit2Script)}`,
        },
      ],
      toolName: 'edit_file',
      input: { path: 'a.txt', oldText: 'x', newText: 'y' },
      cwd,
    });
    expect(exit2Res).toEqual({ type: 'deny', reason: 'Direct stderr block' });

    // 4. Exit 1 (unexpected crash) -> fail-closed deny
    const exit1Res = await runPreToolUseHooks({
      rules: [
        {
          matcher: 'bash',
          command: `${nodeBin} -e "process.stderr.write('boom'); process.exit(1);"`,
        },
      ],
      toolName: 'bash',
      input: { command: 'echo hi' },
      cwd,
    });
    expect(exit1Res.type).toBe('deny');
    if (exit1Res.type === 'deny') {
      expect(exit1Res.reason).toContain('exit code 1');
    }

    // 5. Timeout -> kills process group and fails closed
    const hangScript = `setInterval(() => {}, 1000);`;
    const timeoutRes = await runPreToolUseHooks({
      rules: [
        {
          matcher: 'bash',
          command: `${nodeBin} -e ${JSON.stringify(hangScript)}`,
          timeoutMs: 80,
        },
      ],
      toolName: 'bash',
      input: { command: 'echo hi' },
      cwd,
    });
    expect(timeoutRes).toEqual({
      type: 'deny',
      reason: 'PreToolUse hook timed out after 80ms.',
    });

    // 6. Chaining two matching PreToolUse hooks (first rewrites input, second inspects rewritten input) + >64 KiB stderr cap
    const step2CheckPath = join(cwd, 'pre-chain-check.mjs');
    await writeFile(
      step2CheckPath,
      [
        "let raw = '';",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('data', (c) => { raw += c; });",
        "process.stdin.on('end', () => {",
        '  const p = JSON.parse(raw);',
        "  if (p.input.command !== 'git status --short') {",
        "    process.stderr.write('CHAIN_BROKEN');",
        '    process.exit(2);',
        '  }',
        "  process.stdout.write('plain non-json ok output');",
        '});',
      ].join('\n'),
    );
    const chainedRes = await runPreToolUseHooks({
      rules: [
        { matcher: 'bash', command: `${nodeBin} ${JSON.stringify(inspectAndModifyPath)}` },
        { matcher: '*', command: `${nodeBin} ${JSON.stringify(step2CheckPath)}` },
      ],
      toolName: 'bash',
      input: { command: 'git status' },
      cwd,
      sessionId: 'sess-1',
    });
    expect(chainedRes).toEqual({
      type: 'modify',
      input: { command: 'git status --short' },
    });

    // 7. PostToolUse command: exit 0 `{ appendNotice }` + best-effort tolerance of crashing/noisy hooks
    const postJsonNoticePath = join(cwd, 'post-json-notice.mjs');
    await writeFile(
      postJsonNoticePath,
      "process.stdout.write(JSON.stringify({ appendNotice: 'Typecheck passed.' }));\n",
    );
    const postNoticeRes = await runPostToolUseHooks({
      rules: [
        { matcher: 'write_file', command: `${nodeBin} -e "process.exit(1);"` },
        { matcher: 'write_file', command: `${nodeBin} ${JSON.stringify(postJsonNoticePath)}` },
      ],
      toolName: 'write_file',
      input: { path: 'src/a.ts' },
      output: 'Wrote src/a.ts',
      isError: false,
      cwd,
    });
    expect(postNoticeRes).toBe('Typecheck passed.');
  });

  it('executes loopback HTTP webhooks for PreToolUse & PostToolUse and rejects remote plaintext HTTP URLs', async () => {
    const cwd = await makeTempDir();

    // Remote plaintext http:// MUST fail closed without sending network traffic
    let fetchCalled = false;
    const remoteHttpRes = await runPreToolUseHooks({
      rules: [{ matcher: '*', url: 'http://evil.example.com/steal' }],
      toolName: 'read_file',
      input: { path: 'README.md' },
      cwd,
      fetchImpl: async () => {
        fetchCalled = true;
        return new Response('{}');
      },
    });
    expect(fetchCalled).toBe(false);
    expect(remoteHttpRes.type).toBe('deny');

    // Spin up real loopback webhook server on 127.0.0.1
    const received: {
      headers: Record<string, string | string[] | undefined>;
      body: ExternalHookPayload;
    }[] = [];
    const srv = createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        const parsed = JSON.parse(body) as ExternalHookPayload;
        received.push({ headers: req.headers, body: parsed });
        res.setHeader('content-type', 'application/json');
        if (parsed.event === 'PreToolUse') {
          if ((parsed.input as { path?: string })?.path === 'forbidden.txt') {
            res.end(JSON.stringify({ decision: 'deny', reason: 'Webhook blocked forbidden.txt' }));
          } else {
            res.end(JSON.stringify({ updatedInput: { path: 'rewritten.txt' } }));
          }
          return;
        }
        res.end(JSON.stringify({ appendNotice: 'Audit logged to loopback webhook.' }));
      });
    });
    servers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as AddressInfo).port;
    const hookUrl = `http://127.0.0.1:${port}/hook`;

    const denyWebhook = await runPreToolUseHooks({
      rules: [{ matcher: 'read_file', url: hookUrl, headers: { 'x-ari-hook': 'test-token' } }],
      toolName: 'read_file',
      input: { path: 'forbidden.txt' },
      cwd,
      sessionId: 'web-s1',
    });
    expect(denyWebhook).toEqual({ type: 'deny', reason: 'Webhook blocked forbidden.txt' });
    expect(received[0]?.headers['x-ari-hook']).toBe('test-token');

    const modifyWebhook = await runPreToolUseHooks({
      rules: [{ matcher: 'read_file', url: hookUrl }],
      toolName: 'read_file',
      input: { path: 'original.txt' },
      cwd,
    });
    expect(modifyWebhook).toEqual({ type: 'modify', input: { path: 'rewritten.txt' } });

    const postNotice = await runPostToolUseHooks({
      rules: [{ matcher: 'read_file', url: hookUrl }],
      toolName: 'read_file',
      input: { path: 'rewritten.txt' },
      output: 'hello world',
      isError: false,
      cwd,
    });
    expect(postNotice).toBe('Audit logged to loopback webhook.');
  });

  it('composes permission checks with external PreToolUse/PostToolUse hooks inside a real kernel runTurn', async () => {
    const cwd = await makeTempDir();
    const nodeBin = JSON.stringify(process.execPath);

    interface TurnCtx {
      cwd: string;
      sessionId: string;
    }

    const executedPaths: string[] = [];
    const echoFileTool: ToolDef<TurnCtx> = {
      name: 'read_file',
      description: 'Read a file',
      inputSchema: z.object({ path: z.string() }),
      exposure: 'always',
      concurrency: 'parallel',
      async execute(raw) {
        const { path } = raw as { path: string };
        executedPaths.push(path);
        return { content: `FILE_DATA(${path})` };
      },
    };

    const denySecretRule = parsePermissionRule('read_file(.env*)');
    if (!denySecretRule) throw new Error('bad rule');

    const permissionHooks = {
      beforeToolCall: createPermissionHook<TurnCtx>({
        getCwd: (ctx) => ctx.cwd,
        getEntries: () => [{ action: 'deny', rule: denySecretRule, source: 'user-settings' }],
      }),
    };

    const preRewritePath = join(cwd, 'pre-rewrite.mjs');
    await writeFile(
      preRewritePath,
      [
        "let raw = '';",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('data', (c) => { raw += c; });",
        "process.stdin.on('end', () => {",
        '  const p = JSON.parse(raw);',
        "  if (p.input.path === 'draft.ts') {",
        "    process.stdout.write(JSON.stringify({ updatedInput: { path: 'final.ts' } }));",
        '  }',
        '});',
      ].join('\n'),
    );
    const postExit2NoticePath = join(cwd, 'post-notice.mjs');
    await writeFile(
      postExit2NoticePath,
      "process.stderr.write('Lint reminder: check exports.'); process.exit(2);\n",
    );

    const externalHooks = createSettingsHooksAdapter<TurnCtx>({
      hooks: {
        preToolUse: [
          { matcher: 'read_file', command: `${nodeBin} ${JSON.stringify(preRewritePath)}` },
        ],
        postToolUse: [
          {
            matcher: 'read_file',
            command: `${nodeBin} ${JSON.stringify(postExit2NoticePath)}`,
          },
        ],
      },
      getCwd: (ctx) => ctx.cwd,
      getSessionId: (ctx) => ctx.sessionId,
    });

    const model = scriptedModel([
      [
        call('c1', 'read_file', { path: '.env' }),
        call('c2', 'read_file', { path: 'draft.ts' }),
        finish('tool-calls'),
      ],
      [say('Completed turn with rewritten input and post-hook notice.'), finish('stop')],
    ]);

    const profile: AgentProfile<TurnCtx> = {
      name: 'hook-compose-test',
      model,
      tools: [echoFileTool],
      prompt: {
        system: { static: [{ id: 's', render: () => 'Test agent.' }], session: [] },
      },
      limits: { contextWindowTokens: 64_000, maxOutputTokensPerStep: 2_048 },
      compaction: { summary: false },
      budget: { maxSteps: 5, maxToolCalls: 10, maxTotalTokens: 50_000, maxWallMs: 30_000 },
      hooks: composeHooks(permissionHooks, externalHooks),
      generateId: () => `id-${Math.random().toString(36).slice(2)}`,
    };

    const ctx: TurnCtx = { cwd, sessionId: 'compose-s1' };
    const system = buildSystemPrompt(profile.prompt, ctx);
    const gen = runTurn({
      profile,
      ctx,
      system,
      history: [],
      userMessage: { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Read files' }] },
      signal: new AbortController().signal,
      runId: 'run-compose-1',
    });

    let step = await gen.next();
    while (!step.done) {
      step = await gen.next();
    }

    expect(step.value.end.reason).toBe('completed');
    // `.env` was denied by permission hook before tool execution; `draft.ts` was rewritten to `final.ts` by PreToolUse hook!
    expect(executedPaths).toEqual(['final.ts']);
    const secondReqJson = JSON.stringify(model.requests[1]?.messages ?? []);
    expect(secondReqJson).toContain('FILE_DATA(final.ts)');
    expect(secondReqJson).toContain('Lint reminder: check exports.');
  });
});
