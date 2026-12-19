import type { UIMessage } from 'ai';
import type { z } from 'zod';
import { ABORTED, raceAbort } from './abort';
import { toJsonSchema } from './ai-sdk';
import { type KernelClock, systemClock } from './clock';
import type { AgentEvent } from './events';
import type { AfterToolOutcome, BeforeToolOutcome } from './hooks';
import type { JsonSchema } from './model-port';
import { type Source, sourcesDataSchema, type ToolAttachment, toolAttachmentSchema } from './parts';
import { shownName } from './skills';
import type { ToolCallTelemetry, ToolOutcome } from './telemetry';
import type { ToolDef, ToolDefaults, ToolResult, ToolTruncationHint } from './tools';

/** Initial values, to be tuned on real data. */
export const DEFAULT_TOOL_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_RESULT_CHARS = 8000;
export const MAX_PARALLEL_TOOLS = 10;
/** Minimum interval between consecutive `tool_progress` events for the same call (P1-4). */
export const TOOL_PROGRESS_THROTTLE_MS = 150;
/** Max recursion depth for bounded lossless `repairToolInput` (P1-5). */
export const MAX_REPAIR_DEPTH = 12;
/** Max node/parse work budget for bounded lossless `repairToolInput` (P1-5). */
export const MAX_REPAIR_WORK = 256;
const MAX_REPAIR_JSON_CHARS = 65_536;

// setTimeout fires at once for anything above this (or non-finite, or not positive).
const MAX_TIMER_MS = 2 ** 31 - 1;

/** What a tool run ends as when its own timeout fired. */
const TIMED_OUT = Symbol('timed_out');

const KEEP_HEAD_CHARS = 4000;
const KEEP_TAIL_CHARS = 1000;
const MAX_REPORTED_ISSUES = 5;

/** A tool call as the model made it; `result` is filled in as the call is answered. */
export interface ToolCallRecord {
  toolCallId: string;
  toolName: string;
  /** What the model sent, kept as is: a changed `tool_use` input would invalidate its thinking block. */
  input: unknown;
  /** Set when the arguments were not a JSON object. */
  inputError?: string;
  /** True when `beforeToolCall` denied this call before execution. */
  deniedByHook?: boolean;
  result?: ToolResult;
}

/** What the tool hooks are told about a call; `input` is what the tool runs with. */
interface ToolHookCall {
  step: number;
  toolCallId: string;
  toolName: string;
  input: unknown;
}

/** The hooks around one tool run, with their failure policy already applied (see `HookRunner`). */
export interface ToolHooks {
  beforeToolCall(call: ToolHookCall): Promise<BeforeToolOutcome>;
  afterToolCall(call: ToolHookCall, result: ToolResult): Promise<AfterToolOutcome>;
}

export interface ToolRunSummary {
  aborted: boolean;
  /** A valid call to a client-side tool is open: the Turn yields. */
  waitingOnClient: boolean;
  /** A result asked to end the Turn. */
  endTurn: boolean;
}

/**
 * The tools a Turn can use at all, deferred ones included. Headless runs have no user to answer
 * `interactive` ones. Which of them a step shows is up to `planTools`.
 */
