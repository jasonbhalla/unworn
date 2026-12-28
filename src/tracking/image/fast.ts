/**
 * FAST corner detection (Rosten & Drummond, "Machine learning for high-speed
 * corner detection", ECCV 2006): the 9-of-16 segment test.
 *
 * A pixel is a corner when, on the circle of 16 pixels of radius 3 around it,
 * at least 9 contiguous pixels are all brighter than the centre by more than a
 * threshold t, or all darker by more than t. Straight edges put at most 8
 * such pixels in a row, so they are not corners; the tip of a wedge or a small
 * blob is.
 *
 * Written from the definition in the paper. Two things differ from it:
 *
 * - Instead of the learned decision tree, each pixel is tested directly: two
 *   cheap comparisons of opposite pairs reject most pixels, and the rest get a
 *   16-bit mask and a bit trick that finds a run of nine.
 * - The corner score is the largest threshold for which the pixel would still
 *   pass the test, computed in closed form, rather than the paper's sum of
 *   absolute differences. It does not depend on the threshold used for
 *   detection, so corners found with different thresholds can be compared.
 *
 * Corner positions are whole pixel indices; the centre of pixel (x, y) is at
 * pixel coordinates (x + 0.5, y + 0.5).
 */

import type { GrayImage } from '../types.js';

/** Offsets of the 16 circle pixels, clockwise from the top (u right, v down). */
export const FAST_RING_DX: readonly number[] = [
  0, 1, 2, 3, 3, 3, 2, 1, 0, -1, -2, -3, -3, -3, -2, -1,
];
export const FAST_RING_DY: readonly number[] = [
  -3, -3, -2, -1, 0, 1, 2, 3, 3, 3, 2, 1, 0, -1, -2, -3,
];

/** Pixels this close to the image edge cannot be tested: the circle would leave the image. */
export const FAST_BORDER = 3;

const scratchDiff = new Int32Array(16);
const scratchLo = new Int32Array(16);
const scratchHi = new Int32Array(16);

/**
 * The corner score of the pixel whose 16 circle pixels differ from its centre
 * by `diff` (circle value minus centre value).
 *
 * The pixel passes the segment test with threshold t exactly when the score
 * is greater than t. Derivation: an arc of nine pixels is all brighter than
 * centre + t when its smallest difference exceeds t, so the best bright arc
 * is the one with the largest minimum; likewise for dark arcs with the signs
 * flipped. The score is the better of the two, never less than zero.
 */
export function fastScoreFromDifferences(diff: ArrayLike<number>): number {
  const lo = scratchLo;
  const hi = scratchHi;
  // Sliding minimum and maximum over windows of 9 on the circle, built by
  // doubling: windows of 2, 4, 8, then one more.
  for (let k = 0; k < 16; k++) {
    const a = diff[k];
    const b = diff[(k + 1) & 15];
    lo[k] = a < b ? a : b;
    hi[k] = a > b ? a : b;
  }
  for (let pass = 0; pass < 2; pass++) {
    const step = pass === 0 ? 2 : 4;
    // In-place is safe if the first `step` entries are saved: entry k needs k + step.
    const l0 = lo[0],
      l1 = lo[1],
      l2 = lo[2],
      l3 = lo[3];
    const h0 = hi[0],
      h1 = hi[1],
      h2 = hi[2],
      h3 = hi[3];
    for (let k = 0; k < 16; k++) {
      const j = k + step;
      let lj: number, hj: number;
      if (j < 16) {
        lj = lo[j];
        hj = hi[j];
      } else {
        const w = j - 16;
        lj = w === 0 ? l0 : w === 1 ? l1 : w === 2 ? l2 : l3;
        hj = w === 0 ? h0 : w === 1 ? h1 : w === 2 ? h2 : h3;
      }
      if (lj < lo[k]) lo[k] = lj;
      if (hj > hi[k]) hi[k] = hj;
    }
  }
  let bright = 0;
  let dark = 0;
  for (let k = 0; k < 16; k++) {
    const ninth = diff[(k + 8) & 15];
    const mn = ninth < lo[k] ? ninth : lo[k];
    const mx = ninth > hi[k] ? ninth : hi[k];
    if (mn > bright) bright = mn;
    if (-mx > dark) dark = -mx;
  }
  return bright > dark ? bright : dark;
}

