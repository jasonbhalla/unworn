/**
 * Image pyramids: the same picture at full, half, quarter… resolution.
 *
 * The tracker follows a feature first in the smallest image, where a large
 * motion is only a pixel or two, and then refines the answer level by level.
 *
 * Each level is the one below it smoothed with the separable binomial filter
 * [1 4 6 4 1] / 16 and decimated by two (Burt & Adelson 1983; the scheme
 * Bouguet 2000 uses for pyramidal Lucas–Kanade). Pixel i of a level is centred
 * on pixel 2i of the level below, so in *index coordinates* (pixel centres at
 * whole numbers) a position x at level 0 is x / 2^L at level L.
 *
 * Level 0 is a plain copy of the input. Higher levels carry a border of
 * replicated edge pixels so that a tracking window near the edge of a small
 * level can be read without bounds checks.
 */

import type { GrayImage } from '../types.js';

/** One level of a pyramid: an 8-bit image inside a (possibly padded) buffer. */
export interface PyramidLevel {
  readonly width: number;
  readonly height: number;
  /** Width of the border of replicated edge pixels around the image. */
  readonly padding: number;
  /** Distance in `data` between a pixel and the one below it. */
  readonly stride: number;
  /** Index in `data` of pixel (0, 0). */
  readonly origin: number;
  readonly data: Uint8Array;
}

/** Width of level `level` of a pyramid whose base is `size` pixels wide. */
export function levelSize(size: number, level: number): number {
  let s = size;
  for (let i = 0; i < level; i++) s = (s + 1) >> 1;
  return s;
}

/**
 * The largest number of levels (including level 0) for which the smallest
 * level still has at least `minSize` pixels on its shorter side.
 */
export function maxPyramidLevels(width: number, height: number, minSize = 24): number {
  let levels = 1;
  let s = Math.min(width, height);
  while ((s + 1) >> 1 >= minSize) {
    s = (s + 1) >> 1;
    levels++;
  }
  return levels;
}

export class ImagePyramid {
  readonly width: number;
  readonly height: number;
  /** Border width of every level above level 0. */
  readonly padding: number;
  readonly levels: readonly PyramidLevel[];

  /** Five rows of horizontally filtered pixels, reused by every build. */
  private readonly rows: Uint16Array[];

  /**
   * Allocates every buffer the pyramid will ever use; `build` allocates
   * nothing.
   *
   * @param levelCount number of levels including the full-resolution one
   * @param padding border of the levels above level 0; a tracker with half
   *   window h needs at least h + 2
   */
  constructor(width: number, height: number, levelCount: number, padding = 12) {
    if (!(width >= 1 && height >= 1)) throw new Error('ImagePyramid: empty image');
    if (!(levelCount >= 1)) throw new Error('ImagePyramid: needs at least one level');
    if (!(padding >= 2)) throw new Error('ImagePyramid: padding must be at least 2');
    this.width = width;
    this.height = height;
    this.padding = padding;
    const levels: PyramidLevel[] = [];
    let w = width;
    let h = height;
    for (let l = 0; l < levelCount; l++) {
      const pad = l === 0 ? 0 : padding;
      const stride = w + 2 * pad;
      levels.push({
        width: w,
        height: h,
        padding: pad,
        stride,
        origin: pad * stride + pad,
        data: new Uint8Array(stride * (h + 2 * pad)),
      });
      w = (w + 1) >> 1;
      h = (h + 1) >> 1;
    }
    this.levels = levels;
    const rowLength = levels.length > 1 ? levels[1].width : 1;
    this.rows = [];
    for (let i = 0; i < 5; i++) this.rows.push(new Uint16Array(rowLength));
  }

  /** Fill every level from `image`, which is copied and may be reused by the caller. */
  build(image: GrayImage): void {
    if (image.width !== this.width || image.height !== this.height) {
      throw new Error(
        `ImagePyramid: built for ${this.width}×${this.height}, got ${image.width}×${image.height}`,
      );
    }
    const n = this.width * this.height;
    if (image.data.length < n) throw new Error('ImagePyramid: image data is too short');
    const base = this.levels[0].data;
    if (image.data.length === n) base.set(image.data);
    else for (let i = 0; i < n; i++) base[i] = image.data[i];
    for (let l = 1; l < this.levels.length; l++) {
      downsample(this.levels[l - 1], this.levels[l], this.rows);
      replicateBorder(this.levels[l]);
    }
  }
}

