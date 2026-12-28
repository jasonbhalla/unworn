import { defineConfig } from 'vitest/config';

// The explorer (the page you open) lives in site/. The library lives in src/.
export default defineConfig({
  root: 'site',
  base: './',
  server: { port: 4200, strictPort: true },
  preview: { port: 4200, strictPort: true },
  build: { outDir: '../dist/site', emptyOutDir: true, target: 'es2022' },
  test: {
    root: '.',
    include: ['src/**/*.test.ts', 'cli/**/*.test.ts'],
    environment: 'node',
    // Some tests paint images or run long simulations; shared CI machines are slow.
    testTimeout: 30_000,
  },
});
