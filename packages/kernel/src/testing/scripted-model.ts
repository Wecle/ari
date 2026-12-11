import type { ModelPort, ModelRequest, ModelStreamEvent, Usage } from '../model-port';

export type Script =
  | ModelStreamEvent[]
  | ((req: ModelRequest) => ModelStreamEvent[] | AsyncIterable<ModelStreamEvent>);

export interface ScriptedModel extends ModelPort {
  /** Every request the kernel made, in order. */
  requests: ModelRequest[];
}

/** A ModelPort that answers each call with the next prepared script; no real model is called. */
export function scriptedModel(scripts: Script[]): ScriptedModel {
  const requests: ModelRequest[] = [];
  return {
    requests,
    stream(req) {
      requests.push(req);
      const script = scripts[requests.length - 1];
      if (script === undefined) throw new Error(`No script for model call #${requests.length}`);
      const events = typeof script === 'function' ? script(req) : script;
      return Array.isArray(events) ? iterate(events) : events;
    },
  };
}

async function* iterate(events: ModelStreamEvent[]): AsyncGenerator<ModelStreamEvent> {
  for (const event of events) yield event;
}

/** A stream that never produces anything and ignores the abort signal. */
export function hangingStream(): AsyncIterable<ModelStreamEvent> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: () => new Promise<IteratorResult<ModelStreamEvent>>(() => {}),
      return: async () => ({ done: true, value: undefined }),
    }),
  };
}

/** Emits `events`, then hangs. */
export async function* thenHang(events: ModelStreamEvent[]): AsyncGenerator<ModelStreamEvent> {
  for (const event of events) yield event;
  await new Promise(() => {});
}

export const usage = (inputTokens = 10, outputTokens = 5): Usage => ({
  inputTokens,
  outputTokens,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
});

export const say = (text: string, id = 't0'): ModelStreamEvent => ({
  type: 'text-delta',
  id,
  text,
});

export const think = (text: string, id = 'r0'): ModelStreamEvent => ({
  type: 'reasoning-delta',
  id,
  text,
});

export const call = (
  toolCallId: string,
  toolName: string,
  input: unknown = {},
): ModelStreamEvent => ({
  type: 'tool-call',
  toolCallId,
  toolName,
  input,
});

export const finish = (
  finishReason: Extract<ModelStreamEvent, { type: 'finish' }>['finishReason'] = 'stop',
  u: Usage = usage(),
): ModelStreamEvent => ({ type: 'finish', finishReason, usage: u });
