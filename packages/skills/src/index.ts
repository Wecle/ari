// Skills as SKILL.md files: YAML frontmatter plus a Markdown body.
// Nothing here reads a file: the host (or `@wecle/ari-skills/fs`) supplies the text, so this entry point
// stays pure and works in Node, Edge, and browser runtimes alike.
import matter from 'gray-matter';
import { z } from 'zod';

export const MAX_NAME_CHARS = 64;
// ASCII letters and digits, then those plus `_` and `-`. The name is what is typed after `/` and quoted in
// prompts and in the `<skill name="…">` boundary; localized labels belong in `title`.
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
export const MAX_TITLE_CHARS = 24;
export const MAX_CATEGORY_CHARS = 12;

const notBlank = (text: string) => text.trim().length > 0;

// A reference file is `references/<name>.md`, one level deep. The name is what the model passes back to
// `read_skill_reference`, so it stays plain ASCII.
const REFERENCE_PATH = /^references\/[a-z0-9][a-z0-9-]*\.md$/;
export const MAX_REFERENCES = 40;
export const MAX_REFERENCE_CHARS = 40_000;

function createFrontmatterSchema<TKind extends string>(allowedKinds?: readonly TKind[]) {
  const kindSchema: z.ZodType<TKind> =
    allowedKinds && allowedKinds.length > 0
      ? z.enum(allowedKinds as unknown as [TKind, ...TKind[]])
      : (z
          .string()
          .max(MAX_NAME_CHARS)
          .regex(
            NAME,
            'kind must be ASCII letters, digits, "_" or "-"',
          ) as unknown as z.ZodType<TKind>);

  return z
    .object({
      name: z
        .string()
        .max(MAX_NAME_CHARS)
        .regex(NAME, 'name must be ASCII letters, digits, "_" or "-"'),
      title: z.string().max(MAX_TITLE_CHARS).refine(notBlank, 'title is blank').optional(),
      category: z.string().max(MAX_CATEGORY_CHARS).refine(notBlank, 'category is blank').optional(),
      description: z.string().refine(notBlank, 'description is blank'),
      allowedTools: z.array(z.string().min(1)).optional(),
      kinds: z.array(kindSchema).min(1).optional(),
      tools: z.array(z.string().min(1)).optional(),
      modelInvocable: z.union([z.boolean(), z.array(kindSchema).min(1)]).default(true),
      userInvocable: z.boolean().default(true),
      model: z.string().min(1).optional(),
    })
    .strict();
}

export interface ParseSkillOptions<TKind extends string = string> {
  origin?: string;
  /** Optional allowlist of agent kinds; when provided, `kinds` and `modelInvocable` arrays are validated against it. */
  allowedKinds?: readonly TKind[];
}

/** A parsed skill, with the flags the host needs beyond what the kernel's `SkillMeta` carries. */
export interface ParsedSkill<TKind extends string = string> {
  name: string;
  /** One sentence: it is what the catalog in the system prompt shows. */
  description: string;
  /** The display name shown in pickers; left out, the host shows `name`. */
  title?: string;
  /** The group a picker files the skill under; left out, the host uses its default. */
  category?: string;
  /** Tools the skill may use when the user picks it; left out, the Turn is not restricted. */
  allowedTools?: string[];
  /** The kinds of agent that get the skill (catalog, `load_skill`, `/name`); left out, every kind does. */
  kinds?: TKind[];
  /** Host tools the skill uses; they are visible only while the skill is in use. */
  tools?: string[];
  /**
   * The model may load it with `load_skill`: everywhere (true, the default), nowhere (false), or only in the
   * agents of these kinds; in the others the user may still pick it.
   */
  modelInvocable: boolean | TKind[];
  /** The user may pick it with `/name` or bind it to an agent. Default true. */
  userInvocable: boolean;
  /** A model preference of the skill. Parsed and kept; the host decides whether to honor it. */
  model?: string;
  /** The Markdown body, trimmed. */
  content: string;
  /** The files of the skill's `references/` the model may read on demand; left out when there are none. */
  references?: SkillReference[];
}

export interface SkillReference {
  /** `references/<name>.md`. */
  path: string;
  /** The file's first `#` or `##` heading, else its file name. */
  title: string;
  chars: number;
  text: string;
}

export interface SkillSource {
  /** Where the text came from (a file name or `builtin:name`); it only appears in error messages. */
  origin: string;
  text: string;
  /** The files of the skill's `references/` directory, read by the host. */
  references?: { path: string; text: string }[];
}

