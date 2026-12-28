import { describe, expect, it } from 'vitest';
import { pose, quat, Rng, v3 } from '../../../math/index.js';
import type { CameraModel } from '../../types.js';
import {
  EquidistantCamera,
  PinholeCamera,
  ProceduralTexture,
  blankImage,
  cropImage,
  fillDisc,
  fillPolygon,
  fillRect,
  insideImage,
  mapPixel,
  mappingJacobian,
  median,
  noiseImage,
  percentile,
  planePointForPixel,
  projectWorldPoint,
  renderPlane,
  squareCorners,
  withNoise,
} from './index.js';

// The other tests of this folder measure against these helpers, so they are
// checked here against definitions and against each other.

const pinhole = PinholeCamera.fromFov(640, 480, Math.PI / 2);
const fisheye = new EquidistantCamera(640, 480, 300);

describe('test cameras', () => {
  it('follow the conventions: looking down −Z, +Y up, pixel centres at half-integers', () => {
    for (const model of [pinhole, fisheye] as CameraModel[]) {
      const uv = new Float64Array(2);
      // Straight ahead lands on the principal point.
      expect(model.project([0, 0, -1], uv)).toBe(true);
      expect(Array.from(uv)).toEqual([320, 240]);
      // To the right is larger u; up is smaller v.
      model.project([0.1, 0, -1], uv);
      expect(uv[0]).toBeGreaterThan(320);
      model.project([0, 0.1, -1], uv);
      expect(uv[1]).toBeLessThan(240);
      // Behind the camera, or beyond the field the model covers.
      expect(model.project([0, 0, 1], uv)).toBe(false);
    }
    expect(pinhole.fx).toBeCloseTo(320, 9);
  });

  it('unproject what they project, and give unit bearings', () => {
    const rng = new Rng(1);
    const uv = new Float64Array(2);
    for (const model of [pinhole, fisheye] as CameraModel[]) {
      for (let k = 0; k < 200; k++) {
        const u = rng.range(0, 640);
        const v = rng.range(0, 480);
        const bearing = model.unproject(u, v);
        expect(v3.length(bearing)).toBeCloseTo(1, 12);
        expect(model.project(v3.scale(bearing, rng.range(0.2, 9)), uv)).toBe(true);
        expect(uv[0]).toBeCloseTo(u, 8);
        expect(uv[1]).toBeCloseTo(v, 8);
      }
    }
  });

  it('give the Jacobian of their projection', () => {
    const rng = new Rng(2);
    const jacobian = new Float64Array(6);
    const a = new Float64Array(2);
    const b = new Float64Array(2);
    for (const model of [pinhole, fisheye] as CameraModel[]) {
      for (let k = 0; k < 50; k++) {
        const point = [rng.range(-1, 1), rng.range(-0.7, 0.7), -rng.range(0.5, 3)];
        expect(model.projectJacobian(point, jacobian)).toBe(true);
        for (let axis = 0; axis < 3; axis++) {
          const h = 1e-5;
          const plus = point.slice();
          const minus = point.slice();
          plus[axis] += h;
          minus[axis] -= h;
          model.project(plus, a);
          model.project(minus, b);
          expect(jacobian[axis]).toBeCloseTo((a[0] - b[0]) / (2 * h), 3);
          expect(jacobian[3 + axis]).toBeCloseTo((a[1] - b[1]) / (2 * h), 3);
        }
      }
      expect(model.projectJacobian([0, 0, 1], jacobian)).toBe(false);
    }
  });
});

describe('ProceduralTexture', () => {
  it('is fixed by its seed, tiles, and stays within 0–255', () => {
    const a = new ProceduralTexture({ seed: 5, size: 256 });
    const b = new ProceduralTexture({ seed: 5, size: 256 });
    const c = new ProceduralTexture({ seed: 6, size: 256 });
    const rng = new Rng(3);
    let differs = 0;
    for (let k = 0; k < 500; k++) {
      const u = rng.range(-2, 2);
      const v = rng.range(-2, 2);
      const value = a.sample(u, v);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(255);
      expect(b.sample(u, v)).toBe(value);
      // One repeat further on, the same value.
      expect(a.sample(u + 1, v - 2)).toBeCloseTo(value, 3);
      if (Math.abs(c.sample(u, v) - value) > 1) differs++;
    }
    expect(differs).toBeGreaterThan(300);
    // Coarser levels of detail are smoother versions of the same picture.
    expect(a.mips.length).toBeGreaterThan(4);
    let fine = 0;
    let coarse = 0;
    for (let k = 0; k < 500; k++) {
      const u = rng.float();
      const v = rng.float();
      fine += Math.abs(a.sampleLod(u, v, 0) - a.sampleLod(u + 2 / 256, v, 0));
      coarse += Math.abs(a.sampleLod(u, v, 4) - a.sampleLod(u + 2 / 256, v, 4));
    }
    expect(coarse).toBeLessThan(0.5 * fine);
  });
});

