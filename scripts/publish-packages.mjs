import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const provenance = args.includes('--provenance');

function flagValue(name) {
  const index = args.indexOf(name);
  if (index >= 0 && args[index + 1]) return args[index + 1];
  const prefix = `${name}=`;
  const found = args.find((arg) => arg.startsWith(prefix));
  return found ? found.slice(prefix.length) : undefined;
}

const registry = flagValue('--registry') ?? process.env.ARI_NPM_REGISTRY;
const tag = flagValue('--tag');
const otp = flagValue('--otp');

// Publish in topological order so @wecle/ari-runtime resolves @wecle/ari-kernel cleanly.
const packages = ['packages/kernel', 'packages/skills', 'packages/runtime'];

for (const rel of packages) {
  const cwd = join(root, rel);
  const cmd = ['publish', '--access', 'public', '--no-git-checks'];
  if (dryRun) cmd.push('--dry-run');
  if (provenance) cmd.push('--provenance');
  if (registry) cmd.push('--registry', registry);
  if (tag) cmd.push('--tag', tag);
  if (otp) cmd.push('--otp', otp);

  console.log(`\n==> pnpm ${cmd.join(' ')} (${rel})`);
  execFileSync('pnpm', cmd, { cwd, stdio: 'inherit' });
}
