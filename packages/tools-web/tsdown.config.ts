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
      'node:dns/promises',
      'node:http',
      'node:https',
      'node:net',
      'node:stream',
      'node:tls',
      'node:url',
      'node:zlib',
    ],
  },
});
