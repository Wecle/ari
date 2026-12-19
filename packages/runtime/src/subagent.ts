import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  type AgentProfile,
  type BeforeToolCallResult,
  type Budget,
  buildSystemPrompt,
  type Hooks,
  type ModelPort,
  type ReasoningReplay,
  runTurn,
  type TelemetrySink,
  type ToolDef,
  toolCatalogPipe,
  type Usage,
} from '@wecle/ari-kernel';
import type { UIMessage } from 'ai';
import { z } from 'zod';
import {
  type CustomAgentDefinition,
  DEFAULT_CUSTOM_AGENT_MAX_CHARS,
  DEFAULT_CUSTOM_AGENT_MAX_STEPS,
  MAX_CUSTOM_AGENT_MAX_STEPS,
  MIN_CUSTOM_AGENT_MAX_STEPS,
} from './agents';
import type { WireApi } from './auth/types';
import { type ProjectRulesBundle, projectRulesPipe } from './project-rules';

export type ExploreThoroughness = 'quick' | 'medium' | 'thorough';

export interface SubagentRunDetails {
  kind: 'subagent_explore';
  thoroughness: ExploreThoroughness;
  steps: number;
  toolCalls: number;
  endReason: string;
  usage: Usage;
  modelLabel?: string;
}

export interface DelegateAgentRunDetails {
  kind: 'subagent_custom';
  agent: string;
  readOnly: boolean;
  steps: number;
  toolCalls: number;
  endReason: string;
  usage: Usage;
  modelLabel?: string;
}

export interface ResolvedSubagentModel {
  port: ModelPort;
  label?: string;
  providerId?: string;
  modelId?: string;
  wireApi?: WireApi;
  reasoningReplay?: ReasoningReplay;
  limits?: { contextWindowTokens: number; maxOutputTokensPerStep: number };
}

export interface CreateExploreSubagentOptions<TCtx> {
  /** Tool name exposed to parent model. Defaults to `'delegate_explore'`. */
  name?: string;
  /** Parent model or dynamic lightweight model resolver (e.g. from `settings.subagentModel`). */
  model: ModelPort | ((ctx: TCtx) => Promise<ResolvedSubagentModel> | ResolvedSubagentModel);
  modelLabel?: string;
  providerId?: string;
  modelId?: string;
  wireApi?: WireApi;
  reasoningReplay?: ReasoningReplay;
  telemetry?: TelemetrySink;
  /**
   * Candidate read-only tools provided by the host (`list_dir`, `read_file`, `glob_files`, `grep_search`,
   * and optionally `web_fetch`/`web_search`). Mutating, shell, MCP, interactive, and self tools are
   * hard-stripped inside the factory.
   */
  tools: readonly ToolDef<TCtx>[];
  /** Optional project rules bundle (`AGENTS.md` / `ARI.md`) forwarded to the child system prompt. */
  projectRules?: ProjectRulesBundle | ((ctx: TCtx) => ProjectRulesBundle | undefined);
  /**
   * Parent permission evaluator. Because subagents run headlessly (and may run in parallel),
   * any non-`allow` result (both `deny` and `ask`) is rejected so subagents never bypass
   * secret deny rules or deadlock interactive approval drawers.
   */
  checkToolPermission?: (
    toolName: string,
    input: unknown,
    ctx: TCtx,
  ) => Promise<BeforeToolCallResult | undefined> | BeforeToolCallResult | undefined;
  /** Optional budget overrides per thoroughness tier. */
  budgets?: Partial<Record<ExploreThoroughness, Budget>>;
  /** Maximum characters returned to the parent conversation. Default `12_000`. */
  maxResultChars?: number;
  exposure?: 'always' | 'deferred';
}

