import { describe, expect, it } from 'vitest';
import { pose, Rng } from '../../math/index.js';
import type { GrayImage } from '../types.js';
import {
  CornerList,
  FAST_BORDER,
  FAST_RING_DX,
  FAST_RING_DY,
  FastDetector,
  detectFastCorners,
  fastScoreAt,
  fastScoreFromDifferences,
} from './fast.js';
import {
  PinholeCamera,
  ProceduralTexture,
  blankImage,
  cropImage,
  fillPolygon,
  fillRect,
  noiseImage,
  renderPlane,
  squareCorners,
  withNoise,
} from './testing/index.js';

/** The segment test straight from its definition: nine contiguous circle pixels all brighter or all darker. */
function isCornerByDefinition(image: GrayImage, x: number, y: number, t: number): boolean {
  const c = image.data[y * image.width + x];
  for (const sign of [1, -1]) {
    let run = 0;
    // Twice around the circle, so that runs across the start are counted.
    for (let k = 0; k < 32; k++) {
      const v = image.data[(y + FAST_RING_DY[k & 15]) * image.width + x + FAST_RING_DX[k & 15]];
      if (sign * (v - c) > t) {
        if (++run >= 9) return true;
      } else {
        run = 0;
      }
    }
  }
  return false;
}

function texturedImage(seed: number, width = 160, height = 120): GrayImage {
  const texture = new ProceduralTexture({ seed, size: 256 });
  const camera = PinholeCamera.fromFov(width, height, Math.PI / 2);
  return renderPlane(
    { texture, worldFromPlane: pose.identity(), tileSize: 3 },
    camera,
    pose.pose([0, 0, 1]),
  );
}

/** Fraction of `a`'s corners that have a corner of `b` within `radius` after shifting by (dx, dy). */
function repeatability(
  a: { x: number; y: number }[],
  b: { x: number; y: number }[],
  dx: number,
  dy: number,
  radius: number,
  width: number,
  height: number,
): number {
  let total = 0;
  let matched = 0;
  for (const p of a) {
    const x = p.x + dx;
    const y = p.y + dy;
    if (x < 8 || y < 8 || x > width - 9 || y > height - 9) continue;
    total++;
    if (b.some((q) => Math.hypot(q.x - x, q.y - y) <= radius)) matched++;
  }
  return total === 0 ? 0 : matched / total;
}

describe('FAST segment test', () => {
  it('agrees with the definition at every pixel, for several thresholds', () => {
    const images = [
      texturedImage(1),
      noiseImage(64, 48, new Rng(4)),
      withNoise(texturedImage(2), 6, new Rng(5)),
    ];
    for (const image of images) {
      const detector = new FastDetector(image.width, image.height);
      for (const t of [5, 20, 60]) {
        const list = new CornerList();
        detector.detect(image, t, list, 0, 0, image.width, image.height, false);
        const found = new Set<number>();
        for (let k = 0; k < list.count; k++) found.add(list.y[k] * image.width + list.x[k]);
        let expected = 0;
        for (let y = FAST_BORDER; y < image.height - FAST_BORDER; y++) {
          for (let x = FAST_BORDER; x < image.width - FAST_BORDER; x++) {
            const corner = isCornerByDefinition(image, x, y, t);
            if (corner) expected++;
            expect(found.has(y * image.width + x)).toBe(corner);
          }
        }
        expect(found.size).toBe(expected);
        expect(expected).toBeGreaterThan(0);
      }
    }
  });

  it('scores a pixel with the largest threshold at which it is still a corner', () => {
    const image = withNoise(texturedImage(3), 4, new Rng(6));
    let checked = 0;
    for (let y = FAST_BORDER; y < image.height - FAST_BORDER; y += 2) {
      for (let x = FAST_BORDER; x < image.width - FAST_BORDER; x += 2) {
        const score = fastScoreAt(image, x, y);
        if (score > 0) {
          expect(isCornerByDefinition(image, x, y, score - 1)).toBe(true);
          checked++;
        }
        expect(isCornerByDefinition(image, x, y, score)).toBe(false);
      }
    }
    expect(checked).toBeGreaterThan(100);
    // Outside the part of the image where the circle fits there is no score.
    expect(fastScoreAt(image, 2, 50)).toBe(0);
    expect(fastScoreAt(image, 50, image.height - 3)).toBe(0);
  });

  it('scores hand-made circles', () => {
    const diff = new Array<number>(16).fill(0);
    expect(fastScoreFromDifferences(diff)).toBe(0);
    // Nine brighter by 30, seven equal: a corner up to threshold 29.
    for (let k = 0; k < 9; k++) diff[k] = 30;
    expect(fastScoreFromDifferences(diff)).toBe(30);
    // Break the arc: eight in a row is an edge, not a corner.
    diff[4] = 0;
    expect(fastScoreFromDifferences(diff)).toBe(0);
    // A dark arc that wraps around the start of the circle, weakest link 12.
    const dark = [-40, -40, -40, 0, 0, 0, 0, 0, 0, 0, -12, -40, -40, -40, -40, -40];
    expect(fastScoreFromDifferences(dark)).toBe(12);
  });
});

