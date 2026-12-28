// Build what is used outside this repository:
//
//   dist/unworn.js    one script for a <script> tag, and what the command-line tool puts into pages
//   dist/unworn.mjs   the same as an ES module, for a bundler: exports install()
//   dist/cli.mjs      the command-line tool and MCP server (Node)
//
// `npm run build` also builds the explorer site; this part is `npm run build:lib`.

import { readFileSync } from 'node:fs';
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

console.log('built dist/unworn.js, dist/unworn.mjs, dist/cli.mjs');