export interface CreateDelegateAgentOptions<TCtx> {
  /** Tool name exposed to parent model. Defaults to `'delegate_agent'`. */
  name?: string;
  /** Declarative custom agent definitions available for delegation. */
  agents: readonly CustomAgentDefinition[];
  /** Parent model or dynamic resolver accepting optional `agent.model` override. */
  model:
    | ModelPort
    | ((
        ctx: TCtx,
        modelOverride?: string,
      ) => Promise<ResolvedSubagentModel> | ResolvedSubagentModel);
  modelLabel?: string;
  providerId?: string;
  modelId?: string;
  wireApi?: WireApi;
  reasoningReplay?: ReasoningReplay;
  telemetry?: TelemetrySink;
  /** Candidate host tools; always hard-strips recursive delegation and interactive tools, plus mutating/MCP tools for readOnly agents. */
  tools: readonly ToolDef<TCtx>[];
  /** Optional project rules bundle (`AGENTS.md` / `ARI.md`) forwarded to the child system prompt. */
  projectRules?: ProjectRulesBundle | ((ctx: TCtx) => ProjectRulesBundle | undefined);
  /**
   * Parent permission evaluator enforced on EVERY tool call inside the subagent.
   * Parent `deny` rules, `.git/**` & `.ari/**` guards, and untrusted-repo clamping always apply.
   */
  checkToolPermission?: (
    toolName: string,
    input: unknown,
    ctx: TCtx,
    opts?: { headless?: boolean },
  ) => Promise<BeforeToolCallResult | undefined> | BeforeToolCallResult | undefined;
  /** When true, passes `headless: false` to `checkToolPermission` so interactive hosts may prompt for approval. Default `false`. */
  interactivePermissions?: boolean;
  exposure?: 'always' | 'deferred';
}

const ALWAYS_STRIPPED_DELEGATION_TOOLS = new Set(['delegate_explore', 'delegate_agent']);
const FORBIDDEN_SUBAGENT_TOOLS = new Set([
  'write_file',
  'edit_file',
  'bash',
  'delegate_explore',
  'delegate_agent',
]);

const DEFAULT_BUDGETS: Record<ExploreThoroughness, Budget> = {
  quick: { maxSteps: 4, maxToolCalls: 12, maxTotalTokens: 60_000, maxWallMs: 45_000 },
  medium: { maxSteps: 8, maxToolCalls: 24, maxTotalTokens: 120_000, maxWallMs: 90_000 },
  thorough: { maxSteps: 12, maxToolCalls: 36, maxTotalTokens: 180_000, maxWallMs: 120_000 },
};

const DEFAULT_MAX_RESULT_CHARS = 12_000;

/** Shared runtime recursion guard keyed by active AbortSignal chain (enforces max depth = 1 across all subagent tools). */
export const ACTIVE_SUBAGENT_SIGNALS = new WeakSet<AbortSignal>();
const SUBAGENT_DEPTH_STORAGE = new AsyncLocalStorage<true>();

function bindSubagentSignalGuard<TCtx>(tool: ToolDef<TCtx>): ToolDef<TCtx> {
  if (!tool.execute) return tool;
  const originalExecute = tool.execute;
  return {
    ...tool,
    async execute(raw, childToolCtx) {
      ACTIVE_SUBAGENT_SIGNALS.add(childToolCtx.signal);
      return originalExecute(raw, childToolCtx);
    },
  };
}

function isModelPort(value: unknown): value is ModelPort {
  return typeof value === 'object' && value !== null && 'stream' in value;
}

function resolveSubagentReasoningReplay(input: {
  override?: ReasoningReplay;
  wireApi: WireApi;
  providerId?: string;
  modelId?: string;
  modelLabel?: string;
}): ReasoningReplay {
  if (input.override !== undefined) return input.override;
  if (input.wireApi === 'openai-responses' || input.wireApi === 'anthropic-messages') {
    return 'encrypted_only';
  }
  if (input.wireApi === 'google-generative-ai') {
    return 'preserve';
  }
  const label = input.modelLabel ?? '';
  const slash = label.indexOf('/');
  const inferredProvider = input.providerId ?? (slash > 0 ? label.slice(0, slash) : undefined);
  const inferredModel = input.modelId ?? (slash > 0 ? label.slice(slash + 1) : label);
  const id = `${inferredProvider ?? ''} ${inferredModel}`;
  if (/\bclaude\b|anthropic/i.test(id)) {
    return 'encrypted_only';
  }
  if (/deepseek[-_/. ]?(?:v?4|messages)/i.test(id)) {
    return 'preserve';
  }
  return 'current_turn';
}

