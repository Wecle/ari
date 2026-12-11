import type { UIMessage } from 'ai';
import { ABORTED, raceAbort } from './abort';
import type { AgentEvent, Transition } from './events';
import { assertValidHistory } from './messages';
import type { ModelFinishReason, ModelPort, Usage } from './model-port';
import type { ToolResult } from './tools';

/**
 * Typed callbacks in the Turn loop, awaited where they sit (design §3.3). None of them can change
 * the system prompt: that would break the prompt cache. What a hook injects can only be appended to
 * the history, as a hidden user message the host persists with the next `step_end`.
 *
 * Failure: `onEvent` and telemetry errors are swallowed. A hook that gates something fails closed:
 * `beforeToolCall` throwing denies the call, `beforeTurn`, `prepareStep`, `afterStep` and
 * `beforeStop` throwing end the Turn as `hook_blocked`, `afterToolCall` throwing replaces the result
 * with an error. A hook that returns something the kernel cannot use fails the same way.
 */
export interface Hooks<TCtx> {
  /** Rewrite this Turn's user message, or end the Turn before any model call (moderation). */
  beforeTurn?(input: BeforeTurnInput<TCtx>): MaybePromise<BeforeTurnResult | undefined>;
  /** Per step: append messages, narrow the visible tools, switch model, set provider options. */
  prepareStep?(state: PrepareStepState<TCtx>): MaybePromise<StepPatch | undefined>;
  /** After validation, before the tool runs. Nothing returned means allow. */
  beforeToolCall?(call: ToolCallInfo<TCtx>): MaybePromise<BeforeToolCallResult | undefined>;
  /** Rewrite the result of a tool that ran. The kernel still caps its size afterwards. */
  afterToolCall?(
    call: ToolCallInfo<TCtx>,
    result: ToolResult,
  ): MaybePromise<ToolResult | undefined>;
  /** After a step's `step_end`; block ends the Turn (output moderation). */
  afterStep?(step: StepInfo<TCtx>): MaybePromise<AfterStepResult | undefined>;
  /** Before a Turn completes by itself; continue appends a message and runs another step. */
  beforeStop?(step: StepInfo<TCtx>): MaybePromise<BeforeStopResult | undefined>;
  /** Observe every event, in order. Cannot change anything. */
  onEvent?(event: AgentEvent): MaybePromise<void>;
}

type MaybePromise<T> = T | Promise<T>;

export type HookName = keyof Hooks<unknown>;

interface HookBase<TCtx> {
  ctx: TCtx;
  runId: string;
  parentRunId?: string;
  /** Fires when the Turn is aborted; the kernel stops waiting for the hook then. */
  signal: AbortSignal;
}

/** Inputs are read-only: a hook must not mutate what it is given. */
export interface BeforeTurnInput<TCtx> extends HookBase<TCtx> {
  history: readonly UIMessage[];
  userMessage: UIMessage;
}

export type BeforeTurnResult =
  | { type: 'allow' }
  /** Replaces the parts of the user message the model sees this Turn. Id and role stay. */
  | { type: 'rewrite'; parts: UIMessage['parts'] }
  | { type: 'block'; message?: string };

export interface PrepareStepState<TCtx> extends HookBase<TCtx> {
  /** The step about to start. */
  step: number;
  transition: Transition | null;
  /** What the model would be shown, before this step's own injections. */
  messages: readonly UIMessage[];
  /** Tools visible by default this step. */
  tools: readonly string[];
}

/**
 * A visible user message a hook hands the Turn. The host owns the id (the kernel only checks it is
 * not blank and not already in the history). Without `parts` the message is one text part.
 */
export interface UserMessageInput {
  id: string;
  text: string;
  parts?: UIMessage['parts'];
  /** Stored with the message next to the kernel's own `turnId`, which it cannot replace. */
  metadata?: Record<string, unknown>;
}

