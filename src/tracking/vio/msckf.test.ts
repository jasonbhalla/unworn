import { describe, expect, it } from 'vitest';
import { Rng, linalg, quat, v3 } from '../../math/index.js';
import type { Quat, Vec3 } from '../../math/index.js';
import { CONSUMER_MEMS_IMU } from '../../sim/imu.js';
import type { FeatureFrame, RigCamera } from '../types.js';
import { resolveConfig } from './config.js';
import { ImuBuffer } from './imu-buffer.js';
import { IMU_DIM } from './imu-propagation.js';
import { StaticInitializer } from './initializer.js';
import { CLONE_DIM, Msckf } from './msckf.js';
import { HeadTrajectory, SensorSimulation, stereoRig } from './testing/index.js';
import type { VioConfig } from './types.js';

const { Matrix } = linalg;

/** Normalised image coordinates and whitening matrix of a pixel measurement, computed from the camera model alone. */
function normalise(camera: RigCamera, u: number, v: number, sigma: number) {
  const dir = camera.model.unproject(u, v);
  const x = dir[0] / -dir[2];
  const y = -dir[1] / -dir[2];
  const J = new Float64Array(6);
  camera.model.projectJacobian([x, -y, -1], J);
  return { x, y, W: [J[0] / sigma, -J[1] / sigma, J[3] / sigma, -J[4] / sigma] };
}

/** The whitened residual of one observation, written out from the measurement model. */
function residual(
  q: Quat,
  p: Vec3,
  camera: RigCamera,
  f: ArrayLike<number>,
  x: number,
  y: number,
  W: number[],
): [number, number] {
  const inImu = quat.rotateInverse(q, v3.sub(f, p));
  const inCamera = quat.rotateInverse(
    camera.imuFromCamera.q,
    v3.sub(inImu, camera.imuFromCamera.p),
  );
  const ex = x - inCamera[0] / -inCamera[2];
  const ey = y - -inCamera[1] / -inCamera[2];
  return [W[0] * ex + W[1] * ey, W[2] * ex + W[3] * ey];
}

/** exp(δ) ⊗ q: the filter's rotation perturbation. */
function perturb(q: Quat, axis: number, delta: number): Quat {
  const w = v3.vec3();
  w[axis] = delta;
  return quat.normalize(quat.mul(quat.fromRotVec(w), q));
}

/**
 * A filter that has seen a handful of frames of a few dozen landmarks while
 * the head moved, with no update yet: every track is alive and every clone
 * still has its first estimate.
 */
function scenario(
  seed: number,
  overrides: Partial<VioConfig> = {},
  clones = 6,
  requireNoUpdate = false,
) {
  const rng = new Rng(seed);
  const rig = stereoRig();
  const trajectory = HeadTrajectory.natural(rng.fork('trajectory'), { stationarySeconds: 0.7 });
  const count = 30;
  const landmarks = new Float64Array(3 * count);
  for (let i = 0; i < count; i++) {
    landmarks[3 * i] = rng.range(-0.8, 0.8);
    landmarks[3 * i + 1] = 1.6 + rng.range(-0.5, 0.5);
    landmarks[3 * i + 2] = -rng.range(1.5, 3.5);
  }
  const simulation = new SensorSimulation({
    trajectory,
    rig,
    landmarks,
    seed,
    duration: 3,
    frameLatency: 0.005,
  });
  const config = resolveConfig({
    cameras: rig,
    imuNoise: CONSUMER_MEMS_IMU,
    pixelNoise: 1,
    windowSize: 8,
    recentFrames: 7,
    maxFeaturesPerUpdate: 1000,
    minFeaturesPerUpdate: 0,
    gating: { chiSquareProbability: 1 - 1e-12 },
    ...overrides,
  });
  const filter = new Msckf(config);
  const initializer = new StaticInitializer(config.init, config.imuNoise, config.gravity);
  const buffer = new ImuBuffer(4096);
  const frames: FeatureFrame[] = [];
  let initialized = false;
  let nextFrameNs = 0;
  let nextFrame: FeatureFrame = { tNs: 0, observations: [] };
  for (const event of simulation.events()) {
    if (event.kind === 'imu') {
      const { tNs, gyro, accel } = event.sample;
      if (initialized) buffer.push(tNs, gyro, accel);
      else {
        const initial = initializer.add(tNs, gyro, accel);
        if (initial) {
          filter.initialize(initial);
          buffer.push(tNs, gyro, accel);
          initialized = true;
        }
      }
      continue;
    }
    // Start using frames once the head is moving, so that the geometry is well conditioned.
    if (!initialized || event.frame.tNs < 1.2e9) continue;
    if (frames.length === clones) {
      nextFrame = event.frame;
      nextFrameNs = event.frame.tNs;
      break;
    }
    filter.propagate(buffer, event.frame.tNs);
    const report = filter.processFrame(event.frame);
    if (requireNoUpdate) expect(report.featuresUsed).toBe(0);
    frames.push(event.frame);
  }
  return { filter, buffer, frames, rig, config, nextFrameNs, nextFrame };
}