/** A skill that cannot be used: broken frontmatter, a missing field, a duplicate name. */
export class SkillParseError extends Error {
  override name = 'SkillParseError';
  constructor(
    message: string,
    readonly origin: string,
  ) {
    super(`技能 ${origin}：${message}`);
  }
}

const refuseJavaScript = {
  parse() {
    throw new Error('JavaScript frontmatter is not allowed');
  },
};

/**
 * Parses one SKILL.md. Throws `SkillParseError`. Frontmatter is YAML only: gray-matter evaluates
 * `---js` blocks by default, which is explicitly switched off here.
 */
export function parseSkill<TKind extends string = string>(
  text: string,
  options?: ParseSkillOptions<TKind>,
): ParsedSkill<TKind> {
  const origin = options?.origin ?? 'SKILL.md';
  let file: ReturnType<typeof matter>;
  try {
    file = matter(text, {
      language: 'yaml',
      engines: { javascript: refuseJavaScript, js: refuseJavaScript },
    });
  } catch (error) {
    throw new SkillParseError(
      `frontmatter 无法解析（${error instanceof Error ? error.message.split('\n')[0] : '未知错误'}）`,
      origin,
    );
  }
  if (typeof file.matter !== 'string' || file.matter.trim() === '') {
    throw new SkillParseError('缺少 frontmatter', origin);
  }
  if (file.language !== 'yaml') {
    throw new SkillParseError('frontmatter 只支持 YAML', origin);
  }
  const frontmatterSchema = createFrontmatterSchema(options?.allowedKinds);
  const parsed = frontmatterSchema.safeParse(file.data);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue?.path.join('.') || 'frontmatter';
    throw new SkillParseError(`字段 ${field} 不合法（${issue?.message ?? '未知原因'}）`, origin);
  }
  const content = file.content.trim();
  if (content === '') throw new SkillParseError('正文为空', origin);
  const {
    name,
    title,
    category,
    description,
    allowedTools,
    tools,
    kinds,
    modelInvocable,
    userInvocable,
    model,
  } = parsed.data;
  return {
    name,
    ...(title ? { title } : {}),
    ...(category ? { category } : {}),
    description,
    ...(allowedTools ? { allowedTools } : {}),
    ...(tools ? { tools } : {}),
    ...(kinds ? { kinds } : {}),
    modelInvocable,
    userInvocable,
    ...(model ? { model } : {}),
    content,
  };
}

