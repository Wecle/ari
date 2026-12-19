import type { UIMessage } from 'ai';
import type { z } from 'zod';
import type { Source, ToolAttachment } from './parts';

export interface ToolCallCtx<TCtx> {
  /** The host-injected context, uninterpreted by the kernel. */
  ctx: TCtx;
  /** Fires on timeout and when the Turn is aborted; a tool should stop work when it does. */
  signal: AbortSignal;
  toolCallId: string;
  /** Surfaces a progress message (and optional numeric progress) as a throttled `tool_progress` event. Ignored once the call has ended. */
  report(message: string, progress?: number): void;
  /**
   * The history as the model will see it on this step, the step's own calls not in it (after compaction, so what a
   * summary folded away is not there). Absent where a tool is run outside a Turn.
   */
  view?(): UIMessage[];
}

export interface ToolResult {
  content: string;
  isError?: boolean;
  /** End the Turn (yield) after this result. */
  endTurn?: boolean;
  /**
   * Pages the result drew on, for the user only: the kernel turns them into a `data-sources` part that is stored and
   * streamed but never sent to the model. Ignored on an error result; invalid or empty lists are dropped.
   */
  sources?: Source[];
  /**
   * Files the model is to see with this result. The kernel stores them with the result (`output` becomes
   * `{ content, attachments }`), hands them to the model according to the profile's `toolResultMedia`, and leaves
   * `url` alone: it is opaque to the kernel. Malformed ones are dropped, and all of them on an error result.
   */
  attachments?: ToolAttachment[];
  /**
   * Host- and UI-only structured payload (e.g. a normalized card object): persisted inside the
   * tool part's `output` wrapper, forwarded in `tool_result` and the UI stream, and NEVER sent to
   * the model or counted in model token estimates. Ignored on an error result.
   */
  details?: unknown;
}

export type ToolTruncationHint =
  | string
  | ((ctx: { totalChars: number; shownChars: number }) => string);

export interface ToolDef<TCtx> {
  name: string;
  description: string;
  /** Kept to the conservative JSON Schema subset of design §5.5. Validated synchronously. */
  inputSchema: z.ZodType;
  /** Lenient reshaping of what the model sent, run before `inputSchema` validates it (server-side `execute` tools only). */
  prepareArguments?(raw: unknown): unknown;
  /**
   * Whether bounded lossless input repair (`repairToolInput`) may coerce arguments before `execute`.
   * Defaults to `true` when `execute` is defined. Client-side yield tools (no `execute`) never run
   * `prepareArguments` or `repairToolInput` because consumers read raw persisted `input`; server-side
   * tools whose downstream consumers also parse raw persisted `input` should set `false`.
   */
  repairInput?: boolean;
  /** Receives the validated input. Without `execute` the tool is client-side: calling it yields the Turn (design §5.4). */
  execute?(input: unknown, c: ToolCallCtx<TCtx>): Promise<ToolResult>;
  /**
   * `deferred` tools stay out of the request until a `tool_search` result activates them (design
   * §5.3); the system prompt's catalog lists only their name and one sentence. `skill` tools are not in the
   * request, the catalog or `tool_search` until a skill that names them in its `tools` is in use.
   */
  exposure: 'always' | 'deferred' | 'skill';
  /** `parallel` tools of one step run together; `exclusive` ones run alone. Default `exclusive`. */
  concurrency?: 'parallel' | 'exclusive';
  /** Needs a user online (e.g. ask_user); hidden from headless runs. */
  interactive?: boolean;
  timeoutMs?: number;
  maxResultChars?: number;
  /** Extra hint appended to the truncation marker when `capResult` trims an oversized result. */
  truncationHint?: ToolTruncationHint;
  /** Words `tool_search` also matches this tool on (Chinese ones included), besides name and description. */
  searchHints?: string[];
}

/** Host-overridable defaults for tools that set neither field themselves. */
export interface ToolDefaults {
  timeoutMs?: number;
  maxResultChars?: number;
}
