import type { UIMessage } from 'ai';
import type { Budget } from './budget';
import type { KernelClock } from './clock';
import type { CompactionConfig } from './compaction';
import type { Hooks } from './hooks';
import type { LoopGuardConfig } from './loop-guard';
import type { ReasoningReplay, ToolResultMedia } from './messages';
import type { ModelPort } from './model-port';
import type { PromptConfig } from './prompt';
import type { RetryConfig } from './retry';
import type { SkillProvider } from './skills';
import type { TelemetrySink } from './telemetry';
import type { ToolDef, ToolDefaults } from './tools';

/**
 * One kind of agent. `TCtx` is the host-injected context that tools share; the kernel never
 * interprets it.
 */
export interface AgentProfile<TCtx> {
  /** Telemetry and events only. */
  name: string;
  /**
   * The prompt pipes. The kernel never evaluates them: the host calls `buildSystemPrompt` once per
   * session and passes the frozen result as `RunTurnInput.system`, and calls `buildTurnContext`
   * every Turn (design §9.3).
   */
  prompt: PromptConfig<TCtx>;
  /** `tool_search`, `load_skill` and `read_skill_reference` are the kernel's: a profile may not define tools of those names. */
  tools: ToolDef<TCtx>[];
  /**
   * Where skills come from (design §6). With skills the model may load, the kernel adds `load_skill`; with skills
   * that have reference files, `read_skill_reference`. A profile tool with exposure `skill` is shown only while a
   * skill that names it in `tools` is in use. The catalog is a prompt pipe (`skillCatalogPipe`) the product layer puts in `system.session`.
   */
  skills?: SkillProvider<TCtx>;
  /** Timeout and result-size defaults for tools that set neither themselves. */
  toolDefaults?: ToolDefaults;
  model: ModelPort;
  /**
   * Names `model` in telemetry (design §9.1), which `ModelPort` has no way to do. The host gives a
   * non-secret name, e.g. the model id its validated env module holds. It is cut down like every
   * telemetry string (short ASCII token or a placeholder); left out, spans carry no model.
   */
  modelLabel?: string;
  limits: { contextWindowTokens: number; maxOutputTokensPerStep: number };
  /** Per-Turn limits (design §8.1). */
  budget: Budget;
  /** Defaults: all three levels on (design §7). */
  compaction?: CompactionConfig;
  /** Defaults: remind at 3, remind harder at 5, stop at 8 (design §8.2). */
  loopGuard?: LoopGuardConfig;
  /** Defaults in design §8.3. */
  retry?: RetryConfig;
  /** Callbacks in the Turn loop (design §3.3). */
  hooks?: Hooks<TCtx>;
  /** Defaults to reporting nothing (design §9.1). */
  telemetry?: TelemetrySink;
  /** Ids of persisted messages come from the host; the kernel generates none itself. */
  generateId(): string;
  /**
   * How the files of tool results reach the model (design agent-media §6). `inline`, the default: the result is
   * content-type output, text and images together; this needs a provider that carries images inside a tool result
   * (Responses). `hoist`: the result keeps its text, and the images of all results of a Step follow in one user
   * message that exists only in the request; this is for a provider that cannot (Chat Completions through
   * `@ai-sdk/openai-compatible`, which turns multi-part tool content into JSON text, base64 and all). The kernel
   * reads no environment, so the host sets this from the API it talks to.
   */
  toolResultMedia?: ToolResultMedia;
  /**
   * How stored reasoning blocks are replayed into model requests (and counted in input token
   * estimates). Default `'preserve'`. Can be overridden per Turn on `RunTurnInput`.
   */
  reasoningReplay?: ReasoningReplay;
  /**
   * Runs before every model call, after dangling tool calls are patched and before conversion.
   * The host swaps asset references for fresh URLs or inline data (design §10.3). It must not add,
   * drop or reorder messages or tool parts.
   */
  resolveParts?(messages: UIMessage[], ctx: TCtx): UIMessage[] | Promise<UIMessage[]>;
  /**
   * Called when a step gets `invalid_request` before it produced any content. A host that can change what
   * `resolveParts` hands the model for the rest of the Turn does so and returns true; the kernel then sends the
   * step once more, without a `retry` event, a retry count or a wait. Once per step: a second `invalid_request`
   * ends the step as usual. Returning false, throwing, or leaving this out leaves the failure as it is.
   */
  recoverInvalidRequest?(ctx: TCtx, info: { step: number }): boolean | Promise<boolean>;
}

/**
 * Provider-reported token anchor from a previous Turn's completed assistant message, passed in
 * statelessly by the host so step 1 starts from real usage instead of full heuristic estimation.
 */
export interface InitialTokenAnchor {
  tokens: number;
  afterMessageId: string;
}

export interface RunTurnInput<TCtx> {
  profile: AgentProfile<TCtx>;
  ctx: TCtx;
  /** The frozen system prompt, byte for byte the same on every Turn of a session (design §9.3). */
  system: string;
  /** Already trimmed by the host (design §7.4): latest compaction message plus the kept messages. */
  history: UIMessage[];
  /** The new user message of this Turn. */
  userMessage: UIMessage;
  /**
   * The skills the user picked, in the order they were (design §6). The body of each is injected
   * before the first step, once however many times a name is repeated, and the Turn's tools are
   * limited to what their `allowedTools` allow together. A skill the profile does not have ends
   * the Turn as `skill_not_found`, before any model call.
   */
  explicitSkills?: readonly string[];
  /**
   * The skills the host switched on for this agent, whose body the model has from the first step (design
   * skill-registry §6.2): in the order the host sorted them. Each is injected as a hidden notice whenever the model's
   * view lacks its exact text (the first Turn, a changed body, a summary that folded it away), and never twice. One
   * the user picked this Turn is injected as the user's pick only. They do not narrow the Turn's tools. A name the
   * profile does not have, or whose lookup fails, is skipped: it is not the user's request.
   */
  defaultSkills?: readonly string[];
  /** No user is online: `interactive` tools are hidden from the model (design §5.6). */
  headless?: boolean;
  /**
   * Optional stateless token anchor from the latest completed assistant message in `history`.
   * Ignored if `afterMessageId` is not present in the active view or fails the conservative floor
   * guard (`tokens < estimatedAnchorTokens * 0.5`).
   */
  initialAnchor?: InitialTokenAnchor;
  /**
   * Per-Turn override for how reasoning blocks are replayed and counted. Takes precedence over
   * `profile.reasoningReplay`; defaults to `'preserve'`.
   */
  reasoningReplay?: ReasoningReplay;
  signal: AbortSignal;
  /** Time and randomness for retry waits, idle timeouts and the wall-clock budget. Tests inject a fake. */
  clock?: KernelClock;
  runId: string;
  parentRunId?: string;
}
