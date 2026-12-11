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
        path: '(^|/)packages/(?!runtime/|kernel/)[^/]+(/|$)|^@wecle/ari-(?!runtime(?:/|$)|kernel(?:/|$))[^/]+(/|$)|(^|/)apps/',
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
