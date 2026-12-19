import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import type { SkillProvider, ToolDef } from '@wecle/ari-kernel';
import { call, finish, say, scriptedModel, thenHang, think } from '@wecle/ari-kernel/testing';
import { createJsonlSessionStore } from '@wecle/ari-runtime';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ACP_PROTOCOL_VERSION,
  type AcpConnection,
  type AcpInitializeResult,
  type AcpLoadSessionResult,
  type AcpNewSessionResult,
  type AcpPromptResult,
  type AcpRequestPermissionParams,
  type AcpRequestPermissionResult,
  type AcpSessionUpdate,
  type AcpSessionUpdateParams,
  type AcpToolContext,
  ARI_ACP_VERSION,
  createAcpConnection,
  createAcpServer,
  JSONRPC_INVALID_PARAMS,
  JSONRPC_METHOD_NOT_FOUND,
  JSONRPC_PARSE_ERROR,
  JsonRpcError,
  mapToolNameToAcpKind,
  runAcpStdioServer,
} from './index';

interface TestAcpRig {
  workspaceDir: string;
  ariHome: string;
  client: AcpConnection;
  serverConn: AcpConnection;
  updates: AcpSessionUpdateParams[];
  permissionRequests: AcpRequestPermissionParams[];
  cleanup: () => Promise<void>;
}

async function createTempDirs(): Promise<{ workspaceDir: string; ariHome: string }> {
  const base = await mkdtemp(join(tmpdir(), 'ari-acp-test-'));
  const workspaceDir = join(base, 'workspace');
  const ariHome = join(base, 'ari-home');
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(ariHome, { recursive: true });
  return { workspaceDir, ariHome };
}

function createConnectedPair(
  onPermission?: (
    params: AcpRequestPermissionParams,
  ) => Promise<AcpRequestPermissionResult> | AcpRequestPermissionResult,
): {
  clientToServer: PassThrough;
  serverToClient: PassThrough;
  client: AcpConnection;
  serverConn: AcpConnection;
  updates: AcpSessionUpdateParams[];
  permissionRequests: AcpRequestPermissionParams[];
} {
  const clientToServer = new PassThrough();
  const serverToClient = new PassThrough();
  const client = createAcpConnection(serverToClient, clientToServer);
  const serverConn = createAcpConnection(clientToServer, serverToClient);

  const updates: AcpSessionUpdateParams[] = [];
  const permissionRequests: AcpRequestPermissionParams[] = [];

  client.onNotification((method, params) => {
    if (method === 'session/update') {
      updates.push(params as AcpSessionUpdateParams);
    }
  });

  client.onRequest(async (method, params) => {
    if (method === 'session/request_permission') {
      const req = params as AcpRequestPermissionParams;
      permissionRequests.push(req);
      if (onPermission) {
        return onPermission(req);
      }
      return {
        outcome: {
          outcome: 'selected',
          optionId: 'allow_once',
        },
      } satisfies AcpRequestPermissionResult;
    }
    throw new JsonRpcError(JSONRPC_METHOD_NOT_FOUND, `Unhandled client method: ${method}`);
  });

  return {
    clientToServer,
    serverToClient,
    client,
    serverConn,
    updates,
    permissionRequests,
  };
}

