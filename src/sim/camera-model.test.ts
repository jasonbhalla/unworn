import { describe, expect, it } from 'vitest';
import { DEG, Rng, v3 } from '../math/index.js';
import type { CameraModel } from '../tracking/types.js';
import { FisheyeCamera, PinholeCamera } from './camera-model.js';

const cameras: [string, CameraModel][] = [
  ['ideal pinhole', PinholeCamera.fromFov(640, 480, 90 * DEG)],
  [
    'distorted pinhole',
    new PinholeCamera({
      width: 640,
      height: 480,
      fx: 380,
      fy: 378,
      cx: 322.5,
      cy: 236.2,
      k1: -0.28,
      k2: 0.07,
      p1: 4e-4,
      p2: -6e-4,
      k3: -0.006,
    }),
  ],
  ['equidistant fisheye', FisheyeCamera.fromFov(640, 480, 150 * DEG)],
  [
    'Kannala–Brandt fisheye',
    new FisheyeCamera({
      width: 640,
      height: 480,
      fx: 285,
      fy: 284,
      cx: 318.7,
      cy: 242.9,
      k1: -0.012,
      k2: 0.004,
      k3: -0.0025,
      k4: 0.0004,
    }),
  ],
];

/** Normalised image coordinates of a direction: (x / −z, −y / −z). */
function normalised(d: ArrayLike<number>): [number, number] {
  return [d[0] / -d[2], -d[1] / -d[2]];
}

