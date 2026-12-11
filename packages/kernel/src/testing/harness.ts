import type { UIMessage } from 'ai';
import { z } from 'zod';
import type { Budget } from '../budget';
import type { KernelClock } from '../clock';
import type { AgentEvent, TurnResult } from '../events';
import type { AgentProfile, RunTurnInput } from '../profile';
import { buildSystemPrompt, type PromptConfig } from '../prompt';
import { runTurn } from '../run-turn';
import type { ToolDef } from '../tools';
import { type Script, scriptedModel } from './scripted-model';

export type Ctx = { tag: string };

export const TEST_PROMPT: PromptConfig<Ctx> = {
  system: { static: [{ id: 'identity', render: () => 'You are a test agent.' }] },
};
/** What a host would freeze at session creation from TEST_PROMPT. */
export const TEST_SYSTEM = buildSystemPrompt(TEST_PROMPT, { tag: 'ctx' });

/** Far beyond anything a test does, so only the tests about budgets ever meet a limit. */
export const ROOMY_BUDGET: Budget = {
  maxSteps: 1_000,
  maxToolCalls: 10_000,
  maxTotalTokens: 100_000_000,
  maxWallMs: 86_400_000,
};

export const text = (id: string, role: UIMessage['role'], body: string): UIMessage => ({
  id,
  role,
  parts: [{ type: 'text', text: body }],
});

export const echo: ToolDef<Ctx> = {
  name: 'echo',
  description: 'Echo the input',
  inputSchema: z.object({ q: z.string() }),
  exposure: 'always',
  async execute(input) {
    return { content: `echo:${JSON.stringify(input)}` };
  },
};

export const askUser: ToolDef<Ctx> = {
  name: 'ask_user',
  description: 'Ask the user a question',
  inputSchema: z.object({ question: z.string() }),
  exposure: 'always',
};

export const present: ToolDef<Ctx> = {
  name: 'present',
  description: 'Present a result card',
  inputSchema: z.object({ title: z.string() }),
  exposure: 'always',
  async execute() {
    return { content: 'presented', endTurn: true };
  },
};

export function setup(
  scripts: Script[],
  options: {
    tools?: ToolDef<Ctx>[];
    history?: UIMessage[];
    userMessage?: UIMessage;
    signal?: AbortSignal;
    clock?: KernelClock;
    headless?: boolean;
    parentRunId?: string;
    profile?: Partial<AgentProfile<Ctx>>;
  } = {},
) {
  const model = scriptedModel(scripts);
  let counter = 0;
  const input: RunTurnInput<Ctx> = {
    profile: {
      name: 'test-agent',
      prompt: TEST_PROMPT,
      tools: options.tools ?? [echo, askUser, present],
      model,
      limits: { contextWindowTokens: 64_000, maxOutputTokensPerStep: 4_000 },
      budget: ROOMY_BUDGET,
      generateId: () => `id-${++counter}`,
      ...options.profile,
    },
    ctx: { tag: 'ctx' },
    system: TEST_SYSTEM,
    history: options.history ?? [],
    userMessage: options.userMessage ?? text('u1', 'user', 'hello'),
    signal: options.signal ?? new AbortController().signal,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.headless === undefined ? {} : { headless: options.headless }),
    runId: 'run-1',
    ...(options.parentRunId === undefined ? {} : { parentRunId: options.parentRunId }),
  };
  return { model, input };
}

export async function run(input: RunTurnInput<Ctx>, onEvent?: (event: AgentEvent) => void) {
  const events: AgentEvent[] = [];
  const generator = runTurn(input);
  let next = await generator.next();
  while (!next.done) {
    events.push(next.value);
    onEvent?.(next.value);
    next = await generator.next();
  }
  return { events, result: next.value as TurnResult };
}

export const types = (events: AgentEvent[]) => events.map((e) => e.type);
export const transitions = (events: AgentEvent[]) =>
  events.flatMap((e) => (e.type === 'step_start' ? [e.transition] : []));
export const stepEnds = (events: AgentEvent[]) =>
  events.filter((e): e is Extract<AgentEvent, { type: 'step_end' }> => e.type === 'step_end');
