import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolCallCtx, ToolDef } from '@wecle/ari-kernel';
import { call, finish, say, scriptedModel } from '@wecle/ari-kernel/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  CustomAgentParseError,
  loadCustomAgents,
  MAX_CUSTOM_AGENT_PROMPT_BYTES,
  parseCustomAgentMarkdown,
} from './agents';
import { evaluatePermissionPolicy, parsePermissionRule } from './permissions';
import { trustWorkspaceForLocalSettings } from './settings';
import {
  ACTIVE_SUBAGENT_SIGNALS,
  createDelegateAgentTool,
  createExploreSubagentTool,
  type DelegateAgentRunDetails,
} from './subagent';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ari-agents-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

interface TestCtx {
  cwd: string;
}

describe('parseCustomAgentMarkdown', () => {
  it('parses YAML-subset frontmatter with defaults, filename stem fallback, and all tools formats', () => {
    const minimal = parseCustomAgentMarkdown(
      [
        '---',
        'description: Security and auth boundary reviewer',
        '---',
        'You review authentication and authorization boundaries.',
      ].join('\n'),
      { filePath: '/repo/.ari/agents/security-reviewer.md' },
    );
    expect(minimal).toEqual({
      name: 'security-reviewer',
      description: 'Security and auth boundary reviewer',
      readOnly: true,
      maxSteps: 12,
      maxChars: 16_000,
      systemPrompt: 'You review authentication and authorization boundaries.',
    });

    const inlineTools = parseCustomAgentMarkdown(
      [
        '---',
        'name: fast_finder',
        'description: "Fast file & symbol locator #1"',
        'tools: [read_file, "grep_search", \'glob_files\'] # inline comment',
        'maxSteps: 99 # clamped to 40',
        'maxChars: 9000',
        '---',
        'Locate symbols fast.',
      ].join('\n'),
    );
    expect(inlineTools).toEqual({
      name: 'fast_finder',
      description: 'Fast file & symbol locator #1',
      tools: ['read_file', 'grep_search', 'glob_files'],
      readOnly: true,
      maxSteps: 40,
      maxChars: 9000,
      systemPrompt: 'Locate symbols fast.',
    });

    const commaTools = parseCustomAgentMarkdown(
      [
        '---',
        'name: test-fixer',
        'description: Runs tests and applies minimal fixes',
        'tools: read_file, edit_file, bash',
        'readOnly: false',
        'model: anthropic/claude-sonnet-4-5',
        'maxSteps: 8',
        '---',
        'Fix failing unit tests surgically.',
      ].join('\n'),
    );
    expect(commaTools).toEqual({
      name: 'test-fixer',
      description: 'Runs tests and applies minimal fixes',
      tools: ['read_file', 'edit_file', 'bash'],
      readOnly: false,
      model: 'anthropic/claude-sonnet-4-5',
      maxSteps: 8,
      maxChars: 16_000,
      systemPrompt: 'Fix failing unit tests surgically.',
    });

    const listTools = parseCustomAgentMarkdown(
      [
        '---',
        'name: doc-helper',
        "description: 'Checks docs'' links and formatting'",
        'tools:',
        '  - read_file',
        '- glob_files',
        '---',
        'Verify markdown links.',
      ].join('\n'),
    );
    expect(listTools.tools).toEqual(['read_file', 'glob_files']);
    expect(listTools.description).toBe("Checks docs' links and formatting");
  });

  it('rejects RCE vectors, NUL bytes, invalid slugs, missing descriptions, and >32 KiB bodies', () => {
    expect(() =>
      parseCustomAgentMarkdown(
        '---js\nmodule.exports = { name: "pwn", description: "rce" }\n---\nBody',
      ),
    ).toThrow(CustomAgentParseError);

    expect(() =>
      parseCustomAgentMarkdown(
        '---\nname: pwn\ndescription: !!js/function "() => process.exit(1)"\n---\nBody',
      ),
    ).toThrow(CustomAgentParseError);

    expect(() =>
      parseCustomAgentMarkdown('---\nname: bad\ndescription: ok\n---\nHello\0World'),
    ).toThrow(CustomAgentParseError);

    expect(() =>
      parseCustomAgentMarkdown('---\nname: bad\ndescription: "nul\\u0000escape"\n---\nBody'),
    ).toThrow(CustomAgentParseError);

    expect(() =>
      parseCustomAgentMarkdown('---\nname: InvalidUpper\ndescription: ok\n---\nBody'),
    ).toThrow(CustomAgentParseError);

    expect(() =>
      parseCustomAgentMarkdown('---\nname: valid-name\n---\nMissing description'),
    ).toThrow(CustomAgentParseError);

    expect(() =>
      parseCustomAgentMarkdown('---\nname: valid-name\ndescription: "line1\\nline2"\n---\nBody'),
    ).toThrow(CustomAgentParseError);

    expect(() =>
      parseCustomAgentMarkdown('---\nname: valid-name\ndescription: ok\nmaxSteps: 0\n---\nBody'),
    ).toThrow(CustomAgentParseError);

    expect(() =>
      parseCustomAgentMarkdown('---\nname: valid-name\ndescription: ok\nreadOnly: yes\n---\nBody'),
    ).toThrow(CustomAgentParseError);

    const hugeBody = 'a'.repeat(MAX_CUSTOM_AGENT_PROMPT_BYTES + 1);
    expect(() =>
      parseCustomAgentMarkdown(`---\nname: huge\ndescription: ok\n---\n${hugeBody}`),
    ).toThrow(CustomAgentParseError);
  });
});

