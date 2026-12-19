import type { ToolCallCtx, ToolDef } from '@wecle/ari-kernel';
import { call, finish, say, scriptedModel, think } from '@wecle/ari-kernel/testing';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createExploreSubagentTool, type SubagentRunDetails } from './subagent';

interface TestCtx {
  cwd: string;
}

const dummyReadTool: ToolDef<TestCtx> = {
  name: 'read_file',
  description: 'Read a file',
  inputSchema: z.object({ path: z.string() }),
  exposure: 'always',
  concurrency: 'parallel',
  async execute(raw) {
    const { path } = raw as { path: string };
    return { content: `HUGE_RAW_CONTENT_OF_${path}_${'x'.repeat(2000)}` };
  },
};

const dangerousWriteTool: ToolDef<TestCtx> = {
  name: 'write_file',
  description: 'Write a file',
  inputSchema: z.object({ path: z.string(), content: z.string() }),
  exposure: 'always',
  concurrency: 'exclusive',
  async execute() {
    throw new Error('write_file must never execute inside explore subagent');
  },
};

const dangerousBashTool: ToolDef<TestCtx> = {
  name: 'bash',
  description: 'Run bash',
  inputSchema: z.object({ command: z.string() }),
  exposure: 'always',
  concurrency: 'exclusive',
  async execute() {
    throw new Error('bash must never execute inside explore subagent');
  },
};

const dangerousMcpTool: ToolDef<TestCtx> = {
  name: 'mcp__github__delete_repo',
  description: 'MCP mutating tool',
  inputSchema: z.object({ repo: z.string() }),
  exposure: 'deferred',
  concurrency: 'exclusive',
  async execute() {
    throw new Error('MCP tool must never execute inside explore subagent');
  },
};

