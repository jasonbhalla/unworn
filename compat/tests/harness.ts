/**
 * What the tests of this folder share: the server of the pages, a way to open one of them on
 * the simulated headset with the network shut off, and a few ways to look at a picture.
 */

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { HeadsetPage } from '../../cli/page.js';
import { decodePng, type Image } from '../../cli/testing/png.js';
import { startServer, type CompatServer } from '../serve.mjs';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

function read(path: string, hint: string): string {
  if (!existsSync(here(path))) throw new Error(`${path} is missing. ${hint}`);
  return readFileSync(here(path), 'utf8');
}

/** The script that puts the simulated headset into a page. */
const bundle = read('../../dist/unworn.js', 'Run "npm run build:lib" in the folder above.');

/** The libraries are served from this folder's node_modules. */
for (const file of ['aframe/package.json', 'babylonjs/package.json', 'playcanvas/package.json']) {
  read(`../node_modules/${file}`, 'Run "npm install" in compat/.');
}

/**
 * Start the server of the pages. COMPAT_PORT names its port; without it, any free one. The
 * address is `http://localhost:<port>/`.
 */
export function serve(): Promise<CompatServer> {
  return startServer({ port: Number(process.env.COMPAT_PORT ?? 0) });
}

/**
 * No name but `localhost` resolves in the browser the tests start: a page that reaches for the
 * network gets an error, which the page's console shows and the tests look for.
 */
const NO_NETWORK = '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost';

/**
 * A quarter of the device's size for the app's frames: the machines that run these tests for
 * every change draw in software, and what is checked here does not need the pixels.
 */
const SCALE = 0.25;

export type OpenOptions = Partial<Parameters<typeof HeadsetPage.open>[0]> & { url: string };

/** Open a page on the simulated headset. */
export function open(options: OpenOptions): Promise<HeadsetPage> {
  return HeadsetPage.open({ bundle, renderScale: SCALE, args: [NO_NETWORK], ...options });
}

/** The app's own frame for one eye, as pixels: what the library drew, with nothing behind it. */
export async function appFrame(page: HeadsetPage, eye: 'left' | 'right' = 'left'): Promise<Image> {
  return decodePng((await page.screenshot({ view: 'app', eye })).data);
}

export type Pixel = (r: number, g: number, b: number, a: number) => boolean;

/** A pixel within `tolerance` of a flat colour in every channel; nothing see-through counts. */
export const colour =
  (red: number, green: number, blue: number, tolerance = 48): Pixel =>
  (r, g, b, a) =>
    a > 128 &&
    Math.abs(r - red) <= tolerance &&
    Math.abs(g - green) <= tolerance &&
    Math.abs(b - blue) <= tolerance;

export const RED = colour(255, 0, 0);
export const GREEN = colour(0, 255, 0);
export const BLUE = colour(0, 0, 255);
export const YELLOW = colour(255, 255, 0);
export const MAGENTA = colour(255, 0, 255);
export const CYAN = colour(0, 255, 255);
export const WHITE = colour(255, 255, 255);

export interface Blob {
  /** The fraction of the picture's pixels that match. */
  share: number;
  /** The middle of the matching pixels, 0 to 1 from the left and from the top. */
  x: number;
  y: number;
  /** The size of the box around them, as fractions of the picture. */
  width: number;
  height: number;
}

/** Where in a picture the pixels of one colour are. */
export function find(image: Image, matches: Pixel): Blob {
  let count = 0;
  let sumX = 0;
  let sumY = 0;
  let left = image.width;
  let right = -1;
  let top = image.height;
  let bottom = -1;
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const at = 4 * (y * image.width + x);
      const { data } = image;
      if (!matches(data[at], data[at + 1], data[at + 2], data[at + 3])) continue;
      count++;
      sumX += x;
      sumY += y;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  }
  if (count === 0) return { share: 0, x: NaN, y: NaN, width: 0, height: 0 };
  return {
    share: count / (image.width * image.height),
    x: (sumX / count + 0.5) / image.width,
    y: (sumY / count + 0.5) / image.height,
    width: (right - left + 1) / image.width,
    height: (bottom - top + 1) / image.height,
  };
}

/**
 * Let simulated time pass, a little at a time, until `ready` says yes. A fixed length of
 * simulated time does not wait for what a library does in real time: Babylon.js compiles shaders
 * in the background where the browser lets it, and until a new shader is there it leaves the
 * mesh out, or draws it with the shader it had.
 */
export async function until(
  page: HeadsetPage,
  what: string,
  ready: () => Promise<boolean>,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error(`Waited ${timeoutMs / 1000} s for ${what}.`);
    await page.command('wait', { ms: 50 });
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** What the page wrote to its console as an error, and what it threw. */
export function errors(page: HeadsetPage): string[] {
  return page.logs({ errorsOnly: true, limit: 200 }).map((entry) => entry.text);
}

/** The addresses the page loaded things from that are not the server's own. */
export async function loadedFromElsewhere(
  page: HeadsetPage,
  server: CompatServer,
): Promise<string[]> {
  const names = (await page.evaluate(
    "performance.getEntriesByType('resource').map((entry) => entry.name)",
  )) as string[];
  return names.filter((name) => !name.startsWith(server.url));
}

/** The distance between two points. */
export function distance(a: readonly number[], b: readonly number[]): number {
  return Math.hypot(...a.map((value, i) => value - b[i]));
}
