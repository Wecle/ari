import { isToolUIPart, type UIMessage } from 'ai';
import { hasText, readStoredOutput, storedOutput } from './attachments';
import type { ToolAttachment } from './parts';

// The files a history refers to, listed and swapped as a whole so the host decides and never touches
// the message structure (design agent-media §6). The kernel keeps urls opaque.

type Part = UIMessage['parts'][number];

export interface MediaRef {
  url: string;
  mediaType: string;
  /** A user file part's filename; a tool attachment has none. */
  filename?: string;
  location: 'user' | 'tool';
  messageId: string;
}

export type MediaReplacement =
  /** Swap in a sendable url (a data URL, say). `label` goes in front of it as text. */
  | { url: string; mediaType: string; label?: string }
  /** Swap the whole file for words, a placeholder. */
  | { text: string };

/**
 * The attachments of a tool part in the stored shape, or null if it has none to list: a result that is
 * not available, or an output that is not `{ content, attachments }`.
 */
function attachedOf(part: Part) {
  if (!isToolUIPart(part) || part.state !== 'output-available') return null;
  const stored = readStoredOutput(part.output);
  if (stored === null || !stored.attachments || stored.attachments.length === 0) return null;
  return {
    content: stored.content,
    attachments: stored.attachments,
    ...(stored.details !== undefined ? { details: stored.details } : {}),
  };
}

/**
 * Every file the model would be given, in history order: the `file` parts of user messages and the
 * attachments of tool results, interleaved as they appear.
 */
export function listMediaRefs(messages: UIMessage[]): MediaRef[] {
  const refs: MediaRef[] = [];
  for (const message of messages) {
    for (const part of message.parts) {
      if (message.role === 'user' && part.type === 'file') {
        refs.push({
          url: part.url,
          mediaType: part.mediaType,
          ...(part.filename === undefined ? {} : { filename: part.filename }),
          location: 'user',
          messageId: message.id,
        });
      } else if (message.role === 'assistant') {
        for (const attachment of attachedOf(part)?.attachments ?? []) {
          refs.push({
            url: attachment.url,
            mediaType: attachment.mediaType,
            location: 'tool',
            messageId: message.id,
          });
        }
      }
    }
  }
  return refs;
}

function checked(replacement: MediaReplacement): MediaReplacement {
  if ('text' in replacement) {
    if (!hasText(replacement.text))
      throw new Error('replaceMediaRefs: a text replacement must not be blank');
    return replacement;
  }
  try {
    new URL(replacement.url);
  } catch {
    throw new Error('replaceMediaRefs: a replacement url must be a url');
  }
  if (replacement.mediaType === '')
    throw new Error('replaceMediaRefs: a replacement needs a media type');
  return replacement;
}

/**
 * Swaps the files of `listMediaRefs(messages)` for `replacements`, one for one, in a copy: messages are not
 * added or removed, tool parts are neither added, removed nor reordered, and the stored messages are not touched
 * (the host does this per model call, so the history keeps its references). A user file becomes its label as a
 * text part followed by the file with the new url, or one text part. A tool attachment becomes an attachment with
 * the replacement's label and url, or its text is appended to the result's content and the attachment goes; a
 * result left without attachments is a plain string again. Throws if the counts differ or a replacement could
 * not be sent (a blank text, a url that is not one, no media type).
 */
export function replaceMediaRefs(
  messages: UIMessage[],
  replacements: MediaReplacement[],
): UIMessage[] {
  const expected = listMediaRefs(messages).length;
  if (replacements.length !== expected) {
    throw new Error(
      `replaceMediaRefs: got ${replacements.length} replacements for ${expected} media refs`,
    );
  }
  let next = 0;
  const take = () => checked(replacements[next++] as MediaReplacement);

  return messages.map((message) => {
    let changed = false;
    const parts: Part[] = [];
    for (const part of message.parts) {
      if (message.role === 'user' && part.type === 'file') {
        changed = true;
        const replacement = take();
        if ('text' in replacement) {
          parts.push({ type: 'text', text: replacement.text });
        } else {
          if (hasText(replacement.label)) parts.push({ type: 'text', text: replacement.label });
          parts.push({ ...part, url: replacement.url, mediaType: replacement.mediaType });
        }
        continue;
      }
      const attached = message.role === 'assistant' ? attachedOf(part) : null;
      if (attached === null) {
        parts.push(part);
        continue;
      }
      changed = true;
      const kept: ToolAttachment[] = [];
      const words: string[] = [];
      for (let i = 0; i < attached.attachments.length; i += 1) {
        const replacement = take();
        if ('text' in replacement) words.push(replacement.text);
        else
          kept.push({
            url: replacement.url,
            mediaType: replacement.mediaType,
            ...(hasText(replacement.label) ? { label: replacement.label } : {}),
          });
      }
      const content = [attached.content, ...words].filter((piece) => piece.length > 0).join('\n');
      parts.push({ ...part, output: storedOutput(content, kept, attached.details) } as Part);
    }
    return changed ? { ...message, parts } : message;
  });
}
