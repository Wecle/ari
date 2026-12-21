import type { ModelMessage, ProviderMetadata, UIMessage } from 'ai';
import { ABORTED, raceAbort } from './abort';
import { toJsonSchema } from './ai-sdk';
import { storedOutput } from './attachments';
import { assertValidBudget, BudgetMeter, budgetNotice } from './budget';
import { type KernelClock, sleep, systemClock } from './clock';
import { resolveCompaction } from './compaction';
import { addEstimated, type TurnAccount, TurnContext } from './context';
import type { AgentEvent, Transition, TurnEnd, TurnResult } from './events';
import { HookRunner, type PrepareStepOutcome, type UserMessageInput } from './hooks';
import { LoopGuard, loopNotice, resolveLoopGuard } from './loop-guard';
import {
  assertValidHistory,
  fillDanglingToolCalls,
  InvalidHistoryError,
  type ReasoningReplay,
  toModelMessages,
} from './messages';
import type {
  ModelErrorCode,
  ModelFinishReason,
  ModelPort,
  ModelRequest,
  ModelStreamEvent,
  ToolSpec,
  Usage,
} from './model-port';
import type { NoticeData } from './parts';
import type { RunTurnInput } from './profile';
import { ReplyLoopGuard } from './reply-loop-guard';
import { backoffDelayMs, isRetryable, type RetryConfig, resolveRetry } from './retry';
import {
  allowedToolsOf,
  defaultSkillInView,
  defaultSkillNotice,
  explicitSkillNotice,
  resolveExplicitSkill,
  type Skill,
  shownName,
  skillInView,
} from './skills';
import { MAX_IDENTIFIER_CHARS, markDiscarded, nullTelemetry, TurnTelemetry } from './telemetry';
import {
  addUsage,
  estimateAbandonedCallUsage,
  estimateJsonTokens,
  estimateTextTokens,
  mayHaveBeenBilled,
  type UnfinishedEnd,
  zeroUsage,
} from './tokens';
import { availableTools, executeToolCalls } from './tool-exec';
import { planTools, RESERVED_TOOL_NAMES } from './tool-plan';
import type { ToolResult } from './tools';

type Part = UIMessage['parts'][number];

type Draft =
  | { kind: 'text'; id: string; text: string }
  | { kind: 'reasoning'; id: string; text: string; providerMetadata?: ProviderMetadata }
  | {
      kind: 'tool';
      toolCallId: string;
      toolName: string;
      input: unknown;
      inputError?: string;
      providerMetadata?: ProviderMetadata;
      deniedByHook?: boolean;
      result?: ToolResult;
    };

type ToolDraft = Extract<Draft, { kind: 'tool' }>;

function toParts(drafts: Draft[]): Part[] {
  const parts: Part[] = [];
  for (const draft of drafts) {
    if (draft.kind === 'text') {
      // Providers reject text blocks without a non-whitespace character, and a persisted one
      // would fail every later request.
      if (draft.text.trim().length > 0)
        parts.push({ type: 'text', text: draft.text, state: 'done' });
    } else if (draft.kind === 'reasoning') {
      parts.push({
        type: 'reasoning',
        text: draft.text,
        state: 'done',
        ...(draft.providerMetadata ? { providerMetadata: draft.providerMetadata } : {}),
      });
    } else {
      const base = {
        type: `tool-${draft.toolName}`,
        toolCallId: draft.toolCallId,
        input: draft.input,
        ...(draft.providerMetadata ? { callProviderMetadata: draft.providerMetadata } : {}),
      };
      parts.push(
        (draft.result === undefined
          ? { ...base, state: 'input-available' }
          : draft.result.isError
            ? { ...base, state: 'output-error', errorText: draft.result.content }
            : {
                ...base,
                state: 'output-available',
                output: storedOutput(
                  draft.result.content,
                  draft.result.attachments ?? [],
                  draft.result.details,
                ),
              }) as Part,
      );
      // Right after its tool part, under the same id, so a reader can pair them. The model never sees it.
      if (draft.result?.sources && !draft.result.isError) {
        parts.push({
          type: 'data-sources',
          id: draft.toolCallId,
          data: { items: draft.result.sources },
        } as Part);
      }
    }
  }
  return parts;
}

const NO_PATCH: PrepareStepOutcome = { kind: 'ok', patch: { messages: [], userMessages: [] } };

/** What one step's model call is made with; prepareStep can change each part for a step. */
interface StepSetup {
  tools: ToolSpec[];
  model: ModelPort;
  providerOptions?: ModelRequest['providerOptions'];
}

/** Consecutive truncated steps the kernel recovers from before ending the Turn (design §8.4). */
export const MAX_TRUNCATION_RESUMES = 2;

type StepOutcome =
  | { kind: 'finished'; drafts: Draft[]; finishReason: ModelFinishReason; usage: Usage }
  /** `drafts`: what the stream had produced, when the abort cut a stream short. */
  | { kind: 'aborted'; drafts?: Draft[] }
  | {
      kind: 'error';
      code: ModelErrorCode;
      message: string;
      retryAfterMs?: number;
      /** The provider's own word on whether another try can work; it outranks the code. */
      retryable?: boolean;
      /** Text or a tool call already went out to the consumer, so the step cannot be retried. */
      producedOutput: boolean;
      /** What the stream had produced before it failed. */
      drafts: Draft[];
    };

const TRUNCATION_RESUME_NOTICE: NoticeData = {
  kind: 'truncation',
  text: '你上一条回复因为达到输出长度上限而被截断。请直接接着上文最后一句继续写，不要道歉，不要复述已经写过的内容；如果还有很多内容，请拆成更小的部分。',
};

const truncatedToolResult = (toolName: string): ToolResult => ({
  content: `工具 ${toolName} 未执行：模型这一次的输出达到长度上限被截断，参数可能不完整。请缩小单次输出（例如把内容拆成更小的几步）后重新发起。`,
  isError: true,
});

