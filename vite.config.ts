import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const page = (path: string) => fileURLToPath(new URL(path, import.meta.url));

// The explorer (the page you open) and the examples live in site/. The library lives in src/.
export default defineConfig({
  root: 'site',
  base: './',
  server: { port: 4200, strictPort: true },
  preview: { port: 4200, strictPort: true },
  build: {
    outDir: '../dist/site',
    emptyOutDir: true,
    target: 'es2022',
    // The three.js example carries three.js itself.
    chunkSizeWarningLimit: 800,
    rolldownOptions: {
      input: {
        explorer: page('./site/index.html'),
        three: page('./site/examples/three/index.html'),
      },
    },
  },
  test: {
    root: '.',
    include: ['src/**/*.test.ts', 'cli/**/*.test.ts'],
    environment: 'node',
    // Some tests paint images or run long simulations; shared CI machines are slow.
    testTimeout: 30_000,
  },
});
