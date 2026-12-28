import { describe, expect, it } from 'vitest';
import { pose, Rng } from '../../math/index.js';
import type { GrayImage } from '../types.js';
import { DEFAULT_CORNER_DETECTOR_OPTIONS, GridCornerDetector } from './detector.js';
import { fastScoreAt } from './fast.js';
import {
  PinholeCamera,
  ProceduralTexture,
  blankImage,
  cloneImage,
  cropImage,
  fillRect,
  noiseImage,
  renderPlane,
  withNoise,
} from './testing/index.js';

// A surface with detail everywhere: many small rectangles and blobs.
const texture = new ProceduralTexture({ seed: 33, rectangles: 2500, blobs: 2000 });
const plane = { texture, worldFromPlane: pose.identity(), tileSize: 6 };
const camera = PinholeCamera.fromFov(640, 480, Math.PI / 2);
const textured = renderPlane(plane, camera, pose.pose([0, 0, 2]));

function detect(
  detector: GridCornerDetector,
  image: GrayImage,
  maxNew: number,
  existing: number[] = [],
): { u: number; v: number; score: number }[] {
  const out = new Float64Array(2 * maxNew);
  const score = new Uint8Array(maxNew);
  const n = detector.detect(image, existing, existing.length / 2, maxNew, out, score);
  return Array.from({ length: n }, (_, k) => ({
    u: out[2 * k],
    v: out[2 * k + 1],
    score: score[k],
  }));
}

function minPairDistance(points: { u: number; v: number }[]): number {
  let best = Infinity;
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      best = Math.min(best, Math.hypot(points[i].u - points[j].u, points[i].v - points[j].v));
    }
  }
  return best;
}

/**
 * Features per cell of the detector's grid: `cols × rows` equal cells over the
 * image inside `border`, cell c starting at pixel border + floor(c · inner / count).
 */
function histogram(
  points: { u: number; v: number }[],
  width: number,
  height: number,
  border: number,
  cols: number,
  rows: number,
): number[] {
  const cellOf = (position: number, inner: number, count: number): number => {
    let c = 0;
    while (c + 1 < count && border + Math.floor(((c + 1) * inner) / count) <= Math.floor(position))
      c++;
    return c;
  };
  const counts = new Array<number>(cols * rows).fill(0);
  for (const p of points) {
    counts[cellOf(p.v, height - 2 * border, rows) * cols + cellOf(p.u, width - 2 * border, cols)]++;
  }
  return counts;
}