/** Output tokens a stream had produced when it stopped, `reasoning` being the part spent thinking. */
function estimateDrafts(drafts: Draft[]) {
  let output = 0;
  let reasoning = 0;
  for (const draft of drafts) {
    if (draft.kind === 'text') output += estimateTextTokens(draft.text);
    else if (draft.kind === 'reasoning') {
      const tokens = estimateTextTokens(draft.text);
      output += tokens;
      reasoning += tokens;
    } else output += estimateTextTokens(draft.toolName) + estimateJsonTokens(draft.input);
  }
  return { output, reasoning };
}

/**
 * What survives of a step that was cut short after it had shown the user some text (design
 * §10.4): the text and the reasoning, as one assistant message marked with how the step ended.
 * Tool parts are all dropped, run or not: a call without its result cannot go into the history.
 * A step with no visible text keeps nothing.
 */
function interruptedMessage(
  drafts: Draft[],
  how: { runId: string; interrupted: 'error' | 'stopped'; generateId(): string },
): UIMessage[] {
  const parts = toParts(drafts.filter((draft) => draft.kind !== 'tool'));
  if (!parts.some((part) => part.type === 'text')) return [];
  return [
    {
      id: how.generateId(),
      role: 'assistant',
      metadata: { turnId: how.runId, interrupted: how.interrupted },
      parts,
    },
  ];
}

/**
 * The step_end of a step whose output is discarded. It exists to hand the host what must still be
 * saved: the usage of a call that finished, and the summary marker and reminders that were put in
 * front of the step. Nothing to report means no event, as before.
 */
function* discardedStepEnd(
  base: { runId: string; parentRunId?: string },
  step: number,
  messages: UIMessage[],
  usage: Usage,
  finishReason: ModelFinishReason,
  hasUsage = false,
): Generator<AgentEvent, void> {
  if (messages.length === 0 && !hasUsage) return;
  yield markDiscarded({ type: 'step_end', ...base, step, usage, finishReason, messages });
}

const isReminder = (message: UIMessage) =>
  message.role === 'user' &&
  message.parts.length > 0 &&
  message.parts.every((part) => part.type === 'data-notice');

/**
 * What a step that is lost must still hand to the host. A summary marker was paid for and always
 * goes. Reminders only if a request carrying them was sent: otherwise the model never saw them,
 * and saving them would put words in the history it was not shown.
 */
function worthSaving(unsaved: UIMessage[], requestSent: boolean): UIMessage[] {
  return requestSent ? [...unsaved] : unsaved.filter((message) => !isReminder(message));
}

/**
 * Passes the events of `inner` on, handing each to `notify` first. Stopping early, here or in the
 * consumer, stops `inner` too, as `yield*` would.
 */
async function* observed<T>(
  inner: AsyncGenerator<AgentEvent, T>,
  notify: (event: AgentEvent) => Promise<void>,
): AsyncGenerator<AgentEvent, T> {
  try {
    while (true) {
      const next = await inner.next();
      if (next.done) return next.value;
      await notify(next.value);
      yield next.value;
    }
  } finally {
    await inner.return(undefined as T);
  }
}

export async function* runTurn<TCtx>(
  input: RunTurnInput<TCtx>,
): AsyncGenerator<AgentEvent, TurnResult> {
  const { profile, runId, parentRunId } = input;
  const base = { runId, ...(parentRunId === undefined ? {} : { parentRunId }) };
  const totals: TurnAccount = { usage: zeroUsage(), estimated: undefined, steps: 0 };
  const clock = input.clock ?? systemClock;
  const startedAt = clock.now();
  const telemetry = new TurnTelemetry(profile.telemetry ?? nullTelemetry, clock, base);
  const hooks = new HookRunner(
    profile.hooks,
    { ctx: input.ctx, signal: input.signal, ...base },
    (hook, error) => telemetry.hookError(hook, error),
  );
  const notify = async (event: AgentEvent) => {
    telemetry.observe(event);
    await hooks.onEvent(event);
  };

  try {
    const started: AgentEvent = { type: 'run_start', ...base, profile: profile.name };
    await notify(started);
    yield started;

    let end: TurnEnd;
    try {
      end = yield* observed(loop(input, base, totals, clock, startedAt, hooks, telemetry), notify);
    } catch (error) {
      end = input.signal.aborted
        ? { reason: 'aborted' }
        : {
            reason: 'error',
            code: 'internal',
            message: error instanceof Error ? error.message : String(error),
          };
    }

    const result: TurnResult = {
      end,
      usage: totals.usage,
      ...(totals.estimated ? { estimatedUsage: totals.estimated } : {}),
      steps: totals.steps,
    };
    const finished: AgentEvent = { type: 'run_end', ...base, ...result };
    await notify(finished);
    yield finished;
    return result;
  } finally {
    // Only matters when the consumer stopped early: spans must not stay open.
    telemetry.abandon();
  }
}

