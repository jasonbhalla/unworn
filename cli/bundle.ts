/**
 * The script that is put into pages before their own scripts run: `dist/unworn.js`, built by
 * `npm run build:lib`. It is the whole simulated headset and its WebXR device.
 */

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

let text: string | null = null;

/** The text of `dist/unworn.js`, read once. */
export function loadBundle(): string {
  if (text !== null) return text;
  // Beside the built tool, or in `dist/` when run from the sources.
  for (const place of ['./unworn.js', '../dist/unworn.js']) {
    const path = fileURLToPath(new URL(place, import.meta.url));
    if (existsSync(path)) return (text = readFileSync(path, 'utf8'));
  }
  throw new Error('dist/unworn.js is missing. Build it with: npm run build:lib');
}
