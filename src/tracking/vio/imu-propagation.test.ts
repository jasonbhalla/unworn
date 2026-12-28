import { describe, expect, it } from 'vitest';
import { DEG, GRAVITY, Matrix, Rng, linalg, quat, v3 } from '../../math/index.js';
import { CONSUMER_MEMS_IMU, ImuSimulator, NOISELESS_IMU } from '../../sim/imu.js';
import { BA, BG, IMU_DIM, ImuPropagator, ImuState, POS, THETA, VEL } from './imu-propagation.js';
import { HeadTrajectory, emptyTrajectorySample } from './testing/trajectory.js';

const trajectory = HeadTrajectory.natural(new Rng(21), {
  fastRotation: { start: 4, end: 9, peakRate: 180 * DEG },
});

function stateFromTruth(t: number): ImuState {
  const truth = trajectory.sample(t);
  const state = new ImuState();
  quat.copy(truth.worldFromImu.q, state.q);
  v3.copy(truth.worldFromImu.p, state.p);
  v3.copy(truth.velocity, state.v);
  return state;
}

/** x ⊞ δ: apply an error-state vector to a state (rotation error on the left). */
function perturb(state: ImuState, delta: ArrayLike<number>): ImuState {
  const out = new ImuState().copyFrom(state);
  const dq = quat.fromRotVec([delta[THETA], delta[THETA + 1], delta[THETA + 2]]);
  quat.normalize(quat.mul(dq, state.q), out.q);
  for (let i = 0; i < 3; i++) {
    out.p[i] += delta[POS + i];
    out.v[i] += delta[VEL + i];
    out.bg[i] += delta[BG + i];
    out.ba[i] += delta[BA + i];
  }
  return out;
}

/** a ⊟ b: the error-state vector that takes b to a. */
function difference(a: ImuState, b: ImuState): Float64Array {
  const d = new Float64Array(IMU_DIM);
  const theta = quat.toRotVec(quat.mul(a.q, quat.conj(b.q)));
  for (let i = 0; i < 3; i++) {
    d[THETA + i] = theta[i];
    d[POS + i] = a.p[i] - b.p[i];
    d[VEL + i] = a.v[i] - b.v[i];
    d[BG + i] = a.bg[i] - b.bg[i];
    d[BA + i] = a.ba[i] - b.ba[i];
  }
  return d;
}

/** Propagate a state through the true (noise-free) measurements from t0, in `steps` steps of `dt`. */
function propagate(
  start: ImuState,
  t0: number,
  dt: number,
  steps: number,
  propagator: ImuPropagator,
) {
  const state = new ImuState().copyFrom(start);
  const a = emptyTrajectorySample();
  const b = emptyTrajectorySample();
  propagator.reset();
  trajectory.sample(t0, a);
  for (let k = 0; k < steps; k++) {
    trajectory.sample(t0 + (k + 1) * dt, b);
    propagator.step(
      state,
      a.angularVelocity,
      a.specificForce,
      b.angularVelocity,
      b.specificForce,
      dt,
    );
    trajectory.sample(t0 + (k + 1) * dt, a);
  }
  return state;
}