async function* loop<TCtx>(
  input: RunTurnInput<TCtx>,
  base: { runId: string; parentRunId?: string },
  totals: TurnAccount,
  clock: KernelClock,
  startedAt: number,
  hooks: HookRunner<TCtx>,
  telemetry: TurnTelemetry,
): AsyncGenerator<AgentEvent, TurnEnd> {
  const { profile, ctx, signal, runId } = input;

  let compaction: ReturnType<typeof resolveCompaction>;
  let retry: Required<RetryConfig>;
  let guard: LoopGuard;
  let meter: BudgetMeter;
  try {
    assertValidBudget(profile.budget);
    compaction = resolveCompaction(profile);
    retry = resolveRetry(profile.retry);
    guard = new LoopGuard(resolveLoopGuard(profile.loopGuard));
    meter = new BudgetMeter(profile.budget);
    for (const tool of profile.tools) {
      if (RESERVED_TOOL_NAMES.includes(tool.name)) {
        throw new Error(`Invalid tools: "${tool.name}" is a name the kernel's own tool uses`);
      }
    }
  } catch (error) {
    return {
      reason: 'error',
      code: 'invalid_config',
      message: error instanceof Error ? error.message : String(error),
    };
  }

  const available = availableTools(profile.tools, { headless: input.headless === true });

  // The skill the user picked is looked up before anything else runs; a missing one costs no model
  // call (design §6).
  // The same skill named twice is one skill: it is loaded and injected once.
  const explicitSkills: Skill[] = [];
  for (const name of new Set(input.explicitSkills ?? [])) {
    const found = await resolveExplicitSkill(profile.skills, name, ctx, signal);
    if (found.kind === 'aborted') return { reason: 'aborted' };
    if (found.kind === 'missing') {
      return {
        reason: 'error',
        code: 'skill_not_found',
        message: `找不到技能：${shownName(name)}`,
      };
    }
    if (found.kind === 'failed') {
      return { reason: 'error', code: 'internal', message: '技能加载失败' };
    }
    explicitSkills.push(found.skill);
  }
  // The skills the host switched on: not the user's request, so a name that is gone or fails to load is skipped. One the
  // user picked is injected as their pick alone.
  const pickedNames = new Set(explicitSkills.map((skill) => skill.name));
  const defaultSkills: Skill[] = [];
  for (const name of new Set(input.defaultSkills ?? [])) {
    if (pickedNames.has(name)) continue;
    const found = await resolveExplicitSkill(profile.skills, name, ctx, signal);
    if (found.kind === 'aborted') return { reason: 'aborted' };
    if (found.kind === 'found' && !pickedNames.has(found.skill.name))
      defaultSkills.push(found.skill);
  }
  const boundaryNotice = profile.skills?.boundaryNotice;
  /** The explicit skills whose text the model does not have in `view` yet, in the order they were picked. */
  const skillsNotInView = (view: UIMessage[]) =>
    explicitSkills.filter((skill) => !skillInView(view, skill, boundaryNotice));
  /** The notices of everything the model should have in `view` and does not: the default skills, then the user's picks. */
  const skillNoticesFor = (view: UIMessage[]): NoticeData[] => [
    ...defaultSkills
      .filter((skill) => !defaultSkillInView(view, skill, boundaryNotice))
      .map((skill) => ({
        kind: 'skill' as const,
        text: defaultSkillNotice(skill, boundaryNotice),
      })),
    ...skillsNotInView(view).map((skill) => ({
      kind: 'skill' as const,
      text: explicitSkillNotice(skill, boundaryNotice),
    })),
  ];

  const plan = planTools({
    tools: available,
    skills: profile.skills,
    ctx,
    allowedTools: allowedToolsOf(explicitSkills),
    explicitSkills,
    defaultSkills,
  });
  // One spec object per tool for the whole Turn, so a step can tell whether the list changed.
  const allSpecs = new Map<string, ToolSpec>(
    [...plan.all.values()].map((tool) => [
      tool.name,
      {
        name: tool.name,
        description: tool.description,
        inputSchema: toJsonSchema(tool.inputSchema),
      },
    ]),
  );
  const specsOf = (shown: ReadonlyMap<string, unknown>) =>
    [...shown.keys()].flatMap((name) => allSpecs.get(name) ?? []);
  const specs = specsOf(plan.visible(input.history));

  let userMessage = input.userMessage;
  const gate = await hooks.beforeTurn({ history: input.history, userMessage });
  if (gate.kind === 'aborted') return { reason: 'aborted' };
  if (gate.kind === 'blocked') return { reason: 'hook_blocked', message: gate.message };
  if (gate.parts) userMessage = { ...userMessage, parts: gate.parts };

  let transition: Transition | null = null;
  let completedSteps = 0;
  let toolCalls = 0;
  let truncationStreak = 0;
  // Reminders for the next step. They reach the model as one hidden user message, which is
  // persisted with the next step_end so that replaying the history gives the model the same
  // prefix (design §13). The explicit skill's body is one of them, but only while the model's
  // view lacks it (checked each step), so a skill used Turn after Turn is not piled up.
  let pendingNotices: NoticeData[] = [];
  // Visible user messages beforeStop asked to continue with; they join the next step.
  let pendingUsers: UserMessageInput[] = [];
  let unsaved: UIMessage[] = [];
  const reasoningReplay: ReasoningReplay =
    input.reasoningReplay ?? profile.reasoningReplay ?? 'preserve';
  // The tool specs the context sized its estimate with; prepareStep can change them per step.
  let activeSpecs = specs;
  const context = new TurnContext({
    config: compaction,
    system: input.system,
    specs,
    base,
    generateId: profile.generateId,
    clock,
    signal,
    idleTimeoutMs: retry.idleTimeoutMs,
    account: totals,
    // A summary joins the messages the next step_end carries, in the order the model saw them.
    persist: (message) => unsaved.push(message),
    history: input.history,
    userMessage,
    ...(input.initialAnchor ? { initialAnchor: input.initialAnchor } : {}),
    reasoningReplay,
    buildMessages: async (prefixView) => {
      const built = await buildModelMessages(input, prefixView, reasoningReplay);
      return built.ok ? built.messages : null;
    },
  });

  // Where the iteration stands, for the catch below.
  const progress = { requestSent: false, started: false };
  let unreported: { usage: Usage; finishReason: ModelFinishReason } | null = null;

  try {
    while (true) {
      progress.requestSent = false;
      progress.started = false;
      unreported = null;
      if (signal.aborted) return { reason: 'aborted' };

      // The skill the user picked goes in first, unless the view already has this very text.
      pendingNotices.unshift(...skillNoticesFor(context.view()));

      // Reminders left by the last step are why this one starts as `notice_injected`.
      if (pendingNotices.length > 0 && transition === 'tool_results')
        transition = 'notice_injected';

      // What this step shows the model: the default, unless prepareStep changes it for this step.
      const view = context.view();
      const shown = plan.visible(view);
      const prepared = hooks.has('prepareStep')
        ? await hooks.prepareStep({
            step: totals.steps + 1,
            transition,
            messages: view,
            tools: [...shown.keys()],
          })
        : NO_PATCH;
      if (prepared.kind === 'aborted') return { reason: 'aborted' };
      if (prepared.kind === 'blocked') return { reason: 'hook_blocked', message: prepared.message };
      const { patch } = prepared;
      let stepTools = shown;
      if (patch.tools) {
        const chosen = new Set(patch.tools);
        stepTools = new Map([...shown].filter(([name]) => chosen.has(name)));
      }
      const stepSpecs = specsOf(stepTools);
      if (
        stepSpecs.length !== activeSpecs.length ||
        stepSpecs.some((spec, i) => spec !== activeSpecs[i])
      ) {
        context.setSpecs(stepSpecs);
        activeSpecs = stepSpecs;
      }

      // The reminders come first, then what prepareStep appended, as one hidden user message. The
      // visible user messages a hook handed over (this step's patch, or beforeStop's last answer)
      // follow it, each as a message of its own.
      const incoming = [...pendingUsers, ...patch.userMessages];
      pendingUsers = [];
      const taken = context.messageIds();
      for (const item of incoming) {
        if (taken.has(item.id)) {
          return { reason: 'hook_blocked', message: `用户消息 id 已存在：${item.id}，本轮已终止` };
        }
        taken.add(item.id);
      }
      for (const text of patch.messages) pendingNotices.push({ kind: 'hook', text });
      const addNotices = (notices: NoticeData[]) => {
        const notice: UIMessage = {
          id: profile.generateId(),
          role: 'user',
          metadata: { turnId: runId },
          parts: notices.map((data) => ({ type: 'data-notice' as const, data })),
        };
        context.append(notice);
        unsaved.push(notice);
      };
      if (pendingNotices.length > 0) {
        addNotices(pendingNotices);
        pendingNotices = [];
      }
      for (const item of incoming) {
        const message: UIMessage = {
          id: item.id,
          role: 'user',
          metadata: { ...item.metadata, turnId: runId },
          parts: item.parts ?? [{ type: 'text', text: item.text }],
        };
        context.append(message);
        unsaved.push(message);
      }

      const prepareOptions = patch.providerOptions
        ? { providerOptions: patch.providerOptions }
        : undefined;
      let ready = yield* context.prepare(totals.steps + 1, prepareOptions);
      // A summary made just now may have folded away the copy of the skill that was in the view
      // a moment ago: put it back before the step, not a step late.
      const folded = ready.kind === 'ok' ? skillNoticesFor(context.view()) : [];
      if (folded.length > 0) {
        addNotices(folded);
        ready = yield* context.prepare(totals.steps + 1, prepareOptions);
      }
      if (ready.kind !== 'ok') {
        // No step began. The reminders waiting in `unsaved` were never shown to the model, and a
        // summary cannot be waiting: one that was applied resets the failure count, so this is
        // neither the breaker nor an abort inside the summarizer.
        return ready.kind === 'aborted' ? { reason: 'aborted' } : ready.end;
      }

      const step = ++totals.steps;
      progress.started = true;
      // A step on another model must not report the profile's label.
      telemetry.nextStepModel(patch.model ? patch.modelLabel : profile.modelLabel);
      const outcome = yield* modelStep(
        input,
        base,
        step,
        transition,
        {
          tools: stepSpecs,
          model: patch.model ?? profile.model,
          ...(patch.providerOptions ? { providerOptions: patch.providerOptions } : {}),
        },
        reasoningReplay,
        context,
        totals,
        progress,
        retry,
        clock,
        startedAt + profile.budget.maxWallMs,
      );
      if (outcome.kind === 'aborted' || outcome.kind === 'ended' || outcome.kind === 'error') {
        // A summary or reminder that came before the step is saved. So is the text the step had
        // already shown, as an interrupted message.
        const interrupted =
          outcome.kind === 'ended'
            ? []
            : interruptedMessage(outcome.drafts ?? [], {
                runId,
                interrupted: outcome.kind === 'aborted' ? 'stopped' : 'error',
                generateId: profile.generateId,
              });
        yield* discardedStepEnd(
          base,
          step,
          [...worthSaving(unsaved, progress.requestSent), ...interrupted],
          zeroUsage(),
          'error',
        );
        if (outcome.kind === 'aborted') return { reason: 'aborted' };
        if (outcome.kind === 'ended') return outcome.end;
        return { reason: 'error', code: outcome.code, message: outcome.message };
      }

      const { finishReason } = outcome;
      unreported = { usage: outcome.usage, finishReason };
      if (finishReason === 'error' || finishReason === 'content-filter') {
        // The call finished and was billed even though its output is discarded, so the host gets
        // its usage through a step_end that carries no assistant message.
        totals.usage = addUsage(totals.usage, outcome.usage);
        unreported = null;
        yield {
          type: 'step_end',
          ...base,
          step,
          usage: outcome.usage,
          finishReason,
          messages: [...unsaved],
        };
        return {
          reason: 'error',
          code: finishReason === 'content-filter' ? 'content_filter' : 'unknown',
          message:
            finishReason === 'content-filter' ? '模型输出被内容过滤拦截' : '模型以错误状态结束',
        };
      }
      // Arguments of a cut-off call may be incomplete, so no call of a truncated message runs.
      const truncated = finishReason === 'length';
      const drafts = outcome.drafts;
      const toolDrafts = drafts.filter((d): d is ToolDraft => d.kind === 'tool');

      let run: { aborted: boolean; waitingOnClient: boolean; endTurn: boolean };
      if (truncated) {
        for (const draft of toolDrafts) {
          draft.result = truncatedToolResult(draft.toolName);
          yield {
            type: 'tool_result',
            ...base,
            step,
            toolCallId: draft.toolCallId,
            toolName: draft.toolName,
            content: draft.result.content,
            isError: true,
          };
        }
        run = { aborted: false, waitingOnClient: false, endTurn: false };
      } else {
        run = yield* executeToolCalls({
          calls: toolDrafts,
          tools: stepTools,
          ctx,
          signal,
          defaults: profile.toolDefaults ?? {},
          base,
          step,
          clock,
          view: () => context.view(),
          notLoaded: plan.notLoaded(shown, stepTools),
          hiddenThisStep: plan.hiddenThisStep(shown, stepTools),
          telemetry,
          ...(hooks.has('beforeToolCall') || hooks.has('afterToolCall') ? { hooks } : {}),
        });
      }
      if (run.aborted) {
        // The call finished and the provider billed it, but the step is discarded: it is reported
        // like any other discarded step, with its real usage and, at most, the text it had shown.
        totals.usage = addUsage(totals.usage, outcome.usage);
        unreported = null;
        const interrupted = interruptedMessage(drafts, {
          runId,
          interrupted: 'stopped',
          generateId: profile.generateId,
        });
        yield* discardedStepEnd(
          base,
          step,
          [...unsaved, ...interrupted],
          outcome.usage,
          finishReason,
          true,
        );
        return { reason: 'aborted' };
      }

      // A message with nothing but reasoning is an empty message to the provider (design §10.2),
      // and a persisted one would break every later request.
      const parts = toParts(drafts);
      const assistant: UIMessage[] = parts.some((part) => part.type !== 'reasoning')
        ? [{ id: profile.generateId(), role: 'assistant', metadata: { turnId: runId }, parts }]
        : [];
      for (const message of assistant) context.append(message);
      context.noteUsage(outcome.usage);
      const messages = [...unsaved, ...assistant];
      unsaved = [];
      totals.usage = addUsage(totals.usage, outcome.usage);
      unreported = null;
      yield { type: 'step_end', ...base, step, usage: outcome.usage, finishReason, messages };

      completedSteps += 1;

      // The step is saved and shown by now, so a block ends the Turn but cannot unsend it. It
      // looks at every step, the last one included.
      const stepInfo = { step, finishReason, usage: outcome.usage, messages };
      const reviewed = await hooks.afterStep(stepInfo);
      if (reviewed.kind === 'aborted') return { reason: 'aborted' };
      if (reviewed.kind === 'blocked') return { reason: 'hook_blocked', message: reviewed.message };

      // Set when beforeStop refuses to let the Turn complete: the Turn goes on, still under the
      // budget below.
      let continued: string | UserMessageInput[] | null = null;
      const measure = () =>
        meter.check({
          steps: completedSteps,
          toolCalls,
          totalTokens:
            totals.usage.totalTokens ?? totals.usage.inputTokens + totals.usage.outputTokens,
          wallMs: clock.now() - startedAt,
        });
      let verdict: ReturnType<typeof measure> | undefined;
      if (truncated) {
        // Nothing but thinking before the cut (no text, no call: `assistant` is empty): asking it
        // to carry on would only think again.
        if (assistant.length === 0) return { reason: 'output_truncated' };
        truncationStreak += 1;
        if (truncationStreak > MAX_TRUNCATION_RESUMES) return { reason: 'output_truncated' };
      } else {
        truncationStreak = 0;
        toolCalls += toolDrafts.length;
        if (toolDrafts.length === 0) {
          // A budget that is used up cannot pay for another step, so the hook is not asked to continue: what it
          // would hand over (a claimed message, say) could not be read by the model any more, and is better left
          // with whoever holds it. The model's answer stands.
          verdict = measure();
          if (verdict.kind === 'exceeded') return { reason: 'completed' };
          const stop = await hooks.beforeStop(stepInfo);
          if (stop.kind === 'aborted') return { reason: 'aborted' };
          if (stop.kind === 'blocked') return { reason: 'hook_blocked', message: stop.message };
          if (stop.kind === 'stop') return { reason: 'completed' };
          continued = stop.kind === 'continue' ? stop.message : stop.messages;
        } else if (run.waitingOnClient || run.endTurn) return { reason: 'yielded' };
      }

      verdict ??= measure();
      if (verdict.kind === 'exceeded') {
        return verdict.metric === 'steps'
          ? { reason: 'max_steps' }
          : { reason: 'budget_exceeded', limit: verdict.metric };
      }
      for (const warning of verdict.warnings) {
        yield { type: 'budget_warning', ...base, ...warning };
        pendingNotices.push(budgetNotice(warning));
      }

      if (!truncated && toolDrafts.length > 0) {
        guard.record(
          toolDrafts.flatMap((draft) =>
            draft.result
              ? [
                  {
                    toolName: draft.toolName,
                    input: draft.input,
                    result: draft.result,
                    ...(draft.deniedByHook ? { denied: true } : {}),
                  },
                ]
              : [],
          ),
        );
        const loop = guard.evaluate();
        if (loop.kind === 'stop') return { reason: 'loop_detected' };
        if (loop.kind === 'warn') {
          yield {
            type: 'loop_warning',
            ...base,
            level: loop.level,
            toolName: loop.toolName,
            count: loop.count,
          };
          pendingNotices.push(loopNotice(loop));
        }
      }

      if (truncated) {
        yield {
          type: 'truncation_recovery',
          ...base,
          attempt: truncationStreak,
          maxAttempts: MAX_TRUNCATION_RESUMES,
        };
        // Cut-off calls were answered with errors; only cut-off text needs the model told to go on.
        if (toolDrafts.length === 0) pendingNotices.push(TRUNCATION_RESUME_NOTICE);
        transition = 'truncation_resume';
      } else if (continued !== null) {
        if (typeof continued === 'string') pendingNotices.push({ kind: 'hook', text: continued });
        else pendingUsers.push(...continued);
        transition = 'hook_continue';
      } else {
        transition = 'tool_results';
      }
    }
  } catch (error) {
    // Something unexpected threw (a bug in a host callback, say). What the Turn already paid for
    // is handed to the host before the error goes on: a summary marker, and the usage of a call
    // that had finished. This only works for an exception: when the consumer stops early with
    // `return()`, a generator cannot yield any more, so nothing can be handed over.
    if (unreported) totals.usage = addUsage(totals.usage, unreported.usage);
    yield* discardedStepEnd(
      base,
      progress.started ? totals.steps : totals.steps + 1,
      worthSaving(unsaved, progress.requestSent),
      unreported?.usage ?? zeroUsage(),
      unreported?.finishReason ?? 'error',
      unreported !== null,
    );
    throw error;
  }
}

