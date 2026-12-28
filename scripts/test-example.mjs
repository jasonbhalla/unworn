// Runs the tests of the projects in examples/ against this checkout, in place of the copy of the
// package that `npm install` would fetch there: the examples must keep working as the code changes.
// Their other dependencies (three, vite, vitest) are the ones this repository has installed.

import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

const examples = [
  { name: 'test-a-webxr-app', command: ['--test'] },
  {
    name: 'three-vite-vitest',
    command: [join(root, 'node_modules', 'vitest', 'vitest.mjs'), 'run'],
  },
];

let failed = false;
for (const { name, command } of examples) {
  const example = join(root, 'examples', name);
  const modules = join(example, 'node_modules');
  const link = join(modules, 'unworn');
  mkdirSync(modules, { recursive: true });
  rmSync(link, { recursive: true, force: true });
  // A junction needs no special rights on Windows; elsewhere the type is ignored.
  symlinkSync(root, link, 'junction');
  console.log(`\n# examples/${name}`);
  const run = spawnSync(process.execPath, command, { cwd: example, stdio: 'inherit' });
  rmSync(link, { recursive: true, force: true });
  if (run.status !== 0) failed = true;
}
process.exit(failed ? 1 : 0);
