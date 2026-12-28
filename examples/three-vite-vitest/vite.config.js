import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.js'],
    // Starting a browser and a development server takes a moment the first time.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
