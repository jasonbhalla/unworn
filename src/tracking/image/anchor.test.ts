import { describe, expect, it } from 'vitest';
import { pose, quat, Rng, type Pose } from '../../math/index.js';
import type { GrayImage } from '../types.js';
import { AnchorStore, DEFAULT_ANCHOR_OPTIONS, type AnchorOptions } from './anchor.js';
import { GridCornerDetector } from './detector.js';
import { TrackStatus } from './lk.js';
import { ImagePyramid } from './pyramid.js';
import {
  PinholeCamera,
  ProceduralTexture,
  blankImage,
  fillRect,
  insideImage,
  mapPixel,
  mappingJacobian,
  median,
  noiseImage,
  renderPlane,
  type RenderOptions,
} from './testing/index.js';

const texture = new ProceduralTexture({ seed: 7 });
const plane = { texture, worldFromPlane: pose.identity(), tileSize: 6 };
const camera = PinholeCamera.fromFov(640, 480, Math.PI / 2);
const DEPTH = 2;
const metresPerPixel = DEPTH / camera.fx;
const poseA = pose.pose([0, 0, DEPTH]);
const LOG = false;

function level0(image: GrayImage) {
  const pyramid = new ImagePyramid(image.width, image.height, 1);
  pyramid.build(image);
  return pyramid.levels[0];
}

function cornersOf(image: GrayImage, count = 150): Float64Array {
  const detector = new GridCornerDetector(image.width, image.height, { border: 14 });
  const out = new Float64Array(2 * count);
  const n = detector.detect(image, out, 0, count, out);
  return out.slice(0, 2 * n);
}

interface Outcome {
  errors: number[];
  /** `AnchorStore.blur` of every aligned feature. */
  blurs: number[];
  /** Largest difference between an entry of the estimated and the true deformation, per feature. */
  shapeErrors: number[];
  aligned: number;
  attempted: number;
}

/**
 * Take anchors at the corners of the reference view, then align a view from
 * `poseB` with them, starting `offset` pixels from the truth and from a
 * deformation that is the true one with every entry off by `shapeError`
 * (or from the identity).
 */
function alignTo(
  poseB: Pose,
  options: {
    anchor?: Partial<AnchorOptions>;
    render?: RenderOptions;
    renderA?: RenderOptions;
    offset?: [number, number];
    start?: 'truth' | 'identity';
    shapeError?: number;
  } = {},
): Outcome {
  const a = renderPlane(plane, camera, poseA, options.renderA ?? {});
  const b = renderPlane(plane, camera, poseB, options.render ?? {});
  const from = cornersOf(a);
  const n = from.length / 2;
  const store = new AnchorStore(n, options.anchor);
  const la = level0(a);
  const lb = level0(b);
  const uv = new Float64Array(2);
  const jac = new Float64Array(4);
  const map = (u: number, v: number, out: Float64Array): boolean =>
    mapPixel(plane, camera, poseA, u, v, camera, poseB, out);
  const [ou, ov] = options.offset ?? [0.3, -0.2];
  const e = options.shapeError ?? 0.01;
  const outcome: Outcome = { errors: [], blurs: [], shapeErrors: [], aligned: 0, attempted: 0 };
  for (let k = 0; k < n; k++) {
    const u = from[2 * k];
    const v = from[2 * k + 1];
    if (!map(u, v, uv) || !insideImage(camera, uv[0], uv[1], 24)) continue;
    if (!mappingJacobian(map, u, v, jac)) continue;
    if (!store.create(k, la, u, v)) continue;
    outcome.attempted++;
    const identity = options.start === 'identity';
    const status = store.align(
      k,
      lb,
      uv[0] + ou,
      uv[1] + ov,
      identity ? 1 : jac[0] + e,
      identity ? 0 : jac[1] - e,
      identity ? 0 : jac[2] + e,
      identity ? 1 : jac[3] - e,
    );
    if (status !== TrackStatus.Ok) continue;
    outcome.aligned++;
    outcome.errors.push(Math.hypot(store.u - uv[0], store.v - uv[1]));
    outcome.blurs.push(store.blur);
    outcome.shapeErrors.push(
      Math.max(...[0, 1, 2, 3].map((i) => Math.abs(store.deformation[i] - jac[i]))),
    );
  }
  if (LOG) {
    console.log(
      `median ${median(outcome.errors).toFixed(4)} shape ${median(outcome.shapeErrors).toFixed(4)} aligned ${outcome.aligned}/${outcome.attempted}`,
    );
  }
  return outcome;
}