describe('inertial propagation of the mean', () => {
  it('reproduces the analytic trajectory over 10 s, to second order in the sample period', () => {
    const errors: { position: number; angle: number; velocity: number }[] = [];
    for (const rate of [500, 1000, 2000]) {
      const propagator = new ImuPropagator(NOISELESS_IMU, GRAVITY);
      const t0 = 0.5;
      const end = propagate(stateFromTruth(t0), t0, 1 / rate, 10 * rate, propagator);
      const truth = trajectory.sample(t0 + 10);
      errors.push({
        position: v3.distance(end.p, truth.worldFromImu.p),
        angle: quat.angleBetween(end.q, truth.worldFromImu.q),
        velocity: v3.distance(end.v, truth.velocity),
      });
    }
    const [at500, at1000, at2000] = errors;
    // 10 s of head motion with rotation up to about 200°/s, integrated open loop.
    expect(at1000.position).toBeLessThan(2e-4);
    expect(at1000.angle).toBeLessThan(2e-5);
    expect(at1000.velocity).toBeLessThan(1e-4);
    // Samples are joined by straight lines, so the error falls with the square of the period.
    expect(at500.position / at1000.position).toBeGreaterThan(3);
    expect(at500.position / at1000.position).toBeLessThan(5);
    expect(at1000.position / at2000.position).toBeGreaterThan(3);
    expect(at1000.position / at2000.position).toBeLessThan(5);
  });

  it('subtracts the biases it is given', () => {
    const t0 = 3;
    const dt = 1e-3;
    const bg = v3.vec3(0.01, -0.02, 0.005);
    const ba = v3.vec3(0.1, -0.05, 0.08);
    const state = stateFromTruth(t0);
    v3.copy(bg, state.bg);
    v3.copy(ba, state.ba);
    const propagator = new ImuPropagator(NOISELESS_IMU, GRAVITY);
    const a = emptyTrajectorySample();
    const b = emptyTrajectorySample();
    for (let k = 0; k < 2000; k++) {
      trajectory.sample(t0 + k * dt, a);
      trajectory.sample(t0 + (k + 1) * dt, b);
      propagator.step(
        state,
        v3.add(a.angularVelocity, bg),
        v3.add(a.specificForce, ba),
        v3.add(b.angularVelocity, bg),
        v3.add(b.specificForce, ba),
        dt,
      );
    }
    const truth = trajectory.sample(t0 + 2);
    expect(v3.distance(state.p, truth.worldFromImu.p)).toBeLessThan(1e-5);
    expect(quat.angleBetween(state.q, truth.worldFromImu.q)).toBeLessThan(1e-5);
  });
});