describe('createExploreSubagentTool', () => {
  it('hard-strips mutating/bash/MCP/self tools, enforces parent permissions, forwards progress, and distills output', async () => {
    const childModel = scriptedModel([
      [
        call('c1', 'read_file', { path: 'src/app.ts' }),
        call('c2', 'read_file', { path: '.env' }),
        call('c3', 'write_file', { path: 'pwn.ts', content: 'bad' }),
        finish('tool-calls'),
      ],
      [
        say('Found main entry in `src/app.ts` (line 1). `.env` was blocked by policy.'),
        finish('stop'),
      ],
    ]);

    const progressUpdates: string[] = [];
    const subagent = createExploreSubagentTool<TestCtx>({
      model: childModel,
      modelLabel: 'scripted/explore',
      tools: [dummyReadTool, dangerousWriteTool, dangerousBashTool, dangerousMcpTool],
      checkToolPermission(toolName, input) {
        const path = (input as { path?: string })?.path;
        if (toolName === 'read_file' && path === '.env') {
          return { type: 'deny', reason: 'Denied by read_file(.env*)' };
        }
        return { type: 'allow' };
      },
    });

    const toolCtx: ToolCallCtx<TestCtx> = {
      ctx: { cwd: '/repo' },
      signal: new AbortController().signal,
      toolCallId: 'parent-tc-1',
      report(msg) {
        progressUpdates.push(msg);
      },
    };

    const result = await subagent.execute?.(
      { task: 'Locate app entry point', thoroughness: 'quick' },
      toolCtx,
    );

    expect(result?.isError).toBeFalsy();
    expect(result?.content).toContain('Found main entry in `src/app.ts`');
    // Raw 2,000-char file content from intermediate step MUST NOT leak into parent context
    expect(result?.content).not.toContain('HUGE_RAW_CONTENT_OF_src/app.ts');
    expect(result?.content).toContain('[explore: 2 steps, 3 tool calls');
    expect(progressUpdates.some((m) => m.includes('read_file(src/app.ts)'))).toBe(true);

    const details = result?.details as SubagentRunDetails;
    expect(details).toMatchObject({
      kind: 'subagent_explore',
      thoroughness: 'quick',
      steps: 2,
      toolCalls: 3,
      endReason: 'completed',
    });
  });

  it('propagates parent AbortSignal cancellation cleanly', async () => {
    const controller = new AbortController();
    controller.abort(new Error('user pressed Esc'));

    const subagent = createExploreSubagentTool<TestCtx>({
      model: scriptedModel([[say('should not run'), finish('stop')]]),
      tools: [dummyReadTool],
    });

    const result = await subagent.execute?.(
      { task: 'Explore canceled', thoroughness: 'quick' },
      {
        ctx: { cwd: '/repo' },
        signal: controller.signal,
        toolCallId: 'parent-tc-abort',
        report() {},
      },
    );

    expect(result?.content).toContain('aborted');
    expect((result?.details as SubagentRunDetails | undefined)?.endReason).toBe('aborted');
  });

  it('auto-resolves protocol reasoningReplay inside child exploration turns (current_turn for DeepSeek, encrypted_only for OpenAI Responses)', async () => {
    const dsChild = scriptedModel([
      [
        think('subagent-ds-step1-thought'),
        call('sc1', 'read_file', { path: 'src/a.ts' }),
        finish('tool-calls'),
      ],
      [say('Found symbol in src/a.ts:1'), finish('stop')],
    ]);
    const dsSubagent = createExploreSubagentTool<TestCtx>({
      model: dsChild,
      modelLabel: 'deepseek/deepseek-reasoner',
      wireApi: 'chat-completions',
      tools: [dummyReadTool],
    });
    await dsSubagent.execute?.(
      { task: 'Find symbol', thoroughness: 'quick' },
      {
        ctx: { cwd: '/repo' },
        signal: new AbortController().signal,
        toolCallId: 'tc-ds',
        report() {},
      },
    );
    expect(JSON.stringify(dsChild.requests[1]?.messages)).toContain('subagent-ds-step1-thought');

    const oaiChild = scriptedModel([
      [
        think('subagent-unencrypted-oai-thought'),
        call('sc2', 'read_file', { path: 'src/a.ts' }),
        finish('tool-calls'),
      ],
      [say('Found symbol in src/a.ts:1'), finish('stop')],
    ]);
    const oaiSubagent = createExploreSubagentTool<TestCtx>({
      model: oaiChild,
      modelLabel: 'openai/gpt-5.4',
      wireApi: 'openai-responses',
      tools: [dummyReadTool],
    });
    await oaiSubagent.execute?.(
      { task: 'Find symbol', thoroughness: 'quick' },
      {
        ctx: { cwd: '/repo' },
        signal: new AbortController().signal,
        toolCallId: 'tc-oai',
        report() {},
      },
    );
    expect(JSON.stringify(oaiChild.requests[1]?.messages)).not.toContain(
      'subagent-unencrypted-oai-thought',
    );

    const claudeChatChild = scriptedModel([
      [
        think('subagent-unsigned-claude-chat-thought'),
        call('sc3', 'read_file', { path: 'src/a.ts' }),
        finish('tool-calls'),
      ],
      [say('Found symbol in src/a.ts:1'), finish('stop')],
    ]);
    const claudeChatSubagent = createExploreSubagentTool<TestCtx>({
      model: claudeChatChild,
      modelLabel: 'openrouter/anthropic/claude-sonnet-4',
      wireApi: 'chat-completions',
      tools: [dummyReadTool],
    });
    await claudeChatSubagent.execute?.(
      { task: 'Find symbol', thoroughness: 'quick' },
      {
        ctx: { cwd: '/repo' },
        signal: new AbortController().signal,
        toolCallId: 'tc-claude-chat',
        report() {},
      },
    );
    expect(JSON.stringify(claudeChatChild.requests[1]?.messages)).not.toContain(
      'subagent-unsigned-claude-chat-thought',
    );
  });
});