describe('FAST on drawn shapes', () => {
  function expectCornersAt(image: GrayImage, vertices: [number, number][], threshold = 20): void {
    const corners = detectFastCorners(image, threshold);
    // The test responds within the radius of its circle of a vertex, sometimes
    // at two pixels there. Every detection is at a vertex…
    const reach = 3.5;
    for (const c of corners) {
      const nearest = Math.min(
        ...vertices.map(([x, y]) => Math.hypot(c.x + 0.5 - x, c.y + 0.5 - y)),
      );
      expect(nearest).toBeLessThanOrEqual(reach);
    }
    // …and every vertex has one.
    for (const [x, y] of vertices) {
      expect(corners.some((c) => Math.hypot(c.x + 0.5 - x, c.y + 0.5 - y) <= reach)).toBe(true);
    }
    expect(corners.length).toBeLessThanOrEqual(3 * vertices.length);
  }

  it('finds the four corners of a square and nothing along its sides or inside', () => {
    const image = blankImage(80, 80, 30);
    fillRect(image, 20, 25, 60, 55, 220);
    expectCornersAt(image, [
      [20, 25],
      [60, 25],
      [60, 55],
      [20, 55],
    ]);
    // Dark on bright works the same.
    const inverse = blankImage(80, 80, 220);
    fillRect(inverse, 20, 25, 60, 55, 30);
    expectCornersAt(inverse, [
      [20, 25],
      [60, 25],
      [60, 55],
      [20, 55],
    ]);
  });

  it('finds the corners of squares at any angle', () => {
    for (const angle of [0.2, 0.5, Math.PI / 4, 1.1]) {
      const image = blankImage(100, 100, 40);
      const vertices = squareCorners(50.3, 49.6, 44, angle);
      fillPolygon(image, vertices, 210);
      expectCornersAt(image, vertices);
    }
  });

  it('finds the corners of a triangle', () => {
    const image = blankImage(100, 100, 200);
    const vertices: [number, number][] = [
      [20, 20],
      [80, 35],
      [40, 82],
    ];
    fillPolygon(image, vertices, 50);
    expectCornersAt(image, vertices);
  });

  it('finds nothing on flat fields, ramps and straight edges', () => {
    expect(detectFastCorners(blankImage(60, 60, 0), 10)).toHaveLength(0);
    expect(detectFastCorners(blankImage(60, 60, 255), 10)).toHaveLength(0);
    const ramp = blankImage(60, 60);
    for (let y = 0; y < 60; y++) for (let x = 0; x < 60; x++) ramp.data[y * 60 + x] = 2 * x + 2 * y;
    expect(detectFastCorners(ramp, 10)).toHaveLength(0);
    // Edges through the whole image at many angles, sharp and anti-aliased.
    for (let step = 0; step < 24; step++) {
      const angle = (step * Math.PI) / 24;
      const image = blankImage(60, 60, 20);
      const nx = Math.cos(angle);
      const ny = Math.sin(angle);
      // Half-plane through the centre, drawn as a very large polygon.
      fillPolygon(
        image,
        [
          [30.4 - 200 * ny, 29.7 + 200 * nx],
          [30.4 + 200 * ny, 29.7 - 200 * nx],
          [30.4 + 200 * ny + 200 * nx, 29.7 - 200 * nx + 200 * ny],
          [30.4 - 200 * ny + 200 * nx, 29.7 + 200 * nx + 200 * ny],
        ],
        230,
      );
      expect(detectFastCorners(image, 10)).toHaveLength(0);
    }
  });
});