export function availableTools<TCtx>(
  tools: ToolDef<TCtx>[],
  options: { headless: boolean },
): Map<string, ToolDef<TCtx>> {
  const available = new Map<string, ToolDef<TCtx>>();
  const seen = new Set<string>();
  for (const tool of tools) {
    if (seen.has(tool.name)) throw new Error(`Duplicate tool name: ${tool.name}`);
    seen.add(tool.name);
    if (tool.interactive && options.headless) continue;
    available.set(tool.name, tool);
  }
  return available;
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/**
 * Keeps the head and the tail of an oversized result with a marker in between (design §5.2). The
 * 4000 + 1000 split holds for the default limit and shrinks proportionally for a smaller one.
 * When `truncationHint` is provided, its non-blank guidance is appended inside the marker (P1-1).
 */
export function capResult(
  content: string,
  maxChars: number,
  truncationHint?: ToolTruncationHint,
): string {
  if (content.length <= maxChars) return content;
  let head = Math.min(KEEP_HEAD_CHARS, Math.floor(maxChars * 0.8));
  const tail = Math.min(KEEP_TAIL_CHARS, Math.floor(maxChars * 0.2));
  let tailStart = content.length - tail;
  // Never cut a surrogate pair in half: a lone surrogate is invalid in the JSON sent to providers.
  if (head > 0 && isHighSurrogate(content.charCodeAt(head - 1))) head -= 1;
  if (tail > 0 && isLowSurrogate(content.charCodeAt(tailStart))) tailStart += 1;
  const omitted = tailStart - head;
  const shownChars = head + (content.length - tailStart);
  let hintSuffix = '';
  if (truncationHint !== undefined) {
    try {
      const rawHint =
        typeof truncationHint === 'function'
          ? truncationHint({ totalChars: content.length, shownChars })
          : truncationHint;
      if (typeof rawHint === 'string' && rawHint.trim().length > 0) {
        hintSuffix = ` ${rawHint.trim()}`;
      }
    } catch {
      // A throwing truncationHint callback must never break tool result capping.
    }
  }
  const capped = `${content.slice(0, head)}\n\n[…结果过长，已省略中间 ${omitted} 个字符…${hintSuffix}]\n\n${content.slice(tailStart)}`;
  // With a tiny limit the marker alone outweighs what it saves.
  return capped.length < content.length ? capped : content;
}

// --- bounded lossless tool input repair (P1-5) -------------------------------------------------

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isZodSchema = (value: unknown): value is z.ZodType =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as { safeParse?: unknown }).safeParse === 'function';

const jsonSchemaCache = new WeakMap<z.ZodType, JsonSchema | null>();

function toCachedJsonSchema(schema: JsonSchema | z.ZodType): JsonSchema | null {
  if (!isZodSchema(schema)) return schema;
  let cached = jsonSchemaCache.get(schema);
  if (cached === undefined) {
    try {
      cached = toJsonSchema(schema);
    } catch {
      cached = null;
    }
    jsonSchemaCache.set(schema, cached);
  }
  return cached;
}

/** Exact round-trip numeric string parser: rejects precision loss, leading zeros, `-0`, `+1`, hex, whitespace, etc. */
function parseLosslessNumber(raw: string, integerOnly: boolean): number | undefined {
  if (raw.length === 0 || raw.length > 64) return undefined;
  if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw)) return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num)) return undefined;
  if (integerOnly && !Number.isSafeInteger(num)) return undefined;
  if (String(num) !== raw) return undefined;
  return num;
}

function resolveRef(node: JsonSchema, root: JsonSchema): JsonSchema {
  let current: JsonSchema = node;
  for (let hops = 0; hops < 8; hops++) {
    const ref = current.$ref;
    if (typeof ref !== 'string') break;
    const match = /^#\/(\$defs|definitions)\/(.+)$/.exec(ref);
    if (!match) break;
    const container = root[match[1] as string];
    if (!isPlainObject(container)) break;
    const target = container[match[2] as string];
    if (!isPlainObject(target)) break;
    current = target;
  }
  return current;
}

function schemaTypesOf(node: JsonSchema): Set<string> {
  const types = new Set<string>();
  if (typeof node.type === 'string') types.add(node.type);
  else if (Array.isArray(node.type)) {
    for (const t of node.type) if (typeof t === 'string') types.add(t);
  }
  if (node.properties && isPlainObject(node.properties)) types.add('object');
  if (node.items !== undefined || node.prefixItems !== undefined) types.add('array');
  return types;
}

function unionBranchesOf(node: JsonSchema): JsonSchema[] {
  const branches: JsonSchema[] = [];
  for (const key of ['anyOf', 'oneOf'] as const) {
    const list = node[key];
    if (Array.isArray(list)) {
      for (const item of list) if (isPlainObject(item)) branches.push(item);
    }
  }
  return branches;
}

function allowsString(node: JsonSchema, root: JsonSchema, depth = 0): boolean {
  if (depth > 6) return true;
  const resolved = resolveRef(node, root);
  if (schemaTypesOf(resolved).has('string')) return true;
  if (typeof resolved.const === 'string') return true;
  if (Array.isArray(resolved.enum) && resolved.enum.some((v) => typeof v === 'string')) return true;
  for (const branch of unionBranchesOf(resolved)) {
    if (allowsString(branch, root, depth + 1)) return true;
  }
  return false;
}

