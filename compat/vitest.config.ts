import { defineConfig } from 'vitest/config';

// The tests of this folder: each opens one of its pages on the simulated headset in a real
// browser (Chrome, Chromium or Edge must be installed). Run with `npm test` here, after
// `npm install` here and `npm run build:lib` in the folder above.
export default defineConfig({
  test: {
    root: '.',
    include: ['tests/**/*.browser.ts'],
    environment: 'node',
    testTimeout: 120_000,
    hookTimeout: 120_000,
    // One browser at a time: they draw in software, on every core there is.
    fileParallelism: false,
  },
});
