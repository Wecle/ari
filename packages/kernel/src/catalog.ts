import { TOOL_SEARCH_TOOL_NAME } from './compaction';
import type { PromptPipe } from './prompt';
import type { SkillProvider } from './skills';
import { LOAD_SKILL_TOOL_NAME } from './skills';
import type { ToolDef } from './tools';

/**
 * The prompt catalogs (design §9.3): `system.session` pipes that list what the model can fetch on
 * demand, by name and one sentence. The host evaluates them once when it creates a session and
 * freezes the text with the system prompt, so they must render the same bytes every time from the
 * same data: no clock, no randomness, and an order that does not depend on the provider's.
 */

const MAX_LINE_CHARS = 100;
const SENTENCE_END = /[。！？；!?;]|\.(?=\s|$)/;

const inline = (text: string) => text.replace(/\s+/g, ' ').trim();

/** The first sentence of `text` on one line, cut at 100 characters. */
export function oneLine(text: string): string {
  const flat = inline(text);
  const end = flat.search(SENTENCE_END);
  const sentence = (end > 0 ? flat.slice(0, end) : flat).trim();
  const chars = Array.from(sentence);
  return chars.length > MAX_LINE_CHARS ? `${chars.slice(0, MAX_LINE_CHARS).join('')}…` : sentence;
}

const byName = (a: { name: string }, b: { name: string }) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

/** Skills the model may load, by name. Nothing when there are none. */
export function skillCatalogPipe<TCtx>(skills: SkillProvider<TCtx>): PromptPipe<TCtx> {
  return {
    id: 'skill-catalog',
    render(ctx) {
      const entries = skills
        .list(ctx)
        .filter((skill) => skill.modelInvocable)
        .sort(byName);
      if (entries.length === 0) return null;
      return [
        `可用技能（需要时用 ${LOAD_SKILL_TOOL_NAME} 按名称加载正文）：`,
        ...entries.map((skill) => `- ${inline(skill.name)}：${oneLine(skill.description)}`),
      ].join('\n');
    },
  };
}

/** Deferred tools, by name; their schemas stay out of the request until `tool_search` loads them. */
export function toolCatalogPipe<TCtx>(tools: readonly ToolDef<TCtx>[]): PromptPipe<TCtx> {
  return {
    id: 'tool-catalog',
    render() {
      const entries = tools.filter((tool) => tool.exposure === 'deferred');
      if (entries.length === 0) return null;
      return [
        `以下工具的定义未随请求提供，需要时先调用 ${TOOL_SEARCH_TOOL_NAME}（按名称或关键词）加载，加载后的下一步才能调用：`,
        ...entries.map((tool) => `- ${inline(tool.name)}：${oneLine(tool.description)}`),
      ].join('\n');
    },
  };
}
