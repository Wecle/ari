import type { DataContextPart } from './parts';

/**
 * One single-purpose piece of the prompt (design §9.3): it looks at the context and returns a block
 * of text, or null when this block is not needed. `id` is for telemetry and tests only.
 */
export interface PromptPipe<TCtx> {
  id: string;
  render(ctx: TCtx): string | null;
}

export interface PromptConfig<TCtx> {
  system: {
    /** Same bytes for every user and session: it takes no context, so it cannot vary. */
    static: PromptPipe<void>[];
    /** Evaluated once when a session is created, then frozen by the host. No clock, no randomness. */
    session?: PromptPipe<TCtx>[];
  };
  /** Evaluated at the start of every Turn; the result is stored with the user message. */
  turnContext?: PromptPipe<TCtx>[];
}

/** What one pipe contributed. Counts only, never content, so it is safe to report. */
export interface PipeOutput {
  id: string;
  chars: number;
}

export interface RenderedSystemPrompt {
  text: string;
  /** Pipes that produced output, in order. */
  pipes: PipeOutput[];
}

export interface RenderedTurnContext {
  /** Null when no pipe produced output. */
  part: DataContextPart | null;
  pipes: PipeOutput[];
}

const SEPARATOR = '\n\n';

/** A null, empty or blank block disappears entirely, leaving no stray separator. */
function renderPipes(
  pipes: readonly { id: string; render: () => string | null }[],
): RenderedSystemPrompt {
  const blocks: string[] = [];
  const outputs: PipeOutput[] = [];
  for (const pipe of pipes) {
    const block = pipe.render();
    if (block === null || block.trim() === '') continue;
    blocks.push(block);
    outputs.push({ id: pipe.id, chars: block.length });
  }
  return { text: blocks.join(SEPARATOR), pipes: outputs };
}

/** Static pipes first (the cacheable prefix), then session pipes. Deterministic. */
export function renderSystemPrompt<TCtx>(cfg: PromptConfig<TCtx>, ctx: TCtx): RenderedSystemPrompt {
  return renderPipes([
    ...cfg.system.static.map((pipe) => ({ id: pipe.id, render: () => pipe.render(undefined) })),
    ...(cfg.system.session ?? []).map((pipe) => ({ id: pipe.id, render: () => pipe.render(ctx) })),
  ]);
}

export function renderTurnContext<TCtx>(cfg: PromptConfig<TCtx>, ctx: TCtx): RenderedTurnContext {
  const { text, pipes } = renderPipes(
    (cfg.turnContext ?? []).map((pipe) => ({ id: pipe.id, render: () => pipe.render(ctx) })),
  );
  return { part: pipes.length === 0 ? null : { type: 'data-context', data: { text } }, pipes };
}

/** The host calls this once when it creates a session and freezes the result (design §9.3). */
export function buildSystemPrompt<TCtx>(cfg: PromptConfig<TCtx>, ctx: TCtx): string {
  return renderSystemPrompt(cfg, ctx).text;
}

/** The host calls this at the start of each Turn and stores the part with the user message. */
export function buildTurnContext<TCtx>(cfg: PromptConfig<TCtx>, ctx: TCtx): DataContextPart | null {
  return renderTurnContext(cfg, ctx).part;
}
