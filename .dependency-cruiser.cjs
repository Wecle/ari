module.exports = {
  forbidden: [
    {
      name: 'kernel-cannot-depend-on-internal-packages',
      severity: 'error',
      from: { path: '^packages/kernel/src/' },
      to: {
        path: '(^|/)packages/(?!kernel/)[^/]+(/|$)|^@wecle/ari-(?!kernel(?:/|$))[^/]+(/|$)',
      },
    },
    {
      name: 'kernel-cannot-use-node-builtins',
      severity: 'error',
      from: { path: '^packages/kernel/src/', pathNot: '\\.test\\.ts$' },
      to: { dependencyTypes: ['core'] },
    },
    {
      name: 'kernel-cannot-import-undeclared-packages',
      severity: 'error',
      from: { path: '^packages/kernel/src/' },
      to: { couldNotResolve: true },
    },
    {
      name: 'kernel-cannot-import-hoisted-packages',
      severity: 'error',
      from: { path: '^packages/kernel/src/', pathNot: '\\.test\\.ts$' },
      to: { dependencyTypes: ['npm-no-pkg', 'npm-unknown'] },
    },
    {
      name: 'skills-cannot-depend-on-internal-packages',
      severity: 'error',
      from: { path: '^packages/skills/src/' },
      to: {
        path: '(^|/)packages/(?!skills/)[^/]+(/|$)|^@wecle/ari-(?!skills(?:/|$))[^/]+(/|$)',
      },
    },
    {
      name: 'skills-core-cannot-use-node-builtins',
      severity: 'error',
      from: { path: '^packages/skills/src/index\\.ts$' },
      to: { dependencyTypes: ['core'] },
    },
    {
      name: 'runtime-cannot-depend-on-forbidden-packages',
      severity: 'error',
      from: { path: '^packages/runtime/src/' },
      to: {
        path: '(^|/)packages/(?!runtime/|kernel/)[^/]+(/|$)|^@wecle/ari-(?!runtime(?:/|$)|kernel(?:/|$))[^/]+(/|$)|^@modelcontextprotocol/|^@ai-sdk/|(^|/)apps/',
      },
    },
    {
      name: 'providers-only-depends-on-kernel-and-runtime',
      severity: 'error',
      from: { path: '^packages/providers/src/' },
      to: {
        path: '(^|/)packages/(?!providers/|kernel/|runtime/)[^/]+(/|$)|^@wecle/ari-(?!providers(?:/|$)|kernel(?:/|$)|runtime(?:/|$))[^/]+(/|$)|node_modules/(?!\\.pnpm/)(?!@ai-sdk/|ai/|zod/|@wecle/ari-(?:providers|kernel|runtime)/|vitest/|@types/node/)|^@modelcontextprotocol/|(^|/)apps/',
      },
    },
    {
      name: 'tools-local-only-depends-on-kernel',
      severity: 'error',
      from: { path: '^packages/tools-local/src/' },
      to: {
        path: '(^|/)packages/(?!tools-local/|kernel/)[^/]+(/|$)|^@wecle/ari-(?!tools-local(?:/|$)|kernel(?:/|$))[^/]+(/|$)|(^|/)apps/',
      },
    },
    {
      name: 'tools-web-only-depends-on-kernel',
      severity: 'error',
      from: { path: '^packages/tools-web/src/' },
      to: {
        path: '(^|/)packages/(?!tools-web/|kernel/)[^/]+(/|$)|^@wecle/ari-(?!tools-web(?:/|$)|kernel(?:/|$))[^/]+(/|$)|(^|/)apps/',
      },
    },
    {
      name: 'mcp-only-depends-on-kernel',
      severity: 'error',
      from: { path: '^packages/mcp/src/' },
      to: {
        path: '(^|/)packages/(?!mcp/|kernel/)[^/]+(/|$)|^@wecle/ari-(?!mcp(?:/|$)|kernel(?:/|$))[^/]+(/|$)|(^|/)apps/',
      },
    },
    {
      name: 'acp-only-depends-on-ari-packages-ai-and-zod',
      severity: 'error',
      from: { path: '^packages/acp/src/' },
      to: {
        path: '(^|/)packages/(?!acp/|kernel/|runtime/|providers/|skills/|tools-local/|tools-web/|mcp/)[^/]+(/|$)|node_modules/(?!\\.pnpm/)(?!@wecle/ari-(?:acp|kernel|runtime|providers|skills|tools-local|tools-web|mcp)/|ai/|zod/|vitest/|@types/node/)|^@modelcontextprotocol/|^@ai-sdk/|(^|/)apps/',
      },
    },
    {
      name: 'packages-cannot-depend-on-apps',
      severity: 'error',
      from: { path: '^packages/' },
      to: { path: '^apps/' },
    },
  ],
  options: {
    tsPreCompilationDeps: true,
    doNotFollow: { path: 'node_modules' },
    exclude: '(^|/)(\\.next|dist)(/|$)',
    combinedDependencies: true,
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'types', 'default', 'node'],
      extensions: ['.ts', '.tsx', '.js', '.mjs'],
    },
  },
};
