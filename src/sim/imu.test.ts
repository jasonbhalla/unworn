import { describe, expect, it } from 'vitest';
import { Rng, v3 } from '../math/index.js';
import { CONSUMER_MEMS_IMU, ImuSimulator, NOISELESS_IMU } from './imu.js';
import type { ImuNoiseModel } from './imu.js';

const RATE = 1000;
const STEP_NS = 1e9 / RATE;

/**
 * Allan deviation of a series sampled at `rate` hertz, for cluster time
 * `tau` seconds: the root of half the mean squared difference between the
 * averages of successive clusters.
 */
function allanDeviation(samples: Float64Array, rate: number, tau: number): number {
  const m = Math.round(tau * rate);
  const clusters = Math.floor(samples.length / m);
  let previous = 0;
  let sum = 0;
  for (let j = 0; j < clusters; j++) {
    let mean = 0;
    for (let k = 0; k < m; k++) mean += samples[j * m + k];
    mean /= m;
    if (j > 0) sum += (mean - previous) * (mean - previous);
    previous = mean;
  }
  return Math.sqrt(sum / (2 * (clusters - 1)));
}

/** Record `count` samples of a sensor at rest (true inputs zero) on one axis of each sensor. */
function record(noise: ImuNoiseModel, count: number, seed: number) {
  const imu = new ImuSimulator(noise, RATE, new Rng(seed));
  const gyro = new Float64Array(count);
  const accel = new Float64Array(count);
  const zero = v3.vec3();
  const sample = { tNs: 0, gyro: v3.vec3(), accel: v3.vec3() };
  for (let k = 0; k < count; k++) {
    imu.measure(k * STEP_NS, zero, zero, sample);
    gyro[k] = sample.gyro[0];
    accel[k] = sample.accel[1];
  }
  return { gyro, accel, imu };
}

function standardDeviation(x: Float64Array): number {
  let mean = 0;
  for (const value of x) mean += value;
  mean /= x.length;
  let sum = 0;
  for (const value of x) sum += (value - mean) * (value - mean);
  return Math.sqrt(sum / (x.length - 1));
}