export interface StepPatch {
  /** Texts appended as hidden user messages. Blank ones are invalid. */
  messages?: string[];
  /**
   * Appended as visible user messages after the hidden ones above, and carried by this step's
   * `step_end` so the host saves them with it.
   */
  userMessages?: UserMessageInput[];
  /** Only this step. Names of tools from `tools` above; anything else is invalid. */
  tools?: string[];
  /** Only this step. */
  model?: ModelPort;
  /**
   * What telemetry calls `model`, for this step's model above (design §9.1); ignored without `model`.
   * Without it a switched step is reported with no model, not with the profile's label, which would
   * name a model the step did not run on. Not a secret: like every telemetry string it is cut down
   * to a short ASCII token.
   */
  modelLabel?: string;
  /** Only this step; passed through `ModelRequest.providerOptions` (e.g. reasoning settings). */
  providerOptions?: Record<string, Record<string, unknown>>;
}

export interface ToolCallInfo<TCtx> extends HookBase<TCtx> {
  step: number;
  toolCallId: string;
  toolName: string;
  /** The validated arguments, the ones the tool would run with. */
  input: unknown;
}

export type BeforeToolCallResult =
  | { type: 'allow' }
  /** The model gets an error result carrying `reason`; the Turn goes on. */
  | { type: 'deny'; reason?: string }
  /** The tool runs with `input` instead, validated against its schema again. */
  | { type: 'modify'; input: unknown };

export interface StepInfo<TCtx> extends HookBase<TCtx> {
  step: number;
  finishReason: ModelFinishReason;
  usage: Usage;
  /** What the step added to the history, as in `step_end`. */
  messages: readonly UIMessage[];
}

export type AfterStepResult = { type: 'block'; message?: string };
export type BeforeStopResult =
  | { type: 'continue'; message: string }
  /** The Turn does not complete: these visible user messages are appended and another step runs. */
  | { type: 'continue_with_users'; messages: UserMessageInput[] };

// --- running hooks ----------------------------------------------------------------------------

type Called<R> =
  | { kind: 'ok'; value: R }
  | { kind: 'aborted' }
  | { kind: 'failed'; message: string };

/** What `onFailure` is given for a hook that returned something unusable, so telemetry can tell it from a throw. */
class InvalidHookResult extends Error {
  override name = 'InvalidHookResult';
}

const failedMessage = (hook: HookName, detail?: string) => `Hook ${hook} ${detail ?? '执行失败'}`;

export type TurnGate =
  | { kind: 'continue' }
  | { kind: 'aborted' }
  | { kind: 'blocked'; message: string };

export type BeforeTurnOutcome =
  | { kind: 'continue'; parts?: UIMessage['parts'] }
  | Exclude<TurnGate, { kind: 'continue' }>;

export type PrepareStepOutcome =
  | {
      kind: 'ok';
      patch: Required<Pick<StepPatch, 'messages' | 'userMessages'>> &
        Omit<StepPatch, 'messages' | 'userMessages'>;
    }
  | Exclude<TurnGate, { kind: 'continue' }>;

export type BeforeToolOutcome =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string }
  | { kind: 'modify'; input: unknown }
  | { kind: 'aborted' };

export type AfterToolOutcome = { kind: 'ok'; result: ToolResult } | { kind: 'aborted' };

export type BeforeStopOutcome =
  | { kind: 'stop' }
  | { kind: 'continue'; message: string }
  | { kind: 'continue_with_users'; messages: UserMessageInput[] }
  | Exclude<TurnGate, { kind: 'continue' }>;

/**
 * What a hook is handed is a copy of data the kernel, the host or a consumer also holds (the history,
 * the step's messages, a tool's input, the event the consumer gets). Hooks must not change it, and
 * a copy makes that true instead of a request. The copy is made inside the hook call, so data that
 * cannot be copied fails like a failing hook. Only data is copied: `ctx` and `signal` are not.
 */
const isolated = <T>(value: T): T => structuredClone(value);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isText = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

/** What a block says when its hook gave no usable reason. */
const BLOCKED_BY_HOOK = '本轮被 Hook 拒绝';

