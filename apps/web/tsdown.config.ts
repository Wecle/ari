import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    server: 'src/server.ts',
  },
  format: ['esm'],
  fixedExtension: false,
  dts: false,
  clean: true,
  sourcemap: true,
});