function repairNode(
  value: unknown,
  rawSchema: JsonSchema,
  root: JsonSchema,
  depth: number,
  budget: { remaining: number },
): unknown {
  if (depth > MAX_REPAIR_DEPTH || budget.remaining <= 0) return value;
  budget.remaining -= 1;

  const schema = resolveRef(rawSchema, root);
  const branches = unionBranchesOf(schema);

  if (typeof value === 'string') {
    // Never coerce a string when string is already an accepted type for this field.
    if (allowsString(schema, root)) return value;
    const candidates = branches.length > 0 ? branches : [schema];
    for (const candidate of candidates) {
      if (budget.remaining <= 0) return value;
      const resolved = resolveRef(candidate, root);
      const types = schemaTypesOf(resolved);

      if (types.has('boolean')) {
        if (value === 'true') return true;
        if (value === 'false') return false;
      }
      if (types.has('integer') || types.has('number')) {
        const parsed = parseLosslessNumber(value, types.has('integer') && !types.has('number'));
        if (parsed !== undefined) return parsed;
      }
      if (types.has('object') && value.length <= MAX_REPAIR_JSON_CHARS) {
        const trimmed = value.trim();
        if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
          try {
            const parsed: unknown = JSON.parse(trimmed);
            if (isPlainObject(parsed)) {
              return repairNode(parsed, resolved, root, depth + 1, budget);
            }
          } catch {
            // Not valid JSON object; leave untouched.
          }
        }
      }
      if (types.has('array') && value.length <= MAX_REPAIR_JSON_CHARS) {
        const trimmed = value.trim();
        if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
          try {
            const parsed: unknown = JSON.parse(trimmed);
            if (Array.isArray(parsed)) {
              return repairNode(parsed, resolved, root, depth + 1, budget);
            }
          } catch {
            // Not valid JSON array; leave untouched.
          }
        }
      }
    }
    return value;
  }

  if (Array.isArray(value)) {
    const arraySchema =
      branches.length > 0
        ? branches.map((b) => resolveRef(b, root)).find((b) => schemaTypesOf(b).has('array'))
        : schema;
    if (!arraySchema) return value;
    const prefixItems = Array.isArray(arraySchema.prefixItems) ? arraySchema.prefixItems : null;
    const itemSchema = isPlainObject(arraySchema.items) ? arraySchema.items : null;
    if (!prefixItems && !itemSchema) return value;

    let changed = false;
    const out = new Array<unknown>(value.length);
    for (let i = 0; i < value.length; i++) {
      const elemSchema =
        prefixItems && i < prefixItems.length && isPlainObject(prefixItems[i])
          ? (prefixItems[i] as JsonSchema)
          : itemSchema;
      if (!elemSchema || budget.remaining <= 0) {
        out[i] = value[i];
        continue;
      }
      const next = repairNode(value[i], elemSchema, root, depth + 1, budget);
      if (next !== value[i]) changed = true;
      out[i] = next;
    }
    return changed ? out : value;
  }

  if (isPlainObject(value)) {
    const objectSchema =
      branches.length > 0
        ? branches.map((b) => resolveRef(b, root)).find((b) => schemaTypesOf(b).has('object'))
        : schema;
    if (!objectSchema) return value;
    const properties = isPlainObject(objectSchema.properties) ? objectSchema.properties : null;
    const additional = isPlainObject(objectSchema.additionalProperties)
      ? objectSchema.additionalProperties
      : null;
    if (!properties && !additional) return value;

    let changed = false;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      const propSchema =
        properties && isPlainObject(properties[key]) ? (properties[key] as JsonSchema) : additional;
      if (!propSchema || budget.remaining <= 0) {
        out[key] = value[key];
        continue;
      }
      const next = repairNode(value[key], propSchema, root, depth + 1, budget);
      if (next !== value[key]) changed = true;
      out[key] = next;
    }
    return changed ? out : value;
  }

  return value;
}

/**
 * Bounded, lossless, schema-guided repair for common model tool-argument serialization mistakes
 * (P1-5):
 * - Unwraps stringified JSON objects/arrays when the schema expects an object/array;
 * - Parses exact round-trip numeric strings when the schema expects a number/integer;
 * - Parses exact `"true"`/`"false"` when the schema expects a boolean (rejects `"yes"`, `"1"`, etc.);
 * - Never mutates fields where `string` is already accepted;
 * - Enforces strict recursion depth (`MAX_REPAIR_DEPTH`) and total work (`MAX_REPAIR_WORK`) caps.
 */