function shifted(du: number, dv: number): Pose {
  return pose.pose([-du * metresPerPixel, dv * metresPerPixel, DEPTH]);
}

describe('AnchorStore alignment', () => {
  it('finds a shifted patch to a few hundredths of a pixel, whatever the sub-pixel phase', () => {
    for (const [du, dv] of [
      [0, 0],
      [0.37, 0.21],
      [0.5, 0.5],
      [2.67, 0.53],
    ]) {
      const o = alignTo(shifted(du, dv));
      // Without the interpolation correction the fractional shifts come out at 0.13–0.16.
      expect(median(o.errors)).toBeLessThan(0.05);
      expect(o.aligned).toBeGreaterThanOrEqual(0.95 * o.attempted);
    }
  });

  it('follows rotation, zoom and perspective, and reports the deformation', () => {
    const cases: [string, Pose, number, number][] = [
      ['roll 0.1', pose.pose([0.003, 0.002, DEPTH], quat.fromYawPitchRoll(0, 0, 0.1)), 0.05, 0.9],
      ['roll 0.4', pose.pose([0.003, 0.002, DEPTH], quat.fromYawPitchRoll(0, 0, 0.4)), 0.05, 0.85],
      ['zoom 5%', pose.pose([0.003, 0.002, DEPTH * 0.95]), 0.05, 0.9],
      ['zoom 20%', pose.pose([0.003, 0.002, DEPTH * 0.8]), 0.1, 0.6],
      ['yaw 0.2', pose.pose([0.003, 0.002, DEPTH], quat.fromYawPitchRoll(0.2, 0, 0)), 0.1, 0.75],
    ];
    for (const [name, poseB, limit, fraction] of cases) {
      if (LOG) console.log(name);
      const o = alignTo(poseB);
      expect(median(o.errors)).toBeLessThan(limit);
      expect(median(o.shapeErrors)).toBeLessThan(0.02);
      expect(o.aligned).toBeGreaterThanOrEqual(fraction * o.attempted);
    }
  });

  it('finds a small deformation without being told', () => {
    // 3 % closer and rolled by 0.04 rad, starting from "unchanged".
    const o = alignTo(pose.pose([0.004, -0.002, DEPTH * 0.97], quat.fromYawPitchRoll(0, 0, 0.04)), {
      start: 'identity',
    });
    expect(median(o.errors)).toBeLessThan(0.05);
    expect(median(o.shapeErrors)).toBeLessThan(0.02);
    expect(o.aligned).toBeGreaterThanOrEqual(0.9 * o.attempted);
  });

  it('holds up under noise of 2 grey levels in both images', () => {
    const rng = new Rng(5);
    const noise = { noiseSigma: 2, rng };
    const still = alignTo(shifted(0.37, 0.21), { renderA: noise, render: noise });
    expect(median(still.errors)).toBeLessThan(0.1);
    expect(still.aligned).toBeGreaterThanOrEqual(0.9 * still.attempted);
    const rolled = alignTo(pose.pose([0.003, 0.002, DEPTH], quat.fromYawPitchRoll(0, 0, 0.4)), {
      renderA: noise,
      render: noise,
    });
    expect(median(rolled.errors)).toBeLessThan(0.1);
    // Ignoring sharpness leaves one thing fewer to tell position by. Under
    // noise that costs next to nothing (measured: 0.066 px with, 0.066 without).
    const plain = alignTo(shifted(0.37, 0.21), {
      renderA: { noiseSigma: 2, rng: new Rng(5) },
      render: { noiseSigma: 2, rng: new Rng(6) },
      anchor: { ignoreBlur: false },
    });
    expect(median(still.errors)).toBeLessThan(median(plain.errors) + 0.03);
  });

  it('ignores a change of exposure and contrast', () => {
    // Gain 1.3 also clips the brightest parts of the picture at white.
    const o = alignTo(shifted(1.3, -0.6), { render: { gain: 1.3, offset: -25 } });
    expect(median(o.errors)).toBeLessThan(0.08);
    expect(o.aligned).toBeGreaterThanOrEqual(0.9 * o.attempted);
  });

  it('is not misled by a difference in sharpness', () => {
    // Images with the blur of a real lens (σ = 0.7 px). Seen 1.25 times
    // larger, the same detail is less blurred in the anchor's terms; seen
    // smaller, more. Unless that is ignored it passes for a change of size.
    const lens = { blurSigma: 0.7 };
    const closer = pose.pose([0.003, 0.002, DEPTH / 1.25]);
    const further = pose.pose([0.003, 0.002, DEPTH / 0.8]);
    for (const poseB of [closer, further]) {
      const ignoring = alignTo(poseB, { renderA: lens, render: lens });
      const plain = alignTo(poseB, { renderA: lens, render: lens, anchor: { ignoreBlur: false } });
      expect(median(ignoring.errors)).toBeLessThan(0.05);
      expect(median(plain.errors)).toBeGreaterThan(2 * median(ignoring.errors));
      expect(ignoring.aligned).toBeGreaterThanOrEqual(0.95 * ignoring.attempted);
      // The measured difference: σ² (1/s² − 1) for a patch seen s times larger.
      const expected = 0.49 * (poseB === closer ? 1 / 1.5625 - 1 : 1 / 0.64 - 1);
      expect(median(ignoring.blurs)).toBeGreaterThan(expected - 0.1);
      expect(median(ignoring.blurs)).toBeLessThan(expected + 0.1);
      expect(plain.blurs.every((value) => value === 0)).toBe(true);
    }
    // A second image out of focus (σ = 1 px against a sharp anchor).
    const defocused = alignTo(shifted(0.37, 0.21), { render: { blurSigma: 1 } });
    const unaware = alignTo(shifted(0.37, 0.21), {
      render: { blurSigma: 1 },
      anchor: { ignoreBlur: false },
    });
    if (LOG) console.log(`blur measured ${median(defocused.blurs).toFixed(2)}`);
    expect(median(defocused.errors)).toBeLessThan(0.1);
    expect(median(unaware.errors)).toBeGreaterThan(2 * median(defocused.errors));
    // The measured difference in blur: 1 px², to first order.
    expect(median(defocused.blurs)).toBeGreaterThan(0.7);
    expect(median(defocused.blurs)).toBeLessThan(1.4);
    expect(defocused.aligned).toBeGreaterThanOrEqual(0.9 * defocused.attempted);
  });

  it('corrects a start that is a pixel off', () => {
    const o = alignTo(shifted(0.4, 0.3), { offset: [1, -0.8] });
    expect(median(o.errors)).toBeLessThan(0.05);
    expect(o.aligned).toBeGreaterThanOrEqual(0.85 * o.attempted);
  });
});

