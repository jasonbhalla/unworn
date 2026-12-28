import { describe, expect, it } from 'vitest';
import { DEG, Rng, m3, quat } from '../../math/index.js';
import { DEFAULT_TRIANGULATION } from './config.js';
import { TriangulationStatus, Triangulator, smallestEigenvalue } from './triangulation.js';
import type { TriangulationInput } from './triangulation.js';

/** Cameras at the given positions, all looking roughly along −Z, observing `point`. */
function observe(
  rng: Rng,
  positions: number[][],
  point: number[],
  noise: number,
  focal = 320,
): TriangulationInput {
  const n = positions.length;
  const input: TriangulationInput = {
    count: n,
    poseIndex: new Int32Array(n),
    rotations: new Float64Array(9 * n),
    positions: new Float64Array(3 * n),
    xy: new Float64Array(2 * n),
    whitening: new Float64Array(4 * n),
  };
  positions.forEach((p, i) => {
    const q = quat.fromYawPitchRoll(
      rng.range(-0.2, 0.2),
      rng.range(-0.1, 0.1),
      rng.range(-0.1, 0.1),
    );
    const R = m3.fromQuat(q);
    input.poseIndex[i] = i;
    input.rotations.set(R, 9 * i);
    input.positions.set(p, 3 * i);
    const local = quat.rotateInverse(q, [point[0] - p[0], point[1] - p[1], point[2] - p[2]]);
    input.xy[2 * i] = local[0] / -local[2] + (noise * rng.normal()) / focal;
    input.xy[2 * i + 1] = -local[1] / -local[2] + (noise * rng.normal()) / focal;
    input.whitening.set([focal / Math.max(noise, 1), 0, 0, focal / Math.max(noise, 1)], 4 * i);
  });
  return input;
}

const path = (n: number, step: number): number[][] =>
  Array.from({ length: n }, (_, i) => [i * step, 0.01 * Math.sin(i), 0.02 * Math.cos(2 * i)]);