/**
 * Whether `parts` can stand in for the user message: a list of parts the model would be given, and
 * not one the kernel would choke on later (an empty message, a text part without text, a file
 * without a url) where the fault would surface as a JS error instead of the hook's.
 */
function isUsableRewrite(userMessage: UIMessage, parts: unknown): parts is UIMessage['parts'] {
  if (!Array.isArray(parts) || parts.length === 0) return false;
  for (const part of parts) {
    if (!isObject(part) || typeof part.type !== 'string') return false;
    if (part.type === 'text' && typeof part.text !== 'string') return false;
    if (
      part.type === 'file' &&
      (typeof part.url !== 'string' || typeof part.mediaType !== 'string')
    ) {
      return false;
    }
  }
  try {
    assertValidHistory([{ ...userMessage, parts }]);
    return true;
  } catch {
    return false;
  }
}

/** A non-empty list of `{ id, text, parts? }` whose parts, if given, the model could be shown. */
function isUserMessages(value: unknown): value is UserMessageInput[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  const ids = new Set<string>();
  for (const item of value) {
    if (!isObject(item) || !isText(item.id) || !isText(item.text) || ids.has(item.id)) return false;
    ids.add(item.id);
    if (item.metadata !== undefined && !isObject(item.metadata)) return false;
    if (item.parts !== undefined) {
      const probe: UIMessage = { id: item.id, role: 'user', parts: [] };
      if (!isUsableRewrite(probe, item.parts)) return false;
    }
  }
  return true;
}

/**
 * Calls the hooks of one Turn and applies the failure policy in one place. Nothing here throws: a
 * hook that throws, returns garbage or (for the ones that wait) hangs past an abort becomes an
 * outcome the loop can act on.
 */
export class HookRunner<TCtx> {
  constructor(
    private readonly hooks: Hooks<TCtx> | undefined,
    private readonly base: HookBase<TCtx>,
    /** Where a failure is recorded; the kernel has no logger, so this is telemetry. */
    private readonly onFailure: (hook: HookName, error: unknown) => void,
  ) {}

  has(hook: HookName): boolean {
    return typeof this.hooks?.[hook] === 'function';
  }

  /** `run` is only called when the Turn is not already aborted; an abort ends the wait. */
  private async call<R>(hook: HookName, run: () => R | Promise<R>): Promise<Called<R>> {
    if (this.base.signal.aborted) return { kind: 'aborted' };
    try {
      const value = await raceAbort((async () => run())(), this.base.signal);
      return value === ABORTED ? { kind: 'aborted' } : { kind: 'ok', value };
    } catch (error) {
      this.onFailure(hook, error);
      return { kind: 'failed', message: failedMessage(hook) };
    }
  }

  private invalid(hook: HookName, detail: string): { kind: 'failed'; message: string } {
    this.onFailure(hook, new InvalidHookResult());
    return { kind: 'failed', message: failedMessage(hook, `返回了不合法的结果（${detail}）`) };
  }

  async beforeTurn(
    input: Omit<BeforeTurnInput<TCtx>, keyof HookBase<TCtx>>,
  ): Promise<BeforeTurnOutcome> {
    const hook = this.hooks?.beforeTurn;
    if (!hook) return { kind: 'continue' };
    const called = await this.call('beforeTurn', () =>
      hook.call(this.hooks, { ...this.base, ...isolated(input) }),
    );
    if (called.kind !== 'ok') return called.kind === 'aborted' ? called : blocked(called.message);
    const result = called.value;
    if (result === undefined) return { kind: 'continue' };
    if (isObject(result) && result.type === 'allow') return { kind: 'continue' };
    if (isObject(result) && result.type === 'block') {
      if (result.message !== undefined && typeof result.message !== 'string') {
        return blocked(this.invalid('beforeTurn', 'block.message').message);
      }
      return {
        kind: 'blocked',
        message: isText(result.message) ? result.message : BLOCKED_BY_HOOK,
      };
    }
    if (isObject(result) && result.type === 'rewrite') {
      if (!isUsableRewrite(input.userMessage, result.parts)) {
        return blocked(this.invalid('beforeTurn', 'rewrite.parts').message);
      }
      return { kind: 'continue', parts: result.parts };
    }
    return blocked(this.invalid('beforeTurn', '未知的返回值').message);
  }

