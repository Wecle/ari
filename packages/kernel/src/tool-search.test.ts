import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { toolCatalogPipe } from './catalog';
import { activatedToolsOf } from './compaction';
import type { Ctx } from './testing/harness';
import { capResult, DEFAULT_MAX_RESULT_CHARS } from './tool-exec';
import { MAX_SEARCH_RESULTS, searchTools, toolSearchTool } from './tool-search';
import type { ToolCallCtx, ToolDef } from './tools';

const tool = (
  name: string,
  description = 'x',
  extra: Partial<ToolDef<Ctx>> = {},
): ToolDef<Ctx> => ({
  name,
  description,
  inputSchema: z.object({}),
  exposure: 'deferred',
  ...extra,
});

const names = (tools: readonly ToolDef<Ctx>[]) => tools.map((t) => t.name);

describe('searchTools', () => {
  it('ranks an exact name over a prefix over a substring', () => {
    const pool = [tool('search_canvas'), tool('canvas_search'), tool('canvas'), tool('other')];
    expect(names(searchTools(pool, 'canvas'))).toEqual([
      'canvas',
      'canvas_search',
      'search_canvas',
    ]);
  });

  it('does not depend on case, and keeps declared order for equal scores', () => {
    const pool = [tool('beta_node'), tool('alpha_node')];
    expect(names(searchTools(pool, 'NODE'))).toEqual(['beta_node', 'alpha_node']);
    expect(names(searchTools(pool, 'Alpha_Node'))[0]).toBe('alpha_node');
  });

  it('matches names, descriptions and search hints, and nothing else', () => {
    const pool = [
      tool('a', 'finds the weather forecast'),
      tool('b', 'nothing relevant', { searchHints: ['weather'] }),
      tool('c', 'nothing relevant', { inputSchema: z.object({ weather: z.string() }) }),
      tool('weather_now'),
    ];
    expect(names(searchTools(pool, 'weather')).sort()).toEqual(['a', 'b', 'weather_now']);
  });

  it('ranks a name hit over a hint hit over a description hit', () => {
    const pool = [
      tool('x_desc', 'about zebra'),
      tool('x_hint', 'plain', { searchHints: ['zebra'] }),
      tool('zebra_tool', 'plain'),
    ];
    expect(names(searchTools(pool, 'zebra'))).toEqual(['zebra_tool', 'x_hint', 'x_desc']);
  });

  it('hits Chinese text through character bigrams, without a tokenizer', () => {
    const pool = [
      tool('list_nodes', '按名称查找协作区里的节点'),
      tool('hinted', 'plain', { searchHints: ['查看协作区', '节点列表'] }),
      tool('unrelated', '生成一张图片'),
    ];
    // 查询节点 shares only 节点 with the texts; 查询 and 询节 appear nowhere. A hint outranks a description.
    expect(names(searchTools(pool, '查询节点'))).toEqual(['hinted', 'list_nodes']);
    expect(names(searchTools(pool, '协作区'))).toEqual(['hinted', 'list_nodes']);
    expect(searchTools(pool, '音乐')).toEqual([]);
  });

  it('ranks more shared bigrams higher, and a whole-query substring higher still', () => {
    const pool = [
      tool('one', '搜索节点'),
      tool('two', '读取节点，搜索协作区'),
      tool('both', '搜索协作区节点'),
    ];
    expect(names(searchTools(pool, '搜索协作区节点'))[0]).toBe('both');
  });

  it('treats a one-character Chinese query as a substring', () => {
    const pool = [tool('a', '图片生成'), tool('b', '文字处理')];
    expect(names(searchTools(pool, '图'))).toEqual(['a']);
  });

  it('folds full-width letters and case in the query, as in the texts', () => {
    const pool = [tool('lookup_node', 'x'), tool('other', 'The ＷＥＡＴＨＥＲ report')];
    expect(names(searchTools(pool, 'ＬＯＯＫＵＰ'))).toEqual(['lookup_node']);
    expect(names(searchTools(pool, 'ＬＯＯＫＵＰ＿ＮＯＤＥ'))).toEqual(['lookup_node']);
    expect(names(searchTools(pool, 'weather'))).toEqual(['other']);
    expect(names(searchTools(pool, 'ＷEATHER'))).toEqual(['other']);
  });

  it('mixes Latin words and Chinese in one query', () => {
    const pool = [tool('render_video', '渲染视频'), tool('render_image', '渲染图片')];
    expect(names(searchTools(pool, 'render 视频'))[0]).toBe('render_video');
  });

  it('finds nothing for a query that is only punctuation, or one Latin letter or digit', () => {
    const pool = [
      tool('lookup_node', 'Find a node: by name, e.g. "x-1". 按名称查找节点'),
      tool('render_card', 'Render: a card_with_e'),
    ];
    for (const weak of ['_', 'e', ':', '1', '__', '::', '...', '- _ -', '。', 'e_', ':e', 'e e']) {
      expect(names(searchTools(pool, weak)), `query ${JSON.stringify(weak)}`).toEqual([]);
    }
  });

  it('does not let a one-letter word of a longer query match by itself', () => {
    const pool = [tool('a_tool', 'x'), tool('zebra', 'plain'), tool('other', 'e e e')];
    // "q" and "e" alone would hit every name with those letters.
    expect(names(searchTools(pool, 'zebra e'))).toEqual(['zebra']);
    expect(names(searchTools(pool, 'q e'))).toEqual([]);
  });

  it('still finds a two-character Latin query, a digit pair and a single Han character', () => {
    const pool = [tool('ui_kit', 'x'), tool('v2_api', 'x'), tool('other', '图片生成')];
    expect(names(searchTools(pool, 'ui'))).toEqual(['ui_kit']);
    expect(names(searchTools(pool, 'v2'))).toEqual(['v2_api']);
    expect(names(searchTools(pool, '图'))).toEqual(['other']);
    expect(names(searchTools(pool, '_api'))).toEqual(['v2_api']);
  });

  it('finds nothing for a blank query', () => {
    expect(searchTools([tool('a')], '   ')).toEqual([]);
    expect(searchTools([tool('a')], '')).toEqual([]);
  });
});

