import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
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

function isAlreadyPublished(pkgName, version, registryUrl) {
  const viewArgs = ['view', `${pkgName}@${version}`, 'version'];
  if (registryUrl) viewArgs.push('--registry', registryUrl);
  try {
    const out = execFileSync('npm', viewArgs, {
      encoding: 'utf8',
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

for (const rel of packages) {
  const cwd = join(root, rel);
  const manifest = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
  if (!dryRun && isAlreadyPublished(manifest.name, manifest.version, registry)) {
    console.log(`\n==> Skipping ${manifest.name}@${manifest.version} (already published)`);
    continue;
  }

  const cmd = ['publish', '--access', 'public', '--no-git-checks'];
  if (dryRun) cmd.push('--dry-run');
  if (provenance) cmd.push('--provenance');
  if (registry) cmd.push('--registry', registry);
  if (tag) cmd.push('--tag', tag);
  if (otp) cmd.push('--otp', otp);

  console.log(`\n==> pnpm ${cmd.join(' ')} (${rel})`);
  execFileSync('pnpm', cmd, { cwd, stdio: 'inherit' });
}