function summarizeToolCallForProgress(toolName: string, input: unknown): string {
  if (typeof input === 'object' && input !== null && !Array.isArray(input)) {
    const rec = input as Record<string, unknown>;
    const arg = rec.path ?? rec.query ?? rec.pattern ?? rec.url ?? rec.dir ?? rec.command;
    if (typeof arg === 'string' && arg.trim()) {
      const clipped = arg.length > 60 ? `${arg.slice(0, 60)}…` : arg;
      return `${toolName}(${clipped})`;
    }
  }
  return toolName;
}

function extractFinalAssistantText(messages: readonly UIMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role !== 'assistant') continue;
    const text = msg.parts
      .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
      .map((p) => p.text)
      .join('')
      .trim();
    if (text) return text;
  }
  return '';
}

/**
 * Creates a read-only exploration subagent tool that runs an isolated stateless `@wecle/ari-kernel`
 * Turn with stripped tools, strict budgets, parent permission enforcement, live progress reporting,
 * and distilled output so large code searches do not bloat the parent context window.
 */
export function createExploreSubagentTool<TCtx>(
  options: CreateExploreSubagentOptions<TCtx>,
): ToolDef<TCtx> {
  const toolName = options.name?.trim() || 'delegate_explore';
  const maxResultChars = Math.max(512, options.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS);

  // Static hard-strip: never allow mutating, shell, MCP, interactive, or recursive tools.
  const safeTools: ToolDef<TCtx>[] = options.tools
    .filter(
      (t) =>
        !FORBIDDEN_SUBAGENT_TOOLS.has(t.name) &&
        t.name !== toolName &&
        !t.name.startsWith('mcp__') &&
        t.interactive !== true,
    )
    .map((t) => bindSubagentSignalGuard({ ...t, exposure: 'always' as const }));

  return {
    name: toolName,
    description:
      'Delegate a focused read-only codebase exploration or research question to an isolated subagent. It inspects files in a fresh context window and returns only the distilled findings with file paths and line numbers, saving your main context space.',
    inputSchema: z.object({
      task: z
        .string()
        .min(1)
        .max(4_000)
        .describe('Specific exploration question or area to investigate.'),
      thoroughness: z
        .enum(['quick', 'medium', 'thorough'])
        .default('medium')
        .describe('Search depth budget: quick (4 steps), medium (8 steps), thorough (12 steps).'),
    }),
    exposure: options.exposure ?? 'always',
    concurrency: 'parallel',
    timeoutMs: 130_000,
    async execute(raw, toolCtx) {
      if (
        ACTIVE_SUBAGENT_SIGNALS.has(toolCtx.signal) ||
        SUBAGENT_DEPTH_STORAGE.getStore() === true
      ) {
        return {
          content: 'Nested subagent delegation is forbidden (maximum depth is 1).',
          isError: true,
        };
      }

      const { task, thoroughness } = raw as {
        task: string;
        thoroughness: ExploreThoroughness;
      };

      const resolvedModel: ResolvedSubagentModel = isModelPort(options.model)
        ? {
            port: options.model,
            ...(options.modelLabel ? { label: options.modelLabel } : {}),
            ...(options.providerId ? { providerId: options.providerId } : {}),
            ...(options.modelId ? { modelId: options.modelId } : {}),
            ...(options.wireApi ? { wireApi: options.wireApi } : {}),
            ...(options.reasoningReplay ? { reasoningReplay: options.reasoningReplay } : {}),
          }
        : await options.model(toolCtx.ctx);

      const budget = options.budgets?.[thoroughness] ?? DEFAULT_BUDGETS[thoroughness];
      const rules =
        typeof options.projectRules === 'function'
          ? options.projectRules(toolCtx.ctx)
          : options.projectRules;

      const childController = new AbortController();
      ACTIVE_SUBAGENT_SIGNALS.add(childController.signal);
      const onParentAbort = () => childController.abort(toolCtx.signal.reason);
      if (toolCtx.signal.aborted) {
        childController.abort(toolCtx.signal.reason);
      } else {
        toolCtx.signal.addEventListener('abort', onParentAbort, { once: true });
      }

      const hooks: Hooks<TCtx> | undefined = options.checkToolPermission
        ? {
            async beforeToolCall(call) {
              const res = await options.checkToolPermission?.(call.toolName, call.input, call.ctx);
              if (!res || res.type === 'allow') return { type: 'allow' };
              return {
                type: 'deny',
                reason:
                  res.type === 'deny' && res.reason
                    ? res.reason
                    : `Tool "${call.toolName}" is not permitted inside read-only explore subagent.`,
              };
            },
          }
        : undefined;

      const wireApi = resolvedModel.wireApi ?? options.wireApi ?? 'chat-completions';
      const reasoningReplay = resolveSubagentReasoningReplay({
        override: resolvedModel.reasoningReplay ?? options.reasoningReplay,
        wireApi,
        providerId: resolvedModel.providerId ?? options.providerId,
        modelId: resolvedModel.modelId ?? options.modelId,
        modelLabel: resolvedModel.label ?? options.modelLabel,
      });
      const limits = resolvedModel.limits ?? {
        contextWindowTokens: 128_000,
        maxOutputTokensPerStep: 4_096,
      };

      const childProfile: AgentProfile<TCtx> = {
        name: `ari-subagent-${toolName}`,
        model: resolvedModel.port,
        ...(resolvedModel.label ? { modelLabel: resolvedModel.label } : {}),
        tools: safeTools,
        prompt: {
          system: {
            static: [
              {
                id: 'subagent-identity',
                render: () =>
                  'You are a read-only codebase exploration subagent. Use the provided read-only tools to locate exact files, symbols, and facts, then return a concise, structured summary with concrete file paths and line references. Do not speculate about files you did not inspect.',
              },
            ],
            session: [toolCatalogPipe(safeTools), ...(rules ? [projectRulesPipe(rules)] : [])],
          },
        },
        limits,
        compaction: { summary: false },
        toolResultMedia: wireApi === 'chat-completions' ? 'hoist' : 'inline',
        reasoningReplay,
        budget,
        ...(hooks ? { hooks } : {}),
        ...(options.telemetry ? { telemetry: options.telemetry } : {}),
        generateId: () => randomUUID(),
      };

      const system = buildSystemPrompt(childProfile.prompt, toolCtx.ctx);
      const userMessage: UIMessage = {
        id: randomUUID(),
        role: 'user',
        parts: [{ type: 'text', text: task }],
      };

      let stepCount = 0;
      let toolCallCount = 0;
      const producedMessages: UIMessage[] = [];

      try {
        const result = await SUBAGENT_DEPTH_STORAGE.run(true, async () => {
          const gen = runTurn({
            profile: childProfile,
            ctx: toolCtx.ctx,
            system,
            history: [],
            userMessage,
            headless: true,
            signal: childController.signal,
            runId: randomUUID(),
          });

          let next = await gen.next();
          while (!next.done) {
            const ev = next.value;
            if (ev.type === 'step_start') {
              stepCount = ev.step + 1;
              toolCtx.report(`[explore step ${stepCount}/${budget.maxSteps}] thinking…`);
            } else if (ev.type === 'tool_call') {
              toolCallCount += 1;
              toolCtx.report(
                `[explore step ${Math.max(1, stepCount)}] ${summarizeToolCallForProgress(ev.toolName, ev.input)}`,
              );
            } else if (ev.type === 'step_end') {
              producedMessages.push(...ev.messages);
            }
            next = await gen.next();
          }
          return next.value;
        });
        let body = extractFinalAssistantText(producedMessages);
        if (!body) {
          body =
            result.end.reason === 'error'
              ? `Exploration failed (${result.end.code}): ${result.end.message}`
              : `Exploration ended (${result.end.reason}) without a summary message.`;
        } else if (result.end.reason !== 'completed') {
          body += `\n\n[Note: exploration stopped early at ${result.end.reason}]`;
        }

        const footer = `\n\n[explore: ${result.steps} step${result.steps === 1 ? '' : 's'}, ${toolCallCount} tool call${toolCallCount === 1 ? '' : 's'}, ${result.usage.inputTokens} in / ${result.usage.outputTokens} out tokens]`;
        const bodyBudget = Math.max(256, maxResultChars - footer.length - 32);
        const clippedBody =
          body.length > bodyBudget ? `${body.slice(0, bodyBudget)}\n[... truncated ...]` : body;

        const details: SubagentRunDetails = {
          kind: 'subagent_explore',
          thoroughness,
          steps: result.steps,
          toolCalls: toolCallCount,
          endReason: result.end.reason,
          usage: result.usage,
          ...(resolvedModel.label ? { modelLabel: resolvedModel.label } : {}),
        };

        return {
          content: `${clippedBody}${footer}`,
          details,
          ...(result.end.reason === 'error' ? { isError: true } : {}),
        };
      } finally {
        toolCtx.signal.removeEventListener('abort', onParentAbort);
      }
    },
  };
}

