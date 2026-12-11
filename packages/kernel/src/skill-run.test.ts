import type { UIMessage } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { CLEARED_RESULT } from './compaction';
import type { AgentEvent } from './events';
import type { Hooks } from './hooks';
import { assertValidHistory } from './messages';
import { type CompactionData, compactionDataSchema, noticeDataSchema } from './parts';
import { MAX_SKILL_CHARS, type SkillProvider } from './skills';
import { type Ctx, echo, run, setup, stepEnds, text } from './testing/harness';
import {
  modelText,
  SUMMARY,
  step,
  summaryScript,
  tokens,
  toolResults,
  turns,
  user,
} from './testing/histories';
import { recordingTelemetry } from './testing/recording-telemetry';
import { call, finish, type Script, say, scriptedModel, usage } from './testing/scripted-model';
import { provider, skill } from './testing/skills';
import type { ToolDef } from './tools';

const deferred = (name: string, description: string, extra: Partial<ToolDef<Ctx>> = {}) =>
  ({
    name,
    description,
    inputSchema: z.object({ q: z.string().optional() }),
    exposure: 'deferred',
    async execute() {
      return { content: `ran:${name}` };
    },
    ...extra,
  }) satisfies ToolDef<Ctx>;

const lookup = deferred('lookup_node', '按名称查找节点');
const render = deferred('render_card', '渲染结果卡片', { searchHints: ['卡片'] });
const ask = { ...echo, name: 'ask_user' } satisfies ToolDef<Ctx>;

const searchCall = (id: string, input: unknown) => call(id, 'tool_search', input);
const searchOutput = (...activated: string[]) => JSON.stringify({ activated, matches: [] });
const toolNames = (request: { tools: { name: string }[] } | undefined) =>
  (request?.tools ?? []).map((t) => t.name);

const done = (): Script => [say('done'), finish()];

function build(
  scripts: Script[],
  options: {
    tools?: ToolDef<Ctx>[];
    skills?: SkillProvider<Ctx>;
    explicitSkill?: string;
    explicitSkills?: string[];
    history?: UIMessage[];
    headless?: boolean;
    hooks?: Hooks<Ctx>;
    profile?: Record<string, unknown>;
  } = {},
) {
  const built = setup(scripts, {
    tools: options.tools ?? [echo, lookup, render],
    ...(options.history ? { history: options.history } : {}),
    ...(options.headless === undefined ? {} : { headless: options.headless }),
    profile: {
      ...(options.skills ? { skills: options.skills } : {}),
      ...(options.hooks ? { hooks: options.hooks } : {}),
      ...options.profile,
    },
  });
  if (options.explicitSkill !== undefined) built.input.explicitSkills = [options.explicitSkill];
  if (options.explicitSkills !== undefined) built.input.explicitSkills = options.explicitSkills;
  return built;
}

const only = <T extends AgentEvent['type']>(events: AgentEvent[], type: T) =>
  events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type);

const resultOf = (events: AgentEvent[], toolCallId: string) =>
  only(events, 'tool_result').find((e) => e.toolCallId === toolCallId);

describe('which tools the kernel adds', () => {
  it('adds nothing when no tool is deferred and there are no skills', async () => {
    const { model, input } = build([done()], { tools: [echo, ask] });
    await run(input);
    expect(toolNames(model.requests[0])).toEqual(['echo', 'ask_user']);
  });

  it('adds tool_search after the profile tools when a tool is deferred, and keeps that tool out', async () => {
    const { model, input } = build([done()]);
    await run(input);
    expect(toolNames(model.requests[0])).toEqual(['echo', 'tool_search']);
  });

  it('adds load_skill only when the provider has a skill the model may load', async () => {
    const withSkill = build([done()], { tools: [echo], skills: provider([skill('story')]) });
    await run(withSkill.input);
    expect(toolNames(withSkill.model.requests[0])).toEqual(['echo', 'load_skill']);

    const userOnly = build([done()], {
      tools: [echo],
      skills: provider([skill('story', { modelInvocable: false })]),
    });
    await run(userOnly.input);
    expect(toolNames(userOnly.model.requests[0])).toEqual(['echo']);

    const none = build([done()], { tools: [echo], skills: provider([]) });
    await run(none.input);
    expect(toolNames(none.model.requests[0])).toEqual(['echo']);
  });

  it('adds both, tool_search first', async () => {
    const { model, input } = build([done()], { skills: provider([skill('story')]) });
    await run(input);
    expect(toolNames(model.requests[0])).toEqual(['echo', 'tool_search', 'load_skill']);
  });

  it('asks the provider for its list with the host context', async () => {
    const skills = provider([skill('story')]);
    const { input } = build([done()], { skills });
    await run(input);
    expect(skills.seen.list).toEqual([{ tag: 'ctx' }]);
  });

  it.each(['tool_search', 'load_skill'])(
    'refuses a profile that defines %s itself',
    async (name) => {
      const { model, input } = build([done()], { tools: [echo, { ...echo, name }] });
      const { result } = await run(input);
      expect(result.end).toMatchObject({ reason: 'error', code: 'invalid_config' });
      expect(model.requests).toHaveLength(0);
    },
  );

  it('has no tool_search when every deferred tool needs a user and the run is headless', async () => {
    const needsUser = deferred('confirm', '问用户', { interactive: true });
    const { model, input } = build([done()], { tools: [echo, needsUser], headless: true });
    await run(input);
    expect(toolNames(model.requests[0])).toEqual(['echo']);
  });
});

