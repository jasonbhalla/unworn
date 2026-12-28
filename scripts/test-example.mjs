// Runs the tests of examples/test-a-webxr-app against this checkout, in place of the copy of the
// package that `npm install` would fetch there: the example must keep working as the code changes.

import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const example = join(root, 'examples', 'test-a-webxr-app');
const modules = join(example, 'node_modules');
const link = join(modules, 'unworn');

mkdirSync(modules, { recursive: true });
rmSync(link, { recursive: true, force: true });
// A junction needs no special rights on Windows; elsewhere the type is ignored.
symlinkSync(root, link, 'junction');

const run = spawnSync(process.execPath, ['--test'], { cwd: example, stdio: 'inherit' });
rmSync(link, { recursive: true, force: true });
process.exit(run.status ?? 1);