/** Smooth row `y` of `src` with [1 4 6 4 1] and keep every second pixel. */
function filterRow(src: PyramidLevel, y: number, out: Uint16Array, outWidth: number): void {
  const data = src.data;
  const w = src.width;
  const base = src.origin + y * src.stride;
  const last = w - 1;
  // Interior: every tap is inside the row.
  const interiorEnd = (w - 3) >> 1; // largest i with 2i + 2 <= w − 1
  for (let i = 1; i <= interiorEnd; i++) {
    const s = base + 2 * i;
    out[i] = data[s - 2] + data[s + 2] + ((data[s - 1] + data[s + 1]) << 2) + 6 * data[s];
  }
  // The first pixel and the last one or two: taps clamp to the row.
  out[0] = edgeTap(data, base, last, 0);
  for (let i = Math.max(1, interiorEnd + 1); i < outWidth; i++) {
    out[i] = edgeTap(data, base, last, i);
  }
}

/** The filter at output pixel i, with taps outside the row clamped to its ends. */
function edgeTap(data: Uint8Array, base: number, last: number, i: number): number {
  const c = 2 * i;
  const m2 = c - 2 < 0 ? 0 : c - 2;
  const m1 = c - 1 < 0 ? 0 : c - 1;
  const p1 = c + 1 > last ? last : c + 1;
  const p2 = c + 2 > last ? last : c + 2;
  return (
    data[base + m2] +
    data[base + p2] +
    ((data[base + m1] + data[base + p1]) << 2) +
    6 * data[base + (c > last ? last : c)]
  );
}

/** dst = decimate(binomial5(src)), with edge pixels repeated beyond the border. */
function downsample(src: PyramidLevel, dst: PyramidLevel, rows: Uint16Array[]): void {
  const dw = dst.width;
  const dh = dst.height;
  const lastRow = src.height - 1;
  const out = dst.data;
  let r0 = rows[0],
    r1 = rows[1],
    r2 = rows[2],
    r3 = rows[3],
    r4 = rows[4];
  // Rows −2…2 of the source for the first output row (−2 and −1 clamp to 0).
  filterRow(src, 0, r0, dw);
  filterRow(src, 0, r1, dw);
  filterRow(src, 0, r2, dw);
  filterRow(src, Math.min(1, lastRow), r3, dw);
  filterRow(src, Math.min(2, lastRow), r4, dw);
  for (let j = 0; j < dh; j++) {
    if (j > 0) {
      // Slide down two source rows: reuse three filtered rows, compute two.
      const t0 = r0,
        t1 = r1;
      r0 = r2;
      r1 = r3;
      r2 = r4;
      r3 = t0;
      r4 = t1;
      filterRow(src, Math.min(2 * j + 1, lastRow), r3, dw);
      filterRow(src, Math.min(2 * j + 2, lastRow), r4, dw);
    }
    const o = dst.origin + j * dst.stride;
    for (let i = 0; i < dw; i++) {
      out[o + i] = (r0[i] + r4[i] + ((r1[i] + r3[i]) << 2) + 6 * r2[i] + 128) >> 8;
    }
  }
}

/** Copy the edge pixels of a level outwards into its border. */
function replicateBorder(level: PyramidLevel): void {
  const { data, width, height, padding, stride, origin } = level;
  if (padding === 0) return;
  for (let y = 0; y < height; y++) {
    const row = origin + y * stride;
    data.fill(data[row], row - padding, row);
    data.fill(data[row + width - 1], row + width, row + width + padding);
  }
  const first = origin - padding;
  const lastRow = first + (height - 1) * stride;
  for (let k = 1; k <= padding; k++) {
    data.copyWithin(first - k * stride, first, first + stride);
    data.copyWithin(lastRow + k * stride, lastRow, lastRow + stride);
  }
}

/**
 * Central-difference gradients of a whole level:
 *
 *     gx(x, y) = I(x + 1, y) − I(x − 1, y)      gy(x, y) = I(x, y + 1) − I(x, y − 1)
 *
 * that is, twice the derivative per pixel, kept as integers. Edge pixels use
 * the repeated edge value. `gx` and `gy` are row-major, `width × height`.
 *
 * The tracker itself differentiates only the small patch it is matching (see
 * `LucasKanade`), which gives the same numbers as sampling these images; this
 * function is for callers that want the gradient everywhere, for example to
 * draw it.
 */
export function imageGradients(level: PyramidLevel, gx: Int16Array, gy: Int16Array): void {
  const { data, width, height, stride, origin } = level;
  if (gx.length < width * height || gy.length < width * height) {
    throw new Error('imageGradients: output is too small');
  }
  for (let y = 0; y < height; y++) {
    const row = origin + y * stride;
    const up = y > 0 ? row - stride : row;
    const down = y < height - 1 ? row + stride : row;
    const o = y * width;
    for (let x = 0; x < width; x++) {
      const l = x > 0 ? x - 1 : 0;
      const r = x < width - 1 ? x + 1 : x;
      gx[o + x] = data[row + r] - data[row + l];
      gy[o + x] = data[down + x] - data[up + x];
    }
  }
}