describe('FastDetector', () => {
  it('suppresses non-maxima: no two corners touch, and each is the best of its neighbourhood', () => {
    const image = texturedImage(7);
    const corners = detectFastCorners(image, 15);
    expect(corners.length).toBeGreaterThan(20);
    const at = new Map<number, number>();
    for (const c of corners) at.set(c.y * image.width + c.x, c.score);
    for (const c of corners) {
      expect(c.score).toBe(fastScoreAt(image, c.x, c.y));
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          expect(at.has((c.y + dy) * image.width + c.x + dx)).toBe(false);
          const neighbour = fastScoreAt(image, c.x + dx, c.y + dy);
          const isCorner = isCornerByDefinition(image, c.x, c.y, 15);
          expect(isCorner).toBe(true);
          if (c.x + dx >= FAST_BORDER && c.y + dy >= FAST_BORDER) {
            expect(neighbour).toBeLessThanOrEqual(c.score);
          }
        }
      }
    }
    // Without suppression there are more.
    expect(detectFastCorners(image, 15, false).length).toBeGreaterThan(corners.length);
  });

  it('gives the same corners whether the image is scanned whole or in tiles', () => {
    const image = texturedImage(8);
    const detector = new FastDetector(image.width, image.height);
    const whole = new CornerList();
    detector.detect(image, 12, whole);
    const tiled = new CornerList();
    for (let y = 0; y < image.height; y += 37) {
      for (let x = 0; x < image.width; x += 41) {
        detector.detect(
          image,
          12,
          tiled,
          x,
          y,
          Math.min(image.width, x + 41),
          Math.min(image.height, y + 37),
        );
      }
    }
    const key = (list: CornerList): number[] =>
      Array.from(
        { length: list.count },
        (_, k) => (list.y[k] * image.width + list.x[k]) * 256 + list.score[k],
      ).sort((a, b) => a - b);
    expect(whole.count).toBeGreaterThan(20);
    expect(key(tiled)).toEqual(key(whole));
  });

  it('copes with images too small for the circle and with rectangles outside the image', () => {
    for (const [w, h] of [
      [1, 1],
      [6, 6],
      [7, 7],
      [3, 40],
    ]) {
      const image = noiseImage(w, h, new Rng(w + h));
      expect(() => detectFastCorners(image, 10)).not.toThrow();
    }
    expect(detectFastCorners(noiseImage(6, 6, new Rng(1)), 1)).toHaveLength(0);
    const image = noiseImage(32, 32, new Rng(2));
    const detector = new FastDetector(32, 32);
    const list = new CornerList(1);
    expect(detector.detect(image, 10, list, -50, -50, 500, 500)).toBe(list.count);
    for (let k = 0; k < list.count; k++) {
      expect(list.x[k]).toBeGreaterThanOrEqual(FAST_BORDER);
      expect(list.y[k]).toBeGreaterThanOrEqual(FAST_BORDER);
      expect(list.x[k]).toBeLessThan(32 - FAST_BORDER);
      expect(list.y[k]).toBeLessThan(32 - FAST_BORDER);
    }
    expect(detector.detect(image, 10, new CornerList(), 20, 20, 10, 10)).toBe(0);
  });

  it('finds the same corners after a shift by whole pixels', () => {
    const big = texturedImage(9, 200, 150);
    const a = cropImage(big, 10, 10, 160, 120);
    const b = cropImage(big, 13, 8, 160, 120); // content moves by (−3, +2)
    const ca = detectFastCorners(a, 12);
    const cb = detectFastCorners(b, 12);
    expect(ca.length).toBeGreaterThan(20);
    expect(repeatability(ca, cb, -3, 2, 0, 160, 120)).toBe(1);
    expect(repeatability(cb, ca, 3, -2, 0, 160, 120)).toBe(1);
  });

  it('finds most corners again after a sub-pixel shift and under mild noise', () => {
    const texture = new ProceduralTexture({ seed: 21 });
    const plane = { texture, worldFromPlane: pose.identity(), tileSize: 6 };
    const camera = PinholeCamera.fromFov(320, 240, Math.PI / 2);
    const metresPerPixel = 2 / camera.fx;
    const base = renderPlane(plane, camera, pose.pose([0, 0, 2]));
    const reference = detectFastCorners(base, 20);
    expect(reference.length).toBeGreaterThan(100);

    // Camera moves right by 2.5 pixels' worth and up by 1.5: content moves left and down.
    const moved = renderPlane(
      plane,
      camera,
      pose.pose([2.5 * metresPerPixel, 1.5 * metresPerPixel, 2]),
    );
    const shifted = repeatability(
      reference,
      detectFastCorners(moved, 20),
      -2.5,
      1.5,
      1.5,
      320,
      240,
    );
    const noisy = repeatability(
      reference,
      detectFastCorners(withNoise(base, 2, new Rng(3)), 20),
      0,
      0,
      1.5,
      320,
      240,
    );
    // Measured: 0.74 after the shift and 0.95 under noise; corners near the threshold come and go.
    expect(shifted).toBeGreaterThan(0.65);
    expect(noisy).toBeGreaterThan(0.75);
  });
});