function selectToolsForCustomAgent<TCtx>(
  candidateTools: readonly ToolDef<TCtx>[],
  agent: CustomAgentDefinition,
  delegateToolName: string,
): ToolDef<TCtx>[] {
  const isReadOnly = agent.readOnly !== false;
  const allowSet = agent.tools !== undefined ? new Set(agent.tools) : null;

  return candidateTools
    .filter((t) => {
      if (ALWAYS_STRIPPED_DELEGATION_TOOLS.has(t.name) || t.name === delegateToolName) {
        return false;
      }
      if (t.interactive === true) {
        return false;
      }
      if (isReadOnly) {
        if (FORBIDDEN_SUBAGENT_TOOLS.has(t.name) || t.name.startsWith('mcp__')) {
          return false;
        }
      }
      if (allowSet !== null && !allowSet.has(t.name)) {
        return false;
      }
      return true;
    })
    .map((t) => {
      const normalized =
        allowSet !== null || !t.name.startsWith('mcp__')
          ? { ...t, exposure: 'always' as const }
          : t;
      return bindSubagentSignalGuard(normalized);
    });
}

/**
 * Creates a `delegate_agent` tool exposing configured declarative `.ari/agents/*.md` subagents.
 *
 * Security invariants:
 * - Shares `ACTIVE_SUBAGENT_SIGNALS` with `createExploreSubagentTool` so nested depth > 1 is impossible.
 * - Always strips `delegate_explore`, `delegate_agent`, and `interactive` tools.
 * - Hard-strips `write_file`, `edit_file`, `bash`, and `mcp__*` whenever `agent.readOnly !== false`.
 * - Restricts tools to `agent.tools` when specified.
 * - Enforces parent `checkToolPermission(..., { headless: !options.interactivePermissions })` on EVERY child tool call.
 */