describe('renderPlane and its ground truth', () => {
  const texture = new ProceduralTexture({ seed: 7 });
  const plane = { texture, worldFromPlane: pose.identity(), tileSize: 6 };
  const poseA = pose.pose([0, 0, 2]);
  const poseB = pose.pose([0.3, -0.1, 1.7], quat.fromYawPitchRoll(0.15, -0.1, 0.2));

  it('is deterministic, also with noise from a seeded generator', () => {
    const a = renderPlane(plane, pinhole, poseB);
    const b = renderPlane(plane, pinhole, poseB);
    expect(a.data).toEqual(b.data);
    const noisyA = renderPlane(plane, pinhole, poseB, { noiseSigma: 2, rng: new Rng(4) });
    const noisyB = renderPlane(plane, pinhole, poseB, { noiseSigma: 2, rng: new Rng(4) });
    expect(noisyA.data).toEqual(noisyB.data);
    let sum = 0;
    for (let i = 0; i < a.data.length; i++) sum += (noisyA.data[i] - a.data[i]) ** 2;
    // Noise of 2 grey levels (a little less where the image is clipped at black or white).
    expect(Math.sqrt(sum / a.data.length)).toBeGreaterThan(1.6);
    expect(Math.sqrt(sum / a.data.length)).toBeLessThan(2.3);
    const into = blankImage(640, 480);
    expect(renderPlane(plane, pinhole, poseB, { out: into })).toBe(into);
    expect(() => renderPlane(plane, pinhole, poseB, { out: blankImage(320, 240) })).toThrow();
  });

  it('puts each piece of the wall where the camera model says', () => {
    // A pixel of the image is the texture at the point of the wall it looks at.
    const image = renderPlane(plane, pinhole, poseA, { supersample: 3 });
    const rng = new Rng(5);
    let total = 0;
    for (let k = 0; k < 300; k++) {
      const x = 20 + rng.int(600);
      const y = 20 + rng.int(440);
      const point = planePointForPixel(plane, pinhole, poseA, x + 0.5, y + 0.5)!;
      expect(point[2]).toBeCloseTo(0, 9);
      const expected = texture.sampleLod(point[0] / 6, point[1] / 6, 0);
      total += Math.abs(image.data[y * 640 + x] - expected);
    }
    // Equal up to the averaging over the pixel (the texture has sharp edges).
    expect(total / 300).toBeLessThan(8);
    // Sideways motion of the camera shifts the picture the other way.
    const moved = renderPlane(plane, pinhole, pose.pose([0.05, 0, 2]));
    const shift = (0.05 * pinhole.fx) / 2; // 8 px
    let same = 0;
    for (let y = 100; y < 380; y++) {
      for (let x = 100; x < 540; x++) {
        if (Math.abs(image.data[y * 640 + x] - moved.data[y * 640 + x - shift]) <= 2) same++;
      }
    }
    expect(same).toBeGreaterThan(0.97 * 280 * 440);
  });

  it('maps pixels between views consistently', () => {
    const rng = new Rng(6);
    const uv = new Float64Array(2);
    const back = new Float64Array(2);
    for (const [first, second] of [
      [pinhole, pinhole],
      [pinhole, fisheye],
    ] as [CameraModel, CameraModel][]) {
      for (let k = 0; k < 100; k++) {
        const u = rng.range(100, 540);
        const v = rng.range(100, 380);
        expect(mapPixel(plane, first, poseA, u, v, second, poseB, uv)).toBe(true);
        // There and back again.
        expect(mapPixel(plane, second, poseB, uv[0], uv[1], first, poseA, back)).toBe(true);
        expect(back[0]).toBeCloseTo(u, 6);
        expect(back[1]).toBeCloseTo(v, 6);
        // And the same as going through the point of the wall.
        const point = planePointForPixel(plane, first, poseA, u, v)!;
        expect(projectWorldPoint(second, poseB, point, back)).toBe(true);
        expect(back[0]).toBeCloseTo(uv[0], 9);
      }
    }
    // A ray that never meets the wall.
    const away = pose.pose([0, 0, 2], quat.fromYawPitchRoll(Math.PI, 0, 0));
    expect(planePointForPixel(plane, pinhole, away, 320, 240)).toBeNull();
    expect(mapPixel(plane, pinhole, away, 320, 240, pinhole, poseA, uv)).toBe(false);
  });

  it('applies gain, offset and vignetting to the brightness', () => {
    const base = renderPlane(plane, pinhole, poseA);
    const brighter = renderPlane(plane, pinhole, poseA, { gain: 0.5, offset: 40 });
    const centre = 240 * 640 + 320;
    expect(brighter.data[centre]).toBeCloseTo(0.5 * base.data[centre] + 40, -0.5);
    const dimmed = renderPlane(plane, pinhole, poseA, { vignetting: 0.4 });
    expect(Math.abs(dimmed.data[centre] - base.data[centre])).toBeLessThanOrEqual(1);
    let corner = 0;
    let cornerBase = 0;
    for (let y = 0; y < 20; y++) {
      for (let x = 0; x < 20; x++) {
        corner += dimmed.data[y * 640 + x];
        cornerBase += base.data[y * 640 + x];
      }
    }
    expect(corner / cornerBase).toBeGreaterThan(0.55);
    expect(corner / cornerBase).toBeLessThan(0.68);
  });
});

