import { describe, expect, it } from 'vitest';
import {
  createSkillProvider,
  createSkillRegistry,
  type ParseSkillOptions,
  parseSkill,
  parseSkillDraft,
  SkillParseError,
  suggestSkillName,
} from './index';

const TEST_KINDS = ['global', 'node', 'material', 'screenplay', 'omni'] as const;
type TestKind = (typeof TEST_KINDS)[number];

const source = (frontmatter: string, body = '正文') => `---\n${frontmatter}\n---\n${body}`;

function parseError<TKind extends string = string>(
  text: string,
  options?: Omit<ParseSkillOptions<TKind>, 'origin'>,
): SkillParseError {
  try {
    parseSkill(text, { origin: 'x.md', ...options });
  } catch (error) {
    if (error instanceof SkillParseError) return error;
    throw error;
  }
  throw new Error('expected parseSkill to throw');
}

describe('parseSkill', () => {
  it('reads every frontmatter field and keeps the body as content', () => {
    const skill = parseSkill(
      source(
        [
          'name: storyboard',
          'description: 把剧本拆成分镜。',
          'allowedTools: [tool_search, read_file]',
          'modelInvocable: false',
          'userInvocable: true',
          'model: some-model',
        ].join('\n'),
        '# 步骤\n先读剧本。\n',
      ),
    );
    expect(skill).toEqual({
      name: 'storyboard',
      description: '把剧本拆成分镜。',
      allowedTools: ['tool_search', 'read_file'],
      modelInvocable: false,
      userInvocable: true,
      model: 'some-model',
      content: '# 步骤\n先读剧本。',
    });
  });

  it('defaults both invocability flags to true and leaves allowedTools and model out', () => {
    const skill = parseSkill(source('name: a\ndescription: d'));
    expect(skill).toMatchObject({ modelInvocable: true, userInvocable: true });
    expect('allowedTools' in skill).toBe(false);
    expect('model' in skill).toBe(false);
  });

  it('reads an optional title and category, and leaves them out when absent', () => {
    expect(
      parseSkill(source('name: a\ndescription: d\ntitle: 分镜拆解\ncategory: 分镜与镜头')),
    ).toMatchObject({ title: '分镜拆解', category: '分镜与镜头' });
    const plain = parseSkill(source('name: a\ndescription: d'));
    expect('title' in plain).toBe(false);
    expect('category' in plain).toBe(false);
  });

  it('keeps names to ASCII: localized labels belong in title', () => {
    expect(parseError(source('name: 分镜\ndescription: d')).message).toContain('name');
    expect(parseSkill(source('name: Sd25_a-b\ndescription: d')).name).toBe('Sd25_a-b');
  });

  it.each([
    ['no frontmatter at all', 'just text'],
    ['an empty name', source('name: ""\ndescription: d')],
    ['a missing description', source('name: a')],
    ['a blank description', source('name: a\ndescription: "  "')],
    ['a name with a space', source('name: "a b"\ndescription: d')],
    ['a name with a slash', source('name: a/b\ndescription: d')],
    ['a name with angle brackets', source('name: "a<b"\ndescription: d')],
    ['a name with a quote', source('name: "a\\"b"\ndescription: d')],
    ['a name longer than 64 characters', source(`name: ${'a'.repeat(65)}\ndescription: d`)],
    ['allowedTools that is not a list', source('name: a\ndescription: d\nallowedTools: x')],
    ['an empty tool name', source('name: a\ndescription: d\nallowedTools: [""]')],
    ['modelInvocable that is not a boolean', source('name: a\ndescription: d\nmodelInvocable: 1')],
    ['a blank title', source('name: a\ndescription: d\ntitle: "  "')],
    ['a title over 24 characters', source(`name: a\ndescription: d\ntitle: ${'题'.repeat(25)}`)],
    ['a blank category', source('name: a\ndescription: d\ncategory: "  "')],
    [
      'a category over 12 characters',
      source(`name: a\ndescription: d\ncategory: ${'类'.repeat(13)}`),
    ],
    ['an unknown field', source('name: a\ndescription: d\nextra: 1')],
    ['broken YAML', source('name: [a\ndescription: d')],
    ['an empty body', source('name: a\ndescription: d', '   \n')],
  ])('rejects %s with a SkillParseError that names the origin', (_label, text) => {
    const error = parseError(text);
    expect(error).toBeInstanceOf(SkillParseError);
    expect(error.origin).toBe('x.md');
    expect(error.message).toContain('x.md');
  });

  it('never evaluates JavaScript frontmatter', () => {
    const marker = '__skill_js_ran__';
    const text = `---js\n(globalThis.${marker} = true, ({ name: 'a', description: 'd' }))\n---\nbody`;
    expect(parseError(text)).toBeInstanceOf(SkillParseError);
    expect((globalThis as Record<string, unknown>)[marker]).toBeUndefined();
  });

  it('rejects non-YAML frontmatter languages', () => {
    expect(parseError('---json\n{"name":"a","description":"d"}\n---\nbody')).toBeInstanceOf(
      SkillParseError,
    );
  });
});