describe('activation from tool_search', () => {
  it('shows an activated tool from the next step on, never earlier', async () => {
    const { model, input } = build([
      [searchCall('s1', { query: 'lookup' }), finish('tool-calls')],
      [call('c2', 'lookup_node', { q: 'x' }), finish('tool-calls')],
      done(),
    ]);
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(toolNames(model.requests[0])).toEqual(['echo', 'tool_search']);
    expect(toolNames(model.requests[1])).toEqual(['echo', 'tool_search', 'lookup_node']);
    expect(toolNames(model.requests[2])).toEqual(['echo', 'tool_search', 'lookup_node']);
    // The schema arrives with it.
    expect(model.requests[1]?.tools.at(-1)).toMatchObject({
      name: 'lookup_node',
      description: '按名称查找节点',
      inputSchema: { type: 'object' },
    });
    expect(resultOf(events, 'c2')).toMatchObject({ content: 'ran:lookup_node', isError: false });
    expect(JSON.parse(resultOf(events, 's1')?.content ?? '{}')).toMatchObject({
      activated: ['lookup_node'],
    });
  });

  it('only appends: the tools already in the request keep their place and bytes', async () => {
    const { model, input } = build([
      [searchCall('s1', { query: 'lookup' }), finish('tool-calls')],
      [searchCall('s2', { names: ['render_card'] }), finish('tool-calls')],
      done(),
    ]);
    await run(input);
    const [a, b, c] = model.requests.map((r) => r.tools);
    expect(b?.slice(0, a?.length)).toEqual(a);
    expect(c?.slice(0, b?.length)).toEqual(b);
    expect((c ?? []).map((t) => t.name)).toEqual([
      'echo',
      'tool_search',
      'lookup_node',
      'render_card',
    ]);
  });

  it('refuses a deferred tool called before it was activated, and says how to load it', async () => {
    const { input } = build([[call('c1', 'lookup_node'), finish('tool-calls')], done()]);
    const { events } = await run(input);
    expect(resultOf(events, 'c1')).toMatchObject({ isError: true });
    expect(resultOf(events, 'c1')?.content).toContain('尚未加载');
    expect(resultOf(events, 'c1')?.content).toContain('tool_search');
  });

  it('keeps a plainly unknown tool "unknown", and activation does not rescue a call in the same step', async () => {
    const { model, input } = build([
      [
        searchCall('s1', { query: 'lookup' }),
        call('c1', 'lookup_node'),
        call('c2', 'ghost'),
        finish('tool-calls'),
      ],
      [call('c3', 'lookup_node'), finish('tool-calls')],
      done(),
    ]);
    const { events } = await run(input);
    expect(resultOf(events, 'c1')?.content).toContain('尚未加载');
    expect(resultOf(events, 'c2')?.content).toBe('未知工具：ghost');
    expect(resultOf(events, 'c3')).toMatchObject({ content: 'ran:lookup_node' });
    expect(toolNames(model.requests[1])).toContain('lookup_node');
  });

  it('still activates when the model sends a huge name next to a matching query', async () => {
    const { model, input } = build([
      [searchCall('s1', { names: ['x'.repeat(20_000)], query: 'lookup' }), finish('tool-calls')],
      done(),
    ]);
    const { events } = await run(input);
    expect(resultOf(events, 's1')?.content.length).toBeLessThan(1000);
    expect(toolNames(model.requests[1])).toEqual(['echo', 'tool_search', 'lookup_node']);
  });

  it('quotes a huge unknown tool name back short', async () => {
    const { input } = build([[call('c1', 'x'.repeat(20_000)), finish('tool-calls')], done()]);
    const { events } = await run(input);
    expect(resultOf(events, 'c1')).toMatchObject({
      content: `未知工具：${'x'.repeat(40)}…`,
      isError: true,
    });
  });

  it('derives the activation from the history it is given, across Turns', async () => {
    const first = build([[searchCall('s1', { query: 'lookup' }), finish('tool-calls')], done()]);
    const firstRun = await run(first.input);
    const stored = stepEnds(firstRun.events).flatMap((e) => e.messages);

    // The next Turn: the host hands the stored messages back, the kernel remembers nothing else.
    const next = build([done()], { history: [text('u1', 'user', 'hello'), ...stored] });
    await run(next.input);
    expect(toolNames(next.model.requests[0])).toEqual(['echo', 'tool_search', 'lookup_node']);

    // The same profile with no such history starts clean.
    const fresh = build([done()]);
    await run(fresh.input);
    expect(toolNames(fresh.model.requests[0])).toEqual(['echo', 'tool_search']);
  });

  it('holds no state between Turns of one profile', async () => {
    const profile = build([[searchCall('s1', { query: 'lookup' }), finish('tool-calls')], done()]);
    await run(profile.input);
    const second = scriptedModel([done()]);
    await run({
      ...profile.input,
      profile: { ...profile.input.profile, model: second },
      history: [],
    });
    expect(toolNames(second.requests[0])).toEqual(['echo', 'tool_search']);
  });

  it('does not activate anything from a tool_search that failed', async () => {
    const { model, input } = build([[searchCall('s1', {}), finish('tool-calls')], done()]);
    const { events } = await run(input);
    expect(resultOf(events, 's1')).toMatchObject({ isError: true });
    expect(toolNames(model.requests[1])).toEqual(['echo', 'tool_search']);
  });

  it('answers a search for more than five names with a schema error, and activates nothing', async () => {
    const { model, input } = build([
      [searchCall('s1', { names: ['a', 'b', 'c', 'd', 'e', 'f'] }), finish('tool-calls')],
      done(),
    ]);
    const { events } = await run(input);
    expect(resultOf(events, 's1')).toMatchObject({ isError: true });
    expect(toolNames(model.requests[1])).toEqual(['echo', 'tool_search']);
  });

  it('ignores a stored activation of a tool the profile no longer has, or that is always visible', async () => {
    const history = [
      user('u0', 'q'),
      step('a0', 't0', {
        tools: [
          { id: 's0', name: 'tool_search', output: searchOutput('ghost', 'echo', 'lookup_node') },
        ],
      }),
    ];
    const { model, input } = build([done()], { history });
    await run(input);
    expect(toolNames(model.requests[0])).toEqual(['echo', 'tool_search', 'lookup_node']);
  });

  it('does not activate a deferred tool a headless run may not use', async () => {
    const needsUser = deferred('confirm', '问用户', { interactive: true });
    const history = [
      user('u0', 'q'),
      step('a0', 't0', {
        tools: [{ id: 's0', name: 'tool_search', output: searchOutput('confirm') }],
      }),
    ];
    const { model, input } = build([done()], {
      tools: [echo, lookup, needsUser],
      history,
      headless: true,
    });
    await run(input);
    expect(toolNames(model.requests[0])).toEqual(['echo', 'tool_search']);
  });

  it('reads the stored result in every shape the design allows', async () => {
    const payload = searchOutput('lookup_node');
    const shapes: unknown[] = [
      { activated: ['lookup_node'] },
      payload,
      `找到了：\n${payload}\n请使用`,
      [{ type: 'text', text: payload }],
    ];
    for (const output of shapes) {
      const history = [
        user('u0', 'q'),
        step('a0', 't0', { tools: [{ id: 's0', name: 'tool_search', output }] }),
      ];
      const { model, input } = build([done()], { history });
      await run(input);
      expect(toolNames(model.requests[0])).toEqual(['echo', 'tool_search', 'lookup_node']);
    }
  });
});

describe('activation survives compaction', () => {
  const activating = [
    user('u0', 'q'),
    step('a0', 't0', {
      tools: [{ id: 's0', name: 'tool_search', output: searchOutput('lookup_node') }],
    }),
  ];
  const LIMITS = { contextWindowTokens: 24_000, maxOutputTokensPerStep: 1_000 };
  const results = () =>
    [1, 2, 3, 4, 5].flatMap((n) => [
      user(`u${n}`, `question ${n}`),
      step(`a${n}`, `t${n}`, {
        tools: [
          { id: `c${2 * n - 1}`, output: tokens(1800) },
          { id: `c${2 * n}`, output: tokens(1800) },
        ],
      }),
    ]);
  const compact = (scripts: Script[], history: UIMessage[], summarizer: Script[] = []) => {
    const summaryModel = scriptedModel(summarizer);
    const built = build(scripts, {
      history,
      profile: { limits: LIMITS, compaction: { summary: { model: summaryModel } } },
    });
    return { ...built, summaryModel };
  };
  const markerOf = (message: UIMessage | undefined): CompactionData | null => {
    const part = message?.parts[0];
    return part && 'data' in part ? compactionDataSchema.parse(part.data) : null;
  };

  it('level 1: the answer to a full-size search is far below the result cap, so it is never cut', async () => {
    const pool = Array.from({ length: 5 }, (_, i) =>
      deferred(`${'n'.repeat(60)}${i}`, `${'很长的描述'.repeat(200)}`),
    );
    const { input } = build(
      [[searchCall('s1', { query: 'nnnnnn' }), finish('tool-calls')], done()],
      { tools: [echo, ...pool] },
    );
    const { events } = await run(input);
    const content = resultOf(events, 's1')?.content ?? '';
    expect(JSON.parse(content).activated).toHaveLength(5);
    expect(content.length).toBeLessThan(3_000);
    expect(only(events, 'compaction').filter((e) => e.level === 'tool_result_cap')).toEqual([]);
  });

  it('level 2: old results are cleared, the tool_search result stays, and its tool stays visible', async () => {
    const { model, input } = compact([done()], [...activating, ...results()]);
    const { events } = await run(input);
    const cleared = only(events, 'compaction').filter((e) => e.level === 'clear_old_results');
    expect(cleared.length).toBeGreaterThan(0);
    const sent = toolResults(model.requests[0]?.messages ?? []);
    expect(sent.c1).toBe(CLEARED_RESULT);
    expect(sent.s0).toBe(searchOutput('lookup_node'));
    expect(toolNames(model.requests[0])).toEqual(['echo', 'tool_search', 'lookup_node']);
  });

  it('level 3: the summary marker records the activation, and the tool stays visible in the same Turn', async () => {
    const { model, summaryModel, input } = compact(
      [done()],
      [...activating, ...turns(10, 2000)],
      [summaryScript(SUMMARY, usage(900, 300))],
    );
    const { events } = await run(input);
    expect(summaryModel.requests).toHaveLength(1);
    const marker = markerOf(stepEnds(events)[0]?.messages[0]);
    expect(marker?.activatedTools).toEqual(['lookup_node']);
    // The tool_search call itself was summarized away: only the marker keeps the tool alive.
    expect(modelText(model.requests[0]?.messages[0])).toContain('[此前对话的摘要]');
    expect(JSON.stringify(model.requests[0]?.messages)).not.toContain('"s0"');
    expect(toolNames(model.requests[0])).toEqual(['echo', 'tool_search', 'lookup_node']);
  });

  it('level 3: the next Turn, which starts from the marker alone, still sees the tool', async () => {
    const marker: UIMessage = {
      id: 'm1',
      role: 'user',
      parts: [
        {
          type: 'data-compaction',
          data: { summary: SUMMARY, firstKeptMessageId: 'k1', activatedTools: ['lookup_node'] },
        },
      ],
    };
    const { model, input } = build([done()], { history: [marker, user('k1', 'kept')] });
    await run(input);
    expect(toolNames(model.requests[0])).toEqual(['echo', 'tool_search', 'lookup_node']);

    const bare: UIMessage = {
      ...marker,
      parts: [
        {
          type: 'data-compaction',
          data: { summary: SUMMARY, firstKeptMessageId: 'k1', activatedTools: [] },
        },
      ],
    };
    const control = build([done()], { history: [bare, user('k1', 'kept')] });
    await run(control.input);
    expect(toolNames(control.model.requests[0])).toEqual(['echo', 'tool_search']);
  });

  it('level 3, twice: a later summary keeps what an earlier marker and the compacted part activated', async () => {
    const oldMarker: UIMessage = {
      id: 'm1',
      role: 'user',
      parts: [
        {
          type: 'data-compaction',
          data: { summary: SUMMARY, firstKeptMessageId: 't1-u', activatedTools: ['render_card'] },
        },
      ],
    };
    const history = [oldMarker, ...activating.slice(0, 2), ...turns(10, 2000)];
    const { model, input } = compact([done()], history, [summaryScript()]);
    const { events } = await run(input);
    const marker = markerOf(stepEnds(events)[0]?.messages[0]);
    expect([...(marker?.activatedTools ?? [])].sort()).toEqual(['lookup_node', 'render_card']);
    expect(toolNames(model.requests[0])).toEqual([
      'echo',
      'tool_search',
      'render_card',
      'lookup_node',
    ]);
  });

  it('level 3, reactive: the retried request still carries the activated tool', async () => {
    const overflow: Script = [{ type: 'error', code: 'context_overflow', message: 'too long' }];
    const { model, input } = compact(
      [overflow, done()],
      [...activating, ...turns(4, 2000)],
      [summaryScript()],
    );
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(model.requests).toHaveLength(2);
    for (const request of model.requests) {
      expect(toolNames(request)).toEqual(['echo', 'tool_search', 'lookup_node']);
    }
  });
});