describe('state transition matrix', () => {
  /** Central-difference Jacobian of the propagated error state with respect to the initial one. */
  function numericTransition(t0: number, dt: number, steps: number): Float64Array {
    const propagator = new ImuPropagator(NOISELESS_IMU, GRAVITY);
    const start = stateFromTruth(t0);
    // Linearise about a state with biases, not about zero.
    v3.set(start.bg, 0.01, -0.006, 0.004);
    v3.set(start.ba, 0.08, 0.05, -0.1);
    const numeric = new Float64Array(IMU_DIM * IMU_DIM);
    for (let k = 0; k < IMU_DIM; k++) {
      const h = k < 3 ? 1e-6 : 1e-5;
      const delta = new Float64Array(IMU_DIM);
      delta[k] = h;
      const plus = propagate(perturb(start, delta), t0, dt, steps, propagator);
      delta[k] = -h;
      const minus = propagate(perturb(start, delta), t0, dt, steps, propagator);
      const column = difference(plus, minus);
      for (let i = 0; i < IMU_DIM; i++) numeric[i * IMU_DIM + k] = column[i] / (2 * h);
    }
    return numeric;
  }

  function analyticTransition(t0: number, dt: number, steps: number): Float64Array {
    const propagator = new ImuPropagator(NOISELESS_IMU, GRAVITY);
    const start = stateFromTruth(t0);
    v3.set(start.bg, 0.01, -0.006, 0.004);
    v3.set(start.ba, 0.08, 0.05, -0.1);
    propagate(start, t0, dt, steps, propagator);
    return propagator.phi.slice();
  }

  /** Largest difference between two matrices, each entry scaled by 1 + its magnitude. */
  function worst(a: Float64Array, b: Float64Array): number {
    let w = 0;
    for (let i = 0; i < a.length; i++)
      w = Math.max(w, Math.abs(a[i] - b[i]) / (1 + Math.abs(b[i])));
    return w;
  }

  it('agrees with numerical differentiation over one IMU step', () => {
    for (const t0 of [2.3, 5.1, 6.4, 7.7]) {
      const dt = 1e-3;
      expect(worst(analyticTransition(t0, dt, 1), numericTransition(t0, dt, 1))).toBeLessThan(1e-8);
    }
  });

  it('agrees with numerical differentiation over the 33 ms between two camera frames', () => {
    for (const t0 of [2.3, 5.1, 6.4, 7.7]) {
      const analytic = analyticTransition(t0, 1e-3, 33);
      const numeric = numericTransition(t0, 1e-3, 33);
      expect(worst(analytic, numeric)).toBeLessThan(2e-7);
    }
  });

  it('agrees with numerical differentiation over half a second of fast motion', () => {
    const analytic = analyticTransition(5.5, 1e-3, 500);
    const numeric = numericTransition(5.5, 1e-3, 500);
    expect(worst(analytic, numeric)).toBeLessThan(2e-6);
    // The rotation, velocity and position columns are exact for this integrator.
    for (let i = 0; i < IMU_DIM; i++) {
      for (let j = 0; j < 9; j++) {
        const k = i * IMU_DIM + j;
        expect(Math.abs(analytic[k] - numeric[k])).toBeLessThan(1e-7 * (1 + Math.abs(numeric[k])));
      }
    }
  });

  it('keeps its accuracy at a low IMU rate', () => {
    const analytic = analyticTransition(5.5, 5e-3, 20);
    const numeric = numericTransition(5.5, 5e-3, 20);
    expect(worst(analytic, numeric)).toBeLessThan(2e-5);
  });

  it('has the structure the observability argument relies on', () => {
    // The rotation error is carried unchanged; a common shift of position stays a shift;
    // and a rotation of the whole trajectory about gravity is carried to itself:
    // Φ [e_y; −[p₀]× e_y; −[v₀]× e_y; 0; 0] = [e_y; −[p₁]× e_y; −[v₁]× e_y; 0; 0].
    const t0 = 5.2;
    const dt = 1e-3;
    const steps = 400;
    const propagator = new ImuPropagator(NOISELESS_IMU, GRAVITY);
    const start = stateFromTruth(t0);
    const end = propagate(start, t0, dt, steps, propagator);
    const phi = propagator.phi;
    const up = [0, 1, 0];
    const yaw = (s: ImuState) => {
      const n = new Float64Array(IMU_DIM);
      n.set(up, THETA);
      n.set(v3.negate(v3.cross(s.p, up)), POS);
      n.set(v3.negate(v3.cross(s.v, up)), VEL);
      return n;
    };
    const n0 = yaw(start);
    const n1 = yaw(end);
    for (let i = 0; i < IMU_DIM; i++) {
      let sum = 0;
      for (let j = 0; j < IMU_DIM; j++) sum += phi[i * IMU_DIM + j] * n0[j];
      expect(Math.abs(sum - n1[i])).toBeLessThan(1e-12);
    }
    for (let i = 0; i < IMU_DIM; i++) {
      for (let j = 0; j < 3; j++) {
        expect(phi[i * IMU_DIM + POS + j]).toBe(i === POS + j ? 1 : 0);
      }
    }
  });
});

