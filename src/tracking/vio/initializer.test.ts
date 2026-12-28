import { describe, expect, it } from 'vitest';
import { DEG, GRAVITY, Rng, quat, v3 } from '../../math/index.js';
import { CONSUMER_MEMS_IMU, ImuSimulator, NOISELESS_IMU } from '../../sim/imu.js';
import { DEFAULT_INIT } from './config.js';
import { BA, BG, IMU_DIM, POS, THETA, VEL } from './imu-propagation.js';
import { StaticInitializer } from './initializer.js';
import type { InitialState } from './initializer.js';

const RATE = 1000;

/** Feed samples of a head held at `q` (worldFromImu) with optional motion, until the initialiser answers. */
function feed(
  initializer: StaticInitializer,
  imu: ImuSimulator,
  seconds: number,
  motion: (t: number) => { w: number[]; f: number[] },
): { state: InitialState | null; at: number } {
  for (let k = 0; k <= seconds * RATE; k++) {
    const t = k / RATE;
    const { w, f } = motion(t);
    const sample = imu.measure(Math.round(t * 1e9), w, f);
    const state = initializer.add(sample.tNs, sample.gyro, sample.accel);
    if (state) return { state, at: t };
  }
  return { state: null, at: NaN };
}

/** Specific force of a head at rest with orientation q: gravity's reaction, in the IMU frame. */
const atRest = (q: ArrayLike<number>) => {
  const f = Array.from(quat.rotateInverse(q, [0, GRAVITY, 0]));
  return () => ({ w: [0, 0, 0], f });
};

