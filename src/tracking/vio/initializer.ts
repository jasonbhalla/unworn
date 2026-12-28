/**
 * Static initialisation: the first state of the filter, from an IMU at rest.
 *
 * While the headset is still, the accelerometer reads gravity (plus its bias)
 * and the gyroscope reads only its bias. A short window of samples therefore
 * gives:
 *
 * - which way is up, hence roll and pitch (heading is unobservable and is
 *   set to zero: the local frame is defined by where the headset points at
 *   this moment);
 * - the gyroscope bias, as the mean rate.
 *
 * It does not give the accelerometer bias, which at rest cannot be told apart
 * from a small tilt. The initial covariance says exactly that: tilt error and
 * accelerometer bias start perfectly correlated, and it takes motion to
 * separate them.
 *
 * The window is accepted only if it is quiet: the scatter of the samples
 * beyond sensor noise, the change of their mean from the first half to the
 * second, the mean rate and the magnitude of the mean specific force are all
 * checked. A head worn by a person is never perfectly still, so the limits
 * allow the sway of someone standing or sitting quietly, and the covariance
 * is widened to match (`gyroBiasSigma`, `velocitySigma`, `tiltSigma`).
 */

import { quat } from '../../math/index.js';
import type { Quat, Vec3 } from '../../math/index.js';
import type { ImuNoiseModel } from '../types.js';
import { BA, BG, IMU_DIM, POS, THETA, VEL } from './imu-propagation.js';
import type { VioInitOptions } from './types.js';

/** Variance of the heading and position that define the local frame: (1e-4 rad)², (1e-4 m)². */
const GAUGE_VARIANCE = 1e-8;

export interface InitialState {
  /** Time of the state: the last sample of the window. */
  tNs: number;
  /** localFromImu, with zero heading. */
  q: Quat;
  gyroBias: Vec3;
  /** Covariance of the 15-dimensional IMU error state, row-major. */
  covariance: Float64Array;
}

export class StaticInitializer {
  /** Why the most recent full window was refused, or null. */
  failure: string | null = null;

  private readonly options: VioInitOptions;
  private readonly noise: ImuNoiseModel;
  private readonly gravity: number;
  private times: number[] = [];
  private samples: number[] = []; // 6 per sample: gyro, accel

  constructor(options: VioInitOptions, noise: ImuNoiseModel, gravity: number) {
    this.options = options;
    this.noise = noise;
    this.gravity = gravity;
  }

  reset(): void {
    this.times = [];
    this.samples = [];
    this.failure = null;
  }

  /**
   * Add a sample. Returns the initial state once the latest
   * `windowSeconds` of samples are at rest, otherwise null.
   */
  add(tNs: number, gyro: ArrayLike<number>, accel: ArrayLike<number>): InitialState | null {
    this.times.push(tNs);
    this.samples.push(gyro[0], gyro[1], gyro[2], accel[0], accel[1], accel[2]);
    const windowNs = this.options.windowSeconds * 1e9;
    const span = tNs - this.times[0];
    if (span < windowNs || this.times.length < 8) return null;
    const result = this.evaluate();
    if (result) return result;
    // Not at rest: slide forward by half a window and keep listening.
    const cut = tNs - windowNs / 2;
    let drop = 0;
    while (drop < this.times.length && this.times[drop] < cut) drop++;
    this.times.splice(0, drop);
    this.samples.splice(0, 6 * drop);
    return null;
  }