describe('process noise', () => {
  it('composes: one long step and many short ones give the same covariance', () => {
    // Constant measurements, so that the only difference is how the interval is cut up.
    const w = v3.vec3(0.4, -0.7, 0.2);
    const a = v3.vec3(0.8, 9.6, -1.1);
    const run = (steps: number) => {
      const propagator = new ImuPropagator(CONSUMER_MEMS_IMU, GRAVITY);
      const state = new ImuState();
      quat.fromYawPitchRoll(0.3, -0.2, 0.1, state.q);
      v3.set(state.v, 0.5, -0.1, 0.3);
      const dt = 0.02 / steps;
      for (let k = 0; k < steps; k++) propagator.step(state, w, a, w, a, dt);
      return { q: propagator.noise.slice(), phi: propagator.phi.slice() };
    };
    const coarse = run(1);
    const fine = run(200);
    for (let i = 0; i < IMU_DIM; i++) {
      for (let j = 0; j < IMU_DIM; j++) {
        const k = i * IMU_DIM + j;
        const scale = Math.sqrt(fine.q[i * IMU_DIM + i] * fine.q[j * IMU_DIM + j]);
        expect(Math.abs(coarse.q[k] - fine.q[k])).toBeLessThan(2e-3 * scale);
        expect(Math.abs(coarse.phi[k] - fine.phi[k])).toBeLessThan(1e-5);
      }
    }
  });

  it('is symmetric and positive definite', () => {
    const propagator = new ImuPropagator(CONSUMER_MEMS_IMU, GRAVITY);
    propagate(stateFromTruth(5), 5, 1e-3, 100, propagator);
    const Q = new Matrix(IMU_DIM, IMU_DIM, propagator.noise.slice());
    for (let i = 0; i < IMU_DIM; i++) {
      for (let j = 0; j < i; j++) {
        expect(Math.abs(Q.get(i, j) - Q.get(j, i))).toBeLessThan(1e-18);
      }
    }
    expect(linalg.cholesky(Q)).not.toBeNull();
  });

  it('predicts the scatter of states integrated from the simulated sensor', () => {
    // Monte Carlo: integrate 0.3 s of noisy samples many times from a perfect start and
    // compare the covariance of the resulting errors with the accumulated Q.
    const t0 = 5.3;
    const rate = 1000;
    const steps = 300;
    const trials = 3000;
    const dt = 1 / rate;
    const start = stateFromTruth(t0);
    const truths = Array.from({ length: steps + 1 }, (_, k) => trajectory.sample(t0 + k * dt));
    const end = truths[steps];
    const truthEnd = new ImuState();
    quat.copy(end.worldFromImu.q, truthEnd.q);
    v3.copy(end.worldFromImu.p, truthEnd.p);
    v3.copy(end.velocity, truthEnd.v);

    const propagator = new ImuPropagator(CONSUMER_MEMS_IMU, GRAVITY);
    const sum = new Float64Array(IMU_DIM * IMU_DIM);
    const mean = new Float64Array(IMU_DIM);
    const s0 = { tNs: 0, gyro: v3.vec3(), accel: v3.vec3() };
    const s1 = { tNs: 0, gyro: v3.vec3(), accel: v3.vec3() };
    for (let trial = 0; trial < trials; trial++) {
      const imu = new ImuSimulator(CONSUMER_MEMS_IMU, rate, new Rng(1000 + trial));
      const state = new ImuState().copyFrom(start);
      propagator.reset();
      imu.measure(0, truths[0].angularVelocity, truths[0].specificForce, s0);
      for (let k = 0; k < steps; k++) {
        imu.measure((k + 1) * 1e6, truths[k + 1].angularVelocity, truths[k + 1].specificForce, s1);
        propagator.step(state, s0.gyro, s0.accel, s1.gyro, s1.accel, dt);
        v3.copy(s1.gyro, s0.gyro);
        v3.copy(s1.accel, s0.accel);
      }
      // Error = truth ⊟ estimate; the estimate's biases stayed at zero while the true ones walked.
      v3.copy(imu.trueGyroBias, truthEnd.bg);
      v3.copy(imu.trueAccelBias, truthEnd.ba);
      const e = difference(truthEnd, state);
      for (let i = 0; i < IMU_DIM; i++) {
        mean[i] += e[i] / trials;
        for (let j = 0; j < IMU_DIM; j++) sum[i * IMU_DIM + j] += e[i] * e[j];
      }
    }
    const sample = new Matrix(IMU_DIM, IMU_DIM);
    for (let i = 0; i < IMU_DIM; i++) {
      for (let j = 0; j < IMU_DIM; j++) {
        sample.set(i, j, sum[i * IMU_DIM + j] / trials - mean[i] * mean[j]);
      }
    }
    // Whiten the sample covariance by the predicted one: L⁻¹ S L⁻ᵀ should be the identity,
    // up to sampling error (eigenvalues within about 1 ± 2√(15/3000) = 1 ± 0.14).
    const L = linalg.cholesky(new Matrix(IMU_DIM, IMU_DIM, propagator.noise.slice()));
    expect(L).not.toBeNull();
    const Linv = linalg.solve(L!, Matrix.identity(IMU_DIM))!;
    const whitened = linalg.mulT(linalg.mul(Linv, sample), Linv);
    const { values } = linalg.eigenSymmetric(whitened);
    expect(values[0]).toBeGreaterThan(0.75);
    expect(values[IMU_DIM - 1]).toBeLessThan(1.3);
    // Each variance on its own is estimated to about 2.6 %.
    for (let i = 0; i < IMU_DIM; i++) expect(Math.abs(whitened.get(i, i) - 1)).toBeLessThan(0.12);
  });
});
