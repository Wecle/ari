import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const provenance = args.includes('--provenance');

function flagValue(name) {
  const index = args.indexOf(name);
  const next = index >= 0 ? args[index + 1] : undefined;
  if (next && !next.startsWith('--')) return next;
  const prefix = `${name}=`;
  const found = args.find((arg) => arg.startsWith(prefix));
  return found ? found.slice(prefix.length) : undefined;
}

const PNPM_ONLY_NPM_CONFIG = new Set([
  'npm_config_verify_deps_before_run',
  'npm_config_catalog',
  'npm_config__jsr_registry',
  'npm_config_git_checks',
]);

const npmEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !PNPM_ONLY_NPM_CONFIG.has(key.toLowerCase())),
);

function isAlreadyPublished(pkgName, version, registryUrl) {
  const viewArgs = ['view', `${pkgName}@${version}`, 'version'];
  if (registryUrl) viewArgs.push('--registry', registryUrl);
  try {
    const out = execFileSync('npm', viewArgs, {
      encoding: 'utf8',
      env: npmEnv,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out === version;
  } catch {
    return false;
  }
}

const registry = flagValue('--registry') ?? process.env.ARI_NPM_REGISTRY;
const tag = flagValue('--tag');
const otp = flagValue('--otp');

// Publish in topological order so packages depending on @wecle/ari-kernel resolve cleanly.
const packages = [
  'packages/kernel',
  'packages/skills',
  'packages/runtime',
  'packages/providers',
  'packages/tools-local',
  'packages/tools-web',
  'packages/mcp',
  'packages/acp',
];

// Pack via `pnpm pack` (resolves workspace: and catalog: specs) then publish directly via `npm publish`,
// avoiding pnpm@10 forwarding `--no-git-checks` to npm@12 (which rejects unknown flags with EUNKNOWNCONFIG).
const packDir = mkdtempSync(join(tmpdir(), 'ari-publish-'));

try {
  for (const rel of packages) {
    const cwd = join(root, rel);
    const manifest = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
    if (!dryRun && isAlreadyPublished(manifest.name, manifest.version, registry)) {
      console.log(`\n==> Skipping ${manifest.name}@${manifest.version} (already published)`);
      continue;
    }

    const packOut = execFileSync('pnpm', ['pack', '--pack-destination', packDir], {
      cwd,
      encoding: 'utf8',
    }).trim();
    const tarball = packOut.split('\n').at(-1)?.trim();
    if (!tarball) {
      throw new Error(`Failed to locate packed tarball for ${manifest.name} (${rel})`);
    }

    const cmd = ['publish', tarball, '--access', 'public'];
    if (dryRun) cmd.push('--dry-run');
    if (provenance) cmd.push('--provenance');
    if (registry) cmd.push('--registry', registry);
    if (tag) cmd.push('--tag', tag);
    if (otp) cmd.push('--otp', otp);

    console.log(`\n==> npm ${cmd.join(' ')} (${rel})`);
    execFileSync('npm', cmd, { cwd, env: npmEnv, stdio: 'inherit' });
  }
} finally {
  rmSync(packDir, { recursive: true, force: true });
}
