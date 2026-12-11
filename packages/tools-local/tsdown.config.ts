import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
  },
  format: ['esm'],
  fixedExtension: false,
  dts: true,
  clean: true,
  sourcemap: true,
  deps: {
    neverBundle: [
      '@wecle/ari-kernel',
      'zod',
      'node:child_process',
      'node:crypto',
      'node:fs/promises',
      'node:os',
      'node:path',
      'node:util',
    ],
  },
});
