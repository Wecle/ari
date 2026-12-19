import type { UIMessage } from 'ai';
import { activatedToolsInView, TOOL_SEARCH_TOOL_NAME } from './compaction';
import {
  LOAD_SKILL_TOOL_NAME,
  loadSkillTool,
  READ_SKILL_REFERENCE_TOOL_NAME,
  readSkillReferenceTool,
  type SkillMeta,
  type SkillProvider,
  skillNamesInView,
} from './skills';
import { toolSearchTool } from './tool-search';
import type { ToolDef } from './tools';

/** Names the kernel adds tools under; a profile may not use them. */
export const RESERVED_TOOL_NAMES: readonly string[] = [
  TOOL_SEARCH_TOOL_NAME,
  LOAD_SKILL_TOOL_NAME,
  READ_SKILL_REFERENCE_TOOL_NAME,
];

export interface ToolPlan<TCtx> {
  /** Every tool that can appear in a request this Turn. */
  all: Map<string, ToolDef<TCtx>>;
  /**
   * What a step shows by default, given the history it will be shown: the `always` tools in profile
   * order, the kernel's own tools, the deferred tools `allowedTools` names, then the other deferred
   * tools the history activated, in order of activation, then the `skill` tools a skill in use names,
   * in profile order. New tools only join at the end, so the request keeps its prefix as they do.
   */
  visible(view: UIMessage[]): Map<string, ToolDef<TCtx>>;
  /**
   * Deferred tools in reach that are not shown (no history activated them, `allowedTools` does not
   * name them), when `tool_search` is among the tools
   * the step shows (`visible`): calling one means loading it first. `shown` is what `visible()`
   * returned for the step; `stepTools` is that after `prepareStep` narrowed it.
   */
  notLoaded(
    shown: ReadonlyMap<string, ToolDef<TCtx>>,
    stepTools: ReadonlyMap<string, ToolDef<TCtx>>,
  ): Set<string>;
  /**
   * Deferred tools the history has activated but `prepareStep` took out of this step: loading
   * them again would change nothing, they are back when the step is no longer narrowed.
   */
  hiddenThisStep(
    shown: ReadonlyMap<string, ToolDef<TCtx>>,
    stepTools: ReadonlyMap<string, ToolDef<TCtx>>,
  ): Set<string>;
}

/**
 * Who overrides whom, from the weakest to the strongest limit:
 * 1. `tools` (the profile's, minus what a headless run cannot use);
 * 2. `allowedTools` of the skill the user picked: a hard filter on all of it, the kernel's tools
 *    and activated ones included. A skill that sets none leaves it open (`null`);
 * 3. the history: it activates deferred tools, but only among those step 2 lets through;
 * 4. `prepareStep` narrows the result for one step, and can never widen it (the run loop checks).
 * A `skill` tool is shown only while a skill that lists it in `tools` is in use: picked this Turn, or its body is in
 * the history (a `load_skill` result, an explicit-skill notice). `allowedTools` still has the last word on it.
 * `read_skill_reference` is added when any skill has references; a picked skill that has references
 * allows it even if its `allowedTools` does not name it.
 * A deferred tool that `allowedTools` names is visible from the first step, with no `tool_search`
 * (the skill's author listed it on purpose); one it does not name is out of reach, however it is
 * asked for. Without `allowedTools` deferred tools stay deferred until the history activates them.
 */
export function planTools<TCtx>(args: {
  tools: ReadonlyMap<string, ToolDef<TCtx>>;
  skills: SkillProvider<TCtx> | undefined;
  ctx: TCtx;
  allowedTools: readonly string[] | null;
  /** The skills the user picked this Turn. */
  explicitSkills?: readonly Pick<SkillMeta, 'tools' | 'references'>[];
  /** The skills the host switched on by default: their host tools show from the first step, but they never narrow. */
  defaultSkills?: readonly Pick<SkillMeta, 'tools'>[];
}): ToolPlan<TCtx> {
  const allowed = args.allowedTools === null ? null : new Set(args.allowedTools);
  const permits = (name: string) => allowed === null || allowed.has(name);
  const explicit = args.explicitSkills ?? [];
  const configured = [...args.tools.values()].filter((tool) => permits(tool.name));
  const always = configured.filter((tool) => tool.exposure === 'always');
  const pool = new Map(
    configured.filter((tool) => tool.exposure === 'deferred').map((tool) => [tool.name, tool]),
  );

  // With a list, every deferred tool that got through the filter was named in it.
  const named = allowed === null ? [] : [...pool.values()];
  const skillTools = configured.filter((tool) => tool.exposure === 'skill');

  // The provider is asked at most once, and only when something here depends on it.
  let listed: SkillMeta[] | undefined;
  const metas = () => {
    listed ??= args.skills?.list(args.ctx) ?? [];
    return listed;
  };

  const kernel: ToolDef<TCtx>[] = [];
  if (pool.size > 0 && permits(TOOL_SEARCH_TOOL_NAME))
    kernel.push(toolSearchTool([...pool.values()], always));
  if (
    args.skills &&
    permits(LOAD_SKILL_TOOL_NAME) &&
    metas().some((skill) => skill.modelInvocable)
  ) {
    kernel.push(loadSkillTool(args.skills));
  }
  if (
    args.skills &&
    (permits(READ_SKILL_REFERENCE_TOOL_NAME) ||
      explicit.some((skill) => skill.references?.length)) &&
    metas().some((skill) => skill.references?.length)
  ) {
    kernel.push(readSkillReferenceTool(args.skills));
  }

  const all = new Map<string, ToolDef<TCtx>>(
    [...always, ...kernel, ...pool.values(), ...skillTools].map((tool) => [tool.name, tool]),
  );
  return {
    all,
    visible(view) {
      const visible = new Map<string, ToolDef<TCtx>>(
        [...always, ...kernel, ...named].map((tool) => [tool.name, tool]),
      );
      for (const name of activatedToolsInView(view)) {
        const tool = pool.get(name);
        if (tool) visible.set(name, tool);
      }
      if (skillTools.length > 0) {
        const inUse = new Set(
          [...explicit, ...(args.defaultSkills ?? [])].flatMap((skill) => skill.tools ?? []),
        );
        for (const name of skillNamesInView(view)) {
          for (const tool of metas().find((skill) => skill.name === name)?.tools ?? [])
            inUse.add(tool);
        }
        for (const tool of skillTools) if (inUse.has(tool.name)) visible.set(tool.name, tool);
      }
      return visible;
    },
    notLoaded(shown, stepTools) {
      if (!stepTools.has(TOOL_SEARCH_TOOL_NAME)) return new Set();
      return new Set([...pool.keys()].filter((name) => !shown.has(name)));
    },
    hiddenThisStep(shown, stepTools) {
      return new Set([...pool.keys()].filter((name) => shown.has(name) && !stepTools.has(name)));
    },
  };
}
