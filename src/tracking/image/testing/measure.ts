/**
 * Small helpers for tests that measure accuracy against ground truth.
 */

import type { CameraModel } from '../../types.js';

/** The median of a list (NaN when empty). The list is not modified. */
export function median(values: readonly number[]): number {
  return percentile(values, 0.5);
}

/** The value below which the fraction `p` of the list lies (nearest rank; NaN when empty). */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(p * sorted.length)))];
}

/**
 * The 2×2 Jacobian of a pixel-to-pixel mapping at (u, v), by central
 * differences, written row-major to `out[offset …]`: how a small patch is
 * stretched and turned by the mapping. Returns false if the mapping is not
 * defined around the point.
 */
export function mappingJacobian(
  map: (u: number, v: number, outUv: Float64Array) => boolean,
  u: number,
  v: number,
  out: Float64Array,
  offset = 0,
  step = 0.5,
): boolean {
  const a = new Float64Array(2);
  const b = new Float64Array(2);
  if (!map(u + step, v, a) || !map(u - step, v, b)) return false;
  out[offset] = (a[0] - b[0]) / (2 * step);
  out[offset + 2] = (a[1] - b[1]) / (2 * step);
  if (!map(u, v + step, a) || !map(u, v - step, b)) return false;
  out[offset + 1] = (a[0] - b[0]) / (2 * step);
  out[offset + 3] = (a[1] - b[1]) / (2 * step);
  return true;
}

/** True when (u, v) is at least `margin` pixels inside the image of `model`. */
export function insideImage(model: CameraModel, u: number, v: number, margin = 0): boolean {
  return u >= margin && v >= margin && u <= model.width - margin && v <= model.height - margin;
}
