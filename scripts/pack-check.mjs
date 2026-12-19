import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packages = [
  {
    dir: 'packages/kernel',
    name: '@wecle/ari-kernel',
    requiredFiles: [
      'dist/index.js',
      'dist/index.d.ts',
      'dist/parts.js',
      'dist/parts.d.ts',
      'dist/testing/index.js',
      'dist/testing/index.d.ts',
    ],
  },
  {
    dir: 'packages/skills',
    name: '@wecle/ari-skills',
    requiredFiles: ['dist/index.js', 'dist/index.d.ts', 'dist/fs.js', 'dist/fs.d.ts'],
  },
  {
    dir: 'packages/runtime',
    name: '@wecle/ari-runtime',
    requiredFiles: [
      'dist/index.js',
      'dist/index.d.ts',
      'dist/auth/index.js',
      'dist/auth/index.d.ts',
    ],
  },
  {
    dir: 'packages/providers',
    name: '@wecle/ari-providers',
    requiredFiles: ['dist/index.js', 'dist/index.d.ts'],
  },
  {
    dir: 'packages/tools-local',
    name: '@wecle/ari-tools-local',
    requiredFiles: ['dist/index.js', 'dist/index.d.ts'],
  },
  {
    dir: 'packages/tools-web',
    name: '@wecle/ari-tools-web',
    requiredFiles: ['dist/index.js', 'dist/index.d.ts'],
  },
  {
    dir: 'packages/mcp',
    name: '@wecle/ari-mcp',
    requiredFiles: ['dist/index.js', 'dist/index.d.ts'],
  },
  {
    dir: 'packages/acp',
    name: '@wecle/ari-acp',
    requiredFiles: ['dist/index.js', 'dist/index.d.ts'],
  },
];

const work = mkdtempSync(join(tmpdir(), 'ari-pack-check-'));
let failed = false;

try {
  for (const pkg of packages) {
    const pkgDir = join(root, pkg.dir);
    const out = execFileSync('pnpm', ['pack', '--pack-destination', work], {
      cwd: pkgDir,
      encoding: 'utf8',
    }).trim();
    const tgz = out.split('\n').at(-1)?.trim();
    if (!tgz) {
      console.error(`[pack-check] Failed to locate tarball for ${pkg.name}`);
      failed = true;
      continue;
    }

    const extractDir = join(work, pkg.dir.replace(/\//g, '_'));
    execFileSync('mkdir', ['-p', extractDir]);
    execFileSync('tar', ['-xzf', tgz, '-C', extractDir]);
    const unpacked = join(extractDir, 'package');
    const manifest = JSON.parse(readFileSync(join(unpacked, 'package.json'), 'utf8'));

    const fileList = execFileSync('tar', ['-tzf', tgz], { encoding: 'utf8' })
      .split('\n')
      .filter(Boolean)
      .map((entry) => entry.replace(/^package\//, ''));

    for (const required of pkg.requiredFiles) {
      if (!fileList.includes(required)) {
        console.error(`[pack-check] ${pkg.name}: missing required file ${required}`);
        failed = true;
      }
    }

    const badFiles = fileList.filter((f) => f.endsWith('.test.ts') || f.startsWith('src/'));
    if (badFiles.length > 0) {
      console.error(`[pack-check] ${pkg.name}: unexpected source/test files in tarball:`, badFiles);
      failed = true;
    }

    const depBuckets = [
      ['dependencies', manifest.dependencies],
      ['peerDependencies', manifest.peerDependencies],
      ['optionalDependencies', manifest.optionalDependencies],
    ];
    for (const [bucket, record] of depBuckets) {
      if (!record) continue;
      for (const [dep, spec] of Object.entries(record)) {
        if (
          typeof spec === 'string' &&
          (spec.startsWith('workspace:') || spec.startsWith('catalog:'))
        ) {
          console.error(`[pack-check] ${pkg.name}: unresolved ${bucket}.${dep} = ${spec}`);
          failed = true;
        }
      }
    }

    console.log(
      `[pack-check] OK ${pkg.name}@${manifest.version} (${fileList.length} files, tarball: ${tgz.split('/').at(-1)})`,
    );
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

if (failed) process.exit(1);