  async prepareStep(
    state: Omit<PrepareStepState<TCtx>, keyof HookBase<TCtx>>,
  ): Promise<PrepareStepOutcome> {
    const hook = this.hooks?.prepareStep;
    const empty: PrepareStepOutcome = { kind: 'ok', patch: { messages: [], userMessages: [] } };
    if (!hook) return empty;
    const called = await this.call('prepareStep', () =>
      hook.call(this.hooks, { ...this.base, ...isolated(state) }),
    );
    if (called.kind !== 'ok') return called.kind === 'aborted' ? called : blocked(called.message);
    const patch = called.value;
    if (patch === undefined) return empty;
    const bad = (detail: string) => blocked(this.invalid('prepareStep', detail).message);
    if (!isObject(patch)) return bad('补丁不是对象');

    const messages = patch.messages ?? [];
    if (!Array.isArray(messages) || !messages.every(isText))
      return bad('messages 必须是非空白文本');
    const userMessages = patch.userMessages ?? [];
    if (
      !Array.isArray(userMessages) ||
      (userMessages.length > 0 && !isUserMessages(userMessages))
    ) {
      return bad('userMessages 必须是 { id, text } 列表，id 非空且不重复');
    }
    let tools: string[] | undefined;
    if (patch.tools !== undefined) {
      const known = new Set(state.tools);
      if (!Array.isArray(patch.tools) || !patch.tools.every((name) => known.has(name as string))) {
        return bad('tools 含有本步不可见的工具');
      }
      tools = patch.tools as string[];
    }
    if (
      patch.model !== undefined &&
      !(isObject(patch.model) && typeof patch.model.stream === 'function')
    ) {
      return bad('model 不是 ModelPort');
    }
    if (patch.modelLabel !== undefined && typeof patch.modelLabel !== 'string') {
      return bad('modelLabel 必须是字符串');
    }
    const options = patch.providerOptions;
    if (options !== undefined && !(isObject(options) && Object.values(options).every(isObject))) {
      return bad('providerOptions 必须是 { provider: { ... } }');
    }
    return {
      kind: 'ok',
      patch: {
        messages: messages as string[],
        userMessages: userMessages as UserMessageInput[],
        ...(tools === undefined ? {} : { tools }),
        ...(patch.model === undefined ? {} : { model: patch.model as unknown as ModelPort }),
        ...(patch.modelLabel === undefined ? {} : { modelLabel: patch.modelLabel as string }),
        ...(options === undefined
          ? {}
          : { providerOptions: options as Record<string, Record<string, unknown>> }),
      },
    };
  }

  async beforeToolCall(
    call: Omit<ToolCallInfo<TCtx>, keyof HookBase<TCtx>>,
  ): Promise<BeforeToolOutcome> {
    const hook = this.hooks?.beforeToolCall;
    if (!hook) return { kind: 'allow' };
    const called = await this.call('beforeToolCall', () =>
      hook.call(this.hooks, { ...this.base, ...isolated(call) }),
    );
    if (called.kind === 'aborted') return called;
    if (called.kind === 'failed') return { kind: 'deny', reason: called.message };
    const result = called.value;
    if (result === undefined) return { kind: 'allow' };
    if (isObject(result) && result.type === 'allow') return { kind: 'allow' };
    if (isObject(result) && result.type === 'deny') {
      return {
        kind: 'deny',
        reason: isText(result.reason) ? result.reason : '该调用被 Hook 拒绝',
      };
    }
    if (isObject(result) && result.type === 'modify' && 'input' in result) {
      return { kind: 'modify', input: result.input };
    }
    return { kind: 'deny', reason: this.invalid('beforeToolCall', '未知的返回值').message };
  }

