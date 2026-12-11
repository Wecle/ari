import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type CreateSkillRegistryOptions,
  createSkillRegistry,
  type SkillRegistry,
  type SkillSource,
} from './index';

/** The `.md` files directly in `<skill dir>/references`, in name order; none when there is no such folder. */
export async function readReferences(skillDir: string): Promise<{ path: string; text: string }[]> {
  const folder = join(skillDir, 'references');
  const entries = await readdir(folder, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    },
  );
  const names = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return Promise.all(
    names.map(async (name) => ({
      path: `references/${name}`,
      text: await readFile(join(folder, name), 'utf8'),
    })),
  );
}

/**
 * Reads skill files from `dir` for `createSkillRegistry`: `<dir>/<name>/SKILL.md` with its
 * `references/*.md` (one level, by file name), and `<dir>/*.md`. Entries come in name order.
 * A directory that does not exist throws ENOENT.
 */
export async function readSkillSources(dir: string): Promise<SkillSource[]> {
  const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  const sources: SkillSource[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const file = join(dir, entry.name, 'SKILL.md');
      const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (text !== null) {
        const references = await readReferences(join(dir, entry.name));
        sources.push({ origin: file, text, ...(references.length > 0 ? { references } : {}) });
      }
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      const file = join(dir, entry.name);
      sources.push({ origin: file, text: await readFile(file, 'utf8') });
    }
  }
  return sources;
}

/**
 * Loads a `SkillRegistry` from `dir`. Missing directories yield an empty registry; any malformed
 * skill file fails the load with `SkillParseError`.
 */
export async function loadSkillRegistry<TKind extends string = string>(
  dir: string,
  options?: CreateSkillRegistryOptions<TKind>,
): Promise<SkillRegistry<TKind>> {
  const sources = await readSkillSources(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return createSkillRegistry(sources, options);
}
