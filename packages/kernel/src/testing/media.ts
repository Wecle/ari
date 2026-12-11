import type { ModelMessage, UIMessage } from 'ai';
import type { ToolAttachment } from '../parts';

type Part = UIMessage['parts'][number];

/** A data URL that is valid and recognisable in a request body; `n` makes it longer. */
export const dataUrl = (n = 1, mediaType = 'image/png') =>
  `data:${mediaType};base64,${'QUJD'.repeat(n)}`;

export const shot = (url: string, label?: string, mediaType = 'image/png'): ToolAttachment => ({
  url,
  mediaType,
  ...(label === undefined ? {} : { label }),
});

/** A tool part whose stored output has attachments. */
export const attachedPart = (
  toolCallId: string,
  content: string,
  attachments: ToolAttachment[],
  name = 'view',
): Part =>
  ({
    type: `tool-${name}`,
    toolCallId,
    input: { q: toolCallId },
    state: 'output-available',
    output: { content, attachments },
  }) as Part;

/** A tool part whose stored output is a plain string. */
export const plainPart = (toolCallId: string, content: string, name = 'view'): Part =>
  ({
    type: `tool-${name}`,
    toolCallId,
    input: { q: toolCallId },
    state: 'output-available',
    output: content,
  }) as Part;

/** A tool part with whatever `output` the test wants, well formed or not. */
export const rawOutputPart = (toolCallId: string, output: unknown, name = 'view'): Part =>
  ({
    type: `tool-${name}`,
    toolCallId,
    input: { q: toolCallId },
    state: 'output-available',
    output,
  }) as Part;

export const userText = (id: string, body: string): UIMessage => ({
  id,
  role: 'user',
  parts: [{ type: 'text', text: body }],
});

export const userFile = (url: string, filename?: string): Part =>
  ({
    type: 'file',
    mediaType: 'image/png',
    url,
    ...(filename === undefined ? {} : { filename }),
  }) as Part;

export const assistantStep = (id: string, ...parts: Part[]): UIMessage => ({
  id,
  role: 'assistant',
  parts,
});

/** The urls of every `file` part (an `image` or a `file`) in a model message, in order. */
export function fileUrls(message: ModelMessage | undefined): string[] {
  const content = message?.content;
  if (typeof content === 'string' || content === undefined) return [];
  return content.flatMap((part) => {
    if (part.type !== 'file') return [];
    const data = part.data as { type: string; url?: URL };
    return data.type === 'url' && data.url ? [data.url.toString()] : [];
  });
}
