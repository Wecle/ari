import type { UIMessage } from 'ai';

type Part = UIMessage['parts'][number];

/** A `data-context` part that is pinned under `key`, as a host would store it. */
export const pinned = (key: string, version: string, text: string): Part => ({
  type: 'data-context',
  data: { text, pin: { key, version } },
});

/** A user message carrying pinned context parts in front of its text. */
export const pinnedUser = (id: string, parts: Part[], body = `q ${id}`): UIMessage => ({
  id,
  role: 'user',
  parts: [...parts, { type: 'text', text: body }],
});

/** A leading `data-compaction` marker as the kernel writes it. */
export const marker = (
  id: string,
  firstKeptMessageId: string,
  pinnedContexts: { key: string; version: string; text: string }[] = [],
  summary = 'S',
): UIMessage => ({
  id,
  role: 'user',
  parts: [
    {
      type: 'data-compaction',
      data: { summary, firstKeptMessageId, activatedTools: [], pinnedContexts },
    },
  ],
});