async function buildModelMessages<TCtx>(
  input: RunTurnInput<TCtx>,
  view: UIMessage[],
  reasoningReplay: ReasoningReplay,
): Promise<{ ok: true; messages: ModelMessage[] } | { ok: false; end: TurnEnd }> {
  if (input.userMessage.role !== 'user') {
    return {
      ok: false,
      end: {
        reason: 'error',
        code: 'invalid_history',
        message: 'userMessage must have role "user"',
      },
    };
  }
  let resolved = fillDanglingToolCalls(view);
  if (input.profile.resolveParts) {
    try {
      resolved = await input.profile.resolveParts(resolved, input.ctx);
    } catch (error) {
      return {
        ok: false,
        end: {
          reason: 'error',
          code: 'resolve_parts_failed',
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }
  try {
    assertValidHistory(resolved);
  } catch (error) {
    if (!(error instanceof InvalidHistoryError)) throw error;
    return { ok: false, end: { reason: 'error', code: 'invalid_history', message: error.message } };
  }
  return {
    ok: true,
    messages: await toModelMessages(resolved, {
      ...(input.profile.toolResultMedia === undefined
        ? {}
        : { toolResultMedia: input.profile.toolResultMedia }),
      reasoningReplay,
    }),
  };
}

/**
 * One step's model call, retried in place (design §8.3): a retry is the same step starting again
 * (`transition: 'retry'`), so it uses no step of the budget. Only a failure before any text or tool
 * call went out is retried; reasoning already shown is superseded by the `retry` event.
 */
async function* modelStep<TCtx>(
  input: RunTurnInput<TCtx>,
  base: { runId: string; parentRunId?: string },
  step: number,
  transition: Transition | null,
  setup: StepSetup,
  reasoningReplay: ReasoningReplay,
  context: TurnContext,
  account: TurnAccount,
  progress: { requestSent: boolean },
  retry: Required<RetryConfig>,
  clock: KernelClock,
  wallDeadline: number,
): AsyncGenerator<AgentEvent, StepOutcome | { kind: 'ended'; end: TurnEnd }> {
  const { signal } = input;
  let attempt = 0;
  let inputRecovered = false;
  let startTransition = transition;
  while (true) {
    yield { type: 'step_start', ...base, step, transition: startTransition };

    const built = await raceAbort(
      buildModelMessages(input, context.view(), reasoningReplay),
      signal,
    );
    if (built === ABORTED) return { kind: 'aborted' };
    if (!built.ok) return { kind: 'ended', end: built.end };
    progress.requestSent = true;

    const outcome: StepOutcome = yield* streamStep(
      input,
      base,
      step,
      input.system,
      setup,
      built.messages,
      context.toolCallIds(),
      account,
      {
        firstEventTimeoutMs: retry.firstEventTimeoutMs,
        firstOutputTimeoutMs: retry.firstOutputTimeoutMs,
        idleTimeoutMs: retry.idleTimeoutMs,
      },
      clock,
    );
    if (outcome.kind !== 'error') return outcome;
    if (outcome.code === 'context_overflow' && !outcome.producedOutput) {
      // Too long for the model: summarize and send the same step again (design §7.3). That is
      // allowed once per Turn; after that the overflow ends the step.
      const compacted = yield* context.compactAfterOverflow(
        step,
        setup.providerOptions ? { providerOptions: setup.providerOptions } : undefined,
      );
      if (compacted.kind === 'aborted') return { kind: 'aborted' };
      // Nothing to compact, or compaction failed (its own event says why): the overflow stands.
      if (compacted.kind === 'unavailable') return outcome;
      startTransition = 'reactive_compaction';
      continue;
    }
    if (outcome.code === 'invalid_request' && !outcome.producedOutput && !inputRecovered) {
      inputRecovered = true;
      let recovered = false;
      try {
        recovered = (await input.profile.recoverInvalidRequest?.(input.ctx, { step })) === true;
      } catch {
        recovered = false;
      }
      if (recovered) {
        if (clock.now() >= wallDeadline) {
          return { kind: 'ended', end: { reason: 'budget_exceeded', limit: 'wall_ms' } };
        }
        startTransition = 'input_recovery';
        continue;
      }
    }
    if (
      outcome.producedOutput ||
      !(outcome.retryable ?? isRetryable(outcome.code)) ||
      attempt >= retry.maxRetries
    ) {
      return outcome;
    }
    if (outcome.retryAfterMs !== undefined && outcome.retryAfterMs > retry.maxRetryAfterMs) {
      const asked = Math.ceil(outcome.retryAfterMs / 1000);
      return {
        ...outcome,
        message: `${outcome.message}（服务商要求 ${asked} 秒后重试，超过 ${retry.maxRetryAfterMs / 1000} 秒上限，不再等待）`,
      };
    }

    attempt += 1;
    const delayMs = outcome.retryAfterMs ?? backoffDelayMs(retry, attempt, () => clock.random());
    // The wall-clock budget cannot wait for the next step to be checked: a retry wait that would
    // run into it ends the Turn now, instead of sleeping and then stopping.
    if (clock.now() + delayMs >= wallDeadline) {
      return { kind: 'ended', end: { reason: 'budget_exceeded', limit: 'wall_ms' } };
    }
    yield {
      type: 'retry',
      ...base,
      attempt,
      maxAttempts: retry.maxRetries,
      delayMs,
      code: outcome.code,
      message: outcome.message,
    };
    if ((await sleep(clock, delayMs, signal)) === ABORTED) return { kind: 'aborted' };
    startTransition = 'retry';
  }
}

/**
 * `id` made unique with `suffix`. The result stays within the length telemetry reports ids at, so a
 * long id is cut rather than reported as a placeholder; the suffix keeps it unique either way.
 */
function uniqueToolCallId(id: string, suffix: string): string {
  let room = Math.max(0, MAX_IDENTIFIER_CHARS - suffix.length - 1);
  // Never cut a surrogate pair in half: a lone surrogate is invalid in the JSON sent to providers.
  if (room > 0 && room < id.length) {
    const code = id.charCodeAt(room - 1);
    if (code >= 0xd800 && code <= 0xdbff) room -= 1;
  }
  return `${id.slice(0, room)}-${suffix}`;
}

const IDLE = Symbol('idle');

async function* streamStep<TCtx>(
  input: RunTurnInput<TCtx>,
  base: { runId: string; parentRunId?: string },
  step: number,
  system: string,
  setup: StepSetup,
  messages: ModelMessage[],
  usedToolCallIds: Set<string>,
  account: TurnAccount,
  timeouts: { firstEventTimeoutMs: number; firstOutputTimeoutMs: number; idleTimeoutMs: number },
  clock: KernelClock,
): AsyncGenerator<AgentEvent, StepOutcome> {
  const { profile, signal } = input;
  const drafts: Draft[] = [];
  const open = new Map<string, Draft>();
  // Reserve once, at input-start: previews, execution and stored history share the same id.
  const inputIds = new Map<string, string>();
  const reserveId = (id: string) => {
    const reserved = usedToolCallIds.has(id) ? uniqueToolCallId(id, profile.generateId()) : id;
    usedToolCallIds.add(reserved);
    return reserved;
  };
  let producedOutput = false;
  // The provider reports usage only with `finish`. Every other way out is a call it may have
  // billed anyway, so it is estimated (design §13).
  // Refused before it streamed anything (rate limit, auth, ...) did no work, so it is not charged.
  let finished = false;
  let started = false;
  let sawEvent = false;
  let sawSubstantive = false;
  let lastSubstantiveAt = clock.now();
  let endedHow: UnfinishedEnd = 'aborted';

  // The model call gets its own signal so that an idle timeout can cancel the request.
  const attempt = new AbortController();
  const onTurnAbort = () => attempt.abort();
  signal.addEventListener('abort', onTurnAbort, { once: true });
  if (signal.aborted) attempt.abort();

  // True once the port reported how the call ended; anything else leaves the request running.
  let settled = false;
  let iterator: AsyncIterator<ModelStreamEvent> | undefined;
  let done = false;
  const textLoopGuard = new ReplyLoopGuard();
  const reasoningLoopGuard = new ReplyLoopGuard();
  try {
    iterator = setup.model
      .stream({
        system,
        messages,
        tools: setup.tools,
        maxOutputTokens: profile.limits.maxOutputTokensPerStep,
        signal: attempt.signal,
        ...(setup.providerOptions ? { providerOptions: setup.providerOptions } : {}),
      })
      [Symbol.asyncIterator]();
    started = true;
    while (true) {
      let next: IteratorResult<ModelStreamEvent> | typeof ABORTED | typeof IDLE;
      let cancelIdle: (() => void) | undefined;
      const eventWaitMs = sawEvent ? timeouts.idleTimeoutMs : timeouts.firstEventTimeoutMs;
      const substantiveLimitMs = sawSubstantive
        ? timeouts.idleTimeoutMs
        : timeouts.firstOutputTimeoutMs;
      const substantiveRemainingMs = Math.max(
        0,
        lastSubstantiveAt + substantiveLimitMs - clock.now(),
      );
      const useSubstantiveCap = substantiveRemainingMs < eventWaitMs;
      const waitMs = useSubstantiveCap ? substantiveRemainingMs : eventWaitMs;
      if (waitMs === 0) {
        next = signal.aborted ? ABORTED : IDLE;
      } else {
        try {
          const idle = new Promise<typeof IDLE>((resolve) => {
            cancelIdle = clock.after(waitMs, () => resolve(IDLE));
          });
          next = await raceAbort(
            Promise.race([(iterator as AsyncIterator<ModelStreamEvent>).next(), idle]),
            signal,
          );
        } catch (error) {
          // A port must not throw; if one does, treat it as an unclassified model failure.
          endedHow = 'threw';
          return {
            kind: 'error',
            code: 'unknown',
            message: error instanceof Error ? error.message : String(error),
            producedOutput,
            drafts,
          };
        } finally {
          cancelIdle?.();
        }
      }
      if (next === ABORTED) return { kind: 'aborted', drafts };
      if (next === IDLE) {
        const message = useSubstantiveCap
          ? sawSubstantive
            ? `模型流空闲超过 ${timeouts.idleTimeoutMs / 1000} 秒没有任何有效输出`
            : `等待模型首个输出超过 ${timeouts.firstOutputTimeoutMs / 1000} 秒没有任何有效内容`
          : sawEvent
            ? `模型流空闲超过 ${waitMs / 1000} 秒没有任何数据`
            : `等待模型首包超过 ${waitMs / 1000} 秒没有任何数据`;
        attempt.abort(new DOMException(message, 'TimeoutError'));
        endedHow = 'idle_timeout';
        return {
          kind: 'error',
          code: 'timeout',
          message,
          producedOutput,
          drafts,
        };
      }
      if (next.done) {
        done = true;
        endedHow = 'closed';
        return signal.aborted
          ? { kind: 'aborted', drafts }
          : {
              kind: 'error',
              code: 'transport',
              message: 'Model stream ended without a finish event',
              producedOutput,
              drafts,
            };
      }
      const event = next.value;
      const isEmptyDelta =
        (event.type === 'reasoning-delta' && event.text.length === 0) ||
        (event.type === 'text-delta' && event.text.length === 0) ||
        (event.type === 'tool-input-delta' && event.delta.length === 0);
      if (event.type !== 'error' && event.type !== 'finish' && !isEmptyDelta) {
        sawEvent = true;
        if (event.type !== 'activity') {
          sawSubstantive = true;
          lastSubstantiveAt = clock.now();
        }
      }
      switch (event.type) {
        case 'text-delta': {
          if (event.text.length > 0 && textLoopGuard.push(event.text)) {
            attempt.abort();
            endedHow = 'server';
            return {
              kind: 'error',
              code: 'server',
              message: '模型输出进入复读循环，已中止本次生成',
              retryable: true,
              producedOutput,
              drafts,
            };
          }
          let draft = open.get(`text:${event.id}`);
          if (!draft) {
            draft = { kind: 'text', id: event.id, text: '' };
            open.set(`text:${event.id}`, draft);
            drafts.push(draft);
          }
          if (draft.kind === 'text') draft.text += event.text;
          if (event.text.length > 0) {
            if (event.text.trim().length > 0) producedOutput = true;
            yield { type: 'text_delta', ...base, step, text: event.text };
          }
          break;
        }
        case 'reasoning-delta':
        case 'reasoning-end': {
          if (
            event.type === 'reasoning-delta' &&
            event.text.length > 0 &&
            reasoningLoopGuard.push(event.text)
          ) {
            attempt.abort();
            endedHow = 'server';
            return {
              kind: 'error',
              code: 'server',
              message: '模型思考进入复读循环，已中止本次生成',
              retryable: true,
              producedOutput,
              drafts,
            };
          }
          let draft = open.get(`reasoning:${event.id}`);
          if (!draft) {
            draft = { kind: 'reasoning', id: event.id, text: '' };
            open.set(`reasoning:${event.id}`, draft);
            drafts.push(draft);
          }
          if (draft.kind !== 'reasoning') break;
          if (event.type === 'reasoning-delta') {
            draft.text += event.text;
            if (event.text.length > 0)
              yield { type: 'reasoning_delta', ...base, step, text: event.text };
          } else if (event.providerMetadata) {
            draft.providerMetadata = event.providerMetadata;
          }
          break;
        }
        case 'tool-input-start': {
          if (inputIds.has(event.toolCallId)) break;
          const toolCallId = reserveId(event.toolCallId);
          inputIds.set(event.toolCallId, toolCallId);
          yield { type: 'tool_input_start', ...base, step, toolCallId, toolName: event.toolName };
          break;
        }
        case 'tool-input-delta': {
          const toolCallId = inputIds.get(event.toolCallId);
          if (toolCallId !== undefined && event.delta.length > 0) {
            producedOutput = true;
            yield { type: 'tool_input_delta', ...base, step, toolCallId, delta: event.delta };
          }
          break;
        }
        case 'tool-input-end': {
          const toolCallId = inputIds.get(event.toolCallId);
          if (toolCallId !== undefined) yield { type: 'tool_input_end', ...base, step, toolCallId };
          break;
        }
        case 'tool-call': {
          const toolCallId = inputIds.get(event.toolCallId) ?? reserveId(event.toolCallId);
          inputIds.delete(event.toolCallId);
          producedOutput = true;
          drafts.push({
            kind: 'tool',
            toolCallId,
            toolName: event.toolName,
            input: event.input,
            ...(event.inputError === undefined ? {} : { inputError: event.inputError }),
            ...(event.providerMetadata ? { providerMetadata: event.providerMetadata } : {}),
          });
          yield {
            type: 'tool_call',
            ...base,
            step,
            toolCallId,
            toolName: event.toolName,
            input: event.input,
          };
          break;
        }
        case 'activity':
          break;
        case 'finish':
          settled = true;
          finished = true;
          return { kind: 'finished', drafts, finishReason: event.finishReason, usage: event.usage };
        case 'error': {
          settled = true;
          endedHow = event.code;
          // A port may send anything; only a real, non-negative wait is a Retry-After.
          const retryAfterMs =
            typeof event.retryAfterMs === 'number' &&
            Number.isFinite(event.retryAfterMs) &&
            event.retryAfterMs >= 0
              ? event.retryAfterMs
              : undefined;
          return {
            kind: 'error',
            code: event.code,
            message: event.message,
            ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
            ...(typeof event.retryable === 'boolean' ? { retryable: event.retryable } : {}),
            producedOutput,
            drafts,
          };
        }
      }
    }
  } finally {
    if (started && !finished && mayHaveBeenBilled(sawEvent, endedHow)) {
      const { output, reasoning } = estimateDrafts(drafts);
      addEstimated(
        account,
        estimateAbandonedCallUsage({
          request: { system, tools: setup.tools, messages },
          outputTokens: output,
          reasoningTokens: reasoning,
        }),
      );
    }
    signal.removeEventListener('abort', onTurnAbort);
    // Leaving early (the consumer stopped iterating, an abort, a port failure) must not leave the
    // request running.
    if (!settled) attempt.abort();
    // Release the stream without awaiting: a port stuck in an await must not block the Turn.
    if (!done) void Promise.resolve(iterator?.return?.()).catch(() => {});
  }
}