describe('the tool_search tool', () => {
  const callCtx = (): ToolCallCtx<Ctx> => ({
    ctx: { tag: 'ctx' },
    signal: new AbortController().signal,
    toolCallId: 'c1',
    report() {},
  });
  const search = async (pool: ToolDef<Ctx>[], input: unknown) => {
    const def = toolSearchTool(pool);
    const parsed = def.inputSchema.parse(input);
    return def.execute?.(parsed, callCtx());
  };
  const parse = (content: string | undefined) =>
    JSON.parse(content ?? 'null') as {
      activated: string[];
      matches: { name: string; description: string }[];
      notFound?: string[];
    };

  const pool = [
    tool('lookup_node', '按名称查找节点。返回节点的详细信息'),
    tool('lookup_edge', 'Find an edge. Returns its endpoints'),
    tool('render_card', '渲染结果卡片', { searchHints: ['卡片'] }),
  ];

  it('is an always-exposed, read-only tool named tool_search', () => {
    const def = toolSearchTool(pool);
    expect(def).toMatchObject({ name: 'tool_search', exposure: 'always', concurrency: 'parallel' });
    expect(def.interactive).toBeUndefined();
  });

  it('returns { activated } for a query, with names and one-sentence descriptions', async () => {
    const result = await search(pool, { query: 'lookup' });
    expect(result?.isError).toBeUndefined();
    const body = parse(result?.content);
    expect(body.activated).toEqual(['lookup_node', 'lookup_edge']);
    expect(body.matches).toEqual([
      { name: 'lookup_node', description: '按名称查找节点' },
      { name: 'lookup_edge', description: 'Find an edge' },
    ]);
  });

  it('is read back by the kernel in every shape the design allows', async () => {
    const result = await search(pool, { query: 'lookup' });
    const content = result?.content ?? '';
    const expected = ['lookup_node', 'lookup_edge'];
    expect(activatedToolsOf(content)).toEqual(expected);
    expect(activatedToolsOf(JSON.parse(content))).toEqual(expected);
    expect(activatedToolsOf(`找到：\n${content}\n完毕`)).toEqual(expected);
    expect(activatedToolsOf([{ type: 'text', text: content }])).toEqual(expected);
  });

  it('activates exact names, in the order asked, and reports the ones it does not know', async () => {
    const body = parse(
      (await search(pool, { names: ['render_card', 'ghost', 'lookup_edge'] }))?.content,
    );
    expect(body.activated).toEqual(['render_card', 'lookup_edge']);
    expect(body.notFound).toEqual(['ghost']);
  });

  it('matches names the way a query does: case and full-width forms count, and the real name comes back', async () => {
    const body = parse(
      (await search(pool, { names: ['RENDER_Card', 'ＬＯＯＫＵＰ＿ＥＤＧＥ', 'ghost'] }))?.content,
    );
    expect(body.activated).toEqual(['render_card', 'lookup_edge']);
    expect(body.matches.map((m) => m.name)).toEqual(['render_card', 'lookup_edge']);
    expect(body.notFound).toEqual(['ghost']);
  });

  it('prefers the exact spelling when two tools differ only in case', async () => {
    const twins = [tool('Fetch'), tool('fetch')];
    expect(parse((await search(twins, { names: ['fetch'] }))?.content).activated).toEqual([
      'fetch',
    ]);
    expect(parse((await search(twins, { names: ['FETCH'] }))?.content).activated).toEqual([
      'Fetch',
    ]);
  });

  it('activates a tool once when two names point at it', async () => {
    const body = parse(
      (await search(pool, { names: ['render_card', 'RENDER_CARD', 'render_card'] }))?.content,
    );
    expect(body.activated).toEqual(['render_card']);
    expect(body.matches).toHaveLength(1);
    expect(body.notFound).toBeUndefined();
  });

  it('does not repeat a name, known or not', async () => {
    const body = parse(
      (await search(pool, { names: ['render_card', 'render_card', 'ghost', 'ghost'] }))?.content,
    );
    expect(body.activated).toEqual(['render_card']);
    expect(body.matches).toHaveLength(1);
    expect(body.notFound).toEqual(['ghost']);
  });

  it('puts the names first, then the query hits, without repeating a tool', async () => {
    const body = parse((await search(pool, { names: ['lookup_edge'], query: 'lookup' }))?.content);
    expect(body.activated).toEqual(['lookup_edge', 'lookup_node']);
  });

  it('returns at most five tools', async () => {
    const many = Array.from({ length: 8 }, (_, i) => tool(`fetch_${i}`));
    const body = parse((await search(many, { query: 'fetch' }))?.content);
    expect(MAX_SEARCH_RESULTS).toBe(5);
    expect(body.activated).toHaveLength(5);
    expect(body.matches).toHaveLength(5);
  });

  it('refuses more than five names at the schema', () => {
    const def = toolSearchTool(pool);
    const six = Array.from({ length: 6 }, (_, i) => `n${i}`);
    expect(def.inputSchema.safeParse({ names: six }).success).toBe(false);
    expect(def.inputSchema.safeParse({ names: six.slice(0, 5) }).success).toBe(true);
  });

  it('activates nothing, and says so, when nothing matches', async () => {
    const body = parse((await search(pool, { query: 'zzz' }))?.content);
    expect(body).toEqual({ activated: [], matches: [] });
  });

  it('is an error result when it is given neither a query nor names', async () => {
    for (const input of [{}, { query: '  ' }, { names: [] }]) {
      const result = await search(pool, input);
      expect(result?.isError).toBe(true);
      expect(activatedToolsOf(result?.content)).toEqual([]);
    }
  });

  it('quotes a hostile name back short, so the result is never cut and the hits still activate', async () => {
    const huge = 'ж\u0001'.repeat(10_000);
    const result = await search(pool, { names: [huge, 'ghost'], query: 'lookup' });
    const content = result?.content ?? '';
    expect(content.length).toBeLessThan(DEFAULT_MAX_RESULT_CHARS / 4);
    expect(capResult(content, DEFAULT_MAX_RESULT_CHARS)).toBe(content);
    expect(() => JSON.parse(content)).not.toThrow();
    const body = parse(content);
    expect(body.activated).toEqual(['lookup_node', 'lookup_edge']);
    expect(activatedToolsOf(content)).toEqual(['lookup_node', 'lookup_edge']);
    expect(body.notFound).toHaveLength(2);
    expect(body.notFound?.[0]?.startsWith('ж')).toBe(true);
    expect(Array.from(body.notFound?.[0] ?? '').length).toBeLessThanOrEqual(41);
    expect(body.notFound?.[1]).toBe('ghost');
  });

  it('echoes at most five unknown names, whatever it is called with', async () => {
    const def = toolSearchTool(pool);
    const result = await def.execute?.(
      { names: Array.from({ length: 50 }, (_, i) => `ghost_${i}`) },
      callCtx(),
    );
    expect(parse(result?.content).notFound).toHaveLength(MAX_SEARCH_RESULTS);
  });

  it('activates nothing for a weak query, and says nothing is found', async () => {
    for (const weak of ['_', 'e', ':']) {
      const body = parse((await search(pool, { query: weak }))?.content);
      expect(body, `query ${weak}`).toEqual({ activated: [], matches: [] });
    }
  });

  it('only knows the tools of its pool', async () => {
    const body = parse((await search([tool('only_one')], { query: 'lookup' }))?.content);
    expect(body.activated).toEqual([]);
  });

  it('recognizes already-loaded always tools by name in matches without reporting notFound or re-activating them', async () => {
    const alwaysTools = [
      tool('analyze_video', '让专门的视频模型分析视频。详细说明', { exposure: 'always' }),
    ];
    const def = toolSearchTool(pool, alwaysTools);
    const single = parse(
      (await def.execute?.(def.inputSchema.parse({ names: ['analyze_video'] }), callCtx()))
        ?.content,
    );
    expect(single).toEqual({
      activated: [],
      matches: [{ name: 'analyze_video', description: '让专门的视频模型分析视频' }],
    });

    const batched = parse(
      (
        await def.execute?.(
          def.inputSchema.parse({ names: ['ANALYZE_VIDEO', 'render_card', 'ghost'] }),
          callCtx(),
        )
      )?.content,
    );
    expect(batched.activated).toEqual(['render_card']);
    expect(batched.matches.map((m) => m.name)).toEqual(['analyze_video', 'render_card']);
    expect(batched.notFound).toEqual(['ghost']);

    // Keyword search stays scoped to deferred pool so already-loaded tools never consume result slots.
    const byQuery = parse(
      (await def.execute?.(def.inputSchema.parse({ query: 'analyze_video' }), callCtx()))?.content,
    );
    expect(byQuery).toEqual({ activated: [], matches: [] });
  });
});

