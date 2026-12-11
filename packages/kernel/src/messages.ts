import {
  convertToModelMessages,
  type FilePart,
  isToolUIPart,
  type ModelMessage,
  type TextPart,
  type ToolResultPart,
  type UIMessage,
} from 'ai';
import {
  claimsStoredOutput,
  HOISTED_MEDIA_INTRO,
  HOISTED_MEDIA_NOTE,
  hasText,
  readStoredOutput,
} from './attachments';
import {
  type AttachedOutput,
  attachmentsDataSchema,
  compactionDataSchema,
  contextDataSchema,
  noticeDataSchema,
  sourcesDataSchema,
  type ToolAttachment,
} from './parts';

type Part = UIMessage['parts'][number];
export type ToolPart = Extract<Part, { toolCallId: string }>;

/**
 * How stored reasoning blocks are replayed into model requests (P0-5):
 * - `'preserve'` (default): keep every reasoning block across turns (e.g. DeepSeek Messages / Claude with signatures).
 * - `'current_turn'`: keep reasoning only after the latest Turn-opening user message, stripping earlier turns' thinking.
 * - `'encrypted_only'`: keep only reasoning blocks that carry provider metadata (e.g. OpenAI Responses encrypted state).
 */
export type ReasoningReplay = 'preserve' | 'current_turn' | 'encrypted_only';

/** A message that opens a Turn: a user message with more in it than reminders and a summary. */
export function isTurnStart(message: UIMessage): boolean {
  return (
    message.role === 'user' &&
    message.parts.some((part) => part.type !== 'data-notice' && part.type !== 'data-compaction')
  );
}

/** Index of the latest Turn-opening user message, or `-1` when none exists. */
export function lastTurnStartIndex(messages: readonly UIMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (isTurnStart(messages[i] as UIMessage)) return i;
  }
  return -1;
}

/**
 * Whether a reasoning part carries non-empty provider metadata (such as encrypted state or a
 * signature) that should be replayed under `'encrypted_only'`.
 */
export function hasReasoningMetadata(part: { providerMetadata?: unknown }): boolean {
  const meta = part.providerMetadata;
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return false;
  const namespaces = Object.values(meta as Record<string, unknown>);
  if (namespaces.length === 0) return false;
  return namespaces.some(
    (ns) =>
      typeof ns === 'object' &&
      ns !== null &&
      !Array.isArray(ns) &&
      Object.values(ns as Record<string, unknown>).some(
        (v) => v !== null && v !== undefined && v !== '',
      ),
  );
}

/** Result handed to the model for a tool call the user never answered (design §5.4). */
export const DANGLING_TOOL_RESULT = '用户未直接回答，见下一条消息';

export type HistoryViolation =
  | { kind: 'dangling_tool_call'; messageId: string; toolCallId: string }
  | { kind: 'duplicate_tool_call_id'; messageId: string; toolCallId: string }
  | { kind: 'tool_part_outside_assistant'; messageId: string; toolCallId: string }
  | { kind: 'invalid_data_part'; messageId: string; partType: string }
  /** An object `output` that is meant to be `{ content, attachments }` and is not. */
  | { kind: 'invalid_tool_output'; messageId: string; toolCallId: string }
  | { kind: 'empty_message'; messageId: string };

export class InvalidHistoryError extends Error {
  readonly violations: HistoryViolation[];

  constructor(violations: HistoryViolation[]) {
    super(`Invalid history: ${violations.map((v) => `${v.kind}@${v.messageId}`).join(', ')}`);
    this.name = 'InvalidHistoryError';
    this.violations = violations;
  }
}

export function hasResult(part: ToolPart): boolean {
  return part.state === 'output-available' || part.state === 'output-error';
}

export function toolNameOf(part: Part): string {
  if (part.type === 'dynamic-tool') return (part as { toolName: string }).toolName;
  return part.type.startsWith('tool-') ? part.type.slice('tool-'.length) : part.type;
}

export function stringify(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return String(value);
  }
}

function isModelVisible(part: Part) {
  if (part.type === 'text') return part.text.trim().length > 0;
  if (part.type === 'file' || part.type === 'custom') return true;
  if (isToolUIPart(part)) return true;
  if (part.type === 'data-notice') return noticeDataSchema.safeParse(part.data).success;
  if (part.type === 'data-compaction') return compactionDataSchema.safeParse(part.data).success;
  if (part.type === 'data-context') return contextDataSchema.safeParse(part.data).success;
  return false;
}

/**
 * Every violation that would make a provider reject the history or the model misread it: a tool
 * call without a result, a repeated call id, a tool part outside an assistant message, a
 * malformed kernel data part, a result that claims to have attachments and does not hold them in
 * the stored shape, or a message the model would see as empty. A call and its result
 * live in one tool part, so they cannot be split or reordered.
 */