export function repairToolInput(raw: unknown, schema: JsonSchema | z.ZodType): unknown {
  const root = toCachedJsonSchema(schema);
  if (!root) return raw;
  return repairNode(raw, root, root, 0, { remaining: MAX_REPAIR_WORK });
}

function errorMessage(error: unknown) {
  if (error instanceof Error) return error.message;
  try {
    return String(error);
  } catch {
    // e.g. Object.create(null), or a throwing toString
    return '未知错误';
  }
}

/** The list as the schema accepts it (empty, too long, or a bad url means none), else `undefined`. */
function validSources(value: Source[] | undefined): Source[] | undefined {
  if (value === undefined) return undefined;
  const parsed = sourcesDataSchema.safeParse({ items: value });
  return parsed.success ? parsed.data.items : undefined;
}

/** The attachments that are well formed, in order; one that is not is left out, and so is a list that is not a list. */
function validAttachments(value: ToolAttachment[] | undefined): ToolAttachment[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const valid = value.flatMap((item) => {
    const parsed = toolAttachmentSchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
  return valid.length > 0 ? valid : undefined;
}

function positive(value: number | undefined, fallback: number, max = Number.MAX_SAFE_INTEGER) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.min(value, max)
    : fallback;
}

type Prepared = { ok: true; input: unknown } | { ok: false; message: string };

const MAX_ALLOWED_KEYS_HINT = 20;
const MAX_UNION_BRANCHES_SHOWN = 3;
const MAX_UNION_BRANCH_ISSUES = 2;
const MAX_ISSUE_MESSAGE_CHARS = 400;

type ZodIssueLike = z.core.$ZodIssue;

function allowedKeysAtPath(root: JsonSchema | null, path: readonly PropertyKey[]): string[] | null {
  if (!root) return null;
  let current: JsonSchema = root;
  for (const seg of path) {
    const resolved = resolveRef(current, root);
    const branches = unionBranchesOf(resolved).map((b) => resolveRef(b, root));
    const candidates = branches.length > 0 ? branches : [resolved];
    const index =
      typeof seg === 'number' ? seg : /^\d+$/.test(String(seg)) ? Number(seg) : Number.NaN;
    if (Number.isInteger(index) && index >= 0) {
      let nextSchema: JsonSchema | null = null;
      for (const candidate of candidates) {
        if (
          Array.isArray(candidate.prefixItems) &&
          index < candidate.prefixItems.length &&
          isPlainObject(candidate.prefixItems[index])
        ) {
          nextSchema = candidate.prefixItems[index] as JsonSchema;
          break;
        }
        if (isPlainObject(candidate.items)) {
          nextSchema = candidate.items;
          break;
        }
      }
      if (!nextSchema) return null;
      current = nextSchema;
      continue;
    }
    const key = String(seg);
    let nextSchema: JsonSchema | null = null;
    for (const candidate of candidates) {
      if (isPlainObject(candidate.properties) && isPlainObject(candidate.properties[key])) {
        nextSchema = candidate.properties[key] as JsonSchema;
        break;
      }
      if (isPlainObject(candidate.additionalProperties)) {
        nextSchema = candidate.additionalProperties;
      }
    }
    if (!nextSchema) return null;
    current = nextSchema;
  }
  const target = resolveRef(current, root);
  const branches = unionBranchesOf(target).map((b) => resolveRef(b, root));
  const candidates = branches.length > 0 ? branches : [target];
  const keys = new Set<string>();
  for (const candidate of candidates) {
    if (!isPlainObject(candidate.properties)) continue;
    for (const key of Object.keys(candidate.properties)) {
      keys.add(key);
      if (keys.size >= MAX_ALLOWED_KEYS_HINT) break;
    }
    if (keys.size >= MAX_ALLOWED_KEYS_HINT) break;
  }
  return keys.size > 0 ? [...keys] : null;
}

function isDiscriminatorMismatch(issue: ZodIssueLike): boolean {
  return (
    issue.path.length <= 1 &&
    (issue.code === 'invalid_value' || (issue as { code: string }).code === 'invalid_literal')
  );
}

function clipIssueText(text: string): string {
  // Never introduce fullwidth semicolons inside a single issue: top-level issues use `；` as their delimiter.
  const sanitized = text.replace(/；/g, '，');
  return sanitized.length <= MAX_ISSUE_MESSAGE_CHARS
    ? sanitized
    : `${sanitized.slice(0, MAX_ISSUE_MESSAGE_CHARS)}…`;
}

function formatZodIssues(
  issues: readonly ZodIssueLike[],
  rootSchema: JsonSchema | null,
  prefixPath: readonly PropertyKey[] = [],
  depth = 0,
): string[] {
  const out: string[] = [];
  for (const issue of issues) {
    if (out.length >= MAX_REPORTED_ISSUES) break;
    const fullPath = [...prefixPath, ...issue.path];
    const pathLabel = fullPath.map(String).join('.') || '(整体)';

    if (issue.code === 'unrecognized_keys') {
      const allowed = allowedKeysAtPath(rootSchema, fullPath);
      const suffix = allowed ? `（允许字段：${allowed.join(', ')}）` : '';
      out.push(`${pathLabel}：${clipIssueText(`${issue.message}${suffix}`)}`);
      continue;
    }

    const unionBranches =
      issue.code === 'invalid_union' && 'errors' in issue && Array.isArray(issue.errors)
        ? (issue.errors as ZodIssueLike[][]).filter(
            (branch) => Array.isArray(branch) && branch.length > 0,
          )
        : null;

    if (unionBranches && unionBranches.length > 0 && depth < 2) {
      // Prefer branches that passed outer container checks (all sub-issues point to inner fields) and did not fail a discriminator literal/enum.
      const containerMatched = unionBranches.filter((branch) =>
        branch.every((sub) => sub.path.length > 0),
      );
      const discriminatorMatched = containerMatched.filter(
        (branch) => !branch.some(isDiscriminatorMismatch),
      );
      const preferred = discriminatorMatched.length > 0 ? discriminatorMatched : containerMatched;

      if (preferred.length === 1 && preferred[0]) {
        const expanded = formatZodIssues(preferred[0], rootSchema, fullPath, depth + 1);
        for (const item of expanded) {
          if (out.length >= MAX_REPORTED_ISSUES) break;
          out.push(item);
        }
        continue;
      }

      const candidates = (preferred.length > 0 ? preferred : unionBranches).slice(
        0,
        MAX_UNION_BRANCHES_SHOWN,
      );
      const summaries = candidates.map((branch, idx) => {
        const parts = branch.slice(0, MAX_UNION_BRANCH_ISSUES).map((sub) => {
          const subPath = sub.path.map(String).join('.');
          return subPath ? `${subPath}: ${sub.message}` : sub.message;
        });
        return candidates.length === 1 ? parts.join(', ') : `分支 ${idx + 1}: ${parts.join(', ')}`;
      });
      out.push(`${pathLabel}：${clipIssueText(`${issue.message}（${summaries.join(' / ')}）`)}`);
      continue;
    }

    out.push(`${pathLabel}：${clipIssueText(issue.message)}`);
  }
  return out;
}

/** The schema's verdict on `value`; the tool gets its output (defaults applied). */
function validateInput<TCtx>(tool: ToolDef<TCtx>, value: unknown, advice: string): Prepared {
  try {
    const parsed = tool.inputSchema.safeParse(value);
    if (parsed.success) return { ok: true, input: parsed.data };
    const rootSchema = toCachedJsonSchema(tool.inputSchema);
    const issues = formatZodIssues(parsed.error.issues, rootSchema).slice(0, MAX_REPORTED_ISSUES);
    return { ok: false, message: `${advice}：${issues.join('；')}` };
  } catch (error) {
    return { ok: false, message: `工具 ${tool.name} 的参数校验出错：${errorMessage(error)}` };
  }
}

/**
 * `prepareArguments`, then schema validation with bounded lossless `repairToolInput` fallback.
 * Client-side yield tools (no `execute`) validate raw `call.input` directly without reshaping or
 * coercion, because their persisted raw `input` is what the client parses to render interactive UI.
 */
function prepareInput<TCtx>(tool: ToolDef<TCtx>, raw: unknown): Prepared {
  const advice = `工具 ${tool.name} 的参数不合法，请按工具定义修正后重试`;
  if (!tool.execute) {
    return validateInput(tool, raw, advice);
  }
  let prepared = raw;
  if (tool.prepareArguments) {
    try {
      prepared = tool.prepareArguments(raw);
    } catch (error) {
      return { ok: false, message: `工具 ${tool.name} 的参数整形失败：${errorMessage(error)}` };
    }
  }
  const first = validateInput(tool, prepared, advice);
  if (first.ok || tool.repairInput === false) return first;
  const repaired = repairToolInput(prepared, tool.inputSchema);
  if (repaired !== prepared) {
    const second = validateInput(tool, repaired, advice);
    if (second.ok) return second;
  }
  return first;
}

interface Job<TCtx> {
  call: ToolCallRecord;
  tool: ToolDef<TCtx>;
  input: unknown;
}

/**
 * Answers every call of one step (design §5.1). Calls are resolved and validated in order first;
 * failures become error results right away. The valid ones then run: `parallel` tools together
 * (at most MAX_PARALLEL_TOOLS), `exclusive` ones alone as a barrier. Nothing here ends the Turn:
 * a bad call, a timeout or a throwing tool is an error result for the model. Results are set on
 * the records, so history keeps call order, while `tool_result` events go out as calls finish.
 */
export async function* executeToolCalls<TCtx>(args: {
  calls: ToolCallRecord[];
  tools: Map<string, ToolDef<TCtx>>;
  ctx: TCtx;
  signal: AbortSignal;
  defaults: ToolDefaults;
  base: { runId: string; parentRunId?: string };
  step: number;
  clock?: KernelClock;
  /** The model's view of the history for this step, handed to the tools as `ToolCallCtx.view`. */
  view?: () => UIMessage[];
  /** Deferred tools `tool_search` could load that are not shown yet: calling one says so. */
  notLoaded?: ReadonlySet<string>;
  /** Loaded tools this step does not show (`prepareStep`): calling one says so, without pointing at `tool_search`. */
  hiddenThisStep?: ReadonlySet<string>;
  hooks?: ToolHooks;
  telemetry?: ToolCallTelemetry;
}): AsyncGenerator<AgentEvent, ToolRunSummary> {
  const { calls, tools, ctx, defaults, base, step, notLoaded, hiddenThisStep, hooks, telemetry } =
    args;
  const { view } = args;
  const clock = args.clock ?? systemClock;
  // Stops the tools when the Turn aborts and also when the consumer abandons this generator.
  const halt = new AbortController();
  const signal = halt.signal;
  const onTurnAbort = () => halt.abort();
  args.signal.addEventListener('abort', onTurnAbort, { once: true });
  if (args.signal.aborted) halt.abort();
  const maxResultChars = positive(defaults.maxResultChars, DEFAULT_MAX_RESULT_CHARS);
  const queue: AgentEvent[] = [];
  let wake: (() => void) | undefined;
  const push = (event: AgentEvent) => {
    queue.push(event);
    wake?.();
  };
  const summary: ToolRunSummary = { aborted: false, waitingOnClient: false, endTurn: false };

  // One telemetry span per call, from being resolved to being answered; every span gets ended.
  const spans = new Map<
    string,
    { end(r: { outcome: ToolOutcome; resultChars: number; capped: boolean }): void }
  >();
  const endSpan = (
    call: ToolCallRecord,
    outcome: ToolOutcome,
    resultChars: number,
    capped = false,
  ) => {
    spans.get(call.toolCallId)?.end({ outcome, resultChars, capped });
    spans.delete(call.toolCallId);
  };

  const answer = (call: ToolCallRecord, result: ToolResult, capped = false) => {
    // Sources, attachments and details are kept only on successful results.
    const {
      sources: offered,
      attachments: offeredAttachments,
      details: offeredDetails,
      ...rest
    } = result;
    const sources = result.isError === true ? undefined : validSources(offered);
    const attachments = result.isError === true ? undefined : validAttachments(offeredAttachments);
    const details = result.isError === true ? undefined : offeredDetails;
    call.result = {
      ...rest,
      ...(sources ? { sources } : {}),
      ...(attachments ? { attachments } : {}),
      ...(details !== undefined ? { details } : {}),
    };
    endSpan(call, result.isError === true ? 'error' : 'ok', result.content.length, capped);
    if (result.endTurn) summary.endTurn = true;
    push({
      type: 'tool_result',
      ...base,
      step,
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      content: result.content,
      isError: result.isError === true,
      ...(sources ? { sources } : {}),
      ...(attachments ? { attachments } : {}),
      ...(details !== undefined ? { details } : {}),
    });
    // Level 1 of design §7: the result was cut down to its limit.
    if (capped) {
      push({
        type: 'compaction',
        ...base,
        level: 'tool_result_cap',
        step,
        toolCallId: call.toolCallId,
      });
    }
  };
  const fail = (call: ToolCallRecord, message: string) => {
    const content = capResult(message, maxResultChars);
    answer(call, { content, isError: true }, content !== message);
  };

  const jobs: Job<TCtx>[] = [];
  for (const call of calls) {
    if (telemetry)
      spans.set(
        call.toolCallId,
        telemetry.start({ step, toolCallId: call.toolCallId, toolName: call.toolName }),
      );
    const tool = tools.get(call.toolName);
    if (!tool) {
      fail(
        call,
        notLoaded?.has(call.toolName)
          ? `工具 ${call.toolName} 尚未加载：请先调用 tool_search 加载它，下一步起才能调用`
          : hiddenThisStep?.has(call.toolName)
            ? `工具 ${call.toolName} 本步不可用：请改用本步提供的其他工具`
            : `未知工具：${shownName(call.toolName)}`,
      );
    } else if (call.inputError !== undefined) {
      fail(call, call.inputError);
    } else {
      const prepared = prepareInput(tool, call.input);
      if (!prepared.ok) fail(call, prepared.message);
      else if (!tool.execute) {
        summary.waitingOnClient = true;
        endSpan(call, 'yielded', 0);
      } else jobs.push({ call, tool, input: prepared.input });
    }
  }

  const runJob = async ({ call, tool, input }: Job<TCtx>) => {
    const timeoutMs = positive(
      tool.timeoutMs ?? defaults.timeoutMs,
      DEFAULT_TOOL_TIMEOUT_MS,
      MAX_TIMER_MS,
    );
    const maxChars = positive(tool.maxResultChars, maxResultChars);
    // What the tool is handed: it fires when the tool times out or the Turn stops. The hooks are
    // not under it, and the timeout does not start before the tool does.
    const toolRun = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // P1-4: 150ms leading+trailing throttle on `ctx.report()`, gated by `acceptingUpdates`.
    let acceptingUpdates = true;
    let lastReportAt: number | null = null;
    let pendingProgress: { message: string; progress?: number } | null = null;
    let cancelThrottle: (() => void) | undefined;
    const stopProgress = () => {
      acceptingUpdates = false;
      pendingProgress = null;
      cancelThrottle?.();
      cancelThrottle = undefined;
    };
    const onParentAbort = () => {
      stopProgress();
      toolRun.abort();
    };
    signal.addEventListener('abort', onParentAbort, { once: true });
    if (signal.aborted) {
      stopProgress();
      toolRun.abort();
    }
    const emitProgress = (item: { message: string; progress?: number }) => {
      if (!acceptingUpdates || toolRun.signal.aborted) return;
      lastReportAt = clock.now();
      push({
        type: 'tool_progress',
        ...base,
        step,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        message: item.message,
        ...(item.progress !== undefined ? { progress: item.progress } : {}),
      });
    };
    const report = (message: string, progress?: number) => {
      if (!acceptingUpdates || toolRun.signal.aborted) return;
      const validProgress =
        typeof progress === 'number' && Number.isFinite(progress) ? progress : undefined;
      const item = {
        message,
        ...(validProgress === undefined ? {} : { progress: validProgress }),
      };
      const now = clock.now();
      if (lastReportAt === null || now - lastReportAt >= TOOL_PROGRESS_THROTTLE_MS) {
        cancelThrottle?.();
        cancelThrottle = undefined;
        pendingProgress = null;
        emitProgress(item);
        return;
      }
      pendingProgress = item;
      if (!cancelThrottle) {
        const waitMs = Math.max(1, TOOL_PROGRESS_THROTTLE_MS - (now - lastReportAt));
        cancelThrottle = clock.after(waitMs, () => {
          cancelThrottle = undefined;
          const next = pendingProgress;
          pendingProgress = null;
          if (next) emitProgress(next);
        });
      }
    };
    // The hooks have no timeout of their own (an approval may take as long as it takes): they are
    // ended by a Turn abort, which leaves the call unanswered, like an abort inside the tool.
    const execute = async (): Promise<ToolResult | typeof ABORTED | typeof TIMED_OUT> => {
      let toolInput = input;
      if (hooks) {
        const decision = await hooks.beforeToolCall({
          step,
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          input,
        });
        if (decision.kind === 'aborted') return ABORTED;
        if (decision.kind === 'deny') {
          call.deniedByHook = true;
          return { content: `工具 ${tool.name} 的调用被拒绝：${decision.reason}`, isError: true };
        }
        if (decision.kind === 'modify') {
          const changed = validateInput(
            tool,
            decision.input,
            `工具 ${tool.name} 的参数被 Hook 改写后不合法`,
          );
          if (!changed.ok) return { content: changed.message, isError: true };
          toolInput = changed.input;
        }
        if (signal.aborted) return ABORTED;
      }
      let result: ToolResult;
      try {
        timer = setTimeout(() => {
          timedOut = true;
          stopProgress();
          toolRun.abort();
        }, timeoutMs);
        const returned = await raceAbort(
          Promise.resolve(
            tool.execute?.(toolInput, {
              ctx,
              signal: toolRun.signal,
              toolCallId: call.toolCallId,
              report,
              ...(view ? { view } : {}),
            }),
          ),
          toolRun.signal,
        );
        if (returned === ABORTED) return timedOut ? TIMED_OUT : ABORTED;
        result =
          typeof returned?.content === 'string'
            ? returned
            : { content: `工具 ${tool.name} 返回了无效的结果`, isError: true };
      } catch (error) {
        result = { content: `工具 ${tool.name} 执行失败：${errorMessage(error)}`, isError: true };
      } finally {
        stopProgress();
        clearTimeout(timer);
      }
      if (!hooks) return result;
      const rewritten = await hooks.afterToolCall(
        { step, toolCallId: call.toolCallId, toolName: call.toolName, input: toolInput },
        result,
      );
      return rewritten.kind === 'aborted' ? ABORTED : rewritten.result;
    };
    try {
      const result = await raceAbort(execute(), signal);
      stopProgress();
      if (result === TIMED_OUT) {
        fail(call, `工具 ${tool.name} 执行超时（${timeoutMs / 1000} 秒），已中止`);
      } else if (result !== ABORTED) {
        const content = capResult(result.content, maxChars, tool.truncationHint);
        answer(call, { ...result, content }, content !== result.content);
      }
      // A Turn abort leaves the call unanswered: the step is discarded.
    } catch (error) {
      stopProgress();
      // Nothing above should throw; if it does, the call still gets its answer.
      fail(call, `工具 ${tool.name} 执行失败：${errorMessage(error)}`);
    } finally {
      stopProgress();
      clearTimeout(timer);
      signal.removeEventListener('abort', onParentAbort);
    }
  };

  const drive = async () => {
    const running = new Set<Promise<void>>();
    for (const job of jobs) {
      if (signal.aborted) break;
      if (job.tool.concurrency === 'parallel') {
        while (running.size >= MAX_PARALLEL_TOOLS) await Promise.race(running);
        if (signal.aborted) break;
        const started: Promise<void> = runJob(job).finally(() => running.delete(started));
        running.add(started);
      } else {
        await Promise.all(running);
        if (signal.aborted) break;
        await runJob(job);
      }
    }
    await Promise.all(running);
  };

  let finished = false;
  void drive()
    .catch(() => {})
    .finally(() => {
      finished = true;
      wake?.();
    });

  try {
    while (true) {
      for (let event = queue.shift(); event; event = queue.shift()) yield event;
      if (signal.aborted) break;
      if (finished) break;
      let onAbort: (() => void) | undefined;
      await new Promise<void>((resolve) => {
        wake = resolve;
        onAbort = resolve;
        signal.addEventListener('abort', onAbort, { once: true });
      });
      wake = undefined;
      signal.removeEventListener('abort', onAbort as () => void);
    }
    summary.aborted = args.signal.aborted;
    return summary;
  } finally {
    for (const call of calls) endSpan(call, 'aborted', 0);
    args.signal.removeEventListener('abort', onTurnAbort);
    halt.abort();
  }
}
