import type { Skill, SkillProvider } from '../skills';
import type { Ctx } from './harness';

/** A model-invocable skill with a short body; `extra` overrides any field. */
export const skill = (name: string, extra: Partial<Skill> = {}): Skill => ({
  name,
  description: `${name} 的说明。更多细节在正文里`,
  modelInvocable: true,
  content: `# ${name}\n正文`,
  ...extra,
});

export interface SkillCalls {
  list: Ctx[];
  get: { name: string; ctx: Ctx }[];
  readReference: { name: string; path: string; ctx: Ctx }[];
}

/**
 * A SkillProvider over a fixed list that records what it was asked. `references` holds the text of each
 * reference file, keyed `<skill>/<path>`, e.g. `story/references/a.md`.
 */
export function provider(
  skills: Skill[],
  seen: SkillCalls = { list: [], get: [], readReference: [] },
  references: Record<string, string> = {},
): SkillProvider<Ctx> & { seen: SkillCalls } {
  return {
    seen,
    readReference(name, path, ctx) {
      seen.readReference.push({ name, path, ctx });
      return references[`${name}/${path}`] ?? null;
    },
    list(ctx) {
      seen.list.push(ctx);
      return skills.map(({ content: _content, ...meta }) => meta);
    },
    get(name, ctx) {
      seen.get.push({ name, ctx });
      return skills.find((s) => s.name === name) ?? null;
    },
  };
}
