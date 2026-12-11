import { type StoredToolOutput, storedToolOutputSchema, type ToolAttachment } from './parts';

// Reading and writing the stored shape of a tool result with attachments and/or details.

/** Stands in for an attachment that has no label, wherever the model or a summary sees only words. */
export const MEDIA_PLACEHOLDER = '（图片）';
/** Ends the text of a hoisted tool result, pointing at the user message that follows it. */
export const HOISTED_MEDIA_NOTE = '（图片见下一条消息）';
/** Opens the user message that carries the images hoisted out of a Step's tool results. */
export const HOISTED_MEDIA_INTRO = '以下是工具结果中的图片：';

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Whether `output` sets itself up as the stored wrapper shape, by having a `content`, `attachments`
 * or `details` key. Any other object is one of the legacy shapes (the kernel stores strings, but
 * histories may hold a bare JSON value), which are not looked into; one that does claim the shape
 * and is wrong is a violation of the history.
 */
export function claimsStoredOutput(output: unknown): boolean {
  return (
    isPlainObject(output) &&
    (Object.hasOwn(output, 'content') ||
      Object.hasOwn(output, 'attachments') ||
      Object.hasOwn(output, 'details'))
  );
}

/**
 * The stored `{ content, attachments?, details? }`, or null for a plain string, a legacy shape or
 * a malformed object.
 */
export function readStoredOutput(output: unknown): StoredToolOutput | null {
  if (!claimsStoredOutput(output)) return null;
  const parsed = storedToolOutputSchema.safeParse(output);
  return parsed.success ? parsed.data : null;
}

/**
 * What a tool part stores for this result: a plain string unless there are attachments or details.
 *
 * Stored JSON formats:
 * - Neither attachments nor details: `string` (`content`)
 * - Attachments only: `{ content, attachments }`
 * - Details only: `{ content, details }`
 * - Both: `{ content, attachments, details }`
 */
export function storedOutput(
  content: string,
  attachments: ToolAttachment[],
  details?: unknown,
): StoredToolOutput | string {
  const hasAttachments = attachments.length > 0;
  const hasDetails = details !== undefined;
  if (!hasAttachments && !hasDetails) return content;
  return {
    content,
    ...(hasAttachments ? { attachments } : {}),
    ...(hasDetails ? { details } : {}),
  };
}

export const hasText = (text: string | undefined): text is string =>
  text !== undefined && text.trim().length > 0;

/** The words that stand for an attachment: its label, or the placeholder. */
export const labelOrPlaceholder = (attachment: ToolAttachment): string =>
  hasText(attachment.label) ? attachment.label : MEDIA_PLACEHOLDER;