describe('GridCornerDetector', () => {
  it('spreads features over a textured image: every cell gets one', () => {
    const detector = new GridCornerDetector(640, 480, {
      cellSize: 44,
      minDistance: 16,
      border: 12,
    });
    const cells = detector.cols * detector.rows;
    const found = detect(detector, textured, cells);
    // One per cell fills the request exactly; no cell is left empty and none has two.
    expect(found).toHaveLength(cells);
    const counts = histogram(found, 640, 480, 12, detector.cols, detector.rows);
    expect(Math.min(...counts)).toBe(1);
    expect(Math.max(...counts)).toBe(1);
    expect(minPairDistance(found)).toBeGreaterThanOrEqual(16);
    for (const p of found) {
      expect(p.u).toBeGreaterThanOrEqual(12);
      expect(p.v).toBeGreaterThanOrEqual(12);
      expect(p.u).toBeLessThanOrEqual(640 - 12);
      expect(p.v).toBeLessThanOrEqual(480 - 12);
      // Positions are pixel centres, and the reported score is the corner's.
      expect(p.u % 1).toBe(0.5);
      expect(p.v % 1).toBe(0.5);
      expect(p.score).toBe(fastScoreAt(textured, p.u - 0.5, p.v - 0.5));
      expect(p.score).toBeGreaterThan(DEFAULT_CORNER_DETECTOR_OPTIONS.minThreshold);
    }
  });

  it('doubles up within cells only when asked for more than one per cell', () => {
    const detector = new GridCornerDetector(640, 480, {
      cellSize: 44,
      minDistance: 16,
      maxPerCell: 2,
    });
    const cells = detector.cols * detector.rows;
    const found = detect(detector, textured, 2 * cells);
    expect(found.length).toBeGreaterThan(1.5 * cells);
    const counts = histogram(found, 640, 480, 12, detector.cols, detector.rows);
    expect(Math.max(...counts)).toBeLessThanOrEqual(2);
    expect(Math.min(...counts)).toBeGreaterThanOrEqual(1);
    expect(minPairDistance(found)).toBeGreaterThanOrEqual(16);
  });

  it('never returns more than asked for, and takes the strongest when asked for few', () => {
    const detector = new GridCornerDetector(640, 480, { cellSize: 44, rescanInterval: 0 });
    expect(detect(detector, textured, 0)).toHaveLength(0);
    const few = detect(detector, textured, 10);
    expect(few).toHaveLength(10);
    // Within a call the corners come strongest first.
    for (let k = 1; k < few.length; k++) expect(few[k].score).toBeLessThanOrEqual(few[k - 1].score);
  });

  it('leaves occupied cells alone and keeps its distance from existing features', () => {
    const detector = new GridCornerDetector(640, 480, { cellSize: 44, minDistance: 16 });
    const cells = detector.cols * detector.rows;
    const first = detect(detector, textured, cells);
    // Keep the features of the left half as "already tracked".
    const existing = first.filter((p) => p.u < 320);
    const flat = existing.flatMap((p) => [p.u, p.v]);
    const added = detect(detector, textured, cells - existing.length, flat);
    expect(added.length).toBeGreaterThan(0.9 * (cells - existing.length));
    for (const p of added) {
      for (const q of existing) expect(Math.hypot(p.u - q.u, p.v - q.v)).toBeGreaterThanOrEqual(16);
    }
    // Nothing new lands in a cell that already had a feature.
    const before = histogram(existing, 640, 480, 12, detector.cols, detector.rows);
    const after = histogram(added, 640, 480, 12, detector.cols, detector.rows);
    before.forEach((count, cell) => {
      if (count > 0) expect(after[cell]).toBe(0);
    });
  });

  it('fills the largest holes first', () => {
    const detector = new GridCornerDetector(640, 480, { cellSize: 44, minDistance: 16 });
    const cells = detector.cols * detector.rows;
    const all = detect(detector, textured, cells);
    // Remove a 3×3 block of cells' features and one isolated feature elsewhere.
    const inBlock = (p: { u: number; v: number }): boolean =>
      p.u > 250 && p.u < 250 + 3 * 44 && p.v > 200 && p.v < 200 + 3 * 44;
    const isolated = all.find((p) => p.u < 100 && p.v < 100)!;
    const existing = all.filter((p) => !inBlock(p) && p !== isolated);
    const flat = existing.flatMap((p) => [p.u, p.v]);
    const one = detect(detector, textured, 1, flat);
    expect(one).toHaveLength(1);
    expect(inBlock(one[0])).toBe(true);
  });

  it('lowers its threshold where the image is dim, if allowed to', () => {
    // The right half at one sixth of the contrast: corners there score below 20.
    const dim = cloneImage(textured);
    for (let y = 0; y < 480; y++) {
      for (let x = 320; x < 640; x++) {
        const i = y * 640 + x;
        dim.data[i] = Math.round(128 + (dim.data[i] - 128) / 6);
      }
    }
    const adaptive = new GridCornerDetector(640, 480, {
      cellSize: 44,
      adaptive: true,
      minThreshold: 5,
    });
    const fixed = new GridCornerDetector(640, 480, { cellSize: 44, adaptive: false });
    const cells = adaptive.cols * adaptive.rows;
    const withAdaptive = detect(adaptive, dim, cells).filter((p) => p.u > 330);
    const withFixed = detect(fixed, dim, cells).filter((p) => p.u > 330);
    expect(withAdaptive.length).toBeGreaterThan(40);
    expect(withFixed.length).toBeLessThan(withAdaptive.length / 2);
    for (const p of withAdaptive) expect(p.score).toBeGreaterThan(5);
  });

  it('finds nothing in images without corners, and does not fail on noise', () => {
    const detector = new GridCornerDetector(160, 120, { cellSize: 20, minDistance: 8, border: 9 });
    expect(detect(detector, blankImage(160, 120, 0), 50)).toHaveLength(0);
    expect(detect(detector, blankImage(160, 120, 200), 50)).toHaveLength(0);
    detector.reset();
    const noisy = detect(detector, noiseImage(160, 120, new Rng(1)), 50);
    expect(noisy.length).toBeGreaterThan(0);
    expect(minPairDistance(noisy)).toBeGreaterThanOrEqual(8);
  });

  it('leaves a cell that had nothing alone for a few calls, then looks again', () => {
    const small = cropImage(textured, 100, 100, 160, 120);
    // The same picture with its right half wiped.
    const half = cloneImage(small);
    fillRect(half, 80, 0, 160, 120, 100);
    for (const rescanInterval of [0, 2]) {
      const detector = new GridCornerDetector(160, 120, {
        cellSize: 40,
        minDistance: 8,
        maxPerCell: 1,
        rescanInterval,
      });
      // Call 1 finds features on the left and nothing in the cells on the right.
      const first = detect(detector, half, 20);
      expect(first.length).toBeGreaterThan(0);
      expect(first.every((p) => p.u < 80)).toBe(true);
      const existing = first.flatMap((p) => [p.u, p.v]);
      // The right half now has texture; the left is occupied.
      const counts = [0, 1, 2].map(() => detect(detector, small, first.length, existing).length);
      if (rescanInterval === 0) {
        expect(counts[0]).toBeGreaterThan(0);
      } else {
        // Calls 2 and 3 skip the cells found empty in call 1; call 4 searches them again.
        expect(counts[0]).toBe(0);
        expect(counts[1]).toBe(0);
        expect(counts[2]).toBeGreaterThan(0);
      }
      // reset() forgets.
      detect(detector, half, first.length, existing);
      detector.reset();
      expect(detect(detector, small, first.length, existing).length).toBeGreaterThan(0);
    }
  });

  it('searches everywhere while it has fewer than half the features asked for', () => {
    const blank = blankImage(160, 120, 100);
    const small = cropImage(textured, 100, 100, 160, 120);
    const detector = new GridCornerDetector(160, 120, { cellSize: 40, minDistance: 8 });
    expect(detect(detector, blank, 20)).toHaveLength(0);
    // Every cell was just found empty, but with nothing to track there is no waiting.
    expect(detect(detector, small, 20).length).toBeGreaterThan(0);
  });

  it('is deterministic', () => {
    const a = new GridCornerDetector(640, 480, { cellSize: 44 });
    const b = new GridCornerDetector(640, 480, { cellSize: 44 });
    const first = detect(a, textured, 120);
    expect(detect(b, textured, 120)).toEqual(first);
    a.reset();
    expect(detect(a, textured, 120)).toEqual(first);
  });

  it('selects mostly the same features after a small shift and under mild noise', () => {
    const detector = new GridCornerDetector(640, 480, { cellSize: 44, rescanInterval: 0 });
    const cells = detector.cols * detector.rows;
    const reference = detect(detector, textured, cells);
    const again = (other: { u: number; v: number }[], du: number, dv: number): number => {
      let matched = 0;
      let total = 0;
      for (const p of reference) {
        const u = p.u + du;
        const v = p.v + dv;
        if (u < 30 || v < 30 || u > 610 || v > 450) continue;
        total++;
        if (other.some((q) => Math.hypot(q.u - u, q.v - v) <= 1.5)) matched++;
      }
      return matched / total;
    };
    const metresPerPixel = 2 / camera.fx;
    const moved = renderPlane(
      plane,
      camera,
      pose.pose([1.5 * metresPerPixel, 0.5 * metresPerPixel, 2]),
    );
    const shifted = again(detect(detector, moved, cells), -1.5, 0.5);
    const noisy = again(detect(detector, withNoise(textured, 2, new Rng(8)), cells), 0, 0);
    // Measured: 0.58 after the shift, 0.83 under noise. Where many corners of similar strength
    // share a cell, a small change picks a different winner; the tracker does not depend on
    // re-detecting a feature, only on following it.
    expect(shifted).toBeGreaterThan(0.45);
    expect(noisy).toBeGreaterThan(0.7);
  });

  it('rejects bad arguments', () => {
    expect(() => new GridCornerDetector(640, 480, { cellSize: 2 })).toThrow();
    expect(() => new GridCornerDetector(640, 480, { maxPerCell: 0 })).toThrow();
    const detector = new GridCornerDetector(64, 48);
    expect(() => detect(detector, blankImage(65, 48), 5)).toThrow();
    // An image smaller than twice the border has no room for features.
    const tiny = new GridCornerDetector(20, 20, { border: 12 });
    expect(detect(tiny, noiseImage(20, 20, new Rng(1)), 5)).toHaveLength(0);
  });
});
