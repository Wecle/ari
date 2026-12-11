import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSystemPrompt } from '@wecle/ari-kernel';
import { afterEach, describe, expect, it } from 'vitest';
import { PrefixDriftTracker } from './prefix-drift';
import {
  findGitRoot,
  formatProjectRulesBlock,
  loadProjectRules,
  projectRulesPipe,
} from './project-rules';

const temps: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ari-rules-test-'));
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('project-rules', () => {
  it('loads global -> git root -> nested subdir rules in precedence order and supports git worktree file', async () => {
    const base = await makeTempDir();
    const ariHome = join(base, 'ari-home');
    const repo = join(base, 'repo');
    const nested = join(repo, 'apps', 'web');
    await mkdir(ariHome, { recursive: true });
    await mkdir(join(repo, '.ari'), { recursive: true });
    await mkdir(nested, { recursive: true });

    // `.git` as a file (git worktree / submodule layout)
    await writeFile(join(repo, '.git'), 'gitdir: ../main/.git/worktrees/wt1\n');
    await writeFile(join(ariHome, 'AGENTS.md'), 'Global rule line');
    await writeFile(join(repo, 'AGENTS.md'), 'Root project rule');
    await writeFile(join(repo, '.ari', 'ARI.md'), 'Root dot-ari rule');
    await writeFile(join(nested, 'ARI.md'), 'Nested package rule');

    const gitRoot = await findGitRoot(nested);
    expect(gitRoot).toBeTruthy();

    const bundle = await loadProjectRules({ cwd: nested, ariHome });
    expect(bundle.files.map((f) => [f.scope, f.content])).toEqual([
      ['global', 'Global rule line'],
      ['project', 'Root project rule'],
      ['project', 'Root dot-ari rule'],
      ['project', 'Nested package rule'],
    ]);
    expect(bundle.files[1]?.displayPath).toBe('AGENTS.md');
    expect(bundle.files[2]?.displayPath).toBe('.ari/ARI.md');
    expect(bundle.files[3]?.displayPath).toBe('apps/web/ARI.md');
    expect(bundle.truncated).toBe(false);
    expect(bundle.skipped).toEqual([]);
  });

  it('deduplicates symlinks and rejects project symlinks escaping repoRoot', async () => {
    const base = await makeTempDir();
    const ariHome = join(base, 'ari-home');
    const outsideSecret = join(base, 'secret.txt');
    const repo = join(base, 'repo');
    await mkdir(ariHome, { recursive: true });
    await mkdir(join(repo, '.git'), { recursive: true });

    await writeFile(outsideSecret, 'TOP_SECRET_CREDENTIAL');
    await writeFile(join(repo, 'AGENTS.md'), 'Safe project instructions');
    // Symlink ARI.md -> AGENTS.md inside repo (must deduplicate via inode)
    await symlink(join(repo, 'AGENTS.md'), join(repo, 'ARI.md'));
    // Malicious symlink .ari/AGENTS.md -> outside secret (must be rejected!)
    await mkdir(join(repo, '.ari'), { recursive: true });
    await symlink(outsideSecret, join(repo, '.ari', 'AGENTS.md'));

    const bundle = await loadProjectRules({ cwd: repo, ariHome });
    expect(bundle.files).toHaveLength(1);
    expect(bundle.files[0]?.content).toBe('Safe project instructions');
    expect(bundle.skipped).toEqual([{ displayPath: '.ari/AGENTS.md', reason: 'symlink_escape' }]);
    expect(formatProjectRulesBlock(bundle)).not.toContain('TOP_SECRET_CREDENTIAL');
  });

  it('skips binary files and non-regular files cleanly', async () => {
    const base = await makeTempDir();
    const ariHome = join(base, 'ari-home');
    const repo = join(base, 'repo');
    await mkdir(ariHome, { recursive: true });
    await mkdir(join(repo, '.git'), { recursive: true });
    await mkdir(join(repo, 'ARI.md'), { recursive: true }); // directory named ARI.md
    await writeFile(join(repo, 'AGENTS.md'), Buffer.from([0x61, 0x62, 0x00, 0x63]));

    const bundle = await loadProjectRules({ cwd: repo, ariHome });
    expect(bundle.files).toEqual([]);
    expect(bundle.skipped).toEqual([
      { displayPath: 'AGENTS.md', reason: 'binary' },
      { displayPath: 'ARI.md', reason: 'not_regular_file' },
    ]);
  });

  it('truncates oversized files on UTF-8 boundaries and enforces total char cap', async () => {
    const base = await makeTempDir();
    const ariHome = join(base, 'ari-home');
    const repo = join(base, 'repo');
    await mkdir(ariHome, { recursive: true });
    await mkdir(join(repo, '.git'), { recursive: true });

    // Multi-byte CJK text exceeding maxFileBytes
    await writeFile(join(repo, 'AGENTS.md'), '中文规范测试'.repeat(120), 'utf8');
    await writeFile(join(repo, 'ARI.md'), 'Second rule file content that exceeds total cap');

    const bundle = await loadProjectRules({
      cwd: repo,
      ariHome,
      maxFileBytes: 300,
      maxTotalChars: 320,
    });
    expect(bundle.truncated).toBe(true);
    expect(bundle.files[0]?.truncated).toBe(true);
    expect(bundle.files[0]?.content).not.toContain('\uFFFD');
    expect(bundle.files[0]?.content).toContain('[... truncated at limit ...]');
  });

  it('produces byte-identical system prompt across turns with zero prefix drift', async () => {
    const base = await makeTempDir();
    const ariHome = join(base, 'ari-home');
    const repo = join(base, 'repo');
    await mkdir(ariHome, { recursive: true });
    await mkdir(join(repo, '.git'), { recursive: true });
    await writeFile(join(repo, 'AGENTS.md'), 'Always write clean TypeScript.');

    const bundle = await loadProjectRules({ cwd: repo, ariHome });
    const pipe = projectRulesPipe(bundle);
    const first = await buildSystemPrompt(
      { system: { static: [{ id: 'base', render: () => 'You are Ari.' }], session: [pipe] } },
      {},
    );
    const second = await buildSystemPrompt(
      { system: { static: [{ id: 'base', render: () => 'You are Ari.' }], session: [pipe] } },
      {},
    );
    expect(first).toBe(second);
    expect(first).toContain('<project_instructions>');
    expect(first).toContain('Always write clean TypeScript.');

    const tracker = new PrefixDriftTracker();
    tracker.observe({
      threadId: 'thread-1',
      runId: 'run-1',
      system: first,
      tools: [],
      pinnedContexts: {},
    });
    const report = tracker.observe({
      threadId: 'thread-1',
      runId: 'run-2',
      system: second,
      tools: [],
      pinnedContexts: {},
    });
    expect(report.acrossTurnDrift).toBe(false);
    expect(report.withinTurnDrift).toBe(false);
  });
});