describe('explicitSkill', () => {
  const story = skill('story', {
    content: '第一步：读剧本\n第二步：拆分镜',
    allowedTools: ['echo', 'tool_search'],
  });

  it('ends with skill_not_found before any model call when the skill does not exist', async () => {
    const { model, input } = build([done()], {
      skills: provider([story]),
      explicitSkill: 'ghost',
    });
    const { events, result } = await run(input);
    expect(result.end).toMatchObject({ reason: 'error', code: 'skill_not_found' });
    expect(result.end.reason === 'error' && result.end.message).toContain('ghost');
    expect(model.requests).toHaveLength(0);
    expect(events.map((e) => e.type)).toEqual(['run_start', 'run_end']);
    expect(result.usage).toEqual(usage(0, 0));
  });

  it('is skill_not_found too when the profile has no skills at all', async () => {
    const { model, input } = build([done()], { explicitSkill: 'story' });
    const { result } = await run(input);
    expect(result.end).toMatchObject({ reason: 'error', code: 'skill_not_found' });
    expect(model.requests).toHaveLength(0);
  });

  it('ends with an error that does not carry the provider failure when loading throws', async () => {
    const broken: SkillProvider<Ctx> = {
      list: () => [],
      get: () => {
        throw new Error('disk on fire /secret/path');
      },
    };
    const { model, input } = build([done()], { skills: broken, explicitSkill: 'story' });
    const { result } = await run(input);
    expect(result.end).toMatchObject({ reason: 'error', code: 'internal' });
    expect(JSON.stringify(result.end)).not.toContain('secret');
    expect(model.requests).toHaveLength(0);
  });

  it('ends aborted, not as an error, when the Turn is aborted while the skill loads', async () => {
    const controller = new AbortController();
    const slow: SkillProvider<Ctx> = {
      list: () => [],
      get: () => new Promise(() => controller.abort()),
    };
    const { model, input } = build([done()], { skills: slow, explicitSkill: 'story' });
    input.signal = controller.signal;
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'aborted' });
    expect(model.requests).toHaveLength(0);
  });

  it('runs a skill the model may not load: modelInvocable only governs load_skill and the catalog', async () => {
    const hidden = skill('hidden', { modelInvocable: false, content: '只有用户能选的技能' });
    const { model, input } = build(
      [[call('c1', 'load_skill', { name: 'hidden' }), finish('tool-calls')], done()],
      { skills: provider([hidden, skill('open')]), explicitSkill: 'hidden' },
    );
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    const [end] = stepEnds(events);
    const notice = end?.messages[0]?.parts[0];
    const data = noticeDataSchema.parse(notice && 'data' in notice ? notice.data : null);
    expect(data.kind).toBe('skill');
    expect(data.text).toContain('只有用户能选的技能');
    expect(modelText(model.requests[0]?.messages[1])).toBe(data.text);
    // The model still cannot load it itself, and the refusal does not reveal it.
    expect(resultOf(events, 'c1')).toMatchObject({ content: '未知技能：hidden', isError: true });
  });

  it('injects the body inside a boundary before the first step, as a hidden message that is stored', async () => {
    const { model, input } = build([done()], {
      skills: provider([story]),
      explicitSkill: 'story',
    });
    const { events } = await run(input);

    const [end] = stepEnds(events);
    const notice = end?.messages[0];
    expect(notice).toMatchObject({ role: 'user', parts: [{ type: 'data-notice' }] });
    const data = noticeDataSchema.parse(
      notice?.parts[0] && 'data' in notice.parts[0] ? notice.parts[0].data : null,
    );
    expect(data.kind).toBe('skill');
    expect(data.text).toContain('story');
    expect(data.text).toMatch(/<skill name="story">\n/);
    expect(data.text).toContain('第一步：读剧本\n第二步：拆分镜');
    expect(data.text).toMatch(/<\/skill>$/);
    expect(end?.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    assertValidHistory([text('u1', 'user', 'hello'), ...(end?.messages ?? [])]);

    // The model saw the user's words, then the skill, before it said anything.
    const sent = model.requests[0]?.messages ?? [];
    expect(modelText(sent[0])).toBe('hello');
    expect(modelText(sent[1])).toBe(data.text);
    expect(events.filter((e) => e.type === 'step_start')[0]).toMatchObject({ transition: null });
  });

  it('injects once per Turn, and the next Turn replays it from the stored history', async () => {
    const first = build([[call('c1', 'echo', { q: 'a' }), finish('tool-calls')], done()], {
      skills: provider([story]),
      explicitSkill: 'story',
    });
    const firstRun = await run(first.input);
    const skillTexts = (messages: { role: string }[]) =>
      JSON.stringify(messages).split('<skill name=\\"story\\">').length - 1;
    expect(skillTexts(first.model.requests[0]?.messages ?? [])).toBe(1);
    expect(skillTexts(first.model.requests[1]?.messages ?? [])).toBe(1);

    const stored = stepEnds(firstRun.events).flatMap((e) => e.messages);
    const next = build([done()], {
      skills: provider([story]),
      history: [text('u1', 'user', 'hello'), ...stored],
    });
    next.input.userMessage = text('u2', 'user', 'again');
    await run(next.input);
    // Not asked for again, so not injected again: the stored one is simply part of the history.
    expect(skillTexts(next.model.requests[0]?.messages ?? [])).toBe(1);
  });

  it('cuts a body that is over the limit, as load_skill does', async () => {
    const huge = skill('huge', { content: '头'.repeat(MAX_SKILL_CHARS + 50) });
    const { input } = build([done()], { skills: provider([huge]), explicitSkill: 'huge' });
    const { events } = await run(input);
    const part = stepEnds(events)[0]?.messages[0]?.parts[0];
    const data = noticeDataSchema.parse(part && 'data' in part ? part.data : null);
    expect(data.text).toContain('已省略后面 50 个字符');
    expect(data.text).toMatch(/<\/skill>$/);
  });

  it('does not put the skill body into the telemetry', async () => {
    const telemetry = recordingTelemetry();
    const { input } = build([done()], {
      skills: provider([skill('story', { content: 'BODY-SENTINEL-1' })]),
      explicitSkill: 'story',
      profile: { telemetry },
    });
    await run(input);
    expect(JSON.stringify([telemetry.spans, telemetry.events])).not.toContain('SENTINEL');
  });

  describe('the tool restriction', () => {
    const tools = [echo, ask, lookup, render];
    const withSkill = (allowedTools: string[] | undefined, extra = {}) =>
      build([done()], {
        tools,
        skills: provider([
          skill('story', { ...(allowedTools ? { allowedTools } : {}) }),
          skill('other'),
        ]),
        explicitSkill: 'story',
        ...extra,
      });

    it('shows only allowedTools of the configured tools, kernel tools only when listed', async () => {
      const { model, input } = withSkill([
        'ask_user',
        'echo',
        'nonexistent',
        'tool_search',
        'lookup_node',
      ]);
      await run(input);
      // Profile order, then the kernel tool, then the deferred tool it names: allowedTools is a
      // filter, not an ordering, and a deferred tool it names is shown without a search.
      expect(toolNames(model.requests[0])).toEqual([
        'echo',
        'ask_user',
        'tool_search',
        'lookup_node',
      ]);
    });

    it('adds tool_search only when there is a deferred tool it may load', async () => {
      const { model, input } = withSkill(['echo', 'tool_search']);
      await run(input);
      expect(toolNames(model.requests[0])).toEqual(['echo']);
    });

    it('hides tool_search and load_skill unless they are written into allowedTools', async () => {
      const { model, input } = withSkill(['echo']);
      await run(input);
      expect(toolNames(model.requests[0])).toEqual(['echo']);
      const loaded = withSkill(['echo', 'load_skill']);
      await run(loaded.input);
      expect(toolNames(loaded.model.requests[0])).toEqual(['echo', 'load_skill']);
    });

    it('does not restrict a skill that sets no allowedTools, and shows nothing for an empty list', async () => {
      const open = withSkill(undefined);
      await run(open.input);
      expect(toolNames(open.model.requests[0])).toEqual([
        'echo',
        'ask_user',
        'tool_search',
        'load_skill',
      ]);
      const closed = withSkill([]);
      await run(closed.input);
      expect(toolNames(closed.model.requests[0])).toEqual([]);
    });

    it('refuses a call to a tool outside the list, as it would an unknown one', async () => {
      const { input } = build(
        [[call('c1', 'ask_user', { q: 'x' }), finish('tool-calls')], done()],
        {
          tools,
          skills: provider([skill('story', { allowedTools: ['echo'] })]),
          explicitSkill: 'story',
        },
      );
      const { events } = await run(input);
      expect(resultOf(events, 'c1')).toMatchObject({
        content: '未知工具：ask_user',
        isError: true,
      });
    });

    it('shows a deferred tool named in allowedTools from the first step, with tool_search still there', async () => {
      const { model, input } = build(
        [[searchCall('s1', { query: 'lookup' }), finish('tool-calls')], done()],
        {
          tools,
          skills: provider([skill('story', { allowedTools: ['tool_search', 'lookup_node'] })]),
          explicitSkill: 'story',
        },
      );
      const { events } = await run(input);
      expect(toolNames(model.requests[0])).toEqual(['tool_search', 'lookup_node']);
      // Searching for it changes nothing: it is not listed twice.
      expect(toolNames(model.requests[1])).toEqual(['tool_search', 'lookup_node']);
      expect(JSON.parse(resultOf(events, 's1')?.content ?? '{}').activated).toEqual([
        'lookup_node',
      ]);
    });

    it('shows and runs a deferred tool named in allowedTools without tool_search being allowed', async () => {
      const { model, input } = build(
        [[call('c1', 'lookup_node', { q: 'x' }), finish('tool-calls')], done()],
        {
          tools,
          skills: provider([skill('story', { allowedTools: ['echo', 'lookup_node'] })]),
          explicitSkill: 'story',
        },
      );
      const { events } = await run(input);
      expect(toolNames(model.requests[0])).toEqual(['echo', 'lookup_node']);
      expect(toolNames(model.requests[1])).toEqual(['echo', 'lookup_node']);
      expect(resultOf(events, 'c1')).toMatchObject({ content: 'ran:lookup_node', isError: false });
    });

    it('keeps a deferred tool that allowedTools does not name out of reach, tool_search or not', async () => {
      const { model, input } = build(
        [
          [
            searchCall('s1', { query: '查找', names: ['lookup_node'] }),
            call('c2', 'lookup_node'),
            finish('tool-calls'),
          ],
          done(),
        ],
        {
          tools,
          skills: provider([skill('story', { allowedTools: ['tool_search', 'render_card'] })]),
          explicitSkill: 'story',
        },
      );
      const { events } = await run(input);
      expect(toolNames(model.requests[0])).toEqual(['tool_search', 'render_card']);
      const body = JSON.parse(resultOf(events, 's1')?.content ?? '{}');
      expect(body.activated).toEqual([]);
      expect(body.notFound).toEqual(['lookup_node']);
      expect(resultOf(events, 'c2')).toMatchObject({
        content: '未知工具：lookup_node',
        isError: true,
      });
      expect(toolNames(model.requests[1])).toEqual(['tool_search', 'render_card']);
    });

    it('does not show a named deferred tool to a headless run that may not use it', async () => {
      const needsUser = deferred('confirm', '问用户', { interactive: true });
      const { model, input } = build([done()], {
        tools: [echo, needsUser],
        headless: true,
        skills: provider([skill('story', { allowedTools: ['echo', 'confirm'] })]),
        explicitSkill: 'story',
      });
      await run(input);
      expect(toolNames(model.requests[0])).toEqual(['echo']);
    });

    it('does not repeat a named deferred tool that an earlier Turn also activated', async () => {
      const history = [
        user('u0', 'q'),
        step('a0', 't0', {
          tools: [
            { id: 's0', name: 'tool_search', output: searchOutput('render_card', 'lookup_node') },
          ],
        }),
      ];
      const { model, input } = build([done()], {
        tools,
        history,
        skills: provider([
          skill('story', { allowedTools: ['echo', 'tool_search', 'lookup_node'] }),
        ]),
        explicitSkill: 'story',
      });
      await run(input);
      expect(toolNames(model.requests[0])).toEqual(['echo', 'tool_search', 'lookup_node']);
    });

    it('lets tool_search find only the deferred tools the skill allows', async () => {
      const { model, input } = build(
        [
          [searchCall('s1', { query: '卡片', names: ['render_card'] }), finish('tool-calls')],
          done(),
        ],
        {
          tools,
          skills: provider([skill('story', { allowedTools: ['tool_search', 'lookup_node'] })]),
          explicitSkill: 'story',
        },
      );
      const { events } = await run(input);
      const body = JSON.parse(resultOf(events, 's1')?.content ?? '{}');
      expect(body.activated).toEqual([]);
      expect(body.notFound).toEqual(['render_card']);
      // lookup_node is shown from the start; render_card never is.
      expect(toolNames(model.requests[1])).toEqual(['tool_search', 'lookup_node']);
    });

    it('hides a tool activated in an earlier Turn when the skill does not allow it', async () => {
      const history = [
        user('u0', 'q'),
        step('a0', 't0', {
          tools: [
            { id: 's0', name: 'tool_search', output: searchOutput('lookup_node', 'render_card') },
          ],
        }),
      ];
      const { model, input } = build([done()], {
        tools,
        history,
        skills: provider([
          skill('story', { allowedTools: ['echo', 'tool_search', 'render_card'] }),
        ]),
        explicitSkill: 'story',
      });
      await run(input);
      expect(toolNames(model.requests[0])).toEqual(['echo', 'tool_search', 'render_card']);
    });

    it('does not run a deferred tool an earlier Turn activated when the skill does not allow it', async () => {
      const ran: string[] = [];
      const spied = (name: string, description: string) =>
        deferred(name, description, {
          async execute() {
            ran.push(name);
            return { content: `ran:${name}` };
          },
        });
      const history = [
        user('u0', 'q'),
        step('a0', 't0', {
          tools: [
            { id: 's0', name: 'tool_search', output: searchOutput('lookup_node', 'render_card') },
          ],
        }),
      ];
      const { input } = build(
        [[call('c1', 'lookup_node'), call('c2', 'render_card'), finish('tool-calls')], done()],
        {
          tools: [
            echo,
            spied('lookup_node', '按名称查找节点'),
            spied('render_card', '渲染结果卡片'),
          ],
          history,
          skills: provider([
            skill('story', { allowedTools: ['echo', 'tool_search', 'render_card'] }),
          ]),
          explicitSkill: 'story',
        },
      );
      const { events } = await run(input);
      expect(resultOf(events, 'c1')).toMatchObject({
        content: '未知工具：lookup_node',
        isError: true,
      });
      // The allowed one, activated the same way, is the control: it does run.
      expect(resultOf(events, 'c2')).toMatchObject({ content: 'ran:render_card', isError: false });
      expect(ran).toEqual(['render_card']);
    });

    it('lets the model load other skills only when load_skill is allowed', async () => {
      const { input } = build(
        [[call('c1', 'load_skill', { name: 'other' }), finish('tool-calls')], done()],
        {
          tools,
          skills: provider([skill('story', { allowedTools: ['echo'] }), skill('other')]),
          explicitSkill: 'story',
        },
      );
      const { events } = await run(input);
      expect(resultOf(events, 'c1')).toMatchObject({
        content: '未知工具：load_skill',
        isError: true,
      });
    });
  });
});

