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
      '@ai-sdk/anthropic',
      '@ai-sdk/google',
      '@ai-sdk/openai',
      '@ai-sdk/openai-compatible',
      /^@ai-sdk\/.*/,
      '@wecle/ari-kernel',
      /^@wecle\/ari-kernel\/.*/,
      '@wecle/ari-runtime',
      /^@wecle\/ari-runtime\/.*/,
      'ai',
      'zod',
    ],
  },
});
