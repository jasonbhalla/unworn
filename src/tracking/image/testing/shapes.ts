/**
 * Simple drawn images for tests: flat fields, ramps, polygons and discs with
 * exact, known geometry.
 *
 * Coordinates are pixel coordinates: the centre of the first pixel is
 * (0.5, 0.5).
 */

import type { Rng } from '../../../math/index.js';
import type { GrayImage } from '../../types.js';

/** A new image filled with one grey level. */
export function blankImage(width: number, height: number, value = 0): GrayImage {
  return { width, height, data: new Uint8Array(width * height).fill(value) };
}

/** A copy of an image. */
export function cloneImage(image: GrayImage): GrayImage {
  return { width: image.width, height: image.height, data: image.data.slice() };
}

/**
 * Fill a polygon, anti-aliased: each pixel is blended towards `value` by the
 * fraction of it that the polygon covers (measured on a grid of
 * `supersample²` points). Works for any simple polygon, convex or not.
 */
export function fillPolygon(
  image: GrayImage,
  points: readonly (readonly [number, number])[],
  value: number,
  supersample = 4,
): void {
  const { width, height, data } = image;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of points) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  const x0 = Math.max(0, Math.floor(minX));
  const y0 = Math.max(0, Math.floor(minY));
  const x1 = Math.min(width - 1, Math.floor(maxX));
  const y1 = Math.min(height - 1, Math.floor(maxY));
  const n = points.length;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      let covered = 0;
      for (let sy = 0; sy < supersample; sy++) {
        const py = y + (sy + 0.5) / supersample;
        for (let sx = 0; sx < supersample; sx++) {
          const px = x + (sx + 0.5) / supersample;
          // Even-odd rule: count the edges a ray to the right crosses.
          let inside = false;
          for (let i = 0, j = n - 1; i < n; j = i++) {
            const [xi, yi] = points[i];
            const [xj, yj] = points[j];
            if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) {
              inside = !inside;
            }
          }
          if (inside) covered++;
        }
      }
      if (covered > 0) {
        const a = covered / (supersample * supersample);
        const i = y * width + x;
        data[i] = Math.round(data[i] + a * (value - data[i]));
      }
    }
  }
}

/** Fill the axis-aligned rectangle x0 ≤ u < x1, y0 ≤ v < y1. */
export function fillRect(
  image: GrayImage,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  value: number,
): void {
  fillPolygon(
    image,
    [
      [x0, y0],
      [x1, y0],
      [x1, y1],
      [x0, y1],
    ],
    value,
  );
}

/** The corners of a square of side `side` centred on (cx, cy), turned by `angle` radians. */
export function squareCorners(
  cx: number,
  cy: number,
  side: number,
  angle: number,
): [number, number][] {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const h = side / 2;
  const corners: [number, number][] = [];
  for (const [x, y] of [
    [-h, -h],
    [h, -h],
    [h, h],
    [-h, h],
  ]) {
    corners.push([cx + c * x - s * y, cy + s * x + c * y]);
  }
  return corners;
}

/** Fill a disc, anti-aliased. */
export function fillDisc(
  image: GrayImage,
  cx: number,
  cy: number,
  radius: number,
  value: number,
  supersample = 4,
): void {
  const { width, height, data } = image;
  const x0 = Math.max(0, Math.floor(cx - radius));
  const y0 = Math.max(0, Math.floor(cy - radius));
  const x1 = Math.min(width - 1, Math.floor(cx + radius));
  const y1 = Math.min(height - 1, Math.floor(cy + radius));
  const r2 = radius * radius;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      let covered = 0;
      for (let sy = 0; sy < supersample; sy++) {
        const dy = y + (sy + 0.5) / supersample - cy;
        for (let sx = 0; sx < supersample; sx++) {
          const dx = x + (sx + 0.5) / supersample - cx;
          if (dx * dx + dy * dy <= r2) covered++;
        }
      }
      if (covered > 0) {
        const a = covered / (supersample * supersample);
        const i = y * width + x;
        data[i] = Math.round(data[i] + a * (value - data[i]));
      }
    }
  }
}

/** A new image: `image` plus Gaussian noise of the given standard deviation, clamped to 0–255. */
export function withNoise(image: GrayImage, sigma: number, rng: Rng): GrayImage {
  const out = cloneImage(image);
  const data = out.data;
  for (let i = 0; i < data.length; i++) {
    const v = Math.round(data[i] + sigma * rng.normal());
    data[i] = v < 0 ? 0 : v > 255 ? 255 : v;
  }
  return out;
}

/** An image of independent uniform random grey levels. */
export function noiseImage(width: number, height: number, rng: Rng): GrayImage {
  const image = blankImage(width, height);
  for (let i = 0; i < image.data.length; i++) image.data[i] = rng.int(256);
  return image;
}

/**
 * The part of `image` whose top-left pixel is (x, y), `width × height` pixels:
 * two crops of one picture are that picture shifted by a whole number of
 * pixels, exactly.
 */
export function cropImage(
  image: GrayImage,
  x: number,
  y: number,
  width: number,
  height: number,
): GrayImage {
  if (x < 0 || y < 0 || x + width > image.width || y + height > image.height) {
    throw new Error('cropImage: the crop leaves the image');
  }
  const out = blankImage(width, height);
  for (let r = 0; r < height; r++) {
    out.data.set(
      image.data.subarray((y + r) * image.width + x, (y + r) * image.width + x + width),
      r * width,
    );
  }
  return out;
}