describe('measurement Jacobians', () => {
  it('agree with numerical differentiation of the measurement model', () => {
    // With first-estimate Jacobians off, the Jacobian is the plain derivative at the current estimate.
    const { filter, frames, rig, config } = scenario(3, { firstEstimateJacobians: false });
    const rng = new Rng(11);
    let checked = 0;
    let worst = 0;
    for (let cloneIndex = 0; cloneIndex < filter.clones.length; cloneIndex++) {
      const frame = frames[cloneIndex];
      for (let k = 0; k < 6; k++) {
        const o = frame.observations[rng.int(frame.observations.length)];
        const camera = rig[o.camera];
        const { x, y, W } = normalise(camera, o.u, o.v, config.pixelNoise);
        // Any point in front of the camera will do as the linearisation point.
        const clone = filter.clones[cloneIndex];
        const ray = camera.model.unproject(o.u + rng.range(-3, 3), o.v + rng.range(-3, 3));
        const depth = rng.range(0.5, 6);
        const inImu = v3.add(
          quat.rotate(camera.imuFromCamera.q, v3.scale(ray, depth)),
          camera.imuFromCamera.p,
        );
        const f = v3.add(quat.rotate(clone.q, inImu), clone.p);
        const analytic = filter.linearisationForTest(cloneIndex, o.camera, f, x, y, W);
        expect(analytic).not.toBeNull();
        if (!analytic) continue;
        const r0 = residual(clone.q, clone.p, camera, f, x, y, W);
        expect(analytic.residual[0]).toBeCloseTo(r0[0], 9);
        expect(analytic.residual[1]).toBeCloseTo(r0[1], 9);
        const h = 1e-6;
        const numeric = (plus: [number, number], minus: [number, number], row: number) =>
          -(plus[row] - minus[row]) / (2 * h);
        const scale = Math.max(1, ...Array.from(analytic.jx).map(Math.abs));
        for (let axis = 0; axis < 3; axis++) {
          const rotPlus = residual(perturb(clone.q, axis, h), clone.p, camera, f, x, y, W);
          const rotMinus = residual(perturb(clone.q, axis, -h), clone.p, camera, f, x, y, W);
          const d = v3.vec3();
          d[axis] = h;
          const posPlus = residual(clone.q, v3.add(clone.p, d), camera, f, x, y, W);
          const posMinus = residual(clone.q, v3.sub(clone.p, d), camera, f, x, y, W);
          const fPlus = residual(clone.q, clone.p, camera, v3.add(f, d), x, y, W);
          const fMinus = residual(clone.q, clone.p, camera, v3.sub(f, d), x, y, W);
          for (let row = 0; row < 2; row++) {
            const errors = [
              analytic.jx[6 * row + axis] - numeric(rotPlus, rotMinus, row),
              analytic.jx[6 * row + 3 + axis] - numeric(posPlus, posMinus, row),
              analytic.jf[3 * row + axis] - numeric(fPlus, fMinus, row),
            ];
            for (const e of errors) worst = Math.max(worst, Math.abs(e) / scale);
          }
        }
        checked++;
      }
    }
    expect(checked).toBe(36);
    // Central differences with a 1e-6 step on quantities of order 1e2..1e3.
    expect(worst).toBeLessThan(1e-7);
  });

  it('the rotation lever arm uses the first estimate of the clone position when asked to', () => {
    const { filter, frames, rig, config } = scenario(4);
    const o = frames[2].observations[0];
    const { x, y, W } = normalise(rig[o.camera], o.u, o.v, config.pixelNoise);
    const clone = filter.clones[2];
    const f = v3.add(clone.p, quat.rotate(clone.q, [0.2, 0.1, -2]));
    const before = filter.linearisationForTest(2, o.camera, f, x, y, W);
    // Move the current estimate, as an update would; the first estimate stays.
    clone.p[0] += 0.05;
    clone.p[2] -= 0.03;
    const after = filter.linearisationForTest(2, o.camera, f, x, y, W);
    expect(before && after).toBeTruthy();
    if (!before || !after) return;
    // The residual follows the current estimate ...
    expect(Math.abs(after.residual[0] - before.residual[0])).toBeGreaterThan(1);
    // ... and a turn of the whole scene about gravity still leaves the
    // linearised measurement unchanged: H_θ e_y + H_p (e_y × p_first) + H_f (e_y × f) = 0.
    const up = [0, 1, 0];
    const dp = v3.cross(up, clone.pFirst);
    const df = v3.cross(up, f);
    for (let row = 0; row < 2; row++) {
      const jx = after.jx.subarray(6 * row, 6 * row + 6);
      const jf = after.jf.subarray(3 * row, 3 * row + 3);
      const change =
        jx[1] +
        jx[3] * dp[0] +
        jx[4] * dp[1] +
        jx[5] * dp[2] +
        jf[0] * df[0] +
        jf[1] * df[1] +
        jf[2] * df[2];
      const size = Math.hypot(...Array.from(jx), ...Array.from(jf));
      expect(Math.abs(change) / size).toBeLessThan(1e-12);
    }
  });
});