describe('several explicit skills', () => {
  const shot = skill('shot', { content: '镜头衔接的做法', allowedTools: ['echo'] });
  const board = skill('board', { content: '分镜拆解的做法', allowedTools: ['render_card'] });
  const free = skill('free', { content: '没有限制工具的风格', modelInvocable: false });
  const count = (value: unknown, name: string) =>
    JSON.stringify(value).split(`<skill name=\\"${name}\\">`).length - 1;

  it('injects each skill once before the first step, in the order they were picked', async () => {
    const { model, input } = build([done()], {
      skills: provider([shot, board]),
      explicitSkills: ['board', 'shot'],
    });
    const { events } = await run(input);
    const sent = JSON.stringify(model.requests[0]?.messages);
    expect(count(model.requests[0]?.messages, 'shot')).toBe(1);
    expect(count(model.requests[0]?.messages, 'board')).toBe(1);
    expect(sent.indexOf('分镜拆解的做法')).toBeLessThan(sent.indexOf('镜头衔接的做法'));
    const notices = (stepEnds(events)[0]?.messages ?? []).flatMap((m) =>
      m.parts.filter((p) => p.type === 'data-notice'),
    );
    expect(notices).toHaveLength(2);
  });

  it('treats a name that appears twice as one skill', async () => {
    const { model, input } = build([done()], {
      skills: provider([shot, board]),
      explicitSkills: ['shot', 'board', 'shot'],
    });
    await run(input);
    expect(count(model.requests[0]?.messages, 'shot')).toBe(1);
    expect(count(model.requests[0]?.messages, 'board')).toBe(1);
  });

  it('limits the tools to those any of the skills allows', async () => {
    const seen: string[][] = [];
    const { input } = build([done()], {
      skills: provider([shot, board]),
      explicitSkills: ['shot', 'board'],
      hooks: { prepareStep: (state) => void seen.push([...state.tools]) },
    });
    await run(input);
    expect([...(seen[0] ?? [])].sort()).toEqual(['echo', 'render_card']);
  });

  it('does not limit the tools when one of the skills does not', async () => {
    const seen: string[][] = [];
    const { input } = build([done()], {
      skills: provider([shot, free]),
      explicitSkills: ['shot', 'free'],
      hooks: { prepareStep: (state) => void seen.push([...state.tools]) },
    });
    await run(input);
    // Restricted to what the skills allow, `load_skill` would be gone: it is there.
    expect(seen[0]).toEqual(expect.arrayContaining(['echo', 'load_skill']));
  });

  it('ends with skill_not_found before any model call when any one of them does not exist', async () => {
    const { model, input } = build([done()], {
      skills: provider([shot]),
      explicitSkills: ['shot', 'ghost'],
    });
    const { result } = await run(input);
    expect(result.end).toMatchObject({ reason: 'error', code: 'skill_not_found' });
    expect(result.end.reason === 'error' && result.end.message).toContain('ghost');
    expect(model.requests).toHaveLength(0);
  });
});