  private evaluate(): InitialState | null {
    const o = this.options;
    const n = this.times.length;
    const s = this.samples;
    const half = n >> 1;
    const mean = new Float64Array(6);
    const meanA = new Float64Array(6);
    const meanB = new Float64Array(6);
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < 6; k++) {
        const value = s[6 * i + k];
        mean[k] += value / n;
        if (i < half) meanA[k] += value / half;
        else meanB[k] += value / (n - half);
      }
    }
    let gyroVar = 0;
    let accelVar = 0;
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < 3; k++) {
        gyroVar += (s[6 * i + k] - mean[k]) ** 2;
        accelVar += (s[6 * i + 3 + k] - mean[3 + k]) ** 2;
      }
    }
    gyroVar /= n - 1;
    accelVar /= n - 1;
    // Scatter that white sensor noise alone explains, summed over three axes.
    const rate = (n - 1) / ((this.times[n - 1] - this.times[0]) * 1e-9);
    const gyroNoiseVar = this.noise.gyroNoiseDensity ** 2 * rate;
    const accelNoiseVar = this.noise.accelNoiseDensity ** 2 * rate;
    const gyroScatter = Math.sqrt(Math.max(0, gyroVar - 3 * gyroNoiseVar));
    const accelScatter = Math.sqrt(Math.max(0, accelVar - 3 * accelNoiseVar));
    const gyroDrift = Math.hypot(meanB[0] - meanA[0], meanB[1] - meanA[1], meanB[2] - meanA[2]);
    const accelDrift = Math.hypot(meanB[3] - meanA[3], meanB[4] - meanA[4], meanB[5] - meanA[5]);
    const meanRate = Math.hypot(mean[0], mean[1], mean[2]);
    const force = Math.hypot(mean[3], mean[4], mean[5]);
    // The mean of a half window carries noise of its own; allow four sigma of it.
    const gyroDriftNoise = 4 * Math.sqrt((3 * gyroNoiseVar * 4) / n);
    const accelDriftNoise = 4 * Math.sqrt((3 * accelNoiseVar * 4) / n);

    if (gyroScatter > o.maxGyroScatter) {
      return this.refuse(`rotating: gyroscope scatter ${gyroScatter.toFixed(4)} rad/s`);
    }
    if (accelScatter > o.maxAccelScatter) {
      return this.refuse(`accelerating: accelerometer scatter ${accelScatter.toFixed(3)} m/s²`);
    }
    if (gyroDrift > o.maxGyroDrift + gyroDriftNoise) {
      return this.refuse(`rotation rate changing by ${gyroDrift.toFixed(4)} rad/s`);
    }
    if (accelDrift > o.maxAccelDrift + accelDriftNoise) {
      return this.refuse(`specific force changing by ${accelDrift.toFixed(3)} m/s²`);
    }
    if (meanRate > o.maxGyroBias) {
      return this.refuse(`turning steadily at ${meanRate.toFixed(4)} rad/s`);
    }
    if (Math.abs(force - this.gravity) > o.gravityTolerance) {
      return this.refuse(`mean specific force ${force.toFixed(3)} m/s² is not gravity`);
    }

    // "Up" in the IMU frame is along the mean specific force. With
    // R = Rx(pitch) Rz(roll) and zero yaw, Rᵀ e_y = (sin r cos p, cos r cos p, −sin p).
    const ux = mean[3] / force,
      uy = mean[4] / force,
      uz = mean[5] / force;
    const pitch = -Math.asin(Math.max(-1, Math.min(1, uz)));
    const roll = Math.atan2(ux, uy);
    const q = quat.fromYawPitchRoll(0, pitch, roll);

    // Covariance. With T = [e_y]× R / g, the tilt error is δθ = T (δba + n̄):
    // the accelerometer bias and the noise of the mean both look like tilt.
    const covariance = new Float64Array(IMU_DIM * IMU_DIM);
    const set = (i: number, j: number, value: number) => {
      covariance[i * IMU_DIM + j] = value;
      covariance[j * IMU_DIM + i] = value;
    };
    const baVar = o.accelBiasSigma ** 2;
    const tiltVar = Math.max(
      o.tiltSigma ** 2 + accelNoiseVar / n / (this.gravity * this.gravity),
      1e-14,
    );
    const R = rotationMatrix(q);
    // T = [e_y]× R / g: row 0 is R row 2, row 1 is zero, row 2 is −R row 0.
    const T = new Float64Array(9);
    for (let j = 0; j < 3; j++) {
      T[j] = R[6 + j] / this.gravity;
      T[6 + j] = -R[j] / this.gravity;
    }
    // T Tᵀ = diag(1, 0, 1) / g².
    set(THETA, THETA, baVar / this.gravity ** 2 + tiltVar);
    set(THETA + 1, THETA + 1, GAUGE_VARIANCE);
    set(THETA + 2, THETA + 2, baVar / this.gravity ** 2 + tiltVar);
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) set(THETA + i, BA + j, baVar * T[3 * i + j]);
    }
    const gyroBiasVar = o.gyroBiasSigma ** 2 + gyroNoiseVar / n;
    for (let i = 0; i < 3; i++) {
      set(POS + i, POS + i, GAUGE_VARIANCE);
      set(VEL + i, VEL + i, o.velocitySigma ** 2);
      set(BG + i, BG + i, gyroBiasVar);
      set(BA + i, BA + i, baVar);
    }
    this.failure = null;
    return {
      tNs: this.times[n - 1],
      q,
      gyroBias: new Float64Array([mean[0], mean[1], mean[2]]),
      covariance,
    };
  }

  private refuse(reason: string): null {
    this.failure = reason;
    return null;
  }
}

function rotationMatrix(q: Quat): Float64Array {
  const x = q[0],
    y = q[1],
    z = q[2],
    w = q[3];
  return new Float64Array([
    1 - 2 * (y * y + z * z),
    2 * (x * y - w * z),
    2 * (x * z + w * y),
    2 * (x * y + w * z),
    1 - 2 * (x * x + z * z),
    2 * (y * z - w * x),
    2 * (x * z - w * y),
    2 * (y * z + w * x),
    1 - 2 * (x * x + y * y),
  ]);
}
