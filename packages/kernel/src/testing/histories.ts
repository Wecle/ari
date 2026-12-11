import type { ModelMessage, UIMessage } from 'ai';
import type { AgentEvent } from '../events';
import type { ModelRequest, ModelStreamEvent, Usage } from '../model-port';
import { SUMMARY_SECTIONS } from '../summarizer';
import { addUsage, zeroUsage } from '../tokens';
import { finish, say, usage } from './scripted-model';

type Part = UIMessage['parts'][number];

/** `n` tokens as the estimator sees them: ASCII costs a third of a token per character. */
export const tokens = (n: number) => 'a'.repeat(n * 3);

export const SUMMARY = SUMMARY_SECTIONS.map((section) => `## ${section}\n内容：${section}`).join(
  '\n',
);

/** A summarizer script: the summary, then `finish`. */
export const summaryScript = (text = SUMMARY, u = usage(300, 120)): ModelStreamEvent[] => [
  say(text),
  finish('stop', u),
];

export const user = (id: string, text: string, extra: Part[] = []): UIMessage => ({
  id,
  role: 'user',
  parts: [...extra, { type: 'text', text }],
});

export interface ToolRun {
  id: string;
  name?: string;
  input?: unknown;
  output?: unknown;
  error?: string;
}

/** One stored Step: a call with its result in the same message (design §10.4). */
export const step = (
  id: string,
  turnId: string,
  options: { text?: string; reasoning?: string; tools?: ToolRun[] } = {},
): UIMessage => {
  const parts: Part[] = [];
  if (options.reasoning !== undefined) {
    parts.push({
      type: 'reasoning',
      text: options.reasoning,
      state: 'done',
      providerMetadata: { anthropic: { signature: `sig-${id}` } },
    });
  }
  if (options.text !== undefined) parts.push({ type: 'text', text: options.text, state: 'done' });
  for (const tool of options.tools ?? []) {
    const base = {
      type: `tool-${tool.name ?? 'echo'}`,
      toolCallId: tool.id,
      input: tool.input ?? { q: tool.id },
    };
    parts.push(
      (tool.error === undefined
        ? { ...base, state: 'output-available', output: tool.output ?? `result ${tool.id}` }
        : { ...base, state: 'output-error', errorText: tool.error }) as Part,
    );
  }
  return { id, role: 'assistant', metadata: { turnId }, parts };
};

export const notice = (id: string): UIMessage => ({
  id,
  role: 'user',
  parts: [{ type: 'data-notice', data: { kind: 'budget', text: '请尽快收尾' } }],
});

export const withContext = (id: string, context: string, text: string): UIMessage => ({
  id,
  role: 'user',
  parts: [
    { type: 'data-context', data: { text: context } },
    { type: 'text', text },
  ],
});

/** `count` finished Turns (user text, then one assistant text step), each costing about `each` tokens. */
export function turns(count: number, each: number, prefix = 't'): UIMessage[] {
  const messages: UIMessage[] = [];
  for (let i = 1; i <= count; i++) {
    messages.push(user(`${prefix}${i}-u`, `question ${i} ${tokens(each / 2)}`));
    messages.push(
      step(`${prefix}${i}-a`, `${prefix}${i}`, { text: `answer ${i} ${tokens(each / 2)}` }),
    );
  }
  return messages;
}

/** Text of the first `text` parts of a model message. */
export function modelText(message: ModelMessage | undefined): string {
  const content = message?.content;
  if (typeof content === 'string') return content;
  return (content ?? []).flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');
}

/** Tool results as the model got them, by call id. */
export function toolResults(messages: ModelMessage[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const message of messages) {
    if (message.role !== 'tool') continue;
    for (const part of message.content) {
      if (part.type !== 'tool-result') continue;
      const output = part.output as { value?: unknown };
      out[part.toolCallId] =
        typeof output.value === 'string' ? output.value : JSON.stringify(output.value);
    }
  }
  return out;
}

export const hasReasoning = (messages: ModelMessage[]) =>
  messages.some(
    (message) =>
      message.role === 'assistant' &&
      typeof message.content !== 'string' &&
      message.content.some((part) => part.type === 'reasoning'),
  );

/**
 * Every tool call in `messages` has its result in the next message, and no result stands alone:
 * what a provider checks of a request.
 */
export function toolPairsIntact(messages: ModelMessage[]): boolean {
  const called = new Map<string, number>();
  const answered = new Set<string>();
  messages.forEach((message, index) => {
    if (typeof message.content === 'string') return;
    for (const part of message.content) {
      if (part.type === 'tool-call') called.set(part.toolCallId, index);
      if (part.type === 'tool-result') {
        const at = called.get(part.toolCallId);
        if (at === undefined || at !== index - 1) answered.add(`orphan:${part.toolCallId}`);
        else answered.add(part.toolCallId);
      }
    }
  });
  for (const id of called.keys()) if (!answered.has(id)) return false;
  return ![...answered].some((id) => id.startsWith('orphan:'));
}

/** What the provider reported over a Turn: every step_end plus every summary call that finished. */
export function reportedUsage(events: AgentEvent[]): Usage {
  let total = zeroUsage();
  for (const event of events) {
    if (event.type === 'step_end') total = addUsage(total, event.usage);
    if (event.type === 'compaction' && event.level === 'summary' && event.usage) {
      total = addUsage(total, event.usage);
    }
  }
  return total;
}

/** The estimates the `compaction` events carry; `run_end.estimatedUsage` must include them. */
export function estimatedInCompactions(events: AgentEvent[]): Usage {
  let total = zeroUsage();
  for (const event of events) {
    if (event.type === 'compaction' && event.level === 'summary' && event.estimatedUsage) {
      total = addUsage(total, event.estimatedUsage);
    }
  }
  return total;
}

const json = (value: unknown) => JSON.stringify(value);

/**
 * Steps of a Turn (as numbered by `step_start`, counting a retry too) whose request does not
 * start with the messages of the one before, although nothing was compacted in between. A
 * request that extends the last one is what keeps the provider's prompt cache and the thinking
 * signatures valid.
 */
export function brokenPrefixes(requests: ModelRequest[], events: AgentEvent[]): number[] {
  const broken: number[] = [];
  let index = -1;
  let changed = false;
  for (const event of events) {
    if (
      event.type === 'compaction' &&
      (event.level === 'clear_old_results' ||
        (event.level === 'summary' && event.status === 'applied'))
    ) {
      changed = true;
    }
    if (event.type !== 'step_start') continue;
    index += 1;
    const previous = requests[index - 1];
    const current = requests[index];
    if (index > 0 && !changed && previous && current) {
      const extends_ =
        previous.messages.length <= current.messages.length &&
        previous.messages.every((message, i) => json(message) === json(current.messages[i]));
      if (!extends_) broken.push(index);
    }
    changed = false;
  }
  return broken;
}