describe('explicitSkill across Turns', () => {
  const LIMITS = { contextWindowTokens: 24_000, maxOutputTokensPerStep: 1_000 };
  const story = skill('story', { content: '第一步：读剧本', allowedTools: ['echo'] });
  const mentions = (value: unknown, name = 'story') =>
    JSON.stringify(value).split(`<skill name=\\"${name}\\">`).length - 1;
  const skillNotices = (messages: UIMessage[]) =>
    messages.filter((m) => m.parts.some((p) => p.type === 'data-notice')).length;

  /** One Turn with `explicitSkill`; returns what the host would store, and the requests. */
  async function turn(
    skills: SkillProvider<Ctx>,
    name: string,
    history: UIMessage[],
    n: number,
    extra: { profile?: Record<string, unknown>; scripts?: Script[] } = {},
  ) {
    const built = build(extra.scripts ?? [done()], {
      skills,
      explicitSkill: name,
      history,
      ...(extra.profile ? { profile: extra.profile } : {}),
      tools: [echo],
    });
    built.input.userMessage = text(`u${n}`, 'user', `question ${n}`);
    const { events } = await run(built.input);
    const stored = [built.input.userMessage, ...stepEnds(events).flatMap((e) => e.messages)];
    return { ...built, events, stored, history: [...history, ...stored] };
  }

  it('does not add another copy on each Turn that uses the same skill', async () => {
    const skills = provider([story]);
    let history: UIMessage[] = [];
    for (let n = 1; n <= 4; n++) {
      const t = await turn(skills, 'story', history, n);
      // Every request of every Turn carries the body once, and the Turn stores no new notice
      // after the first.
      expect(mentions(t.model.requests[0]?.messages)).toBe(1);
      expect(skillNotices(t.stored)).toBe(n === 1 ? 1 : 0);
      history = t.history;
    }
    expect(mentions(history)).toBe(1);
  });

  it('adds it again once a summary has folded the earlier copy away', async () => {
    const first = await turn(provider([story]), 'story', [], 1);
    const summaryModel = scriptedModel([summaryScript()]);
    // The host passes the view per design 7.4: the marker, then what the cut kept. The copy is
    // before the cut, so it is not there.
    const marker: UIMessage = {
      id: 'm1',
      role: 'user',
      parts: [
        {
          type: 'data-compaction',
          data: { summary: SUMMARY, firstKeptMessageId: 'k1', activatedTools: [] },
        },
      ],
    };
    const history = [marker, user('k1', 'kept'), step('k2', 'k', { text: 'reply' })];
    expect(mentions(first.history)).toBe(1);
    const next = await turn(provider([story]), 'story', history, 2, {
      profile: { limits: LIMITS, compaction: { summary: { model: summaryModel } } },
    });
    expect(mentions(next.model.requests[0]?.messages)).toBe(1);
    expect(skillNotices(next.stored)).toBe(1);
    expect(summaryModel.requests).toHaveLength(0);
  });

  it('adds it again when a summary applied in this very step takes the earlier copy away', async () => {
    const first = await turn(provider([story]), 'story', [], 0);
    const history = [...first.history, ...turns(10, 2000)];
    expect(mentions(history)).toBe(1);
    const summaryModel = scriptedModel([summaryScript()]);
    const next = await turn(provider([story]), 'story', history, 11, {
      profile: { limits: LIMITS, compaction: { summary: { model: summaryModel } } },
    });
    expect(summaryModel.requests).toHaveLength(1);
    // The old copy is in the summarized part; the model still gets the skill, once, raw.
    expect(mentions(next.model.requests[0]?.messages)).toBe(1);
    expect(skillNotices(next.stored)).toBe(1);
  });

  it('adds it again within a Turn when a summary between two steps folds the copy away', async () => {
    const summaryModel = scriptedModel([summaryScript()]);
    // The Turn itself outgrows what a summary keeps raw, so the cut falls after the copy.
    const t = await turn(provider([story]), 'story', turns(2, 1000), 3, {
      scripts: [
        [
          say(tokens(4000)),
          call('c1', 'echo', { q: 'a' }),
          finish('tool-calls', usage(5_000, 100)),
        ],
        [
          say(tokens(4000)),
          call('c2', 'echo', { q: 'b' }),
          finish('tool-calls', usage(19_500, 100)),
        ],
        done(),
      ],
      profile: { limits: LIMITS, compaction: { summary: { model: summaryModel } } },
    });
    expect(summaryModel.requests).toHaveLength(1);
    const [first, second, third] = t.model.requests;
    expect(mentions(first?.messages)).toBe(1);
    expect(mentions(second?.messages)).toBe(1);
    // After the summary the body is in the request again, exactly once.
    expect(modelText(third?.messages[0])).toContain('[此前对话的摘要]');
    expect(mentions(third?.messages)).toBe(1);
    expect(skillNotices(t.stored)).toBe(2);
  });

  it('adds it again on the step after a reactive summary folded the copy away', async () => {
    const summaryModel = scriptedModel([summaryScript()]);
    const verboseReply = Array.from({ length: 3500 }, (_, i) => `segment${i}`).join(' ');
    const t = await turn(provider([story]), 'story', turns(4, 1000), 5, {
      scripts: [
        [say(verboseReply), call('c1', 'echo', { q: 'a' }), finish('tool-calls', usage(500, 10))],
        [{ type: 'error', code: 'context_overflow', message: 'too long' }],
        [call('c2', 'echo', { q: 'b' }), finish('tool-calls', usage(500, 10))],
        done(),
      ],
      profile: { limits: LIMITS, compaction: { summary: { model: summaryModel } } },
    });
    expect(summaryModel.requests).toHaveLength(1);
    const last = t.model.requests.at(-1);
    expect(t.model.requests).toHaveLength(4);
    expect(modelText(last?.messages[0])).toContain('[此前对话的摘要]');
    expect(mentions(last?.messages)).toBe(1);
    expect(skillNotices(t.stored)).toBe(2);
  });

  it('adds it again when the host hands over a changed body under the same name', async () => {
    const first = await turn(provider([story]), 'story', [], 1);
    const changed = skill('story', { content: '第一步：先读人物表', allowedTools: ['echo'] });
    const next = await turn(provider([changed]), 'story', first.history, 2);
    const sent = next.model.requests[0]?.messages;
    expect(mentions(sent)).toBe(2);
    expect(JSON.stringify(sent)).toContain('先读人物表');
    expect(skillNotices(next.stored)).toBe(1);
    // And now the new one is what is in the view: the Turn after adds nothing.
    const third = await turn(provider([changed]), 'story', next.history, 3);
    expect(skillNotices(third.stored)).toBe(0);
    expect(mentions(third.model.requests[0]?.messages)).toBe(2);
  });

  it('treats skills with different names independently', async () => {
    const other = skill('other', { content: '另一个技能', allowedTools: ['echo'] });
    const skills = provider([story, other]);
    const a = await turn(skills, 'story', [], 1);
    const b = await turn(skills, 'other', a.history, 2);
    expect(skillNotices(b.stored)).toBe(1);
    expect(mentions(b.model.requests[0]?.messages, 'other')).toBe(1);
    expect(mentions(b.model.requests[0]?.messages, 'story')).toBe(1);
    const c = await turn(skills, 'story', b.history, 3);
    expect(skillNotices(c.stored)).toBe(0);
    const d = await turn(skills, 'other', c.history, 4);
    expect(skillNotices(d.stored)).toBe(0);
  });

  describe('a load_skill result of the same skill', () => {
    const loaded = (output: string, error = false): UIMessage[] => [
      user('u0', 'q'),
      step('a0', 't0', {
        tools: [
          error
            ? { id: 'k0', name: 'load_skill', input: { name: 'story' }, error: output }
            : { id: 'k0', name: 'load_skill', input: { name: 'story' }, output },
        ],
      }),
    ];
    const wrapped = async (s: ReturnType<typeof skill>) => {
      const built = build(
        [[call('c1', 'load_skill', { name: s.name }), finish('tool-calls')], done()],
        {
          skills: provider([s]),
          tools: [echo],
        },
      );
      const { events } = await run(built.input);
      return resultOf(events, 'c1')?.content ?? '';
    };

    it('stands in for the notice when name and body are the same', async () => {
      const output = await wrapped(story);
      const t = await turn(provider([story]), 'story', loaded(output), 2);
      expect(skillNotices(t.stored)).toBe(0);
      expect(mentions(t.model.requests[0]?.messages)).toBe(1);
    });

    it('does not when the body has changed, or when the load failed', async () => {
      const old = await wrapped(skill('story', { content: '旧正文' }));
      const changed = await turn(provider([story]), 'story', loaded(old), 2);
      expect(skillNotices(changed.stored)).toBe(1);
      const failed = await turn(provider([story]), 'story', loaded('未知技能：story', true), 2);
      expect(skillNotices(failed.stored)).toBe(1);
    });
  });
});