/** True when the 16-bit circular mask has nine or more consecutive set bits. */
function hasRunOfNine(mask: number): boolean {
  let x = mask | (mask << 16);
  x &= x >>> 1; // runs of 2
  x &= x >>> 2; // runs of 4
  x &= x >>> 4; // runs of 8
  x &= x >>> 1; // runs of 9
  return x !== 0;
}

/** The corner score of one pixel (0 when the circle does not fit in the image). */
export function fastScoreAt(image: GrayImage, x: number, y: number): number {
  const { width, height, data } = image;
  if (x < FAST_BORDER || y < FAST_BORDER || x >= width - FAST_BORDER || y >= height - FAST_BORDER) {
    return 0;
  }
  const i = y * width + x;
  const c = data[i];
  for (let k = 0; k < 16; k++) {
    scratchDiff[k] = data[i + FAST_RING_DY[k] * width + FAST_RING_DX[k]] - c;
  }
  return fastScoreFromDifferences(scratchDiff);
}

/** Corners as parallel arrays that grow on demand and are reused between calls. */
export class CornerList {
  count = 0;
  x: Uint16Array;
  y: Uint16Array;
  score: Uint8Array;

  constructor(capacity = 1024) {
    this.x = new Uint16Array(capacity);
    this.y = new Uint16Array(capacity);
    this.score = new Uint8Array(capacity);
  }

  clear(): void {
    this.count = 0;
  }

  push(x: number, y: number, score: number): void {
    if (this.count === this.x.length) this.grow();
    const k = this.count++;
    this.x[k] = x;
    this.y[k] = y;
    this.score[k] = score;
  }

  private grow(): void {
    const capacity = this.x.length * 2;
    const x = new Uint16Array(capacity);
    const y = new Uint16Array(capacity);
    const score = new Uint8Array(capacity);
    x.set(this.x);
    y.set(this.y);
    score.set(this.score);
    this.x = x;
    this.y = y;
    this.score = score;
  }
}

/**
 * The detector. It keeps a score map the size of the image so that scanning
 * allocates nothing; make one per image size.
 */