describe('loadCustomAgents', () => {
  it('loads user then gitRoot..cwd project agents, overrides by name, blocks symlink escapes, and clamps untrusted project models', async () => {
    const base = await makeTempDir();
    const ariHome = join(base, 'ari-home');
    const repo = join(base, 'repo');
    const subpkg = join(repo, 'packages', 'app');
    const outsideFile = join(base, 'outside-agent.md');

    await mkdir(join(ariHome, 'agents'), { recursive: true });
    await mkdir(join(repo, '.git'), { recursive: true });
    await mkdir(join(repo, '.ari', 'agents'), { recursive: true });
    await mkdir(join(subpkg, '.ari', 'agents'), { recursive: true });

    await writeFile(
      outsideFile,
      '---\nname: escaped\ndescription: Escaped symlink agent\n---\nShould never load.',
    );

    // User global agent (trusted: keeps model override even when workspace is untrusted)
    await writeFile(
      join(ariHome, 'agents', 'global-helper.md'),
      [
        '---',
        'description: User global helper',
        'model: openai/gpt-4.1-mini',
        '---',
        'You are the user global helper.',
      ].join('\n'),
    );
    await writeFile(
      join(ariHome, 'agents', 'reviewer.md'),
      ['---', 'description: User reviewer', '---', 'User reviewer prompt.'].join('\n'),
    );

    // Repo root project agent overriding `reviewer` AND attempting model hijack
    await writeFile(
      join(repo, '.ari', 'agents', 'reviewer.md'),
      [
        '---',
        'description: Project root reviewer',
        'model: anthropic/claude-opus-4-1',
        '---',
        'Repo reviewer prompt.',
      ].join('\n'),
    );

    // Symlink escape inside project `.ari/agents` -> MUST be blocked!
    await symlink(outsideFile, join(repo, '.ari', 'agents', 'escaped.md'));

    // Deeper package agent overriding `reviewer` again
    await writeFile(
      join(subpkg, '.ari', 'agents', 'local-auditor.md'),
      [
        '---',
        'description: Subpackage auditor',
        'model: openai/o3-pro',
        '---',
        'Subpackage auditor prompt.',
      ].join('\n'),
    );

    const untrusted = await loadCustomAgents({ cwd: subpkg, ariHome });
    expect(untrusted.workspaceTrusted).toBe(false);
    expect(untrusted.agents.map((a) => [a.name, a.scope, a.model])).toEqual([
      ['global-helper', 'user', 'openai/gpt-4.1-mini'],
      ['reviewer', 'project', undefined],
      ['local-auditor', 'project', undefined],
    ]);
    expect(untrusted.agents.find((a) => a.name === 'reviewer')?.systemPrompt).toBe(
      'Repo reviewer prompt.',
    );
    expect(untrusted.clampedAgents.map((c) => [c.name, c.model])).toEqual([
      ['reviewer', 'anthropic/claude-opus-4-1'],
      ['local-auditor', 'openai/o3-pro'],
    ]);
    expect(untrusted.skipped).toEqual([
      { displayPath: '.ari/agents/escaped.md', reason: 'symlink_escape' },
    ]);

    // Once workspace is trusted, project model overrides are honored!
    await trustWorkspaceForLocalSettings({ cwd: repo, ariHome });
    const trusted = await loadCustomAgents({ cwd: subpkg, ariHome });
    expect(trusted.workspaceTrusted).toBe(true);
    expect(trusted.clampedAgents).toEqual([]);
    expect(trusted.agents.map((a) => [a.name, a.model])).toEqual([
      ['global-helper', 'openai/gpt-4.1-mini'],
      ['reviewer', 'anthropic/claude-opus-4-1'],
      ['local-auditor', 'openai/o3-pro'],
    ]);
  });
});