describe('@wecle/ari-acp', () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('maps Ari tool names to official ACP ToolKind values', () => {
    expect(mapToolNameToAcpKind('read_file')).toBe('read');
    expect(mapToolNameToAcpKind('glob_files')).toBe('read');
    expect(mapToolNameToAcpKind('grep_search')).toBe('read');
    expect(mapToolNameToAcpKind('list_dir')).toBe('read');
    expect(mapToolNameToAcpKind('edit_file')).toBe('edit');
    expect(mapToolNameToAcpKind('write_file')).toBe('edit');
    expect(mapToolNameToAcpKind('bash')).toBe('execute');
    expect(mapToolNameToAcpKind('web_fetch')).toBe('fetch');
    expect(mapToolNameToAcpKind('web_search')).toBe('search');
    expect(mapToolNameToAcpKind('mcp__github__list_issues')).toBe('other');
  });

  it('frames split UTF-8 chunks, coalesced lines, parse errors, and pure stdio output', async () => {
    const { workspaceDir, ariHome } = await createTempDirs();
    const stdinStream = new PassThrough();
    const stdoutStream = new PassThrough();
    const stderrStream = new PassThrough();

    let rawStdout = '';
    let rawStderr = '';
    stdoutStream.on('data', (chunk: Buffer) => {
      rawStdout += chunk.toString('utf8');
    });
    stderrStream.on('data', (chunk: Buffer) => {
      rawStderr += chunk.toString('utf8');
    });

    const client = createAcpConnection(stdoutStream, stdinStream);
    const abortController = new AbortController();

    const serverPromise = runAcpStdioServer({
      input: stdinStream,
      output: stdoutStream,
      stderr: stderrStream,
      ariHome,
      signal: abortController.signal,
      model: scriptedModel([[say('Привет мир'), finish()]]),
    });

    cleanups.push(async () => {
      abortController.abort();
      await serverPromise.catch(() => {});
      await rm(join(workspaceDir, '..'), { recursive: true, force: true });
    });

    // Inject malformed line directly into stdinStream and ensure a JSON-RPC parse error is returned,
    // while valid requests split mid-multibyte character still succeed cleanly.
    stdinStream.write('{broken json\n');
    const splitFrame = JSON.stringify({
      jsonrpc: '2.0',
      id: 'split-1',
      method: 'initialize',
      params: { protocolVersion: 1, clientInfo: { name: 'zed-编辑器', version: '1.0.0' } },
    });
    const bytes = Buffer.from(`${splitFrame}\n`, 'utf8');
    const mid = Math.floor(bytes.length / 2);
    stdinStream.write(bytes.subarray(0, mid));
    stdinStream.write(bytes.subarray(mid));

    // Also make a standard client request afterwards to ensure framing remains intact.
    const authRes = await client.sendRequest('authenticate', {});
    expect(authRes).toEqual({});

    await expect(client.sendRequest('unknown/method', {})).rejects.toMatchObject({
      code: JSONRPC_METHOD_NOT_FOUND,
    });

    abortController.abort();
    await serverPromise;

    const lines = rawStdout
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);

    expect(
      lines.some((m) => (m.error as { code?: number } | undefined)?.code === JSONRPC_PARSE_ERROR),
    ).toBe(true);
    expect(lines.some((m) => m.id === 'split-1' && typeof m.result === 'object')).toBe(true);
    // Every single line written to stdout was valid JSON-RPC 2.0
    expect(lines.every((m) => m.jsonrpc === '2.0')).toBe(true);
    expect(typeof rawStderr).toBe('string');
  });

  it('negotiates initialize, validates session/new cwd, and streams thoughts, tool diffs, embedded context, and images on session/prompt', async () => {
    const { workspaceDir, ariHome } = await createTempDirs();
    await writeFile(join(workspaceDir, 'AGENTS.md'), 'Always preserve formatting.\n', 'utf8');
    await mkdir(join(workspaceDir, 'src'), { recursive: true });
    const configPath = join(workspaceDir, 'src', 'config.ts');
    await writeFile(configPath, 'export const DEBUG = false;\n', 'utf8');
    const notePath = join(workspaceDir, 'notes.md');
    await writeFile(notePath, '# Spec\nEnable DEBUG flag.', 'utf8');

    const model = scriptedModel([
      [
        think('Inspecting and updating src/config.ts...'),
        call('tc_read', 'read_file', { path: 'src/config.ts' }),
        finish('tool-calls'),
      ],
      [
        call('tc_edit', 'edit_file', {
          path: 'src/config.ts',
          oldText: 'export const DEBUG = false;',
          newText: 'export const DEBUG = true;',
        }),
        finish('tool-calls'),
      ],
      [say('Updated '), say('DEBUG to true.'), finish('stop')],
    ]);

    const pair = createConnectedPair();
    const server = createAcpServer({
      connection: pair.serverConn,
      ariHome,
      defaultMode: 'auto',
      model,
      modelLabel: 'anthropic/claude-sonnet-4-6',
    });

    const rig: TestAcpRig = {
      workspaceDir,
      ariHome,
      client: pair.client,
      serverConn: pair.serverConn,
      updates: pair.updates,
      permissionRequests: pair.permissionRequests,
      cleanup: async () => {
        pair.client.close();
        await server.close();
        await rm(join(workspaceDir, '..'), { recursive: true, force: true });
      },
    };
    cleanups.push(rig.cleanup);

    const initRes = await rig.client.sendRequest<AcpInitializeResult>('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'paseo', title: 'Paseo', version: '0.8.0' },
    });
    expect(initRes).toEqual({
      protocolVersion: ACP_PROTOCOL_VERSION,
      agentInfo: {
        name: 'ari',
        title: 'Ari',
        version: ARI_ACP_VERSION,
      },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: {
          image: true,
          embeddedContext: true,
        },
        mcpCapabilities: {
          http: true,
          sse: true,
        },
      },
      authMethods: [],
    });

    // Relative cwd must be rejected with INVALID_PARAMS (-32602)
    await expect(
      rig.client.sendRequest('session/new', { cwd: 'relative/path' }),
    ).rejects.toMatchObject({
      code: JSONRPC_INVALID_PARAMS,
    });

    const sessionRes = await rig.client.sendRequest<AcpNewSessionResult>('session/new', {
      cwd: workspaceDir,
    });
    expect(sessionRes.sessionId).toMatch(/^sess_/);
    expect(sessionRes.modes.currentModeId).toBe('auto');
    expect(sessionRes.modes.availableModes.map((m) => m.id)).toEqual([
      'default',
      'auto',
      'read-only',
    ]);

    // Send prompt with text + embedded resource + workspace file:// resource_link + base64 PNG image
    const tinyPngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const promptRes = await rig.client.sendRequest<AcpPromptResult>('session/prompt', {
      sessionId: sessionRes.sessionId,
      prompt: [
        { type: 'text', text: 'Turn on DEBUG in src/config.ts.' },
        {
          type: 'resource',
          resource: {
            uri: 'file:///virtual/hint.txt',
            mimeType: 'text/plain',
            text: 'Set DEBUG = true',
          },
        },
        {
          type: 'resource_link',
          uri: pathToFileURL(notePath).toString(),
          name: 'notes.md',
          mimeType: 'text/markdown',
        },
        {
          type: 'image',
          mimeType: 'image/png',
          data: tinyPngBase64,
        },
      ],
    });

    expect(promptRes).toEqual({ stopReason: 'end_turn' });
    expect(await readFile(configPath, 'utf8')).toBe('export const DEBUG = true;\n');

    // Verify AGENTS.md project rules and embedded resources reached the model
    expect(model.requests[0]?.system).toContain('Always preserve formatting.');
    const serializedFirstMessages = JSON.stringify(model.requests[0]?.messages ?? []);
    expect(serializedFirstMessages).toContain('Set DEBUG = true');
    expect(serializedFirstMessages).toContain('Enable DEBUG flag.');

    // Verify streamed session/update notifications
    const updateKinds = rig.updates.map((u) => u.update.sessionUpdate);
    expect(updateKinds).toContain('agent_thought_chunk');
    expect(updateKinds).toContain('tool_call');
    expect(updateKinds).toContain('tool_call_update');
    expect(updateKinds).toContain('agent_message_chunk');

    const thoughtText = rig.updates
      .filter(
        (
          u,
        ): u is {
          sessionId: string;
          update: Extract<AcpSessionUpdate, { sessionUpdate: 'agent_thought_chunk' }>;
        } => u.update.sessionUpdate === 'agent_thought_chunk',
      )
      .map((u) => (u.update.content.type === 'text' ? u.update.content.text : ''))
      .join('');
    expect(thoughtText).toBe('Inspecting and updating src/config.ts...');

    const messageText = rig.updates
      .filter(
        (
          u,
        ): u is {
          sessionId: string;
          update: Extract<AcpSessionUpdate, { sessionUpdate: 'agent_message_chunk' }>;
        } => u.update.sessionUpdate === 'agent_message_chunk',
      )
      .map((u) => (u.update.content.type === 'text' ? u.update.content.text : ''))
      .join('');
    expect(messageText).toBe('Updated DEBUG to true.');

    const readCall = rig.updates.find(
      (u) => u.update.sessionUpdate === 'tool_call' && u.update.toolCallId === 'tc_read',
    );
    expect(readCall?.update).toMatchObject({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc_read',
      kind: 'read',
      status: 'pending',
    });

    const editCall = rig.updates.find(
      (u) => u.update.sessionUpdate === 'tool_call' && u.update.toolCallId === 'tc_edit',
    );
    expect(editCall?.update).toMatchObject({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc_edit',
      kind: 'edit',
      status: 'pending',
    });

    const editCompleted = rig.updates.find(
      (u) =>
        u.update.sessionUpdate === 'tool_call_update' &&
        u.update.toolCallId === 'tc_edit' &&
        u.update.status === 'completed',
    );
    expect(editCompleted?.update).toBeDefined();
    if (editCompleted?.update.sessionUpdate === 'tool_call_update') {
      expect(editCompleted.update.content).toEqual(
        expect.arrayContaining([
          {
            type: 'diff',
            path: configPath,
            oldText: 'export const DEBUG = false;\n',
            newText: 'export const DEBUG = true;\n',
          },
        ]),
      );
    }

    // Shared daemon-grade PrefixDriftTracker & PrefixWarmthTracker recorded all 3 steps
    const driftSummary = server.prefixDrift.getThreadSummary(sessionRes.sessionId);
    expect(driftSummary?.stepsObserved).toBe(3);
    expect(server.prefixWarmth.isWarm(sessionRes.sessionId, 'anthropic/claude-sonnet-4-6')).toBe(
      true,
    );
  });

  it('serializes session/request_permission via FIFO queue, auto-approves queued sibling calls on allow_always, and blocks on reject_once', async () => {
    const { workspaceDir, ariHome } = await createTempDirs();
    await mkdir(join(workspaceDir, 'src'), { recursive: true });
    await writeFile(join(workspaceDir, 'src', 'one.ts'), 'export const one = 1;\n', 'utf8');

    const executedDeployTargets: string[] = [];
    const parallelDeployTool: ToolDef<AcpToolContext> = {
      name: 'deploy_preview',
      description: 'Deploy a preview target in parallel.',
      inputSchema: z.object({ target: z.string() }),
      exposure: 'always',
      concurrency: 'parallel',
      async execute(raw) {
        const { target } = raw as { target: string };
        executedDeployTargets.push(target);
        return { content: `Deployed ${target}` };
      },
    };

    const decisions: ('allow_always' | 'allow_once' | 'reject_once')[] = [
      'allow_always', // for deploy_preview('alpha') -> should auto-approve queued sibling deploy_preview('beta')!
      'allow_once', // for edit_file('src/one.ts') -> should include proposed diff preview!
      'reject_once', // for bash('echo should-not-run') -> should reject without running!
    ];

    let inFlightPrompts = 0;
    let maxConcurrentPrompts = 0;

    const pair = createConnectedPair(async () => {
      inFlightPrompts += 1;
      maxConcurrentPrompts = Math.max(maxConcurrentPrompts, inFlightPrompts);
      // Small async yield so any unserialized concurrent request would overlap here
      await new Promise((r) => setTimeout(r, 15));
      inFlightPrompts -= 1;
      const pick = decisions.shift() ?? 'reject_once';
      return {
        outcome: {
          outcome: 'selected',
          optionId: pick,
        },
      };
    });

    const model = scriptedModel([
      // Step 1: TWO parallel tools fired in the exact same step — tests FIFO queue + front-of-queue re-evaluation!
      [
        call('tc_dep_1', 'deploy_preview', { target: 'alpha' }),
        call('tc_dep_2', 'deploy_preview', { target: 'beta' }),
        finish('tool-calls'),
      ],
      // Step 2: File edit (tests diff preview inside session/request_permission) + rejected bash call
      [
        call('tc_edit_1', 'edit_file', {
          path: 'src/one.ts',
          oldText: 'export const one = 1;',
          newText: 'export const one = 2;',
        }),
        call('tc_bash_1', 'bash', { command: 'echo should-not-run > pwned.txt' }),
        finish('tool-calls'),
      ],
      [say('Finished with user permissions.'), finish('stop')],
    ]);

    const server = createAcpServer({
      connection: pair.serverConn,
      ariHome,
      defaultMode: 'default',
      model,
      extraToolsFactory: () => [parallelDeployTool],
    });

    cleanups.push(async () => {
      pair.client.close();
      await server.close();
      await rm(join(workspaceDir, '..'), { recursive: true, force: true });
    });

    await pair.client.sendRequest('initialize', { protocolVersion: 1 });
    const { sessionId } = await pair.client.sendRequest<AcpNewSessionResult>('session/new', {
      cwd: workspaceDir,
    });

    const res = await pair.client.sendRequest<AcpPromptResult>('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'Deploy previews and update one.ts' }],
    });

    expect(res.stopReason).toBe('end_turn');
    expect(maxConcurrentPrompts).toBe(1);

    // Both parallel deploy_preview calls executed, yet only ONE permission prompt was issued for deploy_preview!
    expect(executedDeployTargets.sort()).toEqual(['alpha', 'beta']);
    expect(pair.permissionRequests.map((r) => r.toolCall.name)).toEqual([
      'deploy_preview',
      'edit_file',
      'bash',
    ]);

    // Verify edit_file permission request carried the pre-computed ACP diff preview
    const editPermReq = pair.permissionRequests[1];
    expect(editPermReq?.options.map((o) => o.kind)).toEqual([
      'allow_once',
      'allow_always',
      'reject_once',
    ]);
    expect(editPermReq?.toolCall.content).toEqual([
      {
        type: 'diff',
        path: join(workspaceDir, 'src', 'one.ts'),
        oldText: 'export const one = 1;\n',
        newText: 'export const one = 2;\n',
      },
    ]);

    // Verify edit_file succeeded and rejected bash never created pwned.txt
    expect(await readFile(join(workspaceDir, 'src', 'one.ts'), 'utf8')).toBe(
      'export const one = 2;\n',
    );
    await expect(readFile(join(workspaceDir, 'pwned.txt'), 'utf8')).rejects.toThrow();

    const bashFailedUpdate = pair.updates.find(
      (u) =>
        u.update.sessionUpdate === 'tool_call_update' &&
        u.update.toolCallId === 'tc_bash_1' &&
        u.update.status === 'failed',
    );
    expect(bashFailedUpdate).toBeDefined();
  });

  it('switches modes via session/set_mode (emitting current_mode_update) and enforces read-only vs auto', async () => {
    const { workspaceDir, ariHome } = await createTempDirs();
    await writeFile(join(workspaceDir, 'readme.txt'), 'hello\n', 'utf8');

    const model = scriptedModel([
      // Turn 1 in read-only mode: write_file is denied without prompting; read_file succeeds
      [
        call('tc_ro_write', 'write_file', { path: 'blocked.txt', content: 'nope' }),
        call('tc_ro_read', 'read_file', { path: 'readme.txt' }),
        finish('tool-calls'),
      ],
      [say('Read-only turn complete.'), finish('stop')],
      // Turn 2 after switching to auto mode: write_file succeeds without prompting
      [
        call('tc_auto_write', 'write_file', { path: 'allowed.txt', content: 'created!' }),
        finish('tool-calls'),
      ],
      [say('Auto turn complete.'), finish('stop')],
    ]);

    const pair = createConnectedPair();
    const server = createAcpServer({
      connection: pair.serverConn,
      ariHome,
      model,
    });

    cleanups.push(async () => {
      pair.client.close();
      await server.close();
      await rm(join(workspaceDir, '..'), { recursive: true, force: true });
    });

    await pair.client.sendRequest('initialize', { protocolVersion: 1 });
    const { sessionId } = await pair.client.sendRequest<AcpNewSessionResult>('session/new', {
      cwd: workspaceDir,
    });

    await pair.client.sendRequest('session/set_mode', {
      sessionId,
      modeId: 'read-only',
    });

    expect(pair.updates.at(-1)?.update).toEqual({
      sessionUpdate: 'current_mode_update',
      currentModeId: 'read-only',
    });

    const turn1 = await pair.client.sendRequest<AcpPromptResult>('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'Try writing in read-only mode' }],
    });
    expect(turn1.stopReason).toBe('end_turn');
    expect(pair.permissionRequests).toHaveLength(0);
    await expect(readFile(join(workspaceDir, 'blocked.txt'), 'utf8')).rejects.toThrow();

    await pair.client.sendRequest('session/set_mode', {
      sessionId,
      modeId: 'auto',
    });
    expect(pair.updates.at(-1)?.update).toEqual({
      sessionUpdate: 'current_mode_update',
      currentModeId: 'auto',
    });

    const turn2 = await pair.client.sendRequest<AcpPromptResult>('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'Now write in auto mode' }],
    });
    expect(turn2.stopReason).toBe('end_turn');
    expect(pair.permissionRequests).toHaveLength(0);
    expect(await readFile(join(workspaceDir, 'allowed.txt'), 'utf8')).toBe('created!');
  });

  it('cancels an in-flight session/prompt turn immediately on session/cancel notification', async () => {
    const { workspaceDir, ariHome } = await createTempDirs();

    let notifyStarted!: () => void;
    const streamStarted = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });

    const model = scriptedModel([
      () => {
        notifyStarted();
        return thenHang([think('Starting deep reasoning...'), say('Partial output...')]);
      },
    ]);

    const pair = createConnectedPair();
    const server = createAcpServer({
      connection: pair.serverConn,
      ariHome,
      model,
    });

    cleanups.push(async () => {
      pair.client.close();
      await server.close();
      await rm(join(workspaceDir, '..'), { recursive: true, force: true });
    });

    await pair.client.sendRequest('initialize', { protocolVersion: 1 });
    const { sessionId } = await pair.client.sendRequest<AcpNewSessionResult>('session/new', {
      cwd: workspaceDir,
    });

    const promptPromise = pair.client.sendRequest<AcpPromptResult>('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'Run a long task' }],
    });

    await streamStarted;
    // Wait until at least one streamed chunk arrives at the client before cancelling
    while (pair.updates.length === 0) {
      await new Promise((r) => setTimeout(r, 5));
    }

    pair.client.sendNotification('session/cancel', { sessionId });

    const promptResult = await promptPromise;
    expect(promptResult).toEqual({ stopReason: 'cancelled' });
  });

  it('loads persisted sessions via session/load and replays user, thought, tool, and assistant chunks', async () => {
    const { workspaceDir, ariHome } = await createTempDirs();
    const sharedStore = createJsonlSessionStore({ dir: join(ariHome, 'sessions') });

    // Server instance #1 creates a session and completes a turn with thinking, write_file, and reply
    const pair1 = createConnectedPair();
    const server1 = createAcpServer({
      connection: pair1.serverConn,
      ariHome,
      store: sharedStore,
      defaultMode: 'auto',
      model: scriptedModel([
        [
          think('Planning greeting file'),
          call('tc_hello', 'write_file', { path: 'hello.txt', content: 'Hello ACP!\n' }),
          finish('tool-calls'),
        ],
        [say('Created hello.txt.'), finish('stop')],
      ]),
    });

    await pair1.client.sendRequest('initialize', { protocolVersion: 1 });
    const { sessionId } = await pair1.client.sendRequest<AcpNewSessionResult>('session/new', {
      cwd: workspaceDir,
    });
    const firstTurn = await pair1.client.sendRequest<AcpPromptResult>('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'Create hello.txt please' }],
    });
    expect(firstTurn.stopReason).toBe('end_turn');
    pair1.client.close();
    await server1.close();

    // Server instance #2 (simulating IDE restart) loads the persisted session from SessionStore
    const pair2 = createConnectedPair();
    const server2 = createAcpServer({
      connection: pair2.serverConn,
      ariHome,
      store: sharedStore,
      model: scriptedModel([[say('Follow-up works too!'), finish('stop')]]),
    });

    cleanups.push(async () => {
      pair2.client.close();
      await server2.close();
      await rm(join(workspaceDir, '..'), { recursive: true, force: true });
    });

    await pair2.client.sendRequest('initialize', { protocolVersion: 1 });
    const loadRes = await pair2.client.sendRequest<AcpLoadSessionResult>('session/load', {
      sessionId,
      cwd: workspaceDir,
    });
    expect(loadRes.modes.currentModeId).toBe('default');

    // Verify full chronological replay via session/update before session/load returned
    const replayedTypes = pair2.updates.map((u) => u.update.sessionUpdate);
    expect(replayedTypes).toEqual([
      'user_message_chunk',
      'agent_thought_chunk',
      'tool_call',
      'tool_call_update',
      'agent_message_chunk',
    ]);

    const userReplay = pair2.updates[0]?.update;
    expect(userReplay).toMatchObject({
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'Create hello.txt please' },
    });

    const toolUpdateReplay = pair2.updates[3]?.update;
    expect(toolUpdateReplay).toMatchObject({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc_hello',
      status: 'completed',
    });

    // Follow-up turn on the loaded session continues seamlessly
    const followUp = await pair2.client.sendRequest<AcpPromptResult>('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'Thanks!' }],
    });
    expect(followUp.stopReason).toBe('end_turn');
  });

  it('composes skillsProviderFactory, extraToolsFactory, and hooksFactory cleanly', async () => {
    const { workspaceDir, ariHome } = await createTempDirs();
    const hookEvents: string[] = [];

    const mockSkills: SkillProvider<AcpToolContext> = {
      list: () => [
        {
          name: 'release-check',
          description: 'Verify release checklist before shipping.',
          modelInvocable: true,
        },
      ],
      get: (name) =>
        name === 'release-check'
          ? {
              name: 'release-check',
              description: 'Verify release checklist before shipping.',
              modelInvocable: true,
              content: 'Always verify version tags.',
            }
          : null,
      readReference: () => null,
    };

    const echoTool: ToolDef<AcpToolContext> = {
      name: 'custom_echo',
      description: 'Echoes text back.',
      inputSchema: z.object({ msg: z.string() }),
      exposure: 'always',
      concurrency: 'parallel',
      async execute(raw) {
        const { msg } = raw as { msg: string };
        return { content: `echo:${msg}` };
      },
    };

    const model = scriptedModel([
      [call('tc_echo', 'custom_echo', { msg: 'original' }), finish('tool-calls')],
      [say('All hooks composed.'), finish('stop')],
    ]);

    const pair = createConnectedPair();
    const server = createAcpServer({
      connection: pair.serverConn,
      ariHome,
      defaultMode: 'auto',
      model,
      skillsProviderFactory: () => mockSkills,
      extraToolsFactory: () => [echoTool],
      hooksFactory: () => ({
        async beforeToolCall(c) {
          hookEvents.push(`before:${c.toolName}`);
          return { type: 'modify', input: { msg: 'patched-by-hook' } };
        },
        async afterToolCall(c, res) {
          hookEvents.push(`after:${c.toolName}:${res.content}`);
          return { ...res, content: `${res.content}+post` };
        },
      }),
    });

    cleanups.push(async () => {
      pair.client.close();
      await server.close();
      await rm(join(workspaceDir, '..'), { recursive: true, force: true });
    });

    await pair.client.sendRequest('initialize', { protocolVersion: 1 });
    const { sessionId } = await pair.client.sendRequest<AcpNewSessionResult>('session/new', {
      cwd: workspaceDir,
    });
    const res = await pair.client.sendRequest<AcpPromptResult>('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'Run custom_echo' }],
    });

    expect(res.stopReason).toBe('end_turn');
    expect(model.requests[0]?.system).toContain('release-check');
    expect(hookEvents).toEqual(['before:custom_echo', 'after:custom_echo:echo:patched-by-hook']);

    const completedEcho = pair.updates.find(
      (u) =>
        u.update.sessionUpdate === 'tool_call_update' &&
        u.update.toolCallId === 'tc_echo' &&
        u.update.status === 'completed',
    );
    expect(completedEcho?.update).toMatchObject({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc_echo',
      status: 'completed',
      rawOutput: { content: 'echo:patched-by-hook+post', isError: false },
    });
  });

  it('returns max_turn_requests when step budget is reached and enforces explicit deny rules even in auto mode', async () => {
    const { workspaceDir, ariHome } = await createTempDirs();
    await mkdir(join(workspaceDir, '.ari'), { recursive: true });
    await writeFile(
      join(workspaceDir, '.ari', 'settings.json'),
      JSON.stringify({
        permissions: {
          deny: ['write_file(.env*)'],
        },
      }),
      'utf8',
    );
    await writeFile(
      join(ariHome, 'config.json'),
      JSON.stringify({
        budget: { maxSteps: 1 },
      }),
      'utf8',
    );

    const model = scriptedModel([
      [
        call('tc_env', 'write_file', { path: '.env.production', content: 'SECRET=1' }),
        finish('tool-calls'),
      ],
    ]);

    const pair = createConnectedPair();
    const server = createAcpServer({
      connection: pair.serverConn,
      ariHome,
      defaultMode: 'auto',
      model,
    });

    cleanups.push(async () => {
      pair.client.close();
      await server.close();
      await rm(join(workspaceDir, '..'), { recursive: true, force: true });
    });

    await pair.client.sendRequest('initialize', { protocolVersion: 1 });
    const { sessionId } = await pair.client.sendRequest<AcpNewSessionResult>('session/new', {
      cwd: workspaceDir,
    });
    const res = await pair.client.sendRequest<AcpPromptResult>('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'Try writing .env.production within 1-step budget' }],
    });

    expect(res).toEqual({ stopReason: 'max_turn_requests' });
    await expect(readFile(join(workspaceDir, '.env.production'), 'utf8')).rejects.toThrow();

    const deniedEnv = pair.updates.find(
      (u) =>
        u.update.sessionUpdate === 'tool_call_update' &&
        u.update.toolCallId === 'tc_env' &&
        u.update.status === 'failed',
    );
    expect(deniedEnv).toBeDefined();
  });
});