describe('createSkillRegistry', () => {
  const sources = [
    { origin: 'a.md', text: source('name: alpha\ndescription: 甲', 'A 正文') },
    {
      origin: 'b.md',
      text: source('name: beta\ndescription: 乙\nmodelInvocable: false', 'B 正文'),
    },
    {
      origin: 'c.md',
      text: source('name: gamma\ndescription: 丙\nuserInvocable: false', 'C 正文'),
    },
  ];

  it('finds skills by exact name and optional aliases', () => {
    const registry = createSkillRegistry(sources, { aliases: { old_alpha: 'alpha' } });
    expect(registry.find('alpha')?.content).toBe('A 正文');
    expect(registry.find('old_alpha')?.name).toBe('alpha');
    expect(registry.find('Alpha')).toBeNull();
    expect(registry.find('missing')).toBeNull();
    expect(registry.all().map((skill) => skill.name)).toEqual(['alpha', 'beta', 'gamma']);
  });

  it('refuses two skills with the same name and names both origins', () => {
    const duplicate = [...sources, { origin: 'd.md', text: sources[0]?.text ?? '' }];
    try {
      createSkillRegistry(duplicate);
      throw new Error('expected a throw');
    } catch (error) {
      expect(error).toBeInstanceOf(SkillParseError);
      expect((error as SkillParseError).message).toContain('a.md');
      expect((error as SkillParseError).message).toContain('d.md');
    }
  });

  it('fails the whole set when one source does not parse, naming it', () => {
    expect(() =>
      createSkillRegistry([...sources, { origin: 'bad.md', text: 'no frontmatter' }]),
    ).toThrow(/bad\.md/);
  });

  it('does not let a name such as __proto__ or constructor reach Object.prototype', () => {
    const registry = createSkillRegistry(sources, { aliases: { a: 'alpha' } });
    expect(registry.find('constructor')).toBeNull();
    expect(registry.find('__proto__')).toBeNull();
    expect(registry.find('toString')).toBeNull();
  });
});

describe('createSkillProvider', () => {
  const registry = createSkillRegistry([
    { origin: 'a.md', text: source('name: alpha\ndescription: 甲\nallowedTools: [t]', 'A') },
    { origin: 'b.md', text: source('name: beta\ndescription: 乙\nmodelInvocable: false', 'B') },
  ]);
  const provider = createSkillProvider(registry);

  it('lists metadata without the body, userInvocable or model', () => {
    expect(provider.list()).toEqual([
      { name: 'alpha', description: '甲', modelInvocable: true, allowedTools: ['t'] },
      { name: 'beta', description: '乙', modelInvocable: false },
    ]);
  });

  it('gets a skill with its body, and null for an unknown name', () => {
    expect(provider.get('alpha')).toEqual({
      name: 'alpha',
      description: '甲',
      modelInvocable: true,
      allowedTools: ['t'],
      content: 'A',
    });
    expect(provider.get('nope')).toBeNull();
  });

  it('hands out copies, so a caller cannot change a skill', () => {
    const first = provider.list()[0];
    first?.allowedTools?.push('x');
    expect(provider.get('alpha')?.allowedTools).toEqual(['t']);
    const skill = provider.get('alpha');
    if (skill) skill.content = 'changed';
    expect(provider.get('alpha')?.content).toBe('A');
  });
});