export function createDelegateAgentTool<TCtx>(
  options: CreateDelegateAgentOptions<TCtx>,
): ToolDef<TCtx> {
  const toolName = options.name?.trim() || 'delegate_agent';
  const agentsByName = new Map<string, CustomAgentDefinition>();
  for (const agent of options.agents) {
    agentsByName.set(agent.name, agent);
  }

  const summaryLines = [...agentsByName.values()].map(
    (a) => `- ${a.name}: ${a.description} [${a.readOnly !== false ? 'read-only' : 'scoped'}]`,
  );
  const description =
    summaryLines.length > 0
      ? `Delegate a focused task to a specialized custom subagent running in an isolated context window.\nAvailable agents:\n${summaryLines.join('\n')}`
      : 'Delegate a focused task to a specialized custom subagent running in an isolated context window. (No custom agents configured.)';

  const allReadOnly = [...agentsByName.values()].every((a) => a.readOnly !== false);

  return {
    name: toolName,
    description,
    inputSchema: z.object({
      agent: z.string().min(1).max(64).describe('Name of the custom agent to invoke.'),
      task: z
        .string()
        .min(1)
        .max(8_000)
        .describe('Focused task instructions and context for the custom agent.'),
    }),
    exposure: options.exposure ?? 'always',
    concurrency: allReadOnly ? 'parallel' : 'exclusive',
    timeoutMs: 310_000,
    async execute(raw, toolCtx) {
      if (
        ACTIVE_SUBAGENT_SIGNALS.has(toolCtx.signal) ||
        SUBAGENT_DEPTH_STORAGE.getStore() === true
      ) {
        return {
          content: 'Nested subagent delegation is forbidden (maximum depth is 1).',
          isError: true,
        };
      }

      const { agent: agentName, task } = raw as { agent: string; task: string };
      const agent = agentsByName.get(agentName);
      if (!agent) {
        const available = [...agentsByName.keys()].join(', ') || '(none)';
        return {
          content: `Unknown custom agent "${agentName}". Available agents: ${available}.`,
          isError: true,
        };
      }

      const isReadOnly = agent.readOnly !== false;
      const maxSteps = Math.min(
        MAX_CUSTOM_AGENT_MAX_STEPS,
        Math.max(
          MIN_CUSTOM_AGENT_MAX_STEPS,
          Math.trunc(agent.maxSteps ?? DEFAULT_CUSTOM_AGENT_MAX_STEPS),
        ),
      );
      const maxResultChars = Math.max(
        256,
        Math.trunc(agent.maxChars ?? DEFAULT_CUSTOM_AGENT_MAX_CHARS),
      );

      const resolvedModel: ResolvedSubagentModel = isModelPort(options.model)
        ? {
            port: options.model,
            ...(options.modelLabel ? { label: options.modelLabel } : {}),
            ...(options.providerId ? { providerId: options.providerId } : {}),
            ...(options.modelId ? { modelId: options.modelId } : {}),
            ...(options.wireApi ? { wireApi: options.wireApi } : {}),
            ...(options.reasoningReplay ? { reasoningReplay: options.reasoningReplay } : {}),
          }
        : await options.model(toolCtx.ctx, agent.model);

      const childTools = selectToolsForCustomAgent(options.tools, agent, toolName);
      const rules =
        typeof options.projectRules === 'function'
          ? options.projectRules(toolCtx.ctx)
          : options.projectRules;

      const budget: Budget = {
        maxSteps,
        maxToolCalls: Math.max(12, maxSteps * 3),
        maxTotalTokens: Math.max(60_000, maxSteps * 15_000),
        maxWallMs: Math.min(300_000, Math.max(45_000, maxSteps * 15_000)),
      };

      const childController = new AbortController();
      ACTIVE_SUBAGENT_SIGNALS.add(childController.signal);
      const onParentAbort = () => childController.abort(toolCtx.signal.reason);
      if (toolCtx.signal.aborted) {
        childController.abort(toolCtx.signal.reason);
      } else {
        toolCtx.signal.addEventListener('abort', onParentAbort, { once: true });
      }

      const hooks: Hooks<TCtx> | undefined = options.checkToolPermission
        ? {
            async beforeToolCall(call) {
              const res = await options.checkToolPermission?.(call.toolName, call.input, call.ctx, {
                headless: !options.interactivePermissions,
              });
              if (!res || res.type === 'allow') return { type: 'allow' };
              if (res.type === 'modify') return { type: 'modify', input: res.input };
              return {
                type: 'deny',
                reason:
                  res.type === 'deny' && res.reason
                    ? res.reason
                    : `Tool "${call.toolName}" is not permitted inside subagent "${agent.name}".`,
              };
            },
          }
        : undefined;

      const wireApi = resolvedModel.wireApi ?? options.wireApi ?? 'chat-completions';
      const reasoningReplay = resolveSubagentReasoningReplay({
        override: resolvedModel.reasoningReplay ?? options.reasoningReplay,
        wireApi,
        providerId: resolvedModel.providerId ?? options.providerId,
        modelId: resolvedModel.modelId ?? options.modelId,
        modelLabel: resolvedModel.label ?? options.modelLabel,
      });
      const limits = resolvedModel.limits ?? {
        contextWindowTokens: 128_000,
        maxOutputTokensPerStep: 4_096,
      };

      const childProfile: AgentProfile<TCtx> = {
        name: `ari-custom-agent-${agent.name}`,
        model: resolvedModel.port,
        ...(resolvedModel.label ? { modelLabel: resolvedModel.label } : {}),
        tools: childTools,
        prompt: {
          system: {
            static: [
              {
                id: 'custom-agent-identity',
                render: () => agent.systemPrompt,
              },
            ],
            session: [toolCatalogPipe(childTools), ...(rules ? [projectRulesPipe(rules)] : [])],
          },
        },
        limits,
        compaction: { summary: false },
        toolResultMedia: wireApi === 'chat-completions' ? 'hoist' : 'inline',
        reasoningReplay,
        budget,
        ...(hooks ? { hooks } : {}),
        ...(options.telemetry ? { telemetry: options.telemetry } : {}),
        generateId: () => randomUUID(),
      };

      const system = buildSystemPrompt(childProfile.prompt, toolCtx.ctx);
      const userMessage: UIMessage = {
        id: randomUUID(),
        role: 'user',
        parts: [{ type: 'text', text: task }],
      };

      let stepCount = 0;
      let toolCallCount = 0;
      const producedMessages: UIMessage[] = [];

      try {
        const result = await SUBAGENT_DEPTH_STORAGE.run(true, async () => {
          const gen = runTurn({
            profile: childProfile,
            ctx: toolCtx.ctx,
            system,
            history: [],
            userMessage,
            headless: true,
            signal: childController.signal,
            runId: randomUUID(),
          });

          let next = await gen.next();
          while (!next.done) {
            const ev = next.value;
            if (ev.type === 'step_start') {
              stepCount = ev.step + 1;
              toolCtx.report(`[${agent.name} step ${stepCount}/${budget.maxSteps}] thinking…`);
            } else if (ev.type === 'tool_call') {
              toolCallCount += 1;
              toolCtx.report(
                `[${agent.name} step ${Math.max(1, stepCount)}] ${summarizeToolCallForProgress(ev.toolName, ev.input)}`,
              );
            } else if (ev.type === 'step_end') {
              producedMessages.push(...ev.messages);
            }
            next = await gen.next();
          }

          return next.value;
        });
        let body = extractFinalAssistantText(producedMessages);
        if (!body) {
          body =
            result.end.reason === 'error'
              ? `Subagent "${agent.name}" failed (${result.end.code}): ${result.end.message}`
              : `Subagent "${agent.name}" ended (${result.end.reason}) without a summary message.`;
        } else if (result.end.reason !== 'completed') {
          body += `\n\n[Note: subagent "${agent.name}" stopped early at ${result.end.reason}]`;
        }

        const footer = `\n\n[agent:${agent.name}: ${result.steps} step${result.steps === 1 ? '' : 's'}, ${toolCallCount} tool call${toolCallCount === 1 ? '' : 's'}, ${result.usage.inputTokens} in / ${result.usage.outputTokens} out tokens]`;
        let content = `${body}${footer}`;
        if (content.length > maxResultChars) {
          const suffix = `\n[... truncated ...]${footer}`;
          const bodyBudget = maxResultChars - suffix.length;
          content =
            bodyBudget > 0
              ? `${body.slice(0, bodyBudget)}${suffix}`
              : content.slice(0, maxResultChars);
        }

        const details: DelegateAgentRunDetails = {
          kind: 'subagent_custom',
          agent: agent.name,
          readOnly: isReadOnly,
          steps: result.steps,
          toolCalls: toolCallCount,
          endReason: result.end.reason,
          usage: result.usage,
          ...(resolvedModel.label ? { modelLabel: resolvedModel.label } : {}),
        };

        return {
          content,
          details,
          ...(result.end.reason === 'error' ? { isError: true } : {}),
        };
      } finally {
        toolCtx.signal.removeEventListener('abort', onParentAbort);
      }
    },
  };
}