describe('the deferred tool catalog pipe', () => {
  const tools = [
    tool('lookup_node', '按名称查找节点。返回节点的详细信息\n第二行不该出现'),
    tool('always_on', '常驻', { exposure: 'always' }),
    tool('render_card', 'Render a card.  It has   odd\twhitespace'),
  ];

  it('lists the deferred tools by name and one sentence, and nothing of their schemas', () => {
    const text = toolCatalogPipe(tools).render({ tag: 'a' });
    expect(text).toContain('tool_search');
    expect(text).toContain('- lookup_node：按名称查找节点');
    expect(text).toContain('- render_card：Render a card');
    expect(text).not.toContain('always_on');
    expect(text).not.toContain('详细信息');
    expect(text).not.toContain('第二行');
    expect(text).not.toContain('odd');
  });

  it('cuts a long description and keeps a short name line', () => {
    const long = tool('wordy', '很'.repeat(300));
    const line = (toolCatalogPipe([long]).render({ tag: 'a' }) ?? '').split('\n').at(-1) ?? '';
    expect(line.startsWith('- wordy：')).toBe(true);
    expect(Array.from(line).length).toBeLessThan(130);
    expect(line.endsWith('…')).toBe(true);
  });

  it('disappears when no tool is deferred', () => {
    expect(toolCatalogPipe([tools[1] as ToolDef<Ctx>]).render({ tag: 'a' })).toBeNull();
    expect(toolCatalogPipe([]).render({ tag: 'a' })).toBeNull();
  });

  it('renders the same bytes every time, whatever the context', () => {
    const pipe = toolCatalogPipe(tools);
    const first = pipe.render({ tag: 'one' });
    expect(pipe.render({ tag: 'two' })).toBe(first);
    expect(pipe.render({ tag: 'one' })).toBe(first);
    expect(pipe.id).toBe('tool-catalog');
  });
});