describe('triangulation', () => {
  it('recovers the point exactly from noise-free observations', () => {
    const rng = new Rng(1);
    const triangulator = new Triangulator(DEFAULT_TRIANGULATION, 16);
    for (let k = 0; k < 50; k++) {
      const point = [rng.range(-2, 2), rng.range(-1, 1), -rng.range(0.5, 8)];
      const input = observe(rng, path(6, 0.05), point, 0);
      expect(triangulator.solve(input)).toBe(TriangulationStatus.Ok);
      for (let i = 0; i < 3; i++) expect(triangulator.point[i]).toBeCloseTo(point[i], 7);
      expect(triangulator.cost).toBeLessThan(1e-12);
      expect(triangulator.inverseDepth).toBeGreaterThan(0);
    }
  });

  it('with noise, errs by about what its own uncertainty says', () => {
    const rng = new Rng(2);
    const triangulator = new Triangulator(
      { ...DEFAULT_TRIANGULATION, maxRelativeDepthSigma: 10 },
      16,
    );
    const point = [0.4, -0.2, -3];
    let normalised = 0;
    let cost = 0;
    const trials = 400;
    for (let k = 0; k < trials; k++) {
      const input = observe(rng, path(8, 0.04), point, 1);
      expect(triangulator.solve(input)).toBe(TriangulationStatus.Ok);
      // Inverse depth in the first camera, whose pose is the anchor.
      const R = input.rotations;
      const dx = point[0] - input.positions[0],
        dy = point[1] - input.positions[1],
        dz = point[2] - input.positions[2];
      const depth = -(R[2] * dx + R[5] * dy + R[8] * dz);
      normalised += ((triangulator.inverseDepth - 1 / depth) / triangulator.inverseDepthSigma) ** 2;
      cost += triangulator.cost;
    }
    // Normalised error of the inverse depth: 1 if the sigma is right.
    expect(normalised / trials).toBeGreaterThan(0.75);
    expect(normalised / trials).toBeLessThan(1.3);
    // 16 residuals, 3 unknowns: the cost averages 13.
    expect(cost / trials).toBeGreaterThan(11.5);
    expect(cost / trials).toBeLessThan(14.5);
  });

  it('refuses rays that are parallel', () => {
    const rng = new Rng(3);
    const triangulator = new Triangulator(DEFAULT_TRIANGULATION, 16);
    // The same camera centre every time: rotation only, no baseline.
    const input = observe(
      rng,
      [
        [0, 0, 0],
        [0, 0, 0],
        [0, 0, 0],
        [0, 0, 0],
      ],
      [0.3, 0.1, -4],
      0,
    );
    expect(triangulator.solve(input)).toBe(TriangulationStatus.LowParallax);
    // A baseline too small for the distance.
    const far = observe(rng, path(4, 0.001), [0, 0, -30], 0);
    expect(triangulator.solve(far)).toBe(TriangulationStatus.LowParallax);
  });

  it('refuses a point whose depth noise leaves undetermined', () => {
    const rng = new Rng(4);
    const triangulator = new Triangulator({ ...DEFAULT_TRIANGULATION, minParallax: 0 }, 16);
    let refused = 0;
    for (let k = 0; k < 50; k++) {
      // 6 mm of baseline at 12 m with a pixel of noise: parallax far below the noise.
      const input = observe(rng, path(4, 0.002), [0.5, 0.2, -12], 1);
      const status = triangulator.solve(input);
      if (status !== TriangulationStatus.Ok) refused++;
    }
    expect(refused).toBeGreaterThanOrEqual(48);
  });

  it('refuses points outside the depth limits or behind a camera', () => {
    const rng = new Rng(5);
    const near = new Triangulator({ ...DEFAULT_TRIANGULATION, minDepth: 1 }, 16);
    expect(near.solve(observe(rng, path(5, 0.05), [0, 0, -0.5], 0))).toBe(
      TriangulationStatus.DepthRange,
    );
    const far = new Triangulator({ ...DEFAULT_TRIANGULATION, maxDepth: 3 }, 16);
    expect(far.solve(observe(rng, path(5, 0.05), [0, 0, -5], 0))).toBe(
      TriangulationStatus.DepthRange,
    );
    // Rays that diverge meet behind the cameras: the left camera sees the
    // point on its left, the right camera on its right.
    const triangulator = new Triangulator(DEFAULT_TRIANGULATION, 16);
    const identity = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const input: TriangulationInput = {
      count: 2,
      poseIndex: new Int32Array([0, 1]),
      rotations: new Float64Array([...identity, ...identity]),
      positions: new Float64Array([0, 0, 0, 0.1, 0, 0]),
      xy: new Float64Array([-0.1, 0, 0.1, 0]),
      whitening: new Float64Array([320, 0, 0, 320, 320, 0, 0, 320]),
    };
    expect(triangulator.solve(input)).toBe(TriangulationStatus.Behind);
  });

  it('several observations may share one camera pose', () => {
    const rng = new Rng(6);
    const triangulator = new Triangulator(DEFAULT_TRIANGULATION, 16);
    const point = [0.2, 0.3, -2.5];
    const input = observe(rng, path(5, 0.06), point, 0);
    // Observation 4 is a repeat of observation 1's camera.
    input.poseIndex[4] = 1;
    input.xy[8] = input.xy[2];
    input.xy[9] = input.xy[3];
    expect(triangulator.solve(input)).toBe(TriangulationStatus.Ok);
    for (let i = 0; i < 3; i++) expect(triangulator.point[i]).toBeCloseTo(point[i], 7);
  });

  it('smallestEigenvalue matches a direct computation', () => {
    // diag(1, 2, 3) rotated: eigenvalues are unchanged.
    const R = m3.fromQuat(quat.fromYawPitchRoll(0.3, -0.5, 1.1));
    const D = [1, 2, 3];
    const A = new Float64Array(9);
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) {
        for (let k = 0; k < 3; k++) A[3 * i + j] += R[3 * i + k] * D[k] * R[3 * j + k];
      }
    }
    expect(smallestEigenvalue(A[0], A[1], A[2], A[4], A[5], A[8])).toBeCloseTo(1, 10);
    expect(smallestEigenvalue(2, 0, 0, 2, 0, 2)).toBeCloseTo(2, 12);
    expect(20 * DEG).toBeGreaterThan(0);
  });
});