describe('AnchorStore refusals', () => {
  it('declares an anchor worn out when the patch has changed size beyond the limits', () => {
    const closer = pose.pose([0, 0, DEPTH / 1.6]); // everything 1.6 times larger
    const strict = alignTo(closer, { anchor: { maxScale: 1.3 } });
    expect(strict.aligned).toBe(0);
    const lenient = alignTo(closer, { anchor: { maxScale: 2 } });
    expect(lenient.aligned).toBeGreaterThan(0.3 * lenient.attempted);
    expect(median(lenient.errors)).toBeLessThan(0.15);
  });

  it('does not accept a patch that has become something else', () => {
    const a = renderPlane(plane, camera, poseA);
    const other = renderPlane(
      { ...plane, texture: new ProceduralTexture({ seed: 99 }) },
      camera,
      poseA,
    );
    const from = cornersOf(a);
    const n = from.length / 2;
    const store = new AnchorStore(n);
    let accepted = 0;
    let made = 0;
    for (let k = 0; k < n; k++) {
      if (!store.create(k, level0(a), from[2 * k], from[2 * k + 1])) continue;
      made++;
      if (
        store.align(k, level0(other), from[2 * k], from[2 * k + 1], 1, 0, 0, 1) === TrackStatus.Ok
      )
        accepted++;
    }
    expect(made).toBeGreaterThan(100);
    expect(accepted).toBeLessThan(0.05 * made);
  });

  it('refuses to make an anchor of a flat patch, a straight edge or a patch at the border', () => {
    const image = blankImage(128, 128, 60);
    fillRect(image, 40, 44, 90, 94, 200);
    const level = level0(image);
    const store = new AnchorStore(4);
    expect(store.create(0, level, 40.5, 44.5)).toBe(true); // a corner
    expect(store.create(1, level, 65.5, 69.5)).toBe(false); // inside the square
    expect(store.create(1, level, 65.5, 44.5)).toBe(false); // along its top edge
    expect(store.create(1, level, 5.5, 60.5)).toBe(false); // no room for the window
    expect(store.create(1, level, NaN, 60.5)).toBe(false);
    // The corner still aligns with itself, exactly.
    expect(store.align(0, level, 40.9, 44.2, 1, 0, 0, 1)).toBe(TrackStatus.Ok);
    expect(store.u).toBeCloseTo(40.5, 2);
    expect(store.v).toBeCloseTo(44.5, 2);
    expect(store.residual).toBeLessThan(0.5);
  });

  it('reports OutOfBounds when the warped window leaves the image', () => {
    const image = renderPlane(plane, camera, poseA);
    const level = level0(image);
    const from = cornersOf(image, 10);
    const store = new AnchorStore(1);
    expect(store.create(0, level, from[0], from[1])).toBe(true);
    expect(store.align(0, level, 3, 100, 1, 0, 0, 1)).toBe(TrackStatus.OutOfBounds);
    expect(store.align(0, level, 320, 478, 1, 0, 0, 1)).toBe(TrackStatus.OutOfBounds);
    expect(store.align(0, level, NaN, 100, 1, 0, 0, 1)).toBe(TrackStatus.OutOfBounds);
    // A window blown up fourfold does not fit near the edge either.
    expect(store.align(0, level, 20, 20, 4, 0, 0, 4)).toBe(TrackStatus.OutOfBounds);
    expect(Number.isNaN(store.residual)).toBe(true);
  });

  it('never returns NaN, whatever the images', () => {
    const rng = new Rng(3);
    const images = [blankImage(96, 96, 0), blankImage(96, 96, 255), noiseImage(96, 96, rng)];
    const store = new AnchorStore(1);
    for (const a of images) {
      for (const b of images) {
        for (let trial = 0; trial < 20; trial++) {
          const u = rng.range(0, 96);
          const v = rng.range(0, 96);
          if (!store.create(0, level0(a), u, v)) continue;
          const status = store.align(
            0,
            level0(b),
            u + rng.range(-1, 1),
            v + rng.range(-1, 1),
            1,
            0,
            0,
            1,
          );
          if (status === TrackStatus.Ok) {
            expect(Number.isFinite(store.u) && Number.isFinite(store.v)).toBe(true);
            expect(Array.from(store.deformation).every(Number.isFinite)).toBe(true);
          }
        }
      }
    }
  });
});

