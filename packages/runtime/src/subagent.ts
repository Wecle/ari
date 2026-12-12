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

const FORBIDDEN_SUBAGENT_TOOLS = new Set(['write_file', 'edit_file', 'bash', 'delegate_explore']);

const DEFAULT_BUDGETS: Record<ExploreThoroughness, Budget> = {
  quick: { maxSteps: 4, maxToolCalls: 12, maxTotalTokens: 60_000, maxWallMs: 45_000 },
  medium: { maxSteps: 8, maxToolCalls: 24, maxTotalTokens: 120_000, maxWallMs: 90_000 },
  thorough: { maxSteps: 12, maxToolCalls: 36, maxTotalTokens: 180_000, maxWallMs: 120_000 },
};

const DEFAULT_MAX_RESULT_CHARS = 12_000;

/** Runtime recursion guard keyed by active AbortSignal chain. */
const activeChildSignals = new WeakSet<AbortSignal>();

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
  if (input.wireApi === 'openai-responses') return 'encrypted_only';
  const label = input.modelLabel ?? '';
  const slash = label.indexOf('/');
  const inferredProvider = input.providerId ?? (slash > 0 ? label.slice(0, slash) : undefined);
  const inferredModel = input.modelId ?? (slash > 0 ? label.slice(slash + 1) : label);
  if (
    input.wireApi !== 'anthropic-messages' &&
    input.wireApi !== 'google-generative-ai' &&
    (inferredProvider === 'deepseek' || /deepseek/i.test(inferredModel))
  ) {
    return 'current_turn';
  }
  return 'preserve';
}

function summarizeToolCallForProgress(toolName: string, input: unknown): string {
  if (typeof input === 'object' && input !== null && !Array.isArray(input)) {
    const rec = input as Record<string, unknown>;
    const arg = rec.path ?? rec.query ?? rec.pattern ?? rec.url ?? rec.dir;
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
    .map((t) => ({ ...t, exposure: 'always' as const }));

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
      if (activeChildSignals.has(toolCtx.signal)) {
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
      activeChildSignals.add(childController.signal);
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

        const result = next.value;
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