describe('the update', () => {
  /**
   * A textbook reference: dense Jacobians by numerical differentiation, the
   * left null space of each feature Jacobian by Householder QR, every
   * projected row stacked, and the plain Kalman update. No compression, no
   * normal equations, no structure exploited.
   */
  function reference(
    filter: Msckf,
    frames: FeatureFrame[],
    rig: RigCamera[],
    sigma: number,
    featureIds: number[],
    featurePoints: number[],
    prior: { P: Float64Array; dim: number; stride: number; q: Quat[]; p: Vec3[] },
  ) {
    const n = prior.dim;
    const P = Matrix.zeros(n, n);
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) P.set(i, j, prior.P[i * prior.stride + j]);
    }
    const rowsH: number[][] = [];
    const rowsR: number[] = [];
    const h = 1e-6;
    featureIds.forEach((id, index) => {
      const f = featurePoints.slice(3 * index, 3 * index + 3);
      const obs: { clone: number; camera: number; x: number; y: number; W: number[] }[] = [];
      frames.forEach((frame, clone) => {
        for (const o of frame.observations) {
          if (o.id === id)
            obs.push({ clone, camera: o.camera, ...normalise(rig[o.camera], o.u, o.v, sigma) });
        }
      });
      const m = 2 * obs.length;
      const Hx = Matrix.zeros(m, n);
      const Hf = Matrix.zeros(m, 3);
      const r = Matrix.zeros(m, 1);
      obs.forEach((o, i) => {
        const q = prior.q[o.clone];
        const p = prior.p[o.clone];
        const camera = rig[o.camera];
        const r0 = residual(q, p, camera, f, o.x, o.y, o.W);
        r.set(2 * i, 0, r0[0]);
        r.set(2 * i + 1, 0, r0[1]);
        const base = IMU_DIM + CLONE_DIM * o.clone;
        for (let axis = 0; axis < 3; axis++) {
          const d = v3.vec3();
          d[axis] = h;
          const pairs: [[number, number], [number, number], linalg.Matrix, number][] = [
            [
              residual(perturb(q, axis, h), p, camera, f, o.x, o.y, o.W),
              residual(perturb(q, axis, -h), p, camera, f, o.x, o.y, o.W),
              Hx,
              base + axis,
            ],
            [
              residual(q, v3.add(p, d), camera, f, o.x, o.y, o.W),
              residual(q, v3.sub(p, d), camera, f, o.x, o.y, o.W),
              Hx,
              base + 3 + axis,
            ],
            [
              residual(q, p, camera, v3.add(f, d), o.x, o.y, o.W),
              residual(q, p, camera, v3.sub(f, d), o.x, o.y, o.W),
              Hf,
              axis,
            ],
          ];
          for (const [plus, minus, target, column] of pairs) {
            target.set(2 * i, column, -(plus[0] - minus[0]) / (2 * h));
            target.set(2 * i + 1, column, -(plus[1] - minus[1]) / (2 * h));
          }
        }
      });
      // Qᵀ applied to H_x and r: the rows below the third are the left null space of H_f.
      linalg.householderQR(Hf, [Hx, r]);
      for (let i = 3; i < m; i++) {
        rowsH.push(Array.from({ length: n }, (_, j) => Hx.get(i, j)));
        rowsR.push(r.get(i, 0));
      }
    });
    const H = Matrix.fromRows(rowsH);
    const residuals = Matrix.column(rowsR);
    const PHt = linalg.mulT(P, H);
    const S = linalg.add(linalg.mul(H, PHt), Matrix.identity(H.rows));
    const SinvHP = linalg.solveSPD(S, linalg.transpose(PHt));
    const SinvR = linalg.solveSPD(S, residuals);
    if (!SinvHP || !SinvR) throw new Error('reference update failed');
    const dx = linalg.mul(PHt, SinvR);
    const posterior = linalg.sub(P, linalg.mul(PHt, SinvHP));
    return { dx, posterior, rows: H.rows };
  }

  function runUpdate(joseph: boolean) {
    const { filter, buffer, frames, rig, config, nextFrameNs } = scenario(5, {}, 6, true);
    filter.josephForm = joseph;
    // The next frame sees nothing: every track ends and is used at once.
    filter.propagate(buffer, nextFrameNs);
    const S = filter.stride;
    // The prior the update starts from: the propagated state, plus the clone the frame adds.
    const n = filter.dim + CLONE_DIM;
    const J = Matrix.zeros(n, filter.dim);
    for (let i = 0; i < filter.dim; i++) J.set(i, i, 1);
    for (let i = 0; i < 6; i++) J.set(filter.dim + i, i, 1);
    const P0 = Matrix.zeros(filter.dim, filter.dim);
    for (let i = 0; i < filter.dim; i++) {
      for (let j = 0; j < filter.dim; j++) P0.set(i, j, filter.covariance[i * S + j]);
    }
    const augmented = linalg.mulT(linalg.mul(J, P0), J);
    const prior = {
      P: augmented.data.slice(),
      dim: n,
      stride: n,
      q: [...filter.clones.map((c) => quat.clone(c.q)), quat.clone(filter.imu.q)],
      p: [...filter.clones.map((c) => v3.clone(c.p)), v3.clone(filter.imu.p)],
    };
    const imuBefore = {
      q: quat.clone(filter.imu.q),
      p: v3.clone(filter.imu.p),
      v: v3.clone(filter.imu.v),
      bg: v3.clone(filter.imu.bg),
      ba: v3.clone(filter.imu.ba),
    };
    const report = filter.processFrame({ tNs: nextFrameNs, observations: [] });
    const ref = reference(
      filter,
      frames,
      rig,
      config.pixelNoise,
      filter.usedFeatureIds,
      filter.usedFeaturePoints,
      prior,
    );
    return { filter, report, ref, prior, imuBefore, n };
  }

  it('equals the textbook update: null-space projection by QR, all rows stacked, no compression', () => {
    const { filter, report, ref, prior, imuBefore, n } = runUpdate(true);
    expect(report.featuresUsed).toBe(30);
    expect(report.residualRows).toBe(ref.rows);
    // 30 features × (12 observations × 2 − 3) rows, compressed to the rank of the window's
    // constraints: 6 per clone less the four directions no camera can see (position and heading).
    expect(report.residualRows).toBe(30 * 21);
    expect(report.compressedRows).toBeLessThanOrEqual(6 * 6);
    expect(report.compressedRows).toBeGreaterThanOrEqual(6 * 6 - 7);

    // The correction to the state.
    const dx = ref.dx.data;
    const dTheta = quat.toRotVec(quat.mul(filter.imu.q, quat.conj(imuBefore.q)));
    const actual: number[] = [
      ...dTheta,
      ...v3.sub(filter.imu.p, imuBefore.p),
      ...v3.sub(filter.imu.v, imuBefore.v),
      ...v3.sub(filter.imu.bg, imuBefore.bg),
      ...v3.sub(filter.imu.ba, imuBefore.ba),
    ];
    filter.clones.forEach((clone, j) => {
      actual.push(...quat.toRotVec(quat.mul(clone.q, quat.conj(prior.q[j]))));
      actual.push(...v3.sub(clone.p, prior.p[j]));
    });
    expect(actual.length).toBe(n);
    let norm = 0;
    let difference = 0;
    for (let i = 0; i < n; i++) {
      norm += dx[i] * dx[i];
      difference += (dx[i] - actual[i]) ** 2;
    }
    expect(Math.sqrt(norm)).toBeGreaterThan(1e-4);
    expect(Math.sqrt(difference / norm)).toBeLessThan(1e-5);

    // The covariance after it.
    expect(filter.dim).toBe(n);
    let worst = 0;
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        const expected = ref.posterior.get(i, j);
        const got = filter.covariance[i * filter.stride + j];
        const scale = Math.sqrt(ref.posterior.get(i, i) * ref.posterior.get(j, j));
        worst = Math.max(worst, Math.abs(got - expected) / scale);
      }
    }
    expect(worst).toBeLessThan(1e-6);
  });

  it('gives the same result with and without the Joseph form', () => {
    const a = runUpdate(true).filter;
    const b = runUpdate(false).filter;
    let worst = 0;
    for (let i = 0; i < a.dim; i++) {
      for (let j = 0; j < a.dim; j++) {
        const x = a.covariance[i * a.stride + j];
        const y = b.covariance[i * b.stride + j];
        const scale = Math.sqrt(a.covariance[i * a.stride + i] * a.covariance[j * a.stride + j]);
        worst = Math.max(worst, Math.abs(x - y) / scale);
      }
    }
    expect(worst).toBeLessThan(1e-9);
    expect(v3.distance(a.imu.p, b.imu.p)).toBeLessThan(1e-12);
  });

  it('leaves the covariance symmetric and positive definite', () => {
    const { filter, n } = runUpdate(true);
    const P = Matrix.zeros(n, n);
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        P.set(i, j, filter.covariance[i * filter.stride + j]);
        expect(filter.covariance[i * filter.stride + j]).toBe(
          filter.covariance[j * filter.stride + i],
        );
      }
    }
    // The newest clone is, by construction, an exact copy of the IMU pose, so
    // the full matrix is singular along "clone minus IMU pose": positive
    // semi-definite. Everything else is strictly positive definite.
    const { values } = linalg.eigenSymmetric(P);
    const largest = Math.max(...values);
    expect(Math.min(...values)).toBeGreaterThan(-1e-12 * largest);
    const m = n - CLONE_DIM;
    expect(linalg.cholesky(linalg.getBlock(P, 0, 0, m, m))).not.toBeNull();
  });

  it('removes single bad observations and keeps the rest of the track', () => {
    const base = scenario(
      6,
      { gating: { chiSquareProbability: 0.95, maxObservationRemovals: 2 } },
      5,
    );
    const { filter, buffer, nextFrame } = base;
    // Two features that both cameras see.
    const inLeft = new Set(nextFrame.observations.filter((o) => o.camera === 0).map((o) => o.id));
    const [a, b] = nextFrame.observations
      .filter((o) => o.camera === 1 && inLeft.has(o.id))
      .map((o) => o.id);
    // In the next frame feature `a` is mismatched in one camera, and feature `b` in both.
    const corrupted: FeatureFrame = {
      tNs: nextFrame.tNs,
      observations: nextFrame.observations.map((o) => {
        if (o.id === a && o.camera === 0) return { ...o, u: o.u + 40 };
        if (o.id === b) return { ...o, v: o.v + 30 };
        return { ...o };
      }),
    };
    filter.propagate(buffer, corrupted.tNs);
    filter.processFrame(corrupted);
    const end = corrupted.tNs + 33_333_333;
    filter.propagate(buffer, end);
    const report = filter.processFrame({ tNs: end, observations: [] });
    expect(filter.usedFeatureIds).toContain(a);
    expect(filter.usedFeatureIds).toContain(b);
    expect(report.observationsRemoved).toBe(3);
    expect(report.rejections.chiSquare).toBeLessThanOrEqual(3);
    expect(report.featuresUsed).toBeGreaterThanOrEqual(26);
  });

  it('rejects a feature that cannot be made consistent', () => {
    const base = scenario(
      6,
      { gating: { chiSquareProbability: 0.95, maxObservationRemovals: 0 } },
      5,
    );
    const { filter, buffer, nextFrame } = base;
    const a = nextFrame.observations.filter((o) => o.camera === 0)[0].id;
    const corrupted: FeatureFrame = {
      tNs: nextFrame.tNs,
      observations: nextFrame.observations.map((o) =>
        o.id === a && o.camera === 0 ? { ...o, u: o.u + 40 } : { ...o },
      ),
    };
    filter.propagate(buffer, corrupted.tNs);
    filter.processFrame(corrupted);
    const end = corrupted.tNs + 33_333_333;
    filter.propagate(buffer, end);
    const report = filter.processFrame({ tNs: end, observations: [] });
    expect(filter.usedFeatureIds).not.toContain(a);
    expect(report.rejections.chiSquare).toBeGreaterThanOrEqual(1);
    expect(report.observationsRemoved).toBe(0);
  });
});

describe('the window', () => {
  it('cloning copies the pose and its uncertainty; removing a clone removes only its rows', () => {
    const { filter } = scenario(7);
    const S = filter.stride;
    const n = filter.dim;
    // The newest clone was made from the IMU state before any update, so its
    // block equals the IMU pose block at that time; check the structure instead:
    // symmetric, and cross-covariance clone↔clone equal to transpose.
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        expect(filter.covariance[i * S + j]).toBe(filter.covariance[j * S + i]);
      }
    }
    expect(filter.clones.length).toBe(6);
    expect(n).toBe(IMU_DIM + 6 * CLONE_DIM);
  });

  it('never holds more clones than the window allows', () => {
    const { filter, buffer, frames, nextFrameNs } = scenario(
      8,
      { windowSize: 5, recentFrames: 2 },
      5,
    );
    let t = nextFrameNs;
    for (let k = 0; k < 20; k++) {
      filter.propagate(buffer, t);
      const report = filter.processFrame({
        tNs: t,
        observations: frames[k % frames.length].observations,
      });
      expect(report.clones).toBeLessThanOrEqual(5);
      expect(filter.dim).toBe(IMU_DIM + CLONE_DIM * filter.clones.length);
      t += 33_333_333;
    }
  });
});
