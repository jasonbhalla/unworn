// Build what is used outside this repository:
//
//   dist/unworn.js    one script for a <script> tag, and what the command-line tool puts into pages
//   dist/unworn.mjs   the same as an ES module, for a bundler: exports install()
//   dist/cli.mjs      the command-line tool and MCP server (Node)
//   dist/node.mjs     the same driver as a library for Node: `import { HeadsetPage } from 'unworn'`
//   dist/types/       type declarations for the two modules
//
// `npm run build` also builds the explorer site; this part is `npm run build:lib`.

import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const shared = {
  root,
  configFile: false,
  logLevel: 'warn',
  publicDir: false,
  define: { __UNWORN_VERSION__: JSON.stringify(pkg.version) },
};
const output = { outDir: 'dist', emptyOutDir: false, target: 'es2022', copyPublicDir: false };

await build({
  ...shared,
  build: {
    ...output,
    lib: {
      entry: 'src/browser/global.ts',
      formats: ['iife'],
      name: 'UnwornBundle',
      fileName: () => 'unworn.js',
    },
  },
});

await build({
  ...shared,
  build: {
    ...output,
    lib: { entry: 'src/browser/unworn.ts', formats: ['es'], fileName: () => 'unworn.mjs' },
  },
});

await build({
  ...shared,
  build: {
    ...output,
    target: 'node22',
    minify: false,
    lib: { entry: 'cli/main.ts', formats: ['es'], fileName: () => 'cli.mjs' },
    rolldownOptions: { external: [/^node:/] },
  },
});

await build({
  ...shared,
  build: {
    ...output,
    target: 'node22',
    minify: false,
    lib: { entry: 'cli/library.ts', formats: ['es'], fileName: () => 'node.mjs' },
    rolldownOptions: { external: [/^node:/] },
  },
});

// Type declarations, for whoever imports the two modules from TypeScript. A mistake in the
// types does not stop the build: what was built runs all the same, and `npm run typecheck`
// is where types are judged.
rmSync(new URL('../dist/types', import.meta.url), { recursive: true, force: true });
const tsc = fileURLToPath(new URL('../node_modules/.bin/tsc', import.meta.url));
const types = spawnSync(tsc, ['-p', 'tsconfig.types.json'], {
  cwd: root,
  encoding: 'utf8',
  shell: process.platform === 'win32',
});
if (types.status !== 0) {
  console.warn(
    `Type declarations were written with complaints from the compiler:\n${types.stdout ?? ''}${types.stderr ?? ''}${types.error ?? ''}`,
  );
}

console.log('built dist/unworn.js, dist/unworn.mjs, dist/cli.mjs, dist/node.mjs, dist/types');
