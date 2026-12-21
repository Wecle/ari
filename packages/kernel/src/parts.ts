// Custom message parts and metadata the kernel writes into UIMessage. Zod and types only, so
// browser clients can import this subpath (`@wecle/ari-kernel/parts`) without pulling in the loop.
import type { UIMessage } from 'ai';
import { z } from 'zod';

/** Stamped on every assistant step message. A Turn is one `runTurn` call, so `turnId` is its `runId`. */
export const agentMessageMetadataSchema = z.object({
  turnId: z.string(),
  /**
   * Set on an assistant message that is what a step had shown when it was cut short: `error` for a
   * model error, an idle timeout or a host failure, `stopped` for an aborted Turn (design §10.4).
   */
  interrupted: z.enum(['error', 'stopped']).optional(),
  /**
   * Set by the host, never by the kernel, on a stored message that a retry replaced: the screen shows it faded and the
   * host leaves it out of the history it hands the kernel.
   */
  superseded: z.boolean().optional(),
});
export type AgentMessageMetadata = z.infer<typeof agentMessageMetadataSchema>;

/**
 * A pinned piece of per-turn context: a `key` names what it is, `version` which edition of it. The kernel
 * knows nothing else about it; a host uses the pair to send a part again only when its version changes.
 */
export const pinSchema = z.object({
  key: z.string().min(1).max(64),
  version: z.string().min(1).max(128),
});
export type Pin = z.infer<typeof pinSchema>;

/** A pinned context carried through a summary compaction: the part's text, with its key and version. */
export const pinnedContextSchema = pinSchema.extend({ text: z.string().min(1) });
export type PinnedContext = z.infer<typeof pinnedContextSchema>;

/**
 * `data-compaction`: summary of the history before `firstKeptMessageId`. Written by compaction (design §7.3).
 * `pinnedContexts` are the newest pinned parts (per key) of what the summary replaced, shown after it; a marker
 * written before pinning existed has none.
 */
export const compactionDataSchema = z.object({
  summary: z.string(),
  firstKeptMessageId: z.string(),
  activatedTools: z.array(z.string()),
  pinnedContexts: z.array(pinnedContextSchema).optional(),
});
export type CompactionData = z.infer<typeof compactionDataSchema>;

/**
 * `data-notice`: a message injected for the model (budget, loop, truncation, hooks; `skill` is the
 * body of the skill the user picked, design §6). Hidden from the user.
 */
export const noticeDataSchema = z.object({
  kind: z.enum(['budget', 'loop', 'truncation', 'hook', 'skill']),
  text: z.string(),
});
export type NoticeData = z.infer<typeof noticeDataSchema>;

/**
 * `data-context`: the per-turn context (design §9.3). The host puts it first in the parts of the
 * Turn's user message and stores it with that message, so replaying history never re-evaluates it.
 * Hidden from the user; the model sees it wrapped in `<system-context>`. With `pin`, level 2 compaction
 * leaves it alone and level 3 carries the newest one per key past the summary (design §9.3).
 */
export const contextDataSchema = z.object({ text: z.string().min(1), pin: pinSchema.optional() });
export type ContextData = z.infer<typeof contextDataSchema>;
export type DataContextPart = { type: 'data-context'; data: ContextData };

/**
 * `data-retry`: sent in the UI stream only, as a transient part (never stored): the model call is being retried,
 * so what the step showed so far is discarded (design §8.3).
 */
export const retryDataSchema = z.object({
  attempt: z.number().int().positive(),
  maxAttempts: z.number().int().nonnegative(),
  delayMs: z.number().nonnegative(),
});
export type RetryData = z.infer<typeof retryDataSchema>;

/**
 * `data-compaction-status`: sent in the UI stream only, as a transient part (never stored),
 * telling the client when a summary compaction is running or has finished.
 */
export const compactionStatusDataSchema = z.object({
  state: z.enum(['running', 'done']),
});
export type CompactionStatusData = z.infer<typeof compactionStatusDataSchema>;

/**
 * `data-tool-progress`: sent in the UI stream only, as a transient part (never stored),
 * carrying throttled progress updates while a tool call is running.
 * `progress`, when present, is a normalized completion ratio in `[0, 1]` (e.g. `0.5` for 50%).
 */
export const toolProgressDataSchema = z.object({
  toolCallId: z.string(),
  toolName: z.string(),
  message: z.string(),
  /** Normalized completion ratio in `[0, 1]` (not 0–100 percentage). */
  progress: z.number().min(0).max(1).optional().describe('Normalized progress ratio in [0, 1]'),
});
export type ToolProgressData = z.infer<typeof toolProgressDataSchema>;

/** At most this many attachments ride along with one user message. */
export const MAX_ATTACHMENTS_PER_MESSAGE = 8;

/**
 * `data-attachments`: the images the user attached to a message, kept so the conversation can show them again
 * (`assetId` is the host's asset; the client looks up the picture, nothing here is a url). Stored with the user
 * message, never sent to the model: what the model sees of them is the host's own context.
 */
