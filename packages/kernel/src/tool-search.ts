import { z } from 'zod';
import { oneLine } from './catalog';
import { TOOL_SEARCH_TOOL_NAME } from './compaction';
import { shownName } from './skills';
import type { ToolDef } from './tools';

/** Most tools one `tool_search` call returns, and activates (design §5.3). */
export const MAX_SEARCH_RESULTS = 5;

// Score weights: a name beats a hint beats a description, and within the name exact > prefix >
// substring. A Chinese query has no word boundaries, so it is cut into overlapping pairs of
// characters (a lone character stays alone) and each pair found in a text counts; no tokenizer.
const NAME = { exact: 1000, prefix: 600, substring: 300, word: [100, 60, 30], gram: 25 } as const;
const HINT = { whole: 120, word: 40, gram: 25 } as const;
const DESCRIPTION = { whole: 40, word: 10, gram: 6 } as const;

/** The weakest hit that counts: one shared character pair in a description (`DESCRIPTION.gram`). */
const MIN_SCORE = DESCRIPTION.gram;

const normalize = (text: string) => text.normalize('NFKC').toLowerCase();

/**
 * A query that can say something: a Han character (one is a word), or a run of two letters or
 * digits. Punctuation, whitespace and lone Latin letters match nearly every name and description,
 * and would load tools the model did not ask for.
 */
const isMeaningful = (whole: string) => /\p{Script=Han}|[\p{L}\p{N}]{2}/u.test(whole);

interface ParsedQuery {
  whole: string;
  /** Latin words and digit runs of two or more characters. */
  words: string[];
  /** Overlapping Han character pairs; a run of one character is itself. */
  grams: string[];
}

function parseQuery(raw: string): ParsedQuery {
  const whole = normalize(raw).replace(/\s+/g, ' ').trim();
  const grams = new Set<string>();
  for (const run of whole.match(/\p{Script=Han}+/gu) ?? []) {
    const chars = Array.from(run);
    if (chars.length === 1) grams.add(run);
    for (let i = 0; i + 1 < chars.length; i++) grams.add(`${chars[i]}${chars[i + 1]}`);
  }
  return { whole, words: [...new Set(whole.match(/[a-z0-9]{2,}/g) ?? [])], grams: [...grams] };
}

function nameScore(name: string, q: ParsedQuery): number {
  if (name === q.whole) return NAME.exact;
  if (name.startsWith(q.whole)) return NAME.prefix;
  if (name.includes(q.whole)) return NAME.substring;
  let score = q.grams.filter((gram) => name.includes(gram)).length * NAME.gram;
  for (const word of q.words) {
    if (name === word) score += NAME.word[0];
    else if (name.startsWith(word)) score += NAME.word[1];
    else if (name.includes(word)) score += NAME.word[2];
  }
  return score;
}

function textScore(text: string, q: ParsedQuery, w: typeof HINT | typeof DESCRIPTION): number {
  return (
    (text.includes(q.whole) ? w.whole : 0) +
    q.words.filter((word) => text.includes(word)).length * w.word +
    q.grams.filter((gram) => text.includes(gram)).length * w.gram
  );
}

/**
 * The tools of `tools` that match `query` on name, search hints or description, best first; equal
 * scores keep the order of `tools`. A blank query, or one with nothing in it to search for
 * (`isMeaningful`), matches nothing.
 */
export function searchTools<TCtx>(tools: readonly ToolDef<TCtx>[], query: string): ToolDef<TCtx>[] {
  const q = parseQuery(query);
  if (!isMeaningful(q.whole)) return [];
  return tools
    .map((tool, index) => ({
      tool,
      index,
      score:
        nameScore(normalize(tool.name), q) +
        textScore(normalize((tool.searchHints ?? []).join('\n')), q, HINT) +
        textScore(normalize(tool.description), q, DESCRIPTION),
    }))
    .filter((hit) => hit.score >= MIN_SCORE)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((hit) => hit.tool);
}

/**
 * The `tool_search` tool over `pool`, the deferred tools this Turn may use. Its result is the JSON
 * `{ activated, matches, notFound? }`: `activated` is what the kernel reads back from the history
 * to show those tools' schemas from the next step on (`activatedToolsOf`); `matches` is for the
 * model to read. `notFound` quotes what the model sent, so it is cut to a few short names: the
 * answer must stay far below the result cap, which would cut the JSON and lose `activated`.
 */
export function toolSearchTool<TCtx>(
  pool: readonly ToolDef<TCtx>[],
  alreadyLoaded: readonly ToolDef<TCtx>[] = [],
): ToolDef<TCtx> {
  // A name is matched like a query: exact spelling first, then NFKC and case folded.
  const indexByName = (tools: readonly ToolDef<TCtx>[]) => {
    const exact = new Map(tools.map((tool) => [tool.name, tool]));
    const normalized = new Map<string, ToolDef<TCtx>>();
    for (const tool of tools) {
      const key = normalize(tool.name);
      if (!normalized.has(key)) normalized.set(key, tool);
    }
    return { exact, normalized };
  };
  const poolIndex = indexByName(pool);
  const loadedIndex = indexByName(alreadyLoaded);
  return {
    name: TOOL_SEARCH_TOOL_NAME,
    description: `按名称或关键词查找尚未加载的工具并加载它们（最多 ${MAX_SEARCH_RESULTS} 个）。可加载的工具见系统提示里的工具目录。加载后，这些工具的完整定义从下一步起可用。query 是关键词，names 是准确的工具名，两者可以同时给。`,
    inputSchema: z.object({
      query: z.string().optional(),
      names: z.array(z.string()).max(MAX_SEARCH_RESULTS).optional(),
    }),
    exposure: 'always',
    concurrency: 'parallel',
    async execute(input) {
      const { query, names } = input as { query?: string; names?: string[] };
      const wanted = [...new Set(names ?? [])];
      const keywords = query?.trim() ?? '';
      if (wanted.length === 0 && keywords === '') {
        return { content: '请提供 query（关键词）或 names（工具名）', isError: true };
      }
      const activated: ToolDef<TCtx>[] = [];
      const matches: ToolDef<TCtx>[] = [];
      const notFound: string[] = [];
      for (const name of wanted) {
        const norm = normalize(name);
        const poolTool = poolIndex.exact.get(name) ?? poolIndex.normalized.get(norm);
        if (poolTool) {
          if (!activated.includes(poolTool)) activated.push(poolTool);
          if (!matches.includes(poolTool)) matches.push(poolTool);
          continue;
        }
        // Tools already exposed as `always` (e.g. promoted from deferred while older threads still have frozen prompts)
        // are recognized as matches without reporting `notFound` or redundantly re-activating them.
        const loadedTool = loadedIndex.exact.get(name) ?? loadedIndex.normalized.get(norm);
        if (loadedTool) {
          if (!matches.includes(loadedTool)) matches.push(loadedTool);
          continue;
        }
        notFound.push(name);
      }
      for (const tool of searchTools(pool, keywords)) {
        if (matches.length >= MAX_SEARCH_RESULTS) break;
        if (!matches.includes(tool)) matches.push(tool);
        if (!activated.includes(tool)) activated.push(tool);
      }
      return {
        content: JSON.stringify({
          activated: activated.map((tool) => tool.name),
          matches: matches.map((tool) => ({
            name: tool.name,
            description: oneLine(tool.description),
          })),
          ...(notFound.length > 0
            ? { notFound: notFound.slice(0, MAX_SEARCH_RESULTS).map(shownName) }
            : {}),
        }),
      };
    },
  };
}
