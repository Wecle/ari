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
      /^@wecle\/ari-kernel\/.*/,
      '@wecle/ari-runtime',
      /^@wecle\/ari-runtime\/.*/,
      '@wecle/ari-providers',
      /^@wecle\/ari-providers\/.*/,
      '@wecle/ari-skills',
      /^@wecle\/ari-skills\/.*/,
      '@wecle/ari-tools-local',
      /^@wecle\/ari-tools-local\/.*/,
      '@wecle/ari-tools-web',
      /^@wecle\/ari-tools-web\/.*/,
      '@wecle/ari-mcp',
      /^@wecle\/ari-mcp\/.*/,
      'ai',
      'zod',
    ],
  },
});