describe('load_skill in a Turn', () => {
  const skills = () =>
    provider([
      skill('story', { content: '第一步：读剧本' }),
      skill('gone', { modelInvocable: false }),
    ]);

  it('hands the body to the model, and the result is an ordinary stored tool result', async () => {
    const { model, input } = build(
      [[call('c1', 'load_skill', { name: 'story' }), finish('tool-calls')], done()],
      { tools: [echo], skills: skills() },
    );
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    const content = resultOf(events, 'c1')?.content ?? '';
    expect(content).toContain('<skill name="story">');
    expect(content).toContain('第一步：读剧本');
    expect(toolResults(model.requests[1]?.messages ?? []).c1).toBe(content);
  });

  it('answers an unknown skill or one it may not load with an error result, and the Turn goes on', async () => {
    const { input } = build(
      [
        [
          call('c1', 'load_skill', { name: 'nope' }),
          call('c2', 'load_skill', { name: 'gone' }),
          finish('tool-calls'),
        ],
        done(),
      ],
      { tools: [echo], skills: skills() },
    );
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(resultOf(events, 'c1')).toMatchObject({ content: '未知技能：nope', isError: true });
    expect(resultOf(events, 'c2')).toMatchObject({ content: '未知技能：gone', isError: true });
  });

  it('answers a provider that throws with an error result, and the Turn goes on', async () => {
    const broken: SkillProvider<Ctx> = {
      list: () => [skill('story')],
      get: () => {
        throw new Error('disk on fire');
      },
    };
    const { input } = build(
      [[call('c1', 'load_skill', { name: 'story' }), finish('tool-calls')], done()],
      { tools: [echo], skills: broken },
    );
    const { events, result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    expect(resultOf(events, 'c1')).toMatchObject({ isError: true });
  });

  it('cuts an over-long body without the executor cutting it again', async () => {
    const huge = provider([
      skill('huge', { content: `${'头'.repeat(MAX_SKILL_CHARS)}${'尾'.repeat(500)}` }),
    ]);
    const { input } = build(
      [[call('c1', 'load_skill', { name: 'huge' }), finish('tool-calls')], done()],
      { tools: [echo], skills: huge },
    );
    const { events } = await run(input);
    const content = resultOf(events, 'c1')?.content ?? '';
    expect(content).toContain('头'.repeat(MAX_SKILL_CHARS));
    expect(content).toContain('已省略后面 500 个字符');
    expect(content).toMatch(/<\/skill>$/);
    expect(only(events, 'compaction').filter((e) => e.level === 'tool_result_cap')).toEqual([]);
  });
});

describe('interplay with prepareStep', () => {
  it('shows the hook the tools this step would show by default, kernel tools and activated ones included', async () => {
    const seen: string[][] = [];
    const { input } = build(
      [[searchCall('s1', { query: 'lookup' }), finish('tool-calls')], done()],
      {
        skills: provider([skill('story')]),
        hooks: { prepareStep: (state) => void seen.push([...state.tools]) },
      },
    );
    await run(input);
    expect(seen).toEqual([
      ['echo', 'tool_search', 'load_skill'],
      ['echo', 'tool_search', 'load_skill', 'lookup_node'],
    ]);
  });

  it('shows the hook the tools the skill allows, not the configured ones', async () => {
    const seen: string[][] = [];
    const { input } = build([done()], {
      skills: provider([skill('story', { allowedTools: ['render_card', 'tool_search'] })]),
      explicitSkill: 'story',
      hooks: { prepareStep: (state) => void seen.push([...state.tools]) },
    });
    await run(input);
    expect(seen).toEqual([['tool_search', 'render_card']]);
  });

  it('shows the hook a deferred tool the skill names, and can narrow it away for one step', async () => {
    const seen: string[][] = [];
    const { model, input } = build(
      [
        [call('c1', 'lookup_node'), finish('tool-calls')],
        [call('c2', 'lookup_node'), finish('tool-calls')],
        done(),
      ],
      {
        skills: provider([skill('story', { allowedTools: ['echo', 'lookup_node'] })]),
        explicitSkill: 'story',
        hooks: {
          prepareStep: (state) => {
            seen.push([...state.tools]);
            return state.step === 1 ? { tools: ['echo'] } : undefined;
          },
        },
      },
    );
    const { events } = await run(input);
    expect(seen[0]).toEqual(['echo', 'lookup_node']);
    expect(toolNames(model.requests[0])).toEqual(['echo']);
    // Narrowed away for the step: refused as "not available this step", not sent to tool_search.
    const refused = resultOf(events, 'c1');
    expect(refused).toMatchObject({ isError: true });
    expect(refused?.content).toContain('本步不可用');
    expect(refused?.content).not.toContain('tool_search');
    // Back the next step, and it runs.
    expect(toolNames(model.requests[1])).toEqual(['echo', 'lookup_node']);
    expect(resultOf(events, 'c2')).toMatchObject({ content: 'ran:lookup_node', isError: false });
  });

  it('can not widen to a deferred tool the skill does not name', async () => {
    const { model, input } = build([done()], {
      skills: provider([skill('story', { allowedTools: ['echo', 'lookup_node'] })]),
      explicitSkill: 'story',
      hooks: { prepareStep: () => ({ tools: ['echo', 'render_card'] }) },
    });
    const { result } = await run(input);
    expect(result.end).toMatchObject({ reason: 'hook_blocked' });
    expect(model.requests).toHaveLength(0);
  });

  it('can narrow what the skill allows, for the step only', async () => {
    const { model, input } = build(
      [[call('c1', 'echo', { q: 'a' }), finish('tool-calls')], done()],
      {
        tools: [echo, ask],
        skills: provider([skill('story', { allowedTools: ['echo', 'ask_user'] })]),
        explicitSkill: 'story',
        hooks: { prepareStep: (state) => (state.step === 1 ? { tools: ['echo'] } : undefined) },
      },
    );
    await run(input);
    expect(toolNames(model.requests[0])).toEqual(['echo']);
    expect(toolNames(model.requests[1])).toEqual(['echo', 'ask_user']);
  });

  it('can not widen past the skill: naming a tool it does not allow ends the Turn as hook_blocked', async () => {
    const { model, input } = build([done()], {
      tools: [echo, ask],
      skills: provider([skill('story', { allowedTools: ['echo'] })]),
      explicitSkill: 'story',
      hooks: { prepareStep: () => ({ tools: ['echo', 'ask_user'] }) },
    });
    const { result } = await run(input);
    expect(result.end).toMatchObject({ reason: 'hook_blocked' });
    expect(model.requests).toHaveLength(0);
  });

  it('can not show a deferred tool nobody activated', async () => {
    const { result } = await run(
      build([done()], { hooks: { prepareStep: () => ({ tools: ['lookup_node'] }) } }).input,
    );
    expect(result.end).toMatchObject({ reason: 'hook_blocked' });
  });

  it('narrowing wins over activation for that step only: the history still holds the activation', async () => {
    const { model, input } = build(
      [
        [searchCall('s1', { query: 'lookup' }), finish('tool-calls')],
        [call('c2', 'tool_search', { query: 'x' }), finish('tool-calls')],
        done(),
      ],
      { hooks: { prepareStep: (state) => (state.step === 2 ? { tools: ['echo'] } : undefined) } },
    );
    const { events } = await run(input);
    expect(toolNames(model.requests[1])).toEqual(['echo']);
    // tool_search was narrowed away, so the call is refused...
    expect(resultOf(events, 'c2')).toMatchObject({
      content: '未知工具：tool_search',
      isError: true,
    });
    // ...but the activation was never lost.
    expect(toolNames(model.requests[2])).toEqual(['echo', 'tool_search', 'lookup_node']);
  });
});

describe('a loaded tool that prepareStep hides for one step', () => {
  const narrowed = { tools: ['echo', 'tool_search'] };

  it('is "not available this step", not "not loaded": the model must not be sent back to tool_search', async () => {
    const execute = vi.fn(async () => ({ content: 'ran:lookup_node' }));
    const spy = deferred('lookup_node', '按名称查找节点', { execute });
    const { model, input } = build(
      [
        [searchCall('s1', { query: 'lookup' }), finish('tool-calls')],
        [call('c2', 'lookup_node'), finish('tool-calls')],
        [call('c3', 'lookup_node'), finish('tool-calls')],
        done(),
      ],
      {
        tools: [echo, spy, render],
        hooks: { prepareStep: (state) => (state.step === 2 ? narrowed : undefined) },
      },
    );
    const { events } = await run(input);
    expect(toolNames(model.requests[1])).toEqual(['echo', 'tool_search']);
    const refused = resultOf(events, 'c2');
    expect(refused).toMatchObject({ isError: true });
    expect(refused?.content).toContain('lookup_node');
    expect(refused?.content).toContain('本步不可用');
    expect(refused?.content).not.toContain('尚未加载');
    expect(refused?.content).not.toContain('tool_search');
    expect(execute).toHaveBeenCalledTimes(1);
    // The activation is still in the history: the next step shows the tool and runs it.
    expect(toolNames(model.requests[2])).toEqual(['echo', 'tool_search', 'lookup_node']);
    expect(resultOf(events, 'c3')).toMatchObject({ content: 'ran:lookup_node', isError: false });
  });

  it('says the same for a tool activated in an earlier Turn', async () => {
    const history = [
      user('u0', 'q'),
      step('a0', 't0', {
        tools: [{ id: 's0', name: 'tool_search', output: searchOutput('lookup_node') }],
      }),
    ];
    const { input } = build([[call('c1', 'lookup_node'), finish('tool-calls')], done()], {
      history,
      hooks: { prepareStep: (state) => (state.step === 1 ? narrowed : undefined) },
    });
    const { events } = await run(input);
    expect(resultOf(events, 'c1')?.content).toContain('本步不可用');
    expect(resultOf(events, 'c1')?.content).not.toContain('tool_search');
  });

  it('still says "not loaded" for a tool nobody activated, narrowed or not', async () => {
    const { input } = build([[call('c1', 'render_card'), finish('tool-calls')], done()], {
      hooks: { prepareStep: () => narrowed },
    });
    const { events } = await run(input);
    expect(resultOf(events, 'c1')?.content).toContain('尚未加载');
  });
});

describe('interplay with the tool hooks', () => {
  it('runs beforeToolCall and afterToolCall for tool_search and load_skill like for any tool', async () => {
    const before = vi.fn();
    const after = vi.fn();
    const { input } = build(
      [
        [
          searchCall('s1', { query: 'lookup' }),
          call('l1', 'load_skill', { name: 'story' }),
          finish('tool-calls'),
        ],
        done(),
      ],
      {
        skills: provider([skill('story')]),
        hooks: {
          beforeToolCall: (c) => void before(c.toolName, c.input),
          afterToolCall: (c, result) => void after(c.toolName, result.isError ?? false),
        },
      },
    );
    await run(input);
    expect(before).toHaveBeenCalledWith('tool_search', { query: 'lookup' });
    expect(before).toHaveBeenCalledWith('load_skill', { name: 'story' });
    expect(after).toHaveBeenCalledWith('tool_search', false);
    expect(after).toHaveBeenCalledWith('load_skill', false);
  });

  it('activates nothing when beforeToolCall denies the search', async () => {
    const { model, input } = build(
      [[searchCall('s1', { query: 'lookup' }), finish('tool-calls')], done()],
      { hooks: { beforeToolCall: () => ({ type: 'deny', reason: 'no' }) } },
    );
    const { events } = await run(input);
    expect(resultOf(events, 's1')).toMatchObject({ isError: true });
    expect(toolNames(model.requests[1])).toEqual(['echo', 'tool_search']);
  });

  it('lets beforeToolCall change what is searched for', async () => {
    const { model, input } = build(
      [[searchCall('s1', { query: 'lookup' }), finish('tool-calls')], done()],
      { hooks: { beforeToolCall: () => ({ type: 'modify', input: { query: '卡片' } }) } },
    );
    await run(input);
    expect(toolNames(model.requests[1])).toEqual(['echo', 'tool_search', 'render_card']);
  });

  it('activates what the stored result says: afterToolCall has the last word', async () => {
    const { model, input } = build(
      [[searchCall('s1', { query: 'lookup' }), finish('tool-calls')], done()],
      {
        hooks: {
          afterToolCall: () => ({ content: JSON.stringify({ activated: ['render_card'] }) }),
        },
      },
    );
    await run(input);
    expect(toolNames(model.requests[1])).toEqual(['echo', 'tool_search', 'render_card']);
  });
});

describe('telemetry', () => {
  it('reports the calls as ordinary tool_call spans and never what was searched, loaded or injected', async () => {
    const telemetry = recordingTelemetry();
    const { input } = build(
      [
        [
          searchCall('s1', { query: 'QUERY-SENTINEL 卡片' }),
          call('l1', 'load_skill', { name: 'other' }),
          finish('tool-calls'),
        ],
        done(),
      ],
      {
        skills: provider([
          skill('story', { content: 'BODY-SENTINEL-A' }),
          skill('other', { content: 'BODY-SENTINEL-B' }),
        ]),
        explicitSkill: 'story',
        profile: { telemetry },
      },
    );
    const { result } = await run(input);
    expect(result.end).toEqual({ reason: 'completed' });
    const toolSpans = telemetry.spans.filter((s) => s.name === 'tool_call');
    expect(toolSpans.map((s) => s.start.tool_name)).toEqual(['tool_search', 'load_skill']);
    expect(telemetry.open()).toEqual([]);
    expect(JSON.stringify([telemetry.spans, telemetry.events])).not.toMatch(
      /SENTINEL|卡片|story|other/,
    );
  });
});

describe('the frozen prompt and the tool list across Turns', () => {
  it('sends the same system bytes every step of every Turn, whatever is loaded or activated', async () => {
    const first = build(
      [
        [
          searchCall('s1', { query: 'lookup' }),
          call('l1', 'load_skill', { name: 'story' }),
          finish('tool-calls'),
        ],
        done(),
      ],
      { skills: provider([skill('story')]) },
    );
    const firstRun = await run(first.input);
    const stored = stepEnds(firstRun.events).flatMap((e) => e.messages);
    const second = build([done()], {
      skills: provider([skill('story'), skill('added-later')]),
      history: [text('u1', 'user', 'hello'), ...stored],
    });
    await run(second.input);
    for (const request of [...first.model.requests, ...second.model.requests]) {
      expect(request.system).toBe(first.input.system);
    }
    // The catalog of a session is what the host froze then, not what the provider lists now.
    expect(second.model.requests[0]?.system).not.toContain('added-later');
  });
});

describe('defaultSkills', () => {
  const LIMITS = { contextWindowTokens: 24_000, maxOutputTokensPerStep: 1_000 };
  const guide = skill('guide', { content: '默认规范：先读人物表', modelInvocable: false });
  const story = skill('story', { content: '第一步：读剧本', allowedTools: ['echo'] });
  const mentions = (value: unknown, name: string) =>
    JSON.stringify(value).split(`<skill name=\\"${name}\\">`).length - 1;
  const notices = (messages: UIMessage[]) =>
    messages
      .flatMap((m) => m.parts)
      .flatMap((p) => {
        if (p.type !== 'data-notice') return [];
        const data = noticeDataSchema.parse(p.data);
        return data.kind === 'skill' ? [data.text] : [];
      });

  async function turn(
    skills: SkillProvider<Ctx>,
    defaults: string[],
    history: UIMessage[],
    n: number,
    extra: {
      explicitSkills?: string[];
      profile?: Record<string, unknown>;
      scripts?: Script[];
    } = {},
  ) {
    const built = build(extra.scripts ?? [done()], {
      skills,
      history,
      tools: [echo],
      ...(extra.explicitSkills ? { explicitSkills: extra.explicitSkills } : {}),
      ...(extra.profile ? { profile: extra.profile } : {}),
    });
    built.input.defaultSkills = defaults;
    built.input.userMessage = text(`u${n}`, 'user', `question ${n}`);
    const { events } = await run(built.input);
    const stored = [built.input.userMessage, ...stepEnds(events).flatMap((e) => e.messages)];
    return { ...built, events, stored, history: [...history, ...stored] };
  }

  it('injects the body on the first Turn as the system’s own notice, not as the user’s pick', async () => {
    const t = await turn(provider([guide]), ['guide'], [], 1);
    const [only] = notices(t.stored);
    expect(notices(t.stored)).toHaveLength(1);
    expect(only).toContain('系统为当前助手默认启用了技能「guide」');
    expect(only).not.toContain('用户本轮指定');
    expect(only).not.toContain('系统指令');
    expect(mentions(t.model.requests[0]?.messages, 'guide')).toBe(1);
  });

  it('does not add another copy on the Turns after, and keeps no state between Turns', async () => {
    const skills = provider([guide]);
    let history: UIMessage[] = [];
    for (let n = 1; n <= 3; n++) {
      const t = await turn(skills, ['guide'], history, n);
      expect(mentions(t.model.requests[0]?.messages, 'guide')).toBe(1);
      expect(notices(t.stored)).toHaveLength(n === 1 ? 1 : 0);
      history = t.history;
    }
  });

  it('injects again once the body changed, and the old copy stays in the history', async () => {
    const first = await turn(provider([guide]), ['guide'], [], 1);
    const changed = skill('guide', { content: '默认规范：先读分镜表', modelInvocable: false });
    const next = await turn(provider([changed]), ['guide'], first.history, 2);
    expect(notices(next.stored)).toHaveLength(1);
    expect(JSON.stringify(next.model.requests[0]?.messages)).toContain('先读分镜表');
    const third = await turn(provider([changed]), ['guide'], next.history, 3);
    expect(notices(third.stored)).toHaveLength(0);
  });

  it('injects again after a summary folded the earlier copy away', async () => {
    const first = await turn(provider([guide]), ['guide'], [], 0);
    const history = [...first.history, ...turns(10, 2000)];
    const summaryModel = scriptedModel([summaryScript()]);
    const next = await turn(provider([guide]), ['guide'], history, 11, {
      profile: { limits: LIMITS, compaction: { summary: { model: summaryModel } } },
    });
    expect(summaryModel.requests).toHaveLength(1);
    expect(mentions(next.model.requests[0]?.messages, 'guide')).toBe(1);
    expect(notices(next.stored)).toHaveLength(1);
  });

  it('puts a default skill before the one the user picked, each once', async () => {
    const t = await turn(provider([guide, story]), ['guide'], [], 1, { explicitSkills: ['story'] });
    const texts = notices(t.stored);
    expect(texts).toHaveLength(2);
    expect(texts[0]).toContain('默认启用了技能「guide」');
    expect(texts[1]).toContain('用户本轮指定使用技能「story」');
  });

  it('sends only the user’s pick when the user picked the very skill that is on by default', async () => {
    const both = skill('story', { content: '第一步：读剧本' });
    const t = await turn(provider([both]), ['story'], [], 1, { explicitSkills: ['story'] });
    const texts = notices(t.stored);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('用户本轮指定使用技能「story」');
    expect(mentions(t.model.requests[0]?.messages, 'story')).toBe(1);
  });

  it('lists a name once however often the host repeats it', async () => {
    const t = await turn(provider([guide]), ['guide', 'guide'], [], 1);
    expect(notices(t.stored)).toHaveLength(1);
  });

  it('does not narrow the tools, even when the skill has an allowedTools list', async () => {
    const narrow = skill('narrow', { allowedTools: ['echo'], modelInvocable: false });
    const built = build([done()], {
      skills: provider([narrow]),
      tools: [echo, lookup, render],
    });
    built.input.defaultSkills = ['narrow'];
    await run(built.input);
    expect(toolNames(built.model.requests[0])).toEqual(['echo', 'tool_search']);
    // The same skill, picked, does narrow.
    const picked = build([done()], {
      skills: provider([narrow]),
      tools: [echo, lookup, render],
      explicitSkill: 'narrow',
    });
    await run(picked.input);
    expect(toolNames(picked.model.requests[0])).toEqual(['echo']);
  });

  it('shows the host tools a default skill declares from the first step, without narrowing the rest', async () => {
    const hostTool = { ...echo, name: 'estimate_it', exposure: 'skill' } satisfies ToolDef<Ctx>;
    const withTool = skill('timing', { tools: ['estimate_it'], modelInvocable: false });
    const t = build([done()], { skills: provider([withTool]), tools: [echo, hostTool] });
    t.input.defaultSkills = ['timing'];
    await run(t.input);
    expect(toolNames(t.model.requests[0])).toEqual(['echo', 'estimate_it']);
  });

  it('skips a default skill that is not there, instead of ending the Turn', async () => {
    const t = await turn(provider([guide]), ['gone', 'guide'], [], 1);
    expect(t.events.at(-1)).toMatchObject({ type: 'run_end', end: { reason: 'completed' } });
    expect(notices(t.stored)).toHaveLength(1);
  });
});
