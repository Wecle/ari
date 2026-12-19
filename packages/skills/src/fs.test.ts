import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  discoverSkillRegistry,
  discoverSkillSources,
  discoverSubdirSkillSources,
  findGitRootForSkills,
  loadSkillRegistry,
  readSkillSources,
} from './fs';
import { createSkillProvider, createSkillRegistry, SkillParseError } from './index';

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ari-skills-fs-'));
  dirs.push(dir);
  return dir;
}

function makeSkillMd(name: string, description: string, body = `${name} body`): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;
}

async function writeFolderSkill(
  skillsRoot: string,
  folder: string,
  name: string,
  description: string,
  body?: string,
): Promise<string> {
  const dir = join(skillsRoot, folder);
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'SKILL.md');
  await writeFile(file, makeSkillMd(name, description, body));
  return file;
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

  describe('findGitRootForSkills', () => {
    it('locates both standard .git directories and worktree .git files while refusing $HOME/.git', async () => {
      const base = await tempDir();
      const fakeHome = join(base, 'home');
      // Dotfiles git repo directly in $HOME must be refused
      await mkdir(join(fakeHome, '.git'), { recursive: true });
      const scratch = join(fakeHome, 'scratch', 'notes');
      await mkdir(scratch, { recursive: true });

      expect(await findGitRootForSkills(scratch, { homeDir: fakeHome })).toBeNull();
      expect(await findGitRootForSkills(fakeHome, { homeDir: fakeHome })).toBeNull();

      // Standard .git directory inside $HOME/projects/repo-a
      const repoA = join(fakeHome, 'projects', 'repo-a');
      const nestedA = join(repoA, 'packages', 'core');
      await mkdir(join(repoA, '.git'), { recursive: true });
      await mkdir(nestedA, { recursive: true });
      expect(await findGitRootForSkills(nestedA, { homeDir: fakeHome })).toBe(
        await realpath(repoA),
      );

      // Git worktree `.git` file inside $HOME/projects/repo-wt
      const repoWt = join(fakeHome, 'projects', 'repo-wt');
      const nestedWt = join(repoWt, 'apps', 'cli');
      await mkdir(nestedWt, { recursive: true });
      await writeFile(join(repoWt, '.git'), 'gitdir: ../repo-a/.git/worktrees/wt1\n');
      expect(await findGitRootForSkills(nestedWt, { homeDir: fakeHome })).toBe(
        await realpath(repoWt),
      );
    });
  });

  describe('discoverSkillSources & discoverSkillRegistry', () => {
    it('applies ascending precedence across global ~/.ari/skills, repo skills, and repo .ari/skills', async () => {
      const base = await tempDir();
      const fakeHome = join(base, 'home');
      const ariHome = join(fakeHome, '.ari');
      const repo = join(fakeHome, 'repo');
      await mkdir(join(repo, '.git'), { recursive: true });

      // 1. User global (~/.ari/skills)
      await writeFolderSkill(
        join(ariHome, 'skills'),
        'deploy',
        'deploy',
        'Global deploy',
        'global deploy steps',
      );
      await writeFolderSkill(
        join(ariHome, 'skills'),
        'review',
        'review',
        'Global review',
        'global review steps',
      );
      await writeFolderSkill(
        join(ariHome, 'skills'),
        'personal',
        'personal',
        'Personal helper',
        'personal steps',
      );

      // 2. Repo <repo>/skills overrides global `deploy` and `review`
      await writeFolderSkill(
        join(repo, 'skills'),
        'deploy',
        'deploy',
        'Repo skills deploy',
        'repo skills deploy steps',
      );
      await writeFolderSkill(
        join(repo, 'skills'),
        'review',
        'review',
        'Repo skills review',
        'repo skills review steps',
      );

      // 3. Repo <repo>/.ari/skills overrides `deploy` (and attaches a reference)
      await writeFolderSkill(
        join(repo, '.ari', 'skills'),
        'deploy',
        'deploy',
        'Repo dot-ari deploy',
        'repo dot-ari deploy steps',
      );
      await mkdir(join(repo, '.ari', 'skills', 'deploy', 'references'), { recursive: true });
      await writeFile(
        join(repo, '.ari', 'skills', 'deploy', 'references', 'checklist.md'),
        '# Release Checklist\nVerify canary',
      );

      const registry = await discoverSkillRegistry({
        cwd: repo,
        homeDir: fakeHome,
        ariHome,
      });

      expect(registry.all().map((s) => s.name)).toEqual(['deploy', 'personal', 'review']);
      expect(registry.find('personal')?.description).toBe('Personal helper');
      expect(registry.find('review')?.description).toBe('Repo skills review');
      expect(registry.find('deploy')?.description).toBe('Repo dot-ari deploy');
      expect(registry.find('deploy')?.content).toBe('repo dot-ari deploy steps');

      const provider = createSkillProvider(registry);
      expect(provider.readReference('deploy', 'references/checklist.md')).toBe(
        '# Release Checklist\nVerify canary',
      );
    });

    it('walks ancestors from monorepo root down to subpackage cwd and supports includeSubdirs', async () => {
      const base = await tempDir();
      const fakeHome = join(base, 'home');
      const repo = join(fakeHome, 'monorepo');
      const pkgWeb = join(repo, 'apps', 'web');
      const pkgApi = join(repo, 'apps', 'api');
      await mkdir(pkgWeb, { recursive: true });
      await mkdir(pkgApi, { recursive: true });
      await writeFile(join(repo, '.git'), 'gitdir: /tmp/fake-worktree\n');

      await writeFolderSkill(
        join(fakeHome, '.ari', 'skills'),
        'shared',
        'shared',
        'from-global',
        'global',
      );
      await writeFolderSkill(join(repo, 'skills'), 'shared', 'shared', 'from-root-skills', 'r1');
      await writeFolderSkill(
        join(repo, '.ari', 'skills'),
        'shared',
        'shared',
        'from-root-dot-ari',
        'r2',
      );
      await writeFolderSkill(join(repo, '.ari', 'skills'), 'root-only', 'root-only', 'Root skill');
      await writeFolderSkill(
        join(repo, 'apps', 'skills'),
        'shared',
        'shared',
        'from-apps-skills',
        'a1',
      );
      await writeFolderSkill(
        join(repo, 'apps', '.ari', 'skills'),
        'shared',
        'shared',
        'from-apps-dot-ari',
        'a2',
      );
      await writeFolderSkill(join(pkgWeb, 'skills'), 'shared', 'shared', 'from-web-skills', 'w1');
      await writeFolderSkill(
        join(pkgWeb, '.ari', 'skills'),
        'shared',
        'shared',
        'from-web-dot-ari',
        'w2',
      );
      await writeFolderSkill(join(pkgWeb, '.ari', 'skills'), 'web-only', 'web-only', 'Web skill');
      await writeFolderSkill(join(pkgApi, '.ari', 'skills'), 'api-only', 'api-only', 'API skill');

      // Excluded dirs should never be scanned by includeSubdirs
      await writeFolderSkill(
        join(repo, 'node_modules', 'dep', '.ari', 'skills'),
        'ignored-nm',
        'ignored-nm',
        'Should be ignored',
      );
      await writeFolderSkill(
        join(repo, 'dist', 'out', '.ari', 'skills'),
        'ignored-dist',
        'ignored-dist',
        'Should be ignored',
      );

      // Running from `apps/web` without includeSubdirs discovers global -> root -> apps -> apps/web
      const webRegistry = await discoverSkillRegistry({
        cwd: pkgWeb,
        homeDir: fakeHome,
      });
      expect(webRegistry.find('shared')?.description).toBe('from-web-dot-ari');
      expect(webRegistry.find('root-only')?.description).toBe('Root skill');
      expect(webRegistry.find('web-only')?.description).toBe('Web skill');
      expect(webRegistry.find('api-only')).toBeNull();

      // Running from monorepo root with includeSubdirs: true discovers subpackage .ari/skills eagerly
      const rootEagerRegistry = await discoverSkillRegistry({
        cwd: repo,
        homeDir: fakeHome,
        includeSubdirs: true,
      });
      expect(rootEagerRegistry.find('api-only')?.description).toBe('API skill');
      expect(rootEagerRegistry.find('web-only')?.description).toBe('Web skill');
      expect(rootEagerRegistry.find('ignored-nm')).toBeNull();
      expect(rootEagerRegistry.find('ignored-dist')).toBeNull();
    });

    it('applies extraDirs ($ARI_SKILLS_DIR) as highest precedence and ignores empty or missing extraDirs', async () => {
      const base = await tempDir();
      const fakeHome = join(base, 'home');
      const repo = join(fakeHome, 'repo');
      const extraOutside = join(base, 'custom-ari-skills');
      const extraRelative = join(repo, 'vendor-skills');
      await mkdir(join(repo, '.git'), { recursive: true });

      await writeFolderSkill(join(fakeHome, '.ari', 'skills'), 'deploy', 'deploy', 'Global');
      await writeFolderSkill(join(repo, '.ari', 'skills'), 'deploy', 'deploy', 'Repo');
      await writeFolderSkill(extraRelative, 'deploy', 'deploy', 'Relative extra');
      await writeFolderSkill(extraOutside, 'deploy', 'deploy', 'Explicit ARI_SKILLS_DIR');
      await writeFolderSkill(extraOutside, 'ops', 'ops', 'Ops runbook');

      const registry = await discoverSkillRegistry({
        cwd: repo,
        homeDir: fakeHome,
        extraDirs: ['', '   ', '/non-existent-extra-dir-12345', 'vendor-skills', extraOutside],
      });

      expect(registry.find('deploy')?.description).toBe('Explicit ARI_SKILLS_DIR');
      expect(registry.find('ops')?.description).toBe('Ops runbook');
    });

    it('deduplicates overlapping directories by realpath/inode and surfaces SkillParseError on malformed or intra-dir duplicate skills', async () => {
      const base = await tempDir();
      const fakeHome = join(base, 'home');
      await writeFolderSkill(join(fakeHome, '.ari', 'skills'), 'solo', 'solo', 'Home skill');

      // When cwd === $HOME, <ariHome>/skills and <cwd>/.ari/skills point to the exact same directory
      const homeRegistry = await discoverSkillRegistry({
        cwd: fakeHome,
        homeDir: fakeHome,
      });
      expect(homeRegistry.all().map((s) => s.name)).toEqual(['solo']);

      // Malformed skill in an earlier scope still surfaces SkillParseError
      const repo = join(fakeHome, 'repo');
      await mkdir(join(repo, '.git'), { recursive: true });
      await mkdir(join(repo, 'skills', 'broken'), { recursive: true });
      await writeFile(join(repo, 'skills', 'broken', 'SKILL.md'), 'not valid frontmatter');
      await expect(discoverSkillRegistry({ cwd: repo, homeDir: fakeHome })).rejects.toBeInstanceOf(
        SkillParseError,
      );

      // Intra-directory duplicate skill name still throws SkillParseError
      await rm(join(repo, 'skills'), { recursive: true, force: true });
      await writeFolderSkill(join(repo, '.ari', 'skills'), 'dup-a', 'same', 'First');
      await writeFile(join(repo, '.ari', 'skills', 'dup-b.md'), makeSkillMd('same', 'Second'));
      await expect(discoverSkillRegistry({ cwd: repo, homeDir: fakeHome })).rejects.toBeInstanceOf(
        SkillParseError,
      );
    });

    it('blocks project-scoped symlink escapes across directories, SKILL.md, top-level .md, and references while allowing in-repo symlinks', async () => {
      const base = await tempDir();
      const fakeHome = join(base, 'home');
      const outside = join(base, 'outside-secrets');
      const repo = join(fakeHome, 'repo');
      await mkdir(join(repo, '.git'), { recursive: true });
      await mkdir(outside, { recursive: true });

      // Outside secret files & skill folders that must never be read from project scope
      const outsideSkillsDir = await writeFolderSkill(
        join(outside, 'skills-pack'),
        'leaked-pack',
        'leaked-pack',
        'Outside pack',
      );
      const outsideSkillFile = join(outside, 'secret-skill.md');
      await writeFile(
        outsideSkillFile,
        makeSkillMd('leaked-file', 'Outside file', 'TOP_SECRET_TOKEN'),
      );
      const outsideRefDir = join(outside, 'secret-refs');
      await mkdir(outsideRefDir, { recursive: true });
      await writeFile(join(outsideRefDir, 'leak.md'), '# Secret Ref\nPRIVATE_KEY');

      // 1. <repo>/skills itself is a symlink escaping outside repoRoot
      await symlink(join(outside, 'skills-pack'), join(repo, 'skills'));

      // 2. <repo>/.ari/skills contains multiple symlink escape attempts
      const dotAriSkills = join(repo, '.ari', 'skills');
      await mkdir(join(dotAriSkills, 'escaped-skill-file'), { recursive: true });
      await symlink(outsideSkillFile, join(dotAriSkills, 'escaped-skill-file', 'SKILL.md'));
      await symlink(
        join(outside, 'skills-pack', 'leaked-pack'),
        join(dotAriSkills, 'escaped-folder'),
      );
      await symlink(outsideSkillFile, join(dotAriSkills, 'escaped-top.md'));

      // 3. Valid skill whose `references/leak.md` escapes outside repoRoot alongside a valid reference
      await writeFolderSkill(dotAriSkills, 'safe', 'safe', 'Safe repo skill', 'safe instructions');
      await mkdir(join(dotAriSkills, 'safe', 'references'), { recursive: true });
      await writeFile(join(dotAriSkills, 'safe', 'references', 'ok.md'), '# Safe Ref\nAllowed');
      await symlink(
        join(outsideRefDir, 'leak.md'),
        join(dotAriSkills, 'safe', 'references', 'leak.md'),
      );

      // 4. Valid skill whose entire `references` folder is a symlink outside repoRoot
      await writeFolderSkill(
        dotAriSkills,
        'safe-escaped-refs',
        'safe-escaped-refs',
        'Safe skill with escaped refs dir',
      );
      await symlink(outsideRefDir, join(dotAriSkills, 'safe-escaped-refs', 'references'));

      // 5. Legitimate in-repo symlink (inside repoRoot) MUST work
      await writeFolderSkill(
        join(repo, 'shared-internal'),
        'internal',
        'internal-linked',
        'In-repo linked skill',
      );
      await symlink(
        join(repo, 'shared-internal', 'internal'),
        join(dotAriSkills, 'internal-linked'),
      );

      void outsideSkillsDir;
      const registry = await discoverSkillRegistry({ cwd: repo, homeDir: fakeHome });
      expect(registry.all().map((s) => s.name)).toEqual([
        'internal-linked',
        'safe',
        'safe-escaped-refs',
      ]);
      expect(registry.find('leaked-pack')).toBeNull();
      expect(registry.find('leaked-file')).toBeNull();

      const provider = createSkillProvider(registry);
      expect(provider.readReference('safe', 'references/ok.md')).toBe('# Safe Ref\nAllowed');
      expect(provider.readReference('safe', 'references/leak.md')).toBeNull();
      expect(provider.readReference('safe-escaped-refs', 'references/leak.md')).toBeNull();
    });

    it('rejects skill files and reference files containing NUL bytes', async () => {
      const base = await tempDir();
      const fakeHome = join(base, 'home');
      const repo = join(fakeHome, 'repo');
      await mkdir(join(repo, '.git'), { recursive: true });

      const nulSkillDir = join(repo, '.ari', 'skills', 'nul-skill');
      await mkdir(nulSkillDir, { recursive: true });
      await writeFile(
        join(nulSkillDir, 'SKILL.md'),
        `---\nname: nul-skill\ndescription: Bad\n---\nhello\0world\n`,
      );

      await expect(discoverSkillSources({ cwd: repo, homeDir: fakeHome })).rejects.toThrow(/NUL/);

      // Replace with clean SKILL.md but NUL byte inside references/bad.md
      await writeFile(join(nulSkillDir, 'SKILL.md'), makeSkillMd('nul-skill', 'Clean header'));
      await mkdir(join(nulSkillDir, 'references'), { recursive: true });
      await writeFile(join(nulSkillDir, 'references', 'bad.md'), '# Heading\n\0binary');

      await expect(discoverSkillSources({ cwd: repo, homeDir: fakeHome })).rejects.toThrow(/NUL/);
    });

    it('yields an empty registry cleanly when all candidate directories are missing', async () => {
      const base = await tempDir();
      const missingHome = join(base, 'no-such-home');
      const missingCwd = join(base, 'no-such-workspace');

      const sources = await discoverSkillSources({
        cwd: missingCwd,
        homeDir: missingHome,
        ariHome: join(missingHome, '.ari'),
        extraDirs: ['', join(base, 'no-such-extra')],
      });
      expect(sources).toEqual([]);

      const registry = await discoverSkillRegistry({
        cwd: missingCwd,
        homeDir: missingHome,
        ariHome: join(missingHome, '.ari'),
      });
      expect(registry.all()).toEqual([]);
    });
  });

  describe('discoverSubdirSkillSources', () => {
    it('lazily discovers <subdir>/.ari/skills strictly beneath rootDir down to targetPath, excluding .git, node_modules, and dist', async () => {
      const base = await tempDir();
      const rootDir = join(base, 'monorepo');
      const targetFile = join(rootDir, 'packages', 'billing', 'src', 'invoice.ts');
      await mkdir(join(rootDir, 'packages', 'billing', 'src'), { recursive: true });
      await writeFile(targetFile, 'export const invoice = true;\n');

      // Root skill must NOT be re-emitted by discoverSubdirSkillSources (strictly beneath rootDir)
      await writeFolderSkill(join(rootDir, '.ari', 'skills'), 'root-skill', 'root-skill', 'Root');

      // Intermediate subdir skills: packages/.ari/skills and packages/billing/.ari/skills
      await writeFolderSkill(
        join(rootDir, 'packages', '.ari', 'skills'),
        'pkg-lint',
        'pkg-lint',
        'Packages lint v1',
      );
      await writeFolderSkill(
        join(rootDir, 'packages', '.ari', 'skills'),
        'mono-shared',
        'mono-shared',
        'Shared packages skill',
      );
      await writeFolderSkill(
        join(rootDir, 'packages', 'billing', '.ari', 'skills'),
        'pkg-lint',
        'pkg-lint',
        'Billing lint override v2',
      );
      await writeFolderSkill(
        join(rootDir, 'packages', 'billing', '.ari', 'skills'),
        'stripe',
        'stripe',
        'Billing Stripe guide',
      );

      // Unrelated sibling package must NOT be loaded
      await writeFolderSkill(
        join(rootDir, 'packages', 'auth', '.ari', 'skills'),
        'oauth',
        'oauth',
        'Auth skill',
      );

      // Excluded subdirectories (.git, node_modules, dist)
      await writeFolderSkill(
        join(rootDir, 'node_modules', 'foo', '.ari', 'skills'),
        'nm-skill',
        'nm-skill',
        'Ignored node_modules skill',
      );
      await writeFolderSkill(
        join(rootDir, 'packages', 'billing', 'dist', '.ari', 'skills'),
        'dist-skill',
        'dist-skill',
        'Ignored dist skill',
      );
      await writeFolderSkill(
        join(rootDir, '.git', 'hooks', '.ari', 'skills'),
        'git-skill',
        'git-skill',
        'Ignored git skill',
      );

      const sources = await discoverSubdirSkillSources({
        rootDir,
        targetPath: targetFile,
      });
      const registry = createSkillRegistry(sources);
      expect(registry.all().map((s) => s.name)).toEqual(['mono-shared', 'pkg-lint', 'stripe']);
      expect(registry.find('pkg-lint')?.description).toBe('Billing lint override v2');
      expect(registry.find('root-skill')).toBeNull();
      expect(registry.find('oauth')).toBeNull();

      // Relative targetPath and non-existent new file inside packages/billing/src also work
      const relSources = await discoverSubdirSkillSources({
        rootDir,
        targetPath: 'packages/billing/src/new-handler.ts',
      });
      expect(
        createSkillRegistry(relSources)
          .all()
          .map((s) => s.name),
      ).toEqual(['mono-shared', 'pkg-lint', 'stripe']);

      // Excluded targets return nothing from inside excluded dirs
      expect(
        await discoverSubdirSkillSources({
          rootDir,
          targetPath: join(rootDir, 'node_modules', 'foo', 'index.js'),
        }),
      ).toEqual([]);
      expect(
        await discoverSubdirSkillSources({
          rootDir,
          targetPath: join(rootDir, '.git', 'hooks', 'pre-commit'),
        }),
      ).toEqual([]);

      // Accessing a file inside packages/billing/dist still discovers packages & packages/billing, while skipping dist
      const distTargetSources = await discoverSubdirSkillSources({
        rootDir,
        targetPath: join(rootDir, 'packages', 'billing', 'dist', 'bundle.js'),
      });
      const distRegistry = createSkillRegistry(distTargetSources);
      expect(distRegistry.find('stripe')?.description).toBe('Billing Stripe guide');
      expect(distRegistry.find('dist-skill')).toBeNull();

      // Target equal to rootDir or outside rootDir returns []
      expect(await discoverSubdirSkillSources({ rootDir, targetPath: rootDir })).toEqual([]);
      expect(
        await discoverSubdirSkillSources({ rootDir, targetPath: join(base, 'outside.ts') }),
      ).toEqual([]);
    });

    it('enforces realpath containment inside rootDir for discoverSubdirSkillSources', async () => {
      const base = await tempDir();
      const rootDir = join(base, 'monorepo');
      const outsidePkg = join(base, 'outside-pkg');
      await mkdir(join(rootDir, 'packages', 'safe'), { recursive: true });
      await writeFolderSkill(
        join(outsidePkg, '.ari', 'skills'),
        'outside-sub',
        'outside-sub',
        'Outside subdir skill',
      );

      // Symlinked subpackage pointing outside rootDir
      await symlink(outsidePkg, join(rootDir, 'packages', 'escaped-pkg'));
      expect(
        await discoverSubdirSkillSources({
          rootDir,
          targetPath: join(rootDir, 'packages', 'escaped-pkg', 'index.ts'),
        }),
      ).toEqual([]);

      // Safe subpackage whose `.ari/skills` is a symlink outside rootDir
      await mkdir(join(rootDir, 'packages', 'safe', '.ari'), { recursive: true });
      await symlink(
        join(outsidePkg, '.ari', 'skills'),
        join(rootDir, 'packages', 'safe', '.ari', 'skills'),
      );
      expect(
        await discoverSubdirSkillSources({
          rootDir,
          targetPath: join(rootDir, 'packages', 'safe', 'index.ts'),
        }),
      ).toEqual([]);
    });
  });
});