describe('skill kinds (generic and allowlisted)', () => {
  it('accepts arbitrary ASCII kind identifiers when allowedKinds is omitted', () => {
    const registry = createSkillRegistry([
      { origin: 'a.md', text: source('name: cli-only\ndescription: d\nkinds: [tui, web]') },
    ]);
    expect(createSkillProvider(registry, 'tui').get('cli-only')?.name).toBe('cli-only');
    expect(createSkillProvider(registry, 'worker').get('cli-only')).toBeNull();
  });

  it('enforces allowedKinds when provided', () => {
    const registry = createSkillRegistry<TestKind>(
      [
        { origin: 'a.md', text: source('name: everywhere\ndescription: d') },
        { origin: 'b.md', text: source('name: text-only\ndescription: d\nkinds: [global, node]') },
      ],
      { allowedKinds: TEST_KINDS },
    );

    expect(createSkillProvider(registry, 'material').get('text-only')).toBeNull();
    expect(
      createSkillProvider(registry, 'node')
        .list()
        .map((entry) => entry.name),
    ).toEqual(['everywhere', 'text-only']);

    expect(
      parseError(source('name: a\ndescription: d\nkinds: [canvas]'), { allowedKinds: TEST_KINDS })
        .message,
    ).toContain('kinds');
    expect(
      parseError(source('name: a\ndescription: d\nkinds: []'), { allowedKinds: TEST_KINDS })
        .message,
    ).toContain('kinds');
  });
});

describe('skill references', () => {
  const body = (title: string) => `# ${title}\n\n内容`;
  const withReferences = (references: { path: string; text: string }[]) =>
    createSkillRegistry([
      {
        origin: 'skills/story/SKILL.md',
        text: source('name: story\ndescription: d', '正文'),
        references,
      },
    ]);
  const refError = (references: { path: string; text: string }[]): SkillParseError => {
    try {
      withReferences(references);
    } catch (error) {
      if (error instanceof SkillParseError) return error;
      throw error;
    }
    throw new Error('expected createSkillRegistry to throw');
  };

  it('keeps each reference with its path, its first # or ## heading as title, and its size', () => {
    const registry = withReferences([
      { path: 'references/a-one.md', text: body('第一份') },
      { path: 'references/b2.md', text: '前言\n\n## 二级标题\n\n### 三级\n' },
      { path: 'references/c.md', text: '没有标题的文件\n' },
    ]);
    const refs = registry.find('story')?.references;
    expect(refs?.map(({ path, title, chars }) => ({ path, title, chars }))).toEqual([
      { path: 'references/a-one.md', title: '第一份', chars: body('第一份').length },
      {
        path: 'references/b2.md',
        title: '二级标题',
        chars: '前言\n\n## 二级标题\n\n### 三级\n'.length,
      },
      { path: 'references/c.md', title: 'c.md', chars: '没有标题的文件\n'.length },
    ]);
  });

  it('does not take a # line inside a code fence for the title', () => {
    const text = '```bash\n# 注释不是标题\n```\n\n# 真标题\n';
    expect(
      withReferences([{ path: 'references/x.md', text }]).find('story')?.references?.[0]?.title,
    ).toBe('真标题');
  });

  it.each([
    ['upper case', 'references/Bad.md'],
    ['a space', 'references/a b.md'],
    ['a leading dash', 'references/-a.md'],
    ['an underscore', 'references/a_b.md'],
    ['no .md', 'references/a.txt'],
    ['a nested folder', 'references/sub/a.md'],
    ['another folder', 'docs/a.md'],
    ['a dot-dot', 'references/../a.md'],
    ['a Chinese name', 'references/参考.md'],
  ])('rejects a reference file with %s, naming the file', (_label, path) => {
    const error = refError([{ path, text: body('x') }]);
    expect(error).toBeInstanceOf(SkillParseError);
    expect(error.message).toContain(path);
    expect(error.message).toContain('skills/story/SKILL.md');
  });

  it('accepts 40 references and rejects 41', () => {
    const files = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        path: `references/r${i}.md`,
        text: body(`R${i}`),
      }));
    expect(withReferences(files(40)).find('story')?.references).toHaveLength(40);
    expect(refError(files(41)).message).toContain('40');
  });

  it('accepts a 40,000-character reference and rejects one character more', () => {
    const exactly = { path: 'references/big.md', text: 'a'.repeat(40_000) };
    expect(withReferences([exactly]).find('story')?.references?.[0]?.chars).toBe(40_000);
    expect(refError([{ ...exactly, text: 'a'.repeat(40_001) }]).message).toContain(
      'references/big.md',
    );
  });
});