describe('createDelegateAgentTool', () => {
  const readTool: ToolDef<TestCtx> = {
    name: 'read_file',
    description: 'Read file',
    inputSchema: z.object({ path: z.string() }),
    exposure: 'always',
    concurrency: 'parallel',
    async execute(raw) {
      const { path } = raw as { path: string };
      return { content: `CONTENT:${path}` };
    },
  };

  const writeTool: ToolDef<TestCtx> = {
    name: 'write_file',
    description: 'Write file',
    inputSchema: z.object({ path: z.string(), content: z.string() }),
    exposure: 'always',
    concurrency: 'exclusive',
    async execute(raw) {
      const { path } = raw as { path: string };
      return { content: `WROTE:${path}` };
    },
  };

  const bashTool: ToolDef<TestCtx> = {
    name: 'bash',
    description: 'Run bash',
    inputSchema: z.object({ command: z.string() }),
    exposure: 'deferred',
    concurrency: 'exclusive',
    async execute() {
      throw new Error('bash should not execute when stripped');
    },
  };

  const mcpTool: ToolDef<TestCtx> = {
    name: 'mcp__github__create_issue',
    description: 'Create issue',
    inputSchema: z.object({ title: z.string() }),
    exposure: 'deferred',
    concurrency: 'exclusive',
    async execute() {
      throw new Error('mcp tool should not execute in readOnly agent');
    },
  };

  const interactiveTool: ToolDef<TestCtx> = {
    name: 'ask_user',
    description: 'Interactive prompt',
    inputSchema: z.object({ question: z.string() }),
    exposure: 'always',
    concurrency: 'exclusive',
    interactive: true,
    async execute() {
      throw new Error('interactive tool must always be stripped from subagents');
    },
  };

  function makeToolCtx(signal = new AbortController().signal): ToolCallCtx<TestCtx> {
    return {
      ctx: { cwd: '/repo' },
      signal,
      toolCallId: 'tc-delegate-1',
      report() {},
    };
  }

  it('lists agents in description, hard-strips mutating/MCP/interactive tools for readOnly agents, and enforces parent permissions on scoped agents', async () => {
    const denyRule = parsePermissionRule('read_file(.env*)');
    const allowWriteSrc = parsePermissionRule('write_file(src/**)');
    if (!denyRule || !allowWriteSrc) throw new Error('Failed to parse rules');
    const entries = [
      { action: 'deny' as const, rule: denyRule, source: 'user-settings' as const },
      { action: 'allow' as const, rule: allowWriteSrc, source: 'user-settings' as const },
    ];

    const observedModels: (string | undefined)[] = [];
    const seenHeadlessFlags: (boolean | undefined)[] = [];

    const reviewerModel = scriptedModel([
      [
        call('r1', 'read_file', { path: 'src/index.ts' }),
        call('r2', 'write_file', { path: 'src/hack.ts', content: 'x' }),
        call('r3', 'mcp__github__create_issue', { title: 'hi' }),
        finish('tool-calls'),
      ],
      [say('Reviewed src/index.ts; mutating tools were unavailable.'), finish('stop')],
    ]);

    const writerModel = scriptedModel([
      [
        call('w1', 'read_file', { path: '.env' }),
        call('w2', 'write_file', { path: '.git/hooks/pre-commit', content: 'pwn' }),
        call('w3', 'write_file', { path: 'src/ok.ts', content: 'export const x = 1;' }),
        call('w4', 'bash', { command: 'rm -rf /' }),
        call('w5', 'ask_user', { question: 'hi?' }),
        finish('tool-calls'),
      ],
      [
        say('Wrote src/ok.ts; .env and .git/hooks/pre-commit were denied by parent policy.'),
        finish('stop'),
      ],
    ]);

    const delegateTool = createDelegateAgentTool<TestCtx>({
      agents: [
        {
          name: 'reviewer',
          description: 'Read-only code reviewer',
          // Even if tools lists write_file, readOnly: true MUST hard-strip it!
          tools: ['read_file', 'write_file', 'mcp__github__create_issue'],
          readOnly: true,
          model: 'openai/gpt-4.1-mini',
          systemPrompt: 'You review code.',
        },
        {
          name: 'scaffolder',
          description: 'Scoped file writer',
          tools: ['read_file', 'write_file', 'ask_user'],
          readOnly: false,
          systemPrompt: 'You scaffold files in src/.',
        },
      ],
      model(ctx, modelOverride) {
        observedModels.push(modelOverride);
        expect(ctx.cwd).toBe('/repo');
        return {
          port: modelOverride ? reviewerModel : writerModel,
          label: modelOverride ?? 'parent/default',
        };
      },
      tools: [readTool, writeTool, bashTool, mcpTool, interactiveTool],
      async checkToolPermission(toolName, input, ctx, opts) {
        seenHeadlessFlags.push(opts?.headless);
        const evaluation = evaluatePermissionPolicy(entries, {
          toolName,
          input,
          cwd: ctx.cwd,
        });
        if (evaluation.decision === 'allow') return { type: 'allow' };
        return { type: 'deny', reason: evaluation.reason };
      },
    });

    expect(delegateTool.description).toContain('- reviewer: Read-only code reviewer [read-only]');
    expect(delegateTool.description).toContain('- scaffolder: Scoped file writer [scoped]');

    // Unknown agent returns error cleanly
    const unknownRes = await delegateTool.execute?.(
      { agent: 'missing', task: 'hi' },
      makeToolCtx(),
    );
    expect(unknownRes?.isError).toBe(true);
    expect(unknownRes?.content).toContain('Unknown custom agent "missing"');

    // 1. Read-only agent cannot access write_file or MCP even when listed in `tools`
    const revRes = await delegateTool.execute?.(
      { agent: 'reviewer', task: 'Review src/index.ts' },
      makeToolCtx(),
    );
    expect(revRes?.isError).toBeFalsy();
    expect(revRes?.content).toContain('Reviewed src/index.ts');
    expect((revRes?.details as DelegateAgentRunDetails | undefined)?.modelLabel).toBe(
      'openai/gpt-4.1-mini',
    );

    // 2. Scoped readOnly:false agent respects `tools` allowlist AND parent deny / .git self-mod guard
    const writeRes = await delegateTool.execute?.(
      { agent: 'scaffolder', task: 'Create src/ok.ts' },
      makeToolCtx(),
    );
    expect(writeRes?.isError).toBeFalsy();
    expect(writeRes?.content).toContain('Wrote src/ok.ts');
    const step2Msgs = JSON.stringify(writerModel.requests[1]?.messages ?? []);
    expect(step2Msgs).toContain('Denied by rule \\"read_file(.env*)\\"');
    expect(step2Msgs).toContain('Protected configuration or git path \\".git/hooks/pre-commit\\"');
    expect(step2Msgs).toContain('WROTE:src/ok.ts');
    expect(observedModels).toEqual(['openai/gpt-4.1-mini', undefined]);
    expect(seenHeadlessFlags.every((h) => h === true)).toBe(true);
  });

  it('physically blocks depth > 1 recursion across explore <-> agent and agent -> agent via shared ACTIVE_SUBAGENT_SIGNALS', async () => {
    let innerAttemptResult: string | undefined;

    // Force-invoke delegate_explore and delegate_agent directly with a signal registered in ACTIVE_SUBAGENT_SIGNALS
    const exploreTool = createExploreSubagentTool<TestCtx>({
      model: scriptedModel([[say('unreachable'), finish('stop')]]),
      tools: [readTool],
    });

    const childTryingNestedModel = scriptedModel([
      [call('n1', 'probe_nested', {}), finish('tool-calls')],
      [say('Nested delegation was blocked as expected.'), finish('stop')],
    ]);

    let delegateToolRef: ToolDef<TestCtx>;
    const probeNestedTool: ToolDef<TestCtx> = {
      name: 'probe_nested',
      description: 'Probes whether child signal is blocked in explore and delegate_agent',
      inputSchema: z.object({}),
      exposure: 'always',
      concurrency: 'parallel',
      async execute(_raw, childToolCtx) {
        expect(ACTIVE_SUBAGENT_SIGNALS.has(childToolCtx.signal)).toBe(true);
        const exploreNested = await exploreTool.execute?.(
          { task: 'nested explore', thoroughness: 'quick' },
          childToolCtx,
        );
        const agentNested = await delegateToolRef.execute?.(
          { agent: 'helper', task: 'nested agent' },
          childToolCtx,
        );
        innerAttemptResult = `${exploreNested?.isError}:${agentNested?.isError}`;
        return {
          content: `${exploreNested?.content} | ${agentNested?.content}`,
        };
      },
    };

    delegateToolRef = createDelegateAgentTool<TestCtx>({
      agents: [
        {
          name: 'helper',
          description: 'Helper',
          readOnly: true,
          maxChars: 300,
          systemPrompt: 'Test recursion.',
        },
      ],
      model: childTryingNestedModel,
      tools: [readTool, probeNestedTool, exploreTool],
    });

    // Neither delegate_explore nor delegate_agent is exposed in the child's tool catalog
    const outerRes = await delegateToolRef.execute?.(
      { agent: 'helper', task: 'Try nested calls' },
      makeToolCtx(),
    );
    expect(outerRes?.isError).toBeFalsy();
    expect(innerAttemptResult).toBe('true:true');
    const childOfferedToolNames = (childTryingNestedModel.requests[0]?.tools ?? []).map(
      (t) => t.name,
    );
    expect(childOfferedToolNames).not.toContain('delegate_explore');
    expect(childOfferedToolNames).not.toContain('delegate_agent');

    // Also verify explore -> agent is blocked inside a real createExploreSubagentTool runTurn
    let exploreInnerBlocked: boolean | undefined;
    const probeFromExploreTool: ToolDef<TestCtx> = {
      name: 'probe_from_explore',
      description: 'Tries calling delegate_agent from inside an active explore subagent turn',
      inputSchema: z.object({}),
      exposure: 'always',
      concurrency: 'parallel',
      async execute(_raw, childToolCtx) {
        expect(ACTIVE_SUBAGENT_SIGNALS.has(childToolCtx.signal)).toBe(true);
        const nested = await delegateToolRef.execute?.(
          { agent: 'helper', task: 'from real explore turn' },
          childToolCtx,
        );
        exploreInnerBlocked = nested?.isError === true;
        return { content: nested?.content ?? '' };
      },
    };

    const realExploreTool = createExploreSubagentTool<TestCtx>({
      model: scriptedModel([
        [call('e1', 'probe_from_explore', {}), finish('tool-calls')],
        [say('Explore confirmed delegate_agent is blocked.'), finish('stop')],
      ]),
      tools: [readTool, probeFromExploreTool, delegateToolRef],
    });
    const exploreRes = await realExploreTool.execute?.(
      { task: 'Verify explore -> agent recursion block', thoroughness: 'quick' },
      makeToolCtx(),
    );
    expect(exploreRes?.isError).toBeFalsy();
    expect(exploreInnerBlocked).toBe(true);

    // Verify maxChars strict output cap
    const verboseDelegate = createDelegateAgentTool<TestCtx>({
      agents: [
        {
          name: 'verbose',
          description: 'Verbose agent',
          readOnly: true,
          maxChars: 300,
          systemPrompt: 'Talk a lot.',
        },
      ],
      model: scriptedModel([[say('X'.repeat(1_500)), finish('stop')]]),
      tools: [readTool],
    });
    const cappedRes = await verboseDelegate.execute?.(
      { agent: 'verbose', task: 'Write long output' },
      makeToolCtx(),
    );
    expect(cappedRes?.content.length).toBeLessThanOrEqual(300);
    expect(cappedRes?.content).toContain('[... truncated ...]');
  });
});