describe('drawing and measuring helpers', () => {
  it('fill shapes with the pixels whose centres they cover', () => {
    const image = blankImage(40, 30, 10);
    fillRect(image, 5, 6, 15, 12, 200);
    let count = 0;
    for (const value of image.data) if (value === 200) count++;
    expect(count).toBe(10 * 6);
    expect(image.data[6 * 40 + 5]).toBe(200);
    expect(image.data[12 * 40 + 5]).toBe(10);
    const square = blankImage(64, 64);
    fillPolygon(square, squareCorners(32, 32, 10, 0), 255);
    expect(square.data.reduce((a, b) => a + b / 255, 0)).toBeCloseTo(100, 6);
    // Turned by 45°, the same area, now with partly covered pixels on its edges.
    const turned = blankImage(64, 64);
    fillPolygon(turned, squareCorners(32, 32, 10, Math.PI / 4), 255);
    expect(Math.abs(turned.data.reduce((a, b) => a + b / 255, 0) - 100)).toBeLessThan(2);
    const disc = blankImage(64, 64);
    fillDisc(disc, 32, 32, 10, 255);
    const area = disc.data.reduce((a, b) => a + b / 255, 0);
    expect(Math.abs(area - Math.PI * 100)).toBeLessThan(3);
  });

  it('crop, add noise and make noise', () => {
    const rng = new Rng(7);
    const noise = noiseImage(50, 40, rng);
    const crop = cropImage(noise, 7, 9, 20, 10);
    expect(crop.width).toBe(20);
    expect(crop.data[3 * 20 + 4]).toBe(noise.data[12 * 50 + 11]);
    expect(() => cropImage(noise, 40, 0, 20, 10)).toThrow();
    const flat = blankImage(100, 100, 128);
    const noisy = withNoise(flat, 3, rng);
    expect(flat.data.every((value) => value === 128)).toBe(true);
    let sum = 0;
    for (const value of noisy.data) sum += (value - 128) ** 2;
    expect(Math.sqrt(sum / 10000)).toBeGreaterThan(2.7);
    expect(Math.sqrt(sum / 10000)).toBeLessThan(3.3);
  });

  it('take medians, percentiles and Jacobians', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(Number.isNaN(median([]))).toBe(true);
    expect(percentile([5, 1, 4, 2, 3], 0.9)).toBe(5);
    expect(percentile([5, 1, 4, 2, 3], 0)).toBe(1);
    const out = new Float64Array(4);
    const map = (u: number, v: number, to: Float64Array): boolean => {
      to[0] = 2 * u - 0.5 * v + 3;
      to[1] = 0.25 * u + 1.5 * v - 1;
      return true;
    };
    expect(mappingJacobian(map, 10, 20, out)).toBe(true);
    expect(Array.from(out).map((x) => Math.round(x * 1e6) / 1e6)).toEqual([2, -0.5, 0.25, 1.5]);
    expect(mappingJacobian(() => false, 10, 20, out)).toBe(false);
    expect(insideImage(pinhole, 5, 5, 5)).toBe(true);
    expect(insideImage(pinhole, 4.9, 5, 5)).toBe(false);
    expect(insideImage(pinhole, 640, 480)).toBe(true);
    expect(insideImage(pinhole, 640.1, 480)).toBe(false);
  });
});