describe('ImuSimulator', () => {
  it('reports the true motion exactly when every noise term is zero', () => {
    const imu = new ImuSimulator(NOISELESS_IMU, RATE, new Rng(1));
    const rng = new Rng(2);
    for (let k = 0; k < 100; k++) {
      const w = [rng.normal(), rng.normal(), rng.normal()];
      const f = [rng.normal(0, 5), rng.normal(0, 5), rng.normal(0, 5)];
      const sample = imu.measure(k * STEP_NS, w, f);
      expect(sample.tNs).toBe(k * STEP_NS);
      expect(Array.from(sample.gyro)).toEqual(w);
      expect(Array.from(sample.accel)).toEqual(f);
    }
    expect(Array.from(imu.trueGyroBias)).toEqual([0, 0, 0]);
    expect(Array.from(imu.trueAccelBias)).toEqual([0, 0, 0]);
  });

  it('adds a constant switch-on bias when asked', () => {
    const imu = new ImuSimulator(NOISELESS_IMU, RATE, new Rng(1), {
      initialGyroBias: [0.01, -0.02, 0.03],
      initialAccelBias: [0.1, 0.2, -0.3],
    });
    const sample = imu.measure(0, [1, 2, 3], [4, 5, 6]);
    expect(v3.equals(sample.gyro, [1.01, 1.98, 3.03], 1e-15)).toBe(true);
    expect(v3.equals(sample.accel, [4.1, 5.2, 5.7], 1e-15)).toBe(true);
  });

  it('is reproduced exactly by its seed', () => {
    const a = record(CONSUMER_MEMS_IMU, 2000, 7);
    const b = record(CONSUMER_MEMS_IMU, 2000, 7);
    const c = record(CONSUMER_MEMS_IMU, 2000, 8);
    expect(Array.from(a.gyro)).toEqual(Array.from(b.gyro));
    expect(Array.from(a.accel)).toEqual(Array.from(b.accel));
    expect(Array.from(a.gyro)).not.toEqual(Array.from(c.gyro));
  });

  it('keeps each error term on its own random stream', () => {
    const all = record(CONSUMER_MEMS_IMU, 500, 3);
    const noGyroNoise = record({ ...CONSUMER_MEMS_IMU, gyroNoiseDensity: 0 }, 500, 3);
    expect(Array.from(noGyroNoise.accel)).toEqual(Array.from(all.accel));
  });

  it('white noise on a sample has standard deviation density × √rate', () => {
    const white = { ...NOISELESS_IMU, gyroNoiseDensity: 1.7e-4, accelNoiseDensity: 2e-3 };
    const { gyro, accel } = record(white, 200_000, 4);
    // 200 000 samples estimate a standard deviation to about 0.16 %.
    expect(standardDeviation(gyro) / (1.7e-4 * Math.sqrt(RATE))).toBeCloseTo(1, 2);
    expect(standardDeviation(accel) / (2e-3 * Math.sqrt(RATE))).toBeCloseTo(1, 2);
  });

  it('white noise gives an Allan deviation of density / √τ', () => {
    const white = { ...NOISELESS_IMU, gyroNoiseDensity: 1.7e-4, accelNoiseDensity: 2e-3 };
    const { gyro, accel } = record(white, 400_000, 5);
    for (const tau of [0.01, 0.1, 1]) {
      const ratioGyro = allanDeviation(gyro, RATE, tau) / (1.7e-4 / Math.sqrt(tau));
      const ratioAccel = allanDeviation(accel, RATE, tau) / (2e-3 / Math.sqrt(tau));
      // 400 clusters at τ = 1 s: the estimate is good to about 5 %.
      expect(Math.abs(ratioGyro - 1)).toBeLessThan(0.15);
      expect(Math.abs(ratioAccel - 1)).toBeLessThan(0.15);
    }
  });

  it('the bias walks with variance density² × time', () => {
    const walk = { ...NOISELESS_IMU, gyroBiasRandomWalk: 2e-5, accelBiasRandomWalk: 3e-3 };
    const imu = new ImuSimulator(walk, RATE, new Rng(6));
    const zero = v3.vec3();
    const sample = { tNs: 0, gyro: v3.vec3(), accel: v3.vec3() };
    // Increments of the true bias over one second, 1500 of them on each of three axes.
    let sumGyro = 0;
    let sumAccel = 0;
    let count = 0;
    const lastGyro = v3.vec3();
    const lastAccel = v3.vec3();
    for (let k = 0; k <= 1500 * RATE; k++) {
      imu.measure(k * STEP_NS, zero, zero, sample);
      if (k % RATE === 0) {
        if (k > 0) {
          for (let i = 0; i < 3; i++) {
            sumGyro += (imu.trueGyroBias[i] - lastGyro[i]) ** 2;
            sumAccel += (imu.trueAccelBias[i] - lastAccel[i]) ** 2;
            count++;
          }
        }
        v3.copy(imu.trueGyroBias, lastGyro);
        v3.copy(imu.trueAccelBias, lastAccel);
      }
    }
    // With no white noise the sample is the bias itself.
    expect(sample.gyro[0]).toBe(imu.trueGyroBias[0]);
    // 4500 increments estimate a standard deviation to about 1 %.
    expect(Math.abs(Math.sqrt(sumGyro / count) / 2e-5 - 1)).toBeLessThan(0.05);
    expect(Math.abs(Math.sqrt(sumAccel / count) / 3e-3 - 1)).toBeLessThan(0.05);
  });

  it('a bias random walk gives an Allan deviation of density × √(τ/3)', () => {
    const walk = { ...NOISELESS_IMU, gyroBiasRandomWalk: 2e-5, accelBiasRandomWalk: 3e-3 };
    const { gyro, accel } = record(walk, 2_000_000, 9);
    for (const tau of [1, 4]) {
      const ratioGyro = allanDeviation(gyro, RATE, tau) / (2e-5 * Math.sqrt(tau / 3));
      const ratioAccel = allanDeviation(accel, RATE, tau) / (3e-3 * Math.sqrt(tau / 3));
      // 500 clusters at τ = 4 s: the estimate is good to about 6 %.
      expect(Math.abs(ratioGyro - 1)).toBeLessThan(0.2);
      expect(Math.abs(ratioAccel - 1)).toBeLessThan(0.2);
    }
  });

  it('the default model shows both regimes of the Allan curve', () => {
    // For the accelerometer the two terms cross near τ = √3 σ_n / σ_w ≈ 1.2 s.
    const { accel } = record(CONSUMER_MEMS_IMU, 2_000_000, 10);
    const n = CONSUMER_MEMS_IMU.accelNoiseDensity;
    const w = CONSUMER_MEMS_IMU.accelBiasRandomWalk;
    const expected = (tau: number) => Math.sqrt((n * n) / tau + (w * w * tau) / 3);
    for (const tau of [0.02, 0.2, 1, 8]) {
      const ratio = allanDeviation(accel, RATE, tau) / expected(tau);
      expect(Math.abs(ratio - 1)).toBeLessThan(0.2);
    }
    // The curve falls, then rises.
    expect(allanDeviation(accel, RATE, 1)).toBeLessThan(allanDeviation(accel, RATE, 0.02));
    expect(allanDeviation(accel, RATE, 16)).toBeGreaterThan(allanDeviation(accel, RATE, 1));
  });
});