/** The first `#` or `##` heading outside a code fence, else null. */
function headingOf(text: string): string | null {
  let fence: string | null = null;
  for (const line of text.split('\n')) {
    const marker = /^\s*(```|~~~)/.exec(line)?.[1];
    if (marker) {
      fence = fence === null ? marker : fence === marker ? null : fence;
      continue;
    }
    if (fence !== null) continue;
    const heading = /^#{1,2}[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line)?.[1]?.trim();
    if (heading) return heading;
  }
  return null;
}

/** Checks a skill's reference files; a bad one fails the skill, naming the file. */
function parseReferences(
  files: readonly { path: string; text: string }[],
  origin: string,
): SkillReference[] {
  if (files.length > MAX_REFERENCES) {
    throw new SkillParseError(`参考文件最多 ${MAX_REFERENCES} 个，现有 ${files.length} 个`, origin);
  }
  const seen = new Set<string>();
  return files.map(({ path, text }) => {
    if (!REFERENCE_PATH.test(path)) {
      throw new SkillParseError(
        `参考文件 ${path} 的路径不合法（须为 references/ 下小写字母、数字和 "-" 组成的 .md 文件）`,
        origin,
      );
    }
    if (seen.has(path)) throw new SkillParseError(`参考文件 ${path} 重复`, origin);
    seen.add(path);
    if (!notBlank(text)) throw new SkillParseError(`参考文件 ${path} 为空`, origin);
    if (text.length > MAX_REFERENCE_CHARS) {
      throw new SkillParseError(
        `参考文件 ${path} 有 ${text.length} 字，超过上限 ${MAX_REFERENCE_CHARS} 字`,
        origin,
      );
    }
    return {
      path,
      title: headingOf(text) ?? path.slice('references/'.length),
      chars: text.length,
      text,
    };
  });
}

/** Whether the skill is offered to agents of `kind`. */
export const skillAppliesTo = <TKind extends string>(
  skill: Pick<ParsedSkill<TKind>, 'kinds'>,
  kind: TKind,
): boolean => skill.kinds === undefined || skill.kinds.includes(kind);

/** Evaluates `modelInvocable` to a boolean for `kind`; with no kind, whether any kind may load it. */
export const skillModelInvocableFor = <TKind extends string>(
  flag: ParsedSkill<TKind>['modelInvocable'],
  kind?: TKind,
): boolean =>
  typeof flag === 'boolean' ? flag : kind === undefined ? flag.length > 0 : flag.includes(kind);

export interface SkillRegistry<TKind extends string = string> {
  /** The skill of exactly this name (or configured alias), or null. */
  find(name: string): ParsedSkill<TKind> | null;
  all(): ParsedSkill<TKind>[];
}

export interface CreateSkillRegistryOptions<TKind extends string = string> {
  /** Optional allowlist of agent kinds validated during parsing. */
  allowedKinds?: readonly TKind[];
  /** Optional legacy/alias name mapping (`oldName -> canonicalName`); aliases are resolved by `find()` only and never listed by `all()`. */
  aliases?: Readonly<Record<string, string>>;
}

/** Parses every source up front: one bad file fails the set, naming it, so it is caught at startup. */
export function createSkillRegistry<TKind extends string = string>(
  sources: readonly SkillSource[],
  options?: CreateSkillRegistryOptions<TKind>,
): SkillRegistry<TKind> {
  const byName = new Map<string, { skill: ParsedSkill<TKind>; origin: string }>();
  for (const source of sources) {
    const parsed = parseSkill(source.text, {
      origin: source.origin,
      ...(options?.allowedKinds ? { allowedKinds: options.allowedKinds } : {}),
    });
    const references = parseReferences(source.references ?? [], source.origin);
    const skill: ParsedSkill<TKind> = references.length > 0 ? { ...parsed, references } : parsed;
    const existing = byName.get(skill.name);
    if (existing) {
      throw new SkillParseError(
        `名称「${skill.name}」与 ${existing.origin} 重复（${source.origin}）`,
        source.origin,
      );
    }
    byName.set(skill.name, { skill, origin: source.origin });
  }
  const aliases = options?.aliases;
  return {
    find(name) {
      const direct = byName.get(name)?.skill;
      if (direct) return direct;
      if (aliases && Object.hasOwn(aliases, name)) {
        const target = aliases[name];
        return target ? (byName.get(target)?.skill ?? null) : null;
      }
      return null;
    },
    all: () => [...byName.values()].map((entry) => entry.skill),
  };
}

/** Structurally compatible with `@wecle/ari-kernel`'s `SkillMeta` and `Skill` without importing `@wecle/ari-kernel`. */
export interface ProvidedSkillMeta {
  name: string;
  description: string;
  modelInvocable: boolean;
  allowedTools?: string[];
  references?: { path: string; title: string; chars: number }[];
  tools?: string[];
}
export interface ProvidedSkill extends ProvidedSkillMeta {
  content: string;
}

const meta = <TKind extends string>(
  skill: ParsedSkill<TKind>,
  kind: TKind | undefined,
): ProvidedSkillMeta => ({
  name: skill.name,
  description: skill.description,
  modelInvocable: skillModelInvocableFor(skill.modelInvocable, kind),
  ...(skill.allowedTools ? { allowedTools: [...skill.allowedTools] } : {}),
  ...(skill.references
    ? {
        references: skill.references.map(({ path, title, chars }) => ({ path, title, chars })),
      }
    : {}),
  ...(skill.tools ? { tools: [...skill.tools] } : {}),
});

export interface CreateSkillProviderOptions {
  /** Optional custom `<skill>` / `<skill-reference>` boundary preamble lines forwarded to `@wecle/ari-kernel`. */
  boundaryNotice?: {
    skill?: string;
    reference?: string;
  };
}

/**
 * A `SkillProvider` for `@wecle/ari-kernel` over a registry. Every call returns copies. With `kind`, it
 * serves only the skills that apply to that kind of agent and resolves `modelInvocable` for it.
 */
export function createSkillProvider<TKind extends string = string>(
  registry: SkillRegistry<TKind>,
  kind?: TKind,
  options?: CreateSkillProviderOptions,
) {
  const visible = (skill: ParsedSkill<TKind>) => kind === undefined || skillAppliesTo(skill, kind);
  return {
    ...(options?.boundaryNotice ? { boundaryNotice: { ...options.boundaryNotice } } : {}),
    list: (): ProvidedSkillMeta[] =>
      registry
        .all()
        .filter(visible)
        .map((skill) => meta(skill, kind)),
    get(name: string): ProvidedSkill | null {
      const skill = registry.find(name);
      return skill && visible(skill) ? { ...meta(skill, kind), content: skill.content } : null;
    },
    /** One reference of a skill this provider serves, whole; null for anything not in the skill's list. */
    readReference(name: string, path: string): string | null {
      const skill = registry.find(name);
      if (!skill || !visible(skill)) return null;
      return skill.references?.find((reference) => reference.path === path)?.text ?? null;
    },
  };
}

/** What `parseSkillDraft` makes of pasted text: the fields a user may set, and what was left out and why. */
export interface SkillDraft {
  /** A valid call name; empty only when nothing usable could be made of the text. */
  name: string;
  title: string;
  description: string;
  content: string;
  /** Things the import dropped or could not use: unknown fields, platform-only fields, a changed name. */
  warnings: string[];
  /** Set when the name the text asked for is taken: a valid free name to put in its place. */
  conflict?: { name: string; suggestion: string };
}

const DRAFT_STRIPPED = ['tools', 'allowedTools', 'model'] as const;
const DRAFT_KNOWN = new Set([
  'name',
  'title',
  'category',
  'description',
  'kinds',
  'modelInvocable',
  'userInvocable',
  ...DRAFT_STRIPPED,
]);
const DRAFT_IGNORED_KNOWN = ['category', 'kinds', 'modelInvocable', 'userInvocable'] as const;

/** An ASCII call name from free text: letters and digits joined by `-`, at most 64, or '' when nothing is left. */
function slugName(text: string): string {
  const slug = text
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_NAME_CHARS)
    .replace(/-+$/g, '');
  return NAME.test(slug) ? slug : '';
}

/** `my-<name>`, then `<name>-2`, `<name>-3`, …: valid, at most 64 characters, and not in `taken` (compared in lower case). */
export function suggestSkillName(name: string, taken: ReadonlySet<string>): string {
  const free = (candidate: string) => !taken.has(candidate.toLowerCase());
  const mine = `my-${name}`.slice(0, MAX_NAME_CHARS);
  if (NAME.test(mine) && free(mine)) return mine;
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`;
    const candidate = name.slice(0, MAX_NAME_CHARS - suffix.length) + suffix;
    if (free(candidate)) return candidate;
  }
}

/**
 * Reads pasted Markdown as a draft of a user-owned skill. Never throws: whatever cannot be used is
 * reported in `warnings`.
 */
export function parseSkillDraft(
  text: string,
  options: { taken?: ReadonlySet<string> } = {},
): SkillDraft {
  const taken = options.taken ?? new Set<string>();
  const warnings: string[] = [];
  let data: Record<string, unknown> = {};
  let body = text;
  try {
    const file = matter(text, {
      language: 'yaml',
      engines: { javascript: refuseJavaScript, js: refuseJavaScript },
    });
    if (typeof file.matter === 'string' && file.matter.trim() !== '' && file.language === 'yaml') {
      data =
        file.data && typeof file.data === 'object' ? (file.data as Record<string, unknown>) : {};
      body = file.content;
    }
  } catch {
    warnings.push('frontmatter 无法解析，已按纯文本处理');
  }

  for (const key of Object.keys(data)) {
    if (!DRAFT_KNOWN.has(key)) warnings.push(`未知字段 ${key} 已忽略`);
  }
  for (const key of DRAFT_STRIPPED) {
    if (key in data) warnings.push(`${key} 只对平台技能开放，已移除`);
  }
  for (const key of DRAFT_IGNORED_KNOWN) {
    if (key in data) warnings.push(`${key} 由平台决定，已忽略`);
  }

  const content = body.trim();
  const heading = headingOf(content);
  const asked = typeof data.name === 'string' ? data.name.trim() : '';
  const titleText = typeof data.title === 'string' ? data.title.trim() : '';
  const title = Array.from(titleText || heading || '')
    .slice(0, MAX_TITLE_CHARS)
    .join('');
  const description =
    typeof data.description === 'string' && notBlank(data.description)
      ? data.description.trim()
      : '';

  let name = NAME.test(asked) && asked.length <= MAX_NAME_CHARS ? asked : '';
  if (asked !== '' && name === '') {
    name = slugName(asked);
    warnings.push(name ? `调用名「${asked}」不合法，已改为 ${name}` : `调用名「${asked}」不合法`);
  }
  if (name === '') name = slugName(titleText || heading || '');

  const draft: SkillDraft = { name, title, description, content, warnings };
  if (name !== '' && taken.has(name.toLowerCase())) {
    draft.conflict = { name, suggestion: suggestSkillName(name, taken) };
  }
  return draft;
}
