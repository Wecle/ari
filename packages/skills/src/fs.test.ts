import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadSkillRegistry, readSkillSources } from './fs';
import { createSkillProvider } from './index';

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ari-skills-fs-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('@wecle/ari-skills/fs', () => {
  it('loads folder skills with references and top-level markdown skills in sorted order', async () => {
    const root = await tempDir();
    await mkdir(join(root, 'alpha', 'references'), { recursive: true });
    await writeFile(
      join(root, 'alpha', 'SKILL.md'),
      '---\nname: alpha\ndescription: Alpha skill\n---\nAlpha body',
    );
    await writeFile(join(root, 'alpha', 'references', 'guide.md'), '# Guide\nDetails');
    await writeFile(
      join(root, 'beta.md'),
      '---\nname: beta\ndescription: Beta skill\n---\nBeta body',
    );

    const sources = await readSkillSources(root);
    expect(sources).toHaveLength(2);

    const registry = await loadSkillRegistry(root);
    expect(registry.all().map((s) => s.name)).toEqual(['alpha', 'beta']);

    const provider = createSkillProvider(registry);
    expect(provider.readReference('alpha', 'references/guide.md')).toBe('# Guide\nDetails');
  });

  it('returns an empty registry when directory does not exist', async () => {
    const registry = await loadSkillRegistry('/non-existent-ari-skills-dir-99999');
    expect(registry.all()).toEqual([]);
  });
});
