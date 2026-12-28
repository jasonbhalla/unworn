/**
 * Reading small square patches out of an image at sub-pixel positions.
 *
 * Positions here are in *index coordinates*: pixel centres sit at whole
 * numbers, so the centre of the first pixel is (0, 0). (The public interfaces
 * of the tracker use the project's pixel coordinates, where it is (0.5, 0.5),
 * and convert at their boundary.)
 */

import type { PyramidLevel } from './pyramid.js';

/**
 * Bilinear samples of the n×n patch centred on (cx, cy), written row by row
 * to `out`.
 *
 * Every sample shares the same fractional offset, so the four interpolation
 * weights are computed once and each sample costs two reads. Nothing is
 * bounds-checked: the caller guarantees that the pixels from
 * floor(c) − (n−1)/2 to floor(c) + (n−1)/2 + 1 exist in the level's buffer
 * (inside the image or its border).
 */
export function samplePatch(
  level: PyramidLevel,
  cx: number,
  cy: number,
  n: number,
  out: Float32Array,
): void {
  const data = level.data;
  const stride = level.stride;
  const r = (n - 1) >> 1;
  const ix = Math.floor(cx);
  const iy = Math.floor(cy);
  const fx = cx - ix;
  const fy = cy - iy;
  const wx0 = 1 - fx;
  const wy0 = 1 - fy;
  let row = level.origin + (iy - r) * stride + (ix - r);
  let k = 0;
  for (let j = 0; j < n; j++) {
    const below = row + stride;
    let left = wy0 * data[row] + fy * data[below];
    for (let i = 1; i <= n; i++) {
      const right = wy0 * data[row + i] + fy * data[below + i];
      out[k++] = wx0 * left + fx * right;
      left = right;
    }
    row = below;
  }
}

/**
 * Bilinear samples of an n×n patch whose sample grid is mapped into the image
 * by a 2×2 matrix M: the sample at grid offset (i, j) from the centre is read
 * at (cx, cy) + M (i, j). Used to pre-warp a template when the patch is known
 * to appear rotated, scaled or sheared in the other image.
 *
 * Samples that fall outside the image read the nearest edge pixel.
 */
export function samplePatchWarped(
  level: PyramidLevel,
  cx: number,
  cy: number,
  n: number,
  m00: number,
  m01: number,
  m10: number,
  m11: number,
  out: Float32Array,
): void {
  const { data, stride, origin } = level;
  const maxX = level.width - 1;
  const maxY = level.height - 1;
  const r = (n - 1) >> 1;
  let k = 0;
  for (let j = -r; j <= r; j++) {
    for (let i = -r; i <= r; i++) {
      let x = cx + m00 * i + m01 * j;
      let y = cy + m10 * i + m11 * j;
      x = x < 0 ? 0 : x > maxX ? maxX : x;
      y = y < 0 ? 0 : y > maxY ? maxY : y;
      const ix = x >= maxX ? Math.max(0, maxX - 1) : Math.floor(x);
      const iy = y >= maxY ? Math.max(0, maxY - 1) : Math.floor(y);
      const fx = x - ix;
      const fy = y - iy;
      const p = origin + iy * stride + ix;
      const dx = maxX > 0 ? 1 : 0;
      const dy = maxY > 0 ? stride : 0;
      const top = data[p] + fx * (data[p + dx] - data[p]);
      const bottom = data[p + dy] + fx * (data[p + dy + dx] - data[p + dy]);
      out[k++] = top + fy * (bottom - top);
    }
  }
}

/** One bilinear sample at (x, y), clamped to the image. */
export function sampleBilinear(level: PyramidLevel, x: number, y: number): number {
  const { data, stride, origin } = level;
  const maxX = level.width - 1;
  const maxY = level.height - 1;
  x = x < 0 ? 0 : x > maxX ? maxX : x;
  y = y < 0 ? 0 : y > maxY ? maxY : y;
  const ix = x >= maxX ? Math.max(0, maxX - 1) : Math.floor(x);
  const iy = y >= maxY ? Math.max(0, maxY - 1) : Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const p = origin + iy * stride + ix;
  const dx = maxX > 0 ? 1 : 0;
  const dy = maxY > 0 ? stride : 0;
  const top = data[p] + fx * (data[p + dx] - data[p]);
  const bottom = data[p + dy] + fx * (data[p + dy + dx] - data[p + dy]);
  return top + fy * (bottom - top);
}