export function findHistoryViolations(messages: UIMessage[]): HistoryViolation[] {
  const violations: HistoryViolation[] = [];
  const seen = new Set<string>();
  for (const message of messages) {
    for (const part of message.parts) {
      if (isToolUIPart(part)) {
        const toolCallId = part.toolCallId;
        if (message.role !== 'assistant') {
          violations.push({
            kind: 'tool_part_outside_assistant',
            messageId: message.id,
            toolCallId,
          });
        }
        if (seen.has(toolCallId)) {
          violations.push({ kind: 'duplicate_tool_call_id', messageId: message.id, toolCallId });
        }
        seen.add(toolCallId);
        if (!hasResult(part)) {
          violations.push({ kind: 'dangling_tool_call', messageId: message.id, toolCallId });
        }
        if (
          part.state === 'output-available' &&
          claimsStoredOutput(part.output) &&
          readStoredOutput(part.output) === null
        ) {
          violations.push({ kind: 'invalid_tool_output', messageId: message.id, toolCallId });
        }
      } else if (
        (part.type === 'data-notice' && !noticeDataSchema.safeParse(part.data).success) ||
        (part.type === 'data-compaction' && !compactionDataSchema.safeParse(part.data).success) ||
        (part.type === 'data-context' && !contextDataSchema.safeParse(part.data).success) ||
        (part.type === 'data-sources' && !sourcesDataSchema.safeParse(part.data).success) ||
        (part.type === 'data-attachments' && !attachmentsDataSchema.safeParse(part.data).success)
      ) {
        violations.push({ kind: 'invalid_data_part', messageId: message.id, partType: part.type });
      }
    }
    if (!message.parts.some(isModelVisible)) {
      violations.push({ kind: 'empty_message', messageId: message.id });
    }
  }
  return violations;
}

export function assertValidHistory(messages: UIMessage[]): void {
  const violations = findHistoryViolations(messages);
  if (violations.length > 0) throw new InvalidHistoryError(violations);
}

function answerDangling(part: ToolPart): ToolPart {
  const base = {
    toolCallId: part.toolCallId,
    input: part.input ?? {},
    state: 'output-available' as const,
    output: DANGLING_TOOL_RESULT,
  };
  const metadata = part.callProviderMetadata
    ? { callProviderMetadata: part.callProviderMetadata }
    : {};
  return (
    part.type === 'dynamic-tool'
      ? { type: 'dynamic-tool', toolName: part.toolName, ...base, ...metadata }
      : { type: part.type, ...base, ...metadata }
  ) as ToolPart;
}

/**
 * Gives every unanswered tool call in assistant messages a placeholder result, so a yielded
 * question the user ignored never breaks the next request. Returns the input array untouched when
 * nothing dangles; unchanged messages are shared, not copied.
 */
export function fillDanglingToolCalls(messages: UIMessage[]): UIMessage[] {
  let changed = false;
  const filled = messages.map((message) => {
    if (message.role !== 'assistant') return message;
    if (!message.parts.some((part) => isToolUIPart(part) && !hasResult(part))) return message;
    changed = true;
    return {
      ...message,
      parts: message.parts.map((part) =>
        isToolUIPart(part) && !hasResult(part) ? answerDangling(part) : part,
      ),
    };
  });
  return changed ? filled : messages;
}

/** How the images of tool results reach the model (design agent-media §6). */
export type ToolResultMedia = 'inline' | 'hoist';

type ToolOutput = ToolResultPart['output'];
type ToolContentPart = Extract<ToolOutput, { type: 'content' }>['value'][number];

const fileOf = (attachment: ToolAttachment) => ({
  type: 'file' as const,
  mediaType: attachment.mediaType,
  data: { type: 'url' as const, url: new URL(attachment.url) },
});

/** The result as one content-type output: the text, then each attachment's label (if any) and file. */
function inlineOutput(found: AttachedOutput): ToolOutput {
  const value: ToolContentPart[] = [{ type: 'text', text: found.content }];
  for (const attachment of found.attachments) {
    if (hasText(attachment.label)) value.push({ type: 'text', text: attachment.label });
    value.push(fileOf(attachment));
  }
  return { type: 'content', value };
}

/** The user message that carries the images of one tool message, each in front of its label. */
function hoistedMessage(attachments: ToolAttachment[]): ModelMessage {
  const content: (TextPart | FilePart)[] = [{ type: 'text', text: HOISTED_MEDIA_INTRO }];
  for (const attachment of attachments) {
    if (hasText(attachment.label)) content.push({ type: 'text', text: attachment.label });
    content.push(fileOf(attachment));
  }
  return { role: 'user', content };
}