describe('static initialisation', () => {
  it('finds roll, pitch and the gyroscope bias of a head at rest; heading is zero', () => {
    const rng = new Rng(1);
    for (let trial = 0; trial < 20; trial++) {
      const yaw = rng.range(-3, 3);
      const pitch = rng.range(-1.2, 1.2);
      const roll = rng.range(-1.2, 1.2);
      const q = quat.fromYawPitchRoll(yaw, pitch, roll);
      const bias = [rng.range(-0.02, 0.02), rng.range(-0.02, 0.02), rng.range(-0.02, 0.02)];
      const imu = new ImuSimulator(NOISELESS_IMU, RATE, rng.fork(`imu${trial}`), {
        initialGyroBias: bias,
      });
      const initializer = new StaticInitializer(DEFAULT_INIT, NOISELESS_IMU, GRAVITY);
      const { state, at } = feed(initializer, imu, 1, atRest(q));
      expect(state).not.toBeNull();
      if (!state) continue;
      expect(at).toBeCloseTo(DEFAULT_INIT.windowSeconds, 3);
      const [y, p, r] = quat.toYawPitchRoll(state.q);
      expect(y).toBeCloseTo(0, 9);
      expect(p).toBeCloseTo(pitch, 9);
      expect(r).toBeCloseTo(roll, 9);
      for (let i = 0; i < 3; i++) expect(state.gyroBias[i]).toBeCloseTo(bias[i], 12);
    }
  });

  it('with sensor noise, tilt is right to a few hundredths of a degree', () => {
    const rng = new Rng(2);
    let worst = 0;
    for (let trial = 0; trial < 20; trial++) {
      const q = quat.fromYawPitchRoll(0, rng.range(-0.5, 0.5), rng.range(-0.5, 0.5));
      const imu = new ImuSimulator(CONSUMER_MEMS_IMU, RATE, rng.fork(`imu${trial}`));
      const initializer = new StaticInitializer(DEFAULT_INIT, CONSUMER_MEMS_IMU, GRAVITY);
      const { state } = feed(initializer, imu, 1, atRest(q));
      expect(state).not.toBeNull();
      if (!state) continue;
      const upTrue = quat.rotateInverse(q, [0, 1, 0]);
      const upEstimated = quat.rotateInverse(state.q, [0, 1, 0]);
      worst = Math.max(worst, Math.acos(Math.min(1, v3.dot(upTrue, upEstimated))));
    }
    expect(worst).toBeLessThan(0.05 * DEG);
  });

  it('an accelerometer bias tilts the first estimate, and the covariance says so', () => {
    const rng = new Rng(3);
    const q = quat.fromYawPitchRoll(0, 0.3, -0.2);
    const bias = [0.08, -0.05, 0.06];
    const imu = new ImuSimulator(NOISELESS_IMU, RATE, rng, { initialAccelBias: bias });
    const initializer = new StaticInitializer(DEFAULT_INIT, NOISELESS_IMU, GRAVITY);
    const { state } = feed(initializer, imu, 1, atRest(q));
    expect(state).not.toBeNull();
    if (!state) return;
    // The tilt error, as the filter defines it: R_true = exp(θ) R_estimated,
    // in the local frame, whose heading is by definition the one that leaves
    // no rotation about the vertical between the two.
    const full = quat.mul(q, quat.conj(state.q));
    const twist = quat.normalize([0, full[1], 0, full[3]]);
    const theta = quat.toRotVec(quat.mul(quat.conj(twist), full));
    expect(Math.abs(theta[1])).toBeLessThan(1e-9);
    expect(v3.length(theta)).toBeGreaterThan(0.3 * DEG);
    // The covariance predicts θ = C_θ,ba C_ba,ba⁻¹ δba: the error is the bias
    // seen through the cross-covariance, to first order.
    const P = state.covariance;
    const baVar = P[BA * IMU_DIM + BA];
    for (let i = 0; i < 3; i++) {
      let predicted = 0;
      for (let j = 0; j < 3; j++) {
        predicted += (P[(THETA + i) * IMU_DIM + BA + j] / baVar) * bias[j];
      }
      expect(theta[i]).toBeCloseTo(predicted, 4);
    }
  });

  it('builds a symmetric covariance with the gauge fixed', () => {
    const rng = new Rng(4);
    const imu = new ImuSimulator(CONSUMER_MEMS_IMU, RATE, rng);
    const initializer = new StaticInitializer(DEFAULT_INIT, CONSUMER_MEMS_IMU, GRAVITY);
    const { state } = feed(initializer, imu, 1, atRest(quat.fromYawPitchRoll(1, 0.2, 0.1)));
    expect(state).not.toBeNull();
    if (!state) return;
    const P = state.covariance;
    for (let i = 0; i < IMU_DIM; i++) {
      expect(P[i * IMU_DIM + i]).toBeGreaterThan(0);
      for (let j = 0; j < IMU_DIM; j++) expect(P[i * IMU_DIM + j]).toBe(P[j * IMU_DIM + i]);
    }
    // Heading and position define the local frame: known by definition.
    expect(Math.sqrt(P[(THETA + 1) * IMU_DIM + THETA + 1])).toBeLessThan(1e-3);
    expect(Math.sqrt(P[POS * IMU_DIM + POS])).toBeLessThan(1e-3);
    // Tilt is as uncertain as the accelerometer bias makes it.
    const tilt = Math.sqrt(P[THETA * IMU_DIM + THETA]);
    expect(tilt).toBeGreaterThan(DEFAULT_INIT.accelBiasSigma / GRAVITY);
    expect(tilt).toBeLessThan(1.2 * (DEFAULT_INIT.accelBiasSigma / GRAVITY) + 0.01);
    expect(Math.sqrt(P[VEL * IMU_DIM + VEL])).toBeCloseTo(DEFAULT_INIT.velocitySigma, 9);
    expect(Math.sqrt(P[BG * IMU_DIM + BG])).toBeGreaterThanOrEqual(DEFAULT_INIT.gyroBiasSigma);
  });

  it('waits while the head moves, says why, and starts once it is still', () => {
    const rng = new Rng(5);
    const imu = new ImuSimulator(CONSUMER_MEMS_IMU, RATE, rng);
    const initializer = new StaticInitializer(DEFAULT_INIT, CONSUMER_MEMS_IMU, GRAVITY);
    const q = quat.fromYawPitchRoll(0, 0.1, 0);
    const rest = atRest(q)();
    // Two seconds of nodding and shaking, then rest.
    const { state, at } = feed(initializer, imu, 4, (t) => {
      if (t >= 2) return rest;
      const w = [0.6 * Math.sin(5 * t), 0.4 * Math.cos(3 * t), 0];
      const f = [rest.f[0] + 0.8 * Math.sin(4 * t), rest.f[1], rest.f[2] + 0.5 * Math.cos(6 * t)];
      return { w, f };
    });
    expect(state).not.toBeNull();
    expect(at).toBeGreaterThan(2.4);
    expect(at).toBeLessThan(3.1);
    expect(initializer.failure).toBeNull();
  });

  it('refuses steady rotation, free fall and a slow steady turn of the head', () => {
    const cases: [string, (t: number) => { w: number[]; f: number[] }, RegExp][] = [
      ['turning', () => ({ w: [0, 0.3, 0], f: [0, GRAVITY, 0] }), /turning steadily/],
      ['falling', () => ({ w: [0, 0, 0], f: [0, 0.2, 0] }), /not gravity/],
      [
        'accelerating',
        (t) => ({ w: [0, 0, 0], f: [1.5 * Math.sin(9 * t), GRAVITY, 0] }),
        /accelerating/,
      ],
      ['shaking', (t) => ({ w: [0.5 * Math.sin(20 * t), 0, 0], f: [0, GRAVITY, 0] }), /rotating/],
      ['speeding up', (t) => ({ w: [0.4 * t, 0, 0], f: [0, GRAVITY, 0] }), /rotat|changing/],
    ];
    for (const [name, motion, reason] of cases) {
      const imu = new ImuSimulator(CONSUMER_MEMS_IMU, RATE, new Rng(6).fork(name));
      const initializer = new StaticInitializer(DEFAULT_INIT, CONSUMER_MEMS_IMU, GRAVITY);
      const { state } = feed(initializer, imu, 2, motion);
      expect(state, name).toBeNull();
      expect(initializer.failure, name).toMatch(reason);
    }
  });

  it('accepts the sway of a person standing quietly', () => {
    const rng = new Rng(7);
    const imu = new ImuSimulator(CONSUMER_MEMS_IMU, RATE, rng);
    const initializer = new StaticInitializer(DEFAULT_INIT, CONSUMER_MEMS_IMU, GRAVITY);
    // A few millimetres and a quarter of a degree of slow sway, plus a faint tremor.
    const { state } = feed(initializer, imu, 2, (t) => {
      const sway = 0.25 * DEG;
      const w = [
        sway * 2 * Math.PI * 0.6 * Math.cos(2 * Math.PI * 0.6 * t),
        sway * 2 * Math.PI * 0.4 * Math.sin(2 * Math.PI * 0.4 * t) +
          0.02 * DEG * 2 * Math.PI * 8 * Math.cos(2 * Math.PI * 8 * t),
        0,
      ];
      const a = 0.004 * (2 * Math.PI * 0.5) ** 2;
      const f = [
        a * Math.sin(2 * Math.PI * 0.5 * t),
        GRAVITY,
        a * Math.cos(2 * Math.PI * 0.35 * t),
      ];
      return { w, f };
    });
    expect(state).not.toBeNull();
  });

  it('reset forgets the samples it had', () => {
    const imu = new ImuSimulator(NOISELESS_IMU, RATE, new Rng(8));
    const initializer = new StaticInitializer(DEFAULT_INIT, NOISELESS_IMU, GRAVITY);
    const rest = atRest([0, 0, 0, 1])();
    for (let k = 0; k < 400; k++) {
      const s = imu.measure(k * 1e6, rest.w, rest.f);
      expect(initializer.add(s.tNs, s.gyro, s.accel)).toBeNull();
    }
    initializer.reset();
    let at = -1;
    for (let k = 400; k < 1200 && at < 0; k++) {
      const s = imu.measure(k * 1e6, rest.w, rest.f);
      if (initializer.add(s.tNs, s.gyro, s.accel)) at = k;
    }
    // A full window after the reset, not after the first sample.
    expect(at).toBe(900);
  });
});