describe.each(cameras)('%s', (_name, camera) => {
  it('maps a pixel to a unit direction and back, across the image', () => {
    const uv = new Float64Array(2);
    let checked = 0;
    for (let v = 0.5; v < camera.height; v += 23.7) {
      for (let u = 0.5; u < camera.width; u += 31.3) {
        const direction = camera.unproject(u, v);
        expect(v3.length(direction)).toBeCloseTo(1, 12);
        if (!camera.project(direction, uv)) continue; // outside the model's valid field of view
        expect(Math.abs(uv[0] - u)).toBeLessThan(1e-7);
        expect(Math.abs(uv[1] - v)).toBeLessThan(1e-7);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(300);
  });

  it('recovers a projected direction to 1e-9 in normalised coordinates', () => {
    const rng = new Rng(11);
    const uv = new Float64Array(2);
    let checked = 0;
    for (let i = 0; i < 2000; i++) {
      // Points up to 60° off the axis, at depths from 0.3 m to 30 m.
      const angle = rng.range(0, 60 * DEG);
      const around = rng.range(0, 2 * Math.PI);
      const range = Math.exp(rng.range(Math.log(0.3), Math.log(30)));
      const point = v3.vec3(
        range * Math.sin(angle) * Math.cos(around),
        range * Math.sin(angle) * Math.sin(around),
        -range * Math.cos(angle),
      );
      if (!camera.project(point, uv)) continue;
      const direction = camera.unproject(uv[0], uv[1]);
      const [x, y] = normalised(direction);
      const [x0, y0] = normalised(point);
      expect(Math.abs(x - x0)).toBeLessThan(1e-9);
      expect(Math.abs(y - y0)).toBeLessThan(1e-9);
      checked++;
    }
    expect(checked).toBeGreaterThan(1200);
  });

  it('has a projection Jacobian that matches central differences', () => {
    const rng = new Rng(12);
    const J = new Float64Array(6);
    const plus = new Float64Array(2);
    const minus = new Float64Array(2);
    let checked = 0;
    for (let i = 0; i < 500; i++) {
      const point = v3.vec3(rng.range(-3, 3), rng.range(-2, 2), -rng.range(0.4, 6));
      if (!camera.projectJacobian(point, J)) {
        expect(camera.project(point, plus)).toBe(false);
        continue;
      }
      const h = 1e-6;
      let ok = true;
      const numeric = new Float64Array(6);
      for (let k = 0; k < 3; k++) {
        const a = v3.clone(point);
        const b = v3.clone(point);
        a[k] += h;
        b[k] -= h;
        ok = ok && camera.project(a, plus) && camera.project(b, minus);
        numeric[k] = (plus[0] - minus[0]) / (2 * h);
        numeric[3 + k] = (plus[1] - minus[1]) / (2 * h);
      }
      if (!ok) continue;
      for (let k = 0; k < 6; k++) {
        expect(Math.abs(J[k] - numeric[k])).toBeLessThan(1e-5 * (1 + Math.abs(numeric[k])));
      }
      checked++;
    }
    expect(checked).toBeGreaterThan(250);
  });

  it('images the point straight ahead at the principal point, with a finite Jacobian', () => {
    const uv = new Float64Array(2);
    const J = new Float64Array(6);
    expect(camera.project([0, 0, -2], uv)).toBe(true);
    const direction = camera.unproject(uv[0], uv[1]);
    expect(Math.abs(direction[0])).toBeLessThan(1e-12);
    expect(Math.abs(direction[1])).toBeLessThan(1e-12);
    expect(direction[2]).toBeCloseTo(-1, 12);
    expect(camera.projectJacobian([0, 0, -2], J)).toBe(true);
    for (const value of J) expect(Number.isFinite(value)).toBe(true);
    // Moving the point right moves the pixel right; moving it up moves the pixel up the image (−v).
    expect(J[0]).toBeGreaterThan(0);
    expect(J[4]).toBeLessThan(0);
  });

  it('follows the image convention: +X is to the right, +Y is towards the top row', () => {
    const centre = new Float64Array(2);
    const right = new Float64Array(2);
    const up = new Float64Array(2);
    camera.project([0, 0, -1], centre);
    camera.project([0.2, 0, -1], right);
    camera.project([0, 0.2, -1], up);
    expect(right[0]).toBeGreaterThan(centre[0]);
    expect(Math.abs(right[1] - centre[1])).toBeLessThan(0.5);
    expect(up[1]).toBeLessThan(centre[1]);
  });
});

describe('PinholeCamera', () => {
  it('fromFov puts the edges of the image at half the field of view', () => {
    const camera = PinholeCamera.fromFov(640, 480, 90 * DEG);
    const left = camera.unproject(0, 240);
    const right = camera.unproject(640, 240);
    expect(Math.acos(v3.dot(left, right))).toBeCloseTo(90 * DEG, 12);
    expect(camera.fx).toBeCloseTo(320, 12);
    expect(camera.fx).toBe(camera.fy);
  });

  it('does not image points behind the camera', () => {
    const camera = PinholeCamera.fromFov(640, 480, 90 * DEG);
    const uv = new Float64Array(2);
    expect(camera.project([0.1, 0.1, 0.5], uv)).toBe(false);
    expect(camera.project([0.1, 0.1, 0], uv)).toBe(false);
    expect(camera.projectJacobian([0.1, 0.1, 0.5], new Float64Array(6))).toBe(false);
  });

  it('refuses points beyond the radius where barrel distortion folds back', () => {
    const camera = new PinholeCamera({
      width: 640,
      height: 480,
      fx: 300,
      fy: 300,
      cx: 320,
      cy: 240,
      k1: -0.3,
    });
    // r' = r (1 − 0.3 r²) peaks where 1 − 0.9 r² = 0.
    expect(Math.sqrt(camera.maxRadiusSq)).toBeCloseTo(Math.sqrt(1 / 0.9), 5);
    const uv = new Float64Array(2);
    expect(camera.project([1.0, 0, -1], uv)).toBe(true);
    expect(camera.project([1.2, 0, -1], uv)).toBe(false);
  });
});

describe('FisheyeCamera', () => {
  it('fromFov spreads the horizontal field of view across the image width', () => {
    const camera = FisheyeCamera.fromFov(640, 480, 150 * DEG);
    const left = camera.unproject(0, 240);
    const right = camera.unproject(640, 240);
    expect(Math.acos(v3.dot(left, right))).toBeCloseTo(150 * DEG, 10);
    // Equidistant: equal angles take equal distances on the image.
    const uv = new Float64Array(2);
    camera.project([Math.sin(30 * DEG), 0, -Math.cos(30 * DEG)], uv);
    const at30 = uv[0] - camera.cx;
    camera.project([Math.sin(60 * DEG), 0, -Math.cos(60 * DEG)], uv);
    expect(uv[0] - camera.cx).toBeCloseTo(2 * at30, 9);
  });

  it('images directions at and beyond 90° off the axis when the lens allows', () => {
    const camera = FisheyeCamera.fromFov(640, 640, 200 * DEG);
    const uv = new Float64Array(2);
    expect(camera.project([1, 0, 0.1], uv)).toBe(true); // 95.7° off the axis
    const direction = camera.unproject(uv[0], uv[1]);
    const expected = v3.normalize([1, 0, 0.1]);
    expect(v3.distance(direction, expected)).toBeLessThan(1e-12);
    expect(camera.project([0, 0, 1], uv)).toBe(false); // straight behind
  });

  it('honours a stated field of view', () => {
    const camera = new FisheyeCamera({
      width: 640,
      height: 480,
      fx: 250,
      fy: 250,
      cx: 320,
      cy: 240,
      maxFov: 120 * DEG,
    });
    expect(camera.maxTheta).toBeCloseTo(60 * DEG, 12);
    const uv = new Float64Array(2);
    expect(camera.project([Math.tan(59 * DEG), 0, -1], uv)).toBe(true);
    expect(camera.project([Math.tan(61 * DEG), 0, -1], uv)).toBe(false);
  });
});