export const attachmentsDataSchema = z.object({
  items: z
    .array(z.object({ assetId: z.string().min(1), name: z.string().optional() }))
    .min(1)
    .max(MAX_ATTACHMENTS_PER_MESSAGE),
});
export type AttachmentsData = z.infer<typeof attachmentsDataSchema>;

/** At most this many sources ride along with one tool call. */
export const MAX_SOURCES_PER_CALL = 10;

const httpUrl = z
  .string()
  .max(2000)
  .refine((value) => {
    try {
      const { protocol } = new URL(value);
      return protocol === 'http:' || protocol === 'https:';
    } catch {
      return false;
    }
  }, 'url must be http or https');

/** One page a tool call drew on, as the user sees it. No snippet and no page text: those are for the model. */
export const sourceSchema = z.object({
  title: z.string().min(1).max(300),
  url: httpUrl,
  domain: z.string().min(1).max(253),
});
export type Source = z.infer<typeof sourceSchema>;

/**
 * `data-sources`: where a tool result came from (design: web-search.md §7). It carries the id of the tool call it
 * belongs to, is stored with the step's message and streamed to the client, and is never sent to the model.
 */
export const sourcesDataSchema = z.object({
  items: z.array(sourceSchema).min(1).max(MAX_SOURCES_PER_CALL),
});
export type SourcesData = z.infer<typeof sourcesDataSchema>;

/**
 * A file a tool result hands to the model (an image, say). The kernel never reads `url`: it is whatever the host
 * stores in the history and later swaps for something sendable in `resolveParts` (design agent-media §6).
 */
export const toolAttachmentSchema = z.object({
  url: z
    .string()
    .min(1)
    .refine((value) => {
      try {
        new URL(value);
        return true;
      } catch {
        return false;
      }
    }, 'url must be a url'),
  mediaType: z.string().min(1),
  /** Text shown to the model in front of the attachment; none if absent. */
  label: z.string().optional(),
});
export type ToolAttachment = z.infer<typeof toolAttachmentSchema>;

/**
 * What a tool part stores as `output` when its result had attachments. Kept for backwards
 * compatibility; prefer `storedToolOutputSchema` / `unwrapToolOutput` for new consumers.
 */
export const attachedOutputSchema = z.object({
  content: z.string(),
  attachments: z.array(toolAttachmentSchema),
  details: z.unknown().optional(),
});
export type AttachedOutput = z.infer<typeof attachedOutputSchema>;

/**
 * Unified stored wrapper for a tool part's `output` when its result carried `attachments` and/or
 * `details`. A result with neither is stored as a plain string.
 *
 * Stored JSON format:
 * - Plain result: `string` (`content`)
 * - Attachments only: `{ "content": string, "attachments": ToolAttachment[] }`
 * - Details only: `{ "content": string, "details": unknown }`
 * - Both: `{ "content": string, "attachments": ToolAttachment[], "details": unknown }`
 */
export const storedToolOutputSchema = z
  .object({
    content: z.string(),
    attachments: z.array(toolAttachmentSchema).optional(),
    details: z.unknown().optional(),
  })
  .refine(
    (value) => value.attachments !== undefined || value.details !== undefined,
    'stored tool output must carry attachments or details',
  );
export type StoredToolOutput = z.infer<typeof storedToolOutputSchema>;

/** Parsed view of a stored tool part's `output`. */
export interface UnwrappedToolOutput {
  content: string;
  attachments: ToolAttachment[];
  details?: unknown;
}

/**
 * Pure parser for a stored tool part's `output` (plain string, `{ content, attachments }`,
 * `{ content, details }`, or `{ content, attachments, details }`). Returns `null` for malformed
 * or unrecognized shapes.
 */
export function unwrapToolOutput(output: unknown): UnwrappedToolOutput | null {
  if (typeof output === 'string') return { content: output, attachments: [] };
  const parsed = storedToolOutputSchema.safeParse(output);
  if (!parsed.success) return null;
  return {
    content: parsed.data.content,
    attachments: parsed.data.attachments ?? [],
    ...(parsed.data.details !== undefined ? { details: parsed.data.details } : {}),
  };
}

/** Extracts the model-facing text `content` from a stored tool `output`, or `null`. */
export function toolOutputContent(output: unknown): string | null {
  return unwrapToolOutput(output)?.content ?? null;
}

/** Error text emitted by `toUiMessageStream` when a streaming tool call ends before its JSON arguments complete. */
export const INCOMPLETE_TOOL_CALL_ERROR_TEXT = '内容未完成，尚未应用';

/** Extracts the host/UI-only `details` payload from a stored tool `output`, or `undefined`. */
export function toolOutputDetails(output: unknown): unknown {
  return unwrapToolOutput(output)?.details;
}

export type AgentDataParts = {
  compaction: CompactionData;
  'compaction-status': CompactionStatusData;
  'tool-progress': ToolProgressData;
  notice: NoticeData;
  context: ContextData;
  retry: RetryData;
  sources: SourcesData;
  attachments: AttachmentsData;
};

export type AgentUIMessage = UIMessage<AgentMessageMetadata, AgentDataParts>;