  async afterToolCall(
    call: Omit<ToolCallInfo<TCtx>, keyof HookBase<TCtx>>,
    result: ToolResult,
  ): Promise<AfterToolOutcome> {
    const hook = this.hooks?.afterToolCall;
    if (!hook) return { kind: 'ok', result };
    const called = await this.call('afterToolCall', () =>
      hook.call(this.hooks, { ...this.base, ...isolated(call) }, isolated(result)),
    );
    if (called.kind === 'aborted') return called;
    const rejected = (message: string): AfterToolOutcome => ({
      kind: 'ok',
      result: { content: `工具 ${call.toolName} 的结果被 Hook 拒绝：${message}`, isError: true },
    });
    if (called.kind === 'failed') return rejected(called.message);
    const next = called.value;
    if (next === undefined) return { kind: 'ok', result };
    if (
      !isObject(next) ||
      typeof next.content !== 'string' ||
      (next.isError !== undefined && typeof next.isError !== 'boolean') ||
      (next.endTurn !== undefined && typeof next.endTurn !== 'boolean')
    ) {
      return rejected(this.invalid('afterToolCall', '结果形状不对').message);
    }
    return { kind: 'ok', result: next as unknown as ToolResult };
  }

  async afterStep(step: Omit<StepInfo<TCtx>, keyof HookBase<TCtx>>): Promise<TurnGate> {
    const hook = this.hooks?.afterStep;
    if (!hook) return { kind: 'continue' };
    const called = await this.call('afterStep', () =>
      hook.call(this.hooks, { ...this.base, ...isolated(step) }),
    );
    if (called.kind !== 'ok') return called.kind === 'aborted' ? called : blocked(called.message);
    const result = called.value;
    if (result === undefined) return { kind: 'continue' };
    if (
      isObject(result) &&
      result.type === 'block' &&
      (result.message === undefined || typeof result.message === 'string')
    ) {
      return {
        kind: 'blocked',
        message: isText(result.message) ? result.message : BLOCKED_BY_HOOK,
      };
    }
    return blocked(this.invalid('afterStep', '未知的返回值').message);
  }

  async beforeStop(step: Omit<StepInfo<TCtx>, keyof HookBase<TCtx>>): Promise<BeforeStopOutcome> {
    const hook = this.hooks?.beforeStop;
    if (!hook) return { kind: 'stop' };
    const called = await this.call('beforeStop', () =>
      hook.call(this.hooks, { ...this.base, ...isolated(step) }),
    );
    if (called.kind !== 'ok') return called.kind === 'aborted' ? called : blocked(called.message);
    const result = called.value;
    if (result === undefined) return { kind: 'stop' };
    if (isObject(result) && result.type === 'continue' && isText(result.message)) {
      return { kind: 'continue', message: result.message };
    }
    if (
      isObject(result) &&
      result.type === 'continue_with_users' &&
      isUserMessages(result.messages)
    ) {
      return { kind: 'continue_with_users', messages: result.messages };
    }
    return blocked(
      this.invalid('beforeStop', '需要 { type: "continue", message } 或 continue_with_users')
        .message,
    );
  }

  /**
   * Observation only, so a failure is swallowed and recorded. Once the Turn is aborted the event
   * is still handed over (the host wants `run_end`) but nothing waits for it.
   */
  async onEvent(event: AgentEvent): Promise<void> {
    const hook = this.hooks?.onEvent;
    if (!hook) return;
    const notify = async () => {
      try {
        await hook.call(this.hooks, isolated(event));
      } catch (error) {
        this.onFailure('onEvent', error);
      }
    };
    if (this.base.signal.aborted) {
      void notify();
      return;
    }
    await raceAbort(notify(), this.base.signal);
  }
}

/** A hook failed, so the Turn ends: the reason says so. */
function blocked(message: string): { kind: 'blocked'; message: string } {
  return { kind: 'blocked', message: `${message}，本轮已终止` };
}