describe('AnchorStore bookkeeping', () => {
  it('keeps its slots apart', () => {
    const a = renderPlane(plane, camera, poseA);
    const b = renderPlane(plane, camera, shifted(0.6, -0.4));
    const from = cornersOf(a, 20);
    const store = new AnchorStore(3);
    expect(store.create(0, level0(a), from[0], from[1])).toBe(true);
    expect(store.align(0, level0(b), from[0] + 0.6, from[1] - 0.4, 1, 0, 0, 1)).toBe(
      TrackStatus.Ok,
    );
    const before = [store.u, store.v, ...store.deformation];
    // Filling and refilling the other slots changes nothing for slot 0.
    expect(store.create(1, level0(a), from[2], from[3])).toBe(true);
    expect(store.create(2, level0(b), from[4], from[5])).toBe(true);
    expect(store.create(1, level0(b), from[6], from[7])).toBe(true);
    expect(store.align(0, level0(b), from[0] + 0.6, from[1] - 0.4, 1, 0, 0, 1)).toBe(
      TrackStatus.Ok,
    );
    // (Not to the last bit: an anchor remembers the contrast it was last seen
    // with and starts the next alignment from it.)
    const after = [store.u, store.v, ...store.deformation];
    for (let i = 0; i < 6; i++) expect(after[i]).toBeCloseTo(before[i], 4);
  });

  it('checks its options', () => {
    expect(() => new AnchorStore(4, { halfWindow: 1 })).toThrow();
    expect(() => new AnchorStore(4, { halfWindow: 3.5 })).toThrow();
    const store = new AnchorStore(4, { halfWindow: 5 });
    expect(store.capacity).toBe(4);
    expect(store.options).toEqual({ ...DEFAULT_ANCHOR_OPTIONS, halfWindow: 5 });
  });
});
