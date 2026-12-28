import { defineConfig } from 'vitest/config';

// The tests that start a real browser (Chrome, Chromium or Edge must be installed) and
// drive real pages through the built command-line tool: `npm run test:browser`.
export default defineConfig({
  test: {
    root: '.',
    include: ['cli/**/*.browser.ts'],
    environment: 'node',
    testTimeout: 120_000,
    hookTimeout: 120_000,
    // One browser at a time: they draw in software, on every core there is.
    fileParallelism: false,
  },
});