describe('modelInvocable as a list of kinds', () => {
  const registry = createSkillRegistry<TestKind>(
    [
      {
        origin: 'a.md',
        text: source('name: some\ndescription: d\nmodelInvocable: [global, node]'),
      },
      { origin: 'b.md', text: source('name: yes\ndescription: d\nmodelInvocable: true') },
      { origin: 'c.md', text: source('name: no\ndescription: d\nmodelInvocable: false') },
    ],
    { allowedKinds: TEST_KINDS },
  );

  it('evaluates to a boolean for the kind the provider serves', () => {
    expect(createSkillProvider(registry, 'global').get('some')?.modelInvocable).toBe(true);
    expect(createSkillProvider(registry, 'omni').get('some')?.modelInvocable).toBe(false);
    expect(createSkillProvider(registry).get('some')?.modelInvocable).toBe(true);
  });

  it('forwards optional boundaryNotice metadata on the returned SkillProvider', () => {
    const p = createSkillProvider(registry, 'global', {
      boundaryNotice: { skill: '（保密）', reference: '（保密参考）' },
    });
    expect(p.boundaryNotice).toEqual({ skill: '（保密）', reference: '（保密参考）' });
  });

  it('rejects unknown kind when allowedKinds is configured', () => {
    expect(
      parseError(source('name: a\ndescription: d\nmodelInvocable: [unknown]'), {
        allowedKinds: TEST_KINDS,
      }).message,
    ).toContain('modelInvocable');
  });
});

describe('parseSkillDraft', () => {
  it('reads a skill file and drops platform-only fields with warnings', () => {
    const draft = parseSkillDraft(
      source(
        'name: storyboard\ntitle: 分镜\ndescription: 拆分镜\ntools: [a]\nallowedTools: [b]\nmodel: x\nfoo: 1\ncategory: 其他',
        '# 分镜\n正文',
      ),
    );
    expect(draft).toMatchObject({
      name: 'storyboard',
      title: '分镜',
      description: '拆分镜',
      content: '# 分镜\n正文',
    });
    expect(draft.warnings).toEqual(
      expect.arrayContaining([
        '未知字段 foo 已忽略',
        'tools 只对平台技能开放，已移除',
        'allowedTools 只对平台技能开放，已移除',
        'model 只对平台技能开放，已移除',
        'category 由平台决定，已忽略',
      ]),
    );
  });

  it('proposes a free name inside 64 characters when taken', () => {
    const long = 'a'.repeat(64);
    const suggestion = suggestSkillName(long, new Set([long, `my-${long}`.slice(0, 64)]));
    expect(suggestion).toHaveLength(64);
    expect(suggestion.endsWith('-2')).toBe(true);
  });
});