export class FastDetector {
  readonly width: number;
  readonly height: number;
  /** Corner score of every pixel scanned so far; 0 where there is no corner. */
  private readonly scoreMap: Uint8Array;
  private readonly ring = new Int32Array(16);

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.scoreMap = new Uint8Array(width * height);
    for (let k = 0; k < 16; k++) this.ring[k] = FAST_RING_DY[k] * width + FAST_RING_DX[k];
  }

  /**
   * Find corners in the rectangle x0 ≤ x < x1, y0 ≤ y < y1 and append them to
   * `out`. With `nonMaxSuppression` (the default) a corner is kept only if no
   * pixel next to it scores higher; equal scores keep the first in reading
   * order.
   *
   * The rectangle is clipped to the part of the image where the circle fits.
   * Suppression looks one pixel beyond the rectangle, so the image can be
   * scanned in tiles and the result is the same as scanning it whole.
   *
   * @returns the number of corners appended
   */
  detect(
    image: GrayImage,
    threshold: number,
    out: CornerList,
    x0 = 0,
    y0 = 0,
    x1 = this.width,
    y1 = this.height,
    nonMaxSuppression = true,
  ): number {
    const w = this.width;
    if (image.width !== w || image.height !== this.height) {
      throw new Error('FastDetector: image size does not match the detector');
    }
    const lo = FAST_BORDER;
    const xa = Math.max(x0, lo);
    const ya = Math.max(y0, lo);
    const xb = Math.min(x1, w - lo);
    const yb = Math.min(y1, this.height - lo);
    if (xa >= xb || ya >= yb) return 0;
    const t = Math.max(0, Math.min(254, Math.round(threshold)));
    const before = out.count;
    const map = this.scoreMap;
    if (!nonMaxSuppression) {
      this.score(image.data, t, xa, ya, xb, yb);
      for (let y = ya; y < yb; y++) {
        for (let x = xa; x < xb; x++) {
          const s = map[y * w + x];
          if (s !== 0) out.push(x, y, s);
        }
      }
      return out.count - before;
    }
    // Score one pixel beyond the rectangle so that suppression sees every neighbour.
    this.score(
      image.data,
      t,
      Math.max(xa - 1, lo),
      Math.max(ya - 1, lo),
      Math.min(xb + 1, w - lo),
      Math.min(yb + 1, this.height - lo),
    );
    for (let y = ya; y < yb; y++) {
      const row = y * w;
      for (let x = xa; x < xb; x++) {
        const i = row + x;
        const s = map[i];
        if (s === 0) continue;
        // Neighbours earlier in reading order must be strictly weaker, later ones no stronger.
        // (Pixels in the 3-pixel frame of the image are never scored and stay 0.)
        if (
          map[i - w - 1] >= s ||
          map[i - w] >= s ||
          map[i - w + 1] >= s ||
          map[i - 1] >= s ||
          map[i + 1] > s ||
          map[i + w - 1] > s ||
          map[i + w] > s ||
          map[i + w + 1] > s
        ) {
          continue;
        }
        out.push(x, y, s);
      }
    }
    return out.count - before;
  }

  /** Write the corner score (or 0) of every pixel of the rectangle into the score map. */
  private score(data: Uint8Array, t: number, xa: number, ya: number, xb: number, yb: number): void {
    const w = this.width;
    const map = this.scoreMap;
    const ring = this.ring;
    const diff = scratchDiff;
    const w3 = 3 * w;
    for (let y = ya; y < yb; y++) {
      const row = y * w;
      for (let x = xa; x < xb; x++) {
        const i = row + x;
        const c = data[i];
        const high = c + t;
        const low = c - t;
        // Any arc of nine contains at least one pixel of every opposite pair
        // (the seven pixels outside it cannot hold both), so a corner needs,
        // in each pair, a pixel brighter than `high` or one darker than `low`.
        const top = data[i - w3];
        const bottom = data[i + w3];
        let bright = top > high || bottom > high;
        let dark = top < low || bottom < low;
        if (!bright && !dark) {
          map[i] = 0;
          continue;
        }
        const right = data[i + 3];
        const left = data[i - 3];
        bright = bright && (right > high || left > high);
        dark = dark && (right < low || left < low);
        if (!bright && !dark) {
          map[i] = 0;
          continue;
        }
        let brightMask = 0;
        let darkMask = 0;
        for (let k = 0; k < 16; k++) {
          const d = data[i + ring[k]] - c;
          diff[k] = d;
          if (d > t) brightMask |= 1 << k;
          else if (d < -t) darkMask |= 1 << k;
        }
        if ((bright && hasRunOfNine(brightMask)) || (dark && hasRunOfNine(darkMask))) {
          map[i] = fastScoreFromDifferences(diff);
        } else {
          map[i] = 0;
        }
      }
    }
  }
}

/** Detect FAST corners in a whole image. Allocates; for repeated use keep a `FastDetector`. */
export function detectFastCorners(
  image: GrayImage,
  threshold: number,
  nonMaxSuppression = true,
): { x: number; y: number; score: number }[] {
  const detector = new FastDetector(image.width, image.height);
  const list = new CornerList();
  detector.detect(image, threshold, list, 0, 0, image.width, image.height, nonMaxSuppression);
  const corners: { x: number; y: number; score: number }[] = [];
  for (let k = 0; k < list.count; k++) {
    corners.push({ x: list.x[k], y: list.y[k], score: list.score[k] });
  }
  return corners;
}
