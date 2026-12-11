import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { buildSystemPrompt, runTurn, toolCatalogPipe } from '@wecle/ari-kernel';
import { call, finish, ROOMY_BUDGET, say, scriptedModel, text } from '@wecle/ari-kernel/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { jsonSchemaToZod, loadMcpConfig, McpManager } from './index';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe('@wecle/ari-mcp', () => {
  it('connects an MCP server, discovers tools, and runs them end-to-end inside @wecle/ari-kernel runTurn', async () => {
    const server = new Server(
      { name: 'mock-mcp', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: 'add_numbers',
          description: 'Add two numbers together.',
          inputSchema: {
            type: 'object',
            properties: {
              a: { type: 'number', description: 'First operand' },
              b: { type: 'number', description: 'Second operand' },
            },
            required: ['a', 'b'],
          },
        },
      ],
    }));
    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      if (req.params.name === 'add_numbers') {
        const { a, b } = (req.params.arguments ?? {}) as { a: number; b: number };
        return { content: [{ type: 'text', text: String(a + b) }] };
      }
      return { isError: true, content: [{ type: 'text', text: 'Unknown tool' }] };
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);

    const manager = new McpManager();
    const st = await manager.connectTransport('math', clientTransport);
    expect(st).toMatchObject({
      name: 'math',
      status: 'connected',
      toolCount: 1,
      tools: ['mcp__math__add_numbers'],
    });

    const tools = manager.toKernelTools({ exposure: 'deferred' });
    const prompt = {
      system: {
        static: [{ id: 'id', render: () => 'Test agent' }],
        session: [toolCatalogPipe(tools)],
      },
    };
    const system = buildSystemPrompt(prompt, {});
    expect(system).toContain('mcp__math__add_numbers');

    const model = scriptedModel([
      [call('c1', 'tool_search', { names: ['mcp__math__add_numbers'] }), finish('tool-calls')],
      [call('c2', 'mcp__math__add_numbers', { a: 19, b: 23 }), finish('tool-calls')],
      [say('The sum is 42.'), finish('stop')],
    ]);

    const events: string[] = [];
    let toolResultContent = '';
    const gen = runTurn({
      profile: {
        name: 'mcp-test',
        prompt,
        tools,
        model,
        limits: { contextWindowTokens: 32_000, maxOutputTokensPerStep: 2_000 },
        budget: ROOMY_BUDGET,
        generateId: (() => {
          let n = 0;
          return () => `m-${++n}`;
        })(),
      },
      ctx: {},
      system,
      history: [],
      userMessage: text('u1', 'user', 'Add 19 and 23'),
      signal: new AbortController().signal,
      runId: 'run-mcp',
    });

    let next = await gen.next();
    while (!next.done) {
      events.push(next.value.type);
      if (next.value.type === 'tool_result' && next.value.toolName === 'mcp__math__add_numbers') {
        toolResultContent = next.value.content;
      }
      next = await gen.next();
    }

    expect(next.value.end).toEqual({ reason: 'completed' });
    expect(toolResultContent).toBe('42');

    await manager.close();
    await server.close();
  });

  it('loads and merges home and project mcp.json configs', async () => {
    const home = await mkdtemp(join(tmpdir(), 'ari-mcp-home-'));
    const cwd = await mkdtemp(join(tmpdir(), 'ari-mcp-proj-'));
    dirs.push(home, cwd);
    await mkdir(join(cwd, '.ari'), { recursive: true });

    await writeFile(
      join(home, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          shared: { command: 'echo', args: ['home'] },
          homeOnly: { url: 'https://home.example/mcp' },
        },
      }),
    );
    await writeFile(
      join(cwd, '.ari', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          shared: { command: 'echo', args: ['project'] },
        },
      }),
    );

    const cfg = await loadMcpConfig({ cwd, ariHome: home });
    expect(Object.keys(cfg.mcpServers).sort()).toEqual(['homeOnly', 'shared']);
    expect(cfg.mcpServers.shared).toMatchObject({ command: 'echo', args: ['project'] });
  });

  it('converts Pydantic/FastMCP anyOf nullable, $ref/$defs, and additionalProperties schemas and supports transport: "http"', async () => {
    const schema = jsonSchemaToZod({
      type: 'object',
      $defs: {
        Tag: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
      },
      properties: {
        query: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Optional filter' },
        tag: { $ref: '#/$defs/Tag' },
        label: { type: ['string', 'null'] },
      },
      required: ['tag'],
      additionalProperties: true,
    });

    expect(schema.parse({ query: null, tag: { name: 'v1' }, label: null, extraField: 42 })).toEqual(
      {
        query: null,
        tag: { name: 'v1' },
        label: null,
        extraField: 42,
      },
    );
    expect(() => schema.parse({ tag: { name: 123 } })).toThrow();

    const dir = await mkdtemp(join(tmpdir(), 'ari-mcp-http-'));
    dirs.push(dir);
    await mkdir(join(dir, '.ari'), { recursive: true });
    await writeFile(
      join(dir, '.ari', 'mcp.json'),
      JSON.stringify({
        mcpServers: { docs: { transport: 'http', url: 'https://docs.example/mcp' } },
      }),
    );
    const loaded = await loadMcpConfig({ cwd: dir, ariHome: dir });
    expect(loaded.mcpServers.docs).toMatchObject({
      transport: 'streamable-http',
      url: 'https://docs.example/mcp',
    });
  });
});
