import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    fs: 'src/fs.ts',
  },
  format: ['esm'],
  fixedExtension: false,
  dts: true,
  clean: true,
  sourcemap: true,
  deps: {
    neverBundle: ['gray-matter', 'zod', 'node:fs', 'node:fs/promises', 'node:os', 'node:path'],
  },
});