/**
 * Puts the attachments of tool results into the model messages. `inline`: the result becomes
 * content-type output. `hoist`: the result keeps its text and a note, and the images of all
 * results of the tool message (one Step) follow in one user message, in tool part order.
 */
function withAttachments(
  messages: ModelMessage[],
  found: Map<string, AttachedOutput>,
  mode: ToolResultMedia,
): ModelMessage[] {
  const out: ModelMessage[] = [];
  for (const message of messages) {
    if (message.role !== 'tool') {
      out.push(message);
      continue;
    }
    const hoisted: ToolAttachment[] = [];
    const content = message.content.map((part) => {
      const attached = part.type === 'tool-result' ? found.get(part.toolCallId) : undefined;
      if (part.type !== 'tool-result' || attached === undefined) return part;
      if (mode === 'inline') return { ...part, output: inlineOutput(attached) };
      hoisted.push(...attached.attachments);
      return {
        ...part,
        output: { type: 'text' as const, value: `${attached.content}\n${HOISTED_MEDIA_NOTE}` },
      };
    });
    out.push({ ...message, content });
    if (hoisted.length > 0) out.push(hoistedMessage(hoisted));
  }
  return out;
}

/**
 * UIMessage -> ModelMessage, the only place the conversion happens (design §10.1). A tool result
 * stored with attachments goes to the model as `toolResultMedia` says (default `inline`); every
 * other message converts as it always did.
 */
export async function toModelMessages(
  messages: UIMessage[],
  options: { toolResultMedia?: ToolResultMedia; reasoningReplay?: ReasoningReplay } = {},
): Promise<ModelMessage[]> {
  // The SDK reads a plain string as text output, so a stored wrapper result (`attachments` and/or
  // `details`) goes in as its model-facing `content` only (`details` is stripped and never sent
  // to the model), and attachments are added afterwards. Reasoning parts are filtered according
  // to `reasoningReplay` (default `'preserve'`).
  const replay = options.reasoningReplay ?? 'preserve';
  const turnStart = replay === 'current_turn' ? lastTurnStartIndex(messages) : -1;
  const found = new Map<string, AttachedOutput>();
  const prepared = messages.map((message, messageIndex) => {
    let changed = false;
    const parts = message.parts.flatMap((part): Part[] => {
      if (part.type === 'reasoning') {
        if (replay === 'current_turn' && turnStart >= 0 && messageIndex < turnStart) {
          changed = true;
          return [];
        }
        if (replay === 'encrypted_only' && !hasReasoningMetadata(part)) {
          changed = true;
          return [];
        }
        return [part];
      }
      if (part.type === 'data-compaction') {
        // The SDK turns one data part into one model part, so the pinned contexts a marker carries become
        // parts of their own here: the marker itself, then each pinned text as a context part.
        const compaction = compactionDataSchema.safeParse(part.data);
        const carried = compaction.success ? (compaction.data.pinnedContexts ?? []) : [];
        if (carried.length === 0) return [part];
        changed = true;
        return [
          part,
          ...carried.map((c): Part => ({ type: 'data-context', data: { text: c.text } })),
        ];
      }
      if (!isToolUIPart(part) || part.state !== 'output-available') return [part];
      const stored = readStoredOutput(part.output);
      if (stored === null) return [part];
      changed = true;
      if (stored.attachments && stored.attachments.length > 0) {
        found.set(part.toolCallId, { content: stored.content, attachments: stored.attachments });
      }
      return [{ ...part, output: stored.content } as Part];
    });
    return changed ? { ...message, parts } : message;
  });
  const converted = await convertToModelMessages(prepared, {
    convertDataPart(part) {
      if (part.type === 'data-notice') {
        const notice = noticeDataSchema.safeParse(part.data);
        return notice.success ? { type: 'text', text: notice.data.text } : undefined;
      }
      if (part.type === 'data-compaction') {
        const compaction = compactionDataSchema.safeParse(part.data);
        return compaction.success
          ? { type: 'text', text: `[此前对话的摘要]\n${compaction.data.summary}` }
          : undefined;
      }
      if (part.type === 'data-context') {
        const context = contextDataSchema.safeParse(part.data);
        // The host stores it first in the user message, so it reaches the model before the user's words.
        return context.success
          ? { type: 'text', text: `<system-context>\n${context.data.text}\n</system-context>` }
          : undefined;
      }
      return undefined;
    },
  });
  return found.size === 0
    ? converted
    : withAttachments(converted, found, options.toolResultMedia ?? 'inline');
}
