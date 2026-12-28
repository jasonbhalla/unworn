/**
 * The simulated inertial sensor: a three-axis gyroscope and accelerometer with
 * the two error terms that matter to a tracker, white noise and a bias that
 * wanders.
 *
 * The standard continuous-time model (the one behind the Allan-variance
 * figures on a datasheet) is, for each axis of each sensor,
 *
 *     measured(t) = true(t) + bias(t) + n(t),      d bias / dt = w(t)
 *
 * where n and w are white with power spectral densities σ_n² and σ_w². Sampled
 * at f hertz with period Δt = 1/f, and with the sensor's own low-pass filter
 * matched to that rate, this becomes
 *
 *     measured_k = true_k + bias_k + N(0, σ_n² f)
 *     bias_k+1   = bias_k + N(0, σ_w² Δt)
 *
 * which is what `ImuSimulator` generates. Scale-factor error, axis
 * misalignment, temperature and vibration rectification are not modelled.
 *
 * Reference: IEEE Std 952-1997 (Allan variance and the noise terms of
 * inertial sensors); N. Trawny and S. I. Roumeliotis, "Indirect Kalman filter
 * for 3D attitude estimation", University of Minnesota TR 2005-002, for the
 * discretisation.
 */

import { v3 } from '../math/index.js';
import type { Rng, Vec3, Vec3Like } from '../math/index.js';
import type { ImuNoiseModel, ImuSample } from '../tracking/types.js';

export type { ImuNoiseModel };

/**
 * A consumer MEMS inertial sensor of the class built into headsets and phones.
 *
 * The figures are the noise parameters published with the EuRoC MAV dataset
 * for its MEMS IMU (an Analog Devices ADIS16448; M. Burri et al., "The EuRoC
 * micro aerial vehicle datasets", IJRR 35(10), 2016), rounded: a usual
 * reference setting for visual-inertial odometry. In more familiar units:
 * gyroscope noise about 0.01 °/s/√Hz, accelerometer noise about 200 µg/√Hz.
 * The white-noise terms are of the order of the noise densities on the
 * datasheets of current six-axis parts; the bias random walks come from
 * Allan-variance analysis, which datasheets rarely give, and are deliberately
 * not optimistic. Replace them with measured values when modelling a specific
 * device.
 */
export const CONSUMER_MEMS_IMU: Readonly<ImuNoiseModel> = Object.freeze({
  gyroNoiseDensity: 1.7e-4,
  gyroBiasRandomWalk: 2e-5,
  accelNoiseDensity: 2e-3,
  accelBiasRandomWalk: 3e-3,
});

/** A perfect sensor: for tests and for isolating other error sources. */
export const NOISELESS_IMU: Readonly<ImuNoiseModel> = Object.freeze({
  gyroNoiseDensity: 0,
  gyroBiasRandomWalk: 0,
  accelNoiseDensity: 0,
  accelBiasRandomWalk: 0,
});

export interface ImuSimulatorOptions {
  /** Gyroscope bias at switch-on, rad/s. Default zero. */
  initialGyroBias?: Vec3Like;
  /** Accelerometer bias at switch-on, m/s². Default zero. */
  initialAccelBias?: Vec3Like;
}

export class ImuSimulator {
  readonly noise: Readonly<ImuNoiseModel>;
  readonly sampleRateHz: number;

  private readonly gyroNoise: Rng;
  private readonly accelNoise: Rng;
  private readonly gyroWalk: Rng;
  private readonly accelWalk: Rng;
  private readonly gyroBias: Vec3;
  private readonly accelBias: Vec3;
  /** Standard deviation of the white noise on one sample. */
  private readonly gyroSigma: number;
  private readonly accelSigma: number;
  private lastTNs: number | null = null;

  /**
   * @param noise the sensor's noise densities
   * @param sampleRateHz the rate at which `measure` will be called; it sets
   *   the bandwidth, and so the variance, of the white noise on each sample
   * @param rng source of randomness; four independent streams are forked from it
   */
  constructor(
    noise: ImuNoiseModel,
    sampleRateHz: number,
    rng: Rng,
    options: ImuSimulatorOptions = {},
  ) {
    if (!(sampleRateHz > 0)) throw new Error('ImuSimulator: sample rate must be positive');
    this.noise = { ...noise };
    this.sampleRateHz = sampleRateHz;
    this.gyroNoise = rng.fork('imu.gyro.noise');
    this.accelNoise = rng.fork('imu.accel.noise');
    this.gyroWalk = rng.fork('imu.gyro.bias');
    this.accelWalk = rng.fork('imu.accel.bias');
    this.gyroBias = v3.clone(options.initialGyroBias ?? [0, 0, 0]);
    this.accelBias = v3.clone(options.initialAccelBias ?? [0, 0, 0]);
    this.gyroSigma = noise.gyroNoiseDensity * Math.sqrt(sampleRateHz);
    this.accelSigma = noise.accelNoiseDensity * Math.sqrt(sampleRateHz);
  }

  /** The gyroscope's present bias, rad/s. Ground truth: for evaluation only. */
  get trueGyroBias(): Readonly<Vec3> {
    return this.gyroBias;
  }

  /** The accelerometer's present bias, m/s². Ground truth: for evaluation only. */
  get trueAccelBias(): Readonly<Vec3> {
    return this.accelBias;
  }

  /**
   * What the sensor reports at time `tNs`, given the true angular velocity
   * (rad/s) and the true specific force (m/s², acceleration minus gravity),
   * both expressed in the IMU frame. Call with increasing times. The biases
   * take one random-walk step for the time elapsed since the previous call.
   */
  measure(
    tNs: number,
    trueAngularVelocityImu: Vec3Like,
    trueSpecificForceImu: Vec3Like,
    out: ImuSample = { tNs: 0, gyro: v3.vec3(), accel: v3.vec3() },
  ): ImuSample {
    if (this.lastTNs !== null) {
      const dt = Math.max(0, (tNs - this.lastTNs) * 1e-9);
      const gyroStep = this.noise.gyroBiasRandomWalk * Math.sqrt(dt);
      const accelStep = this.noise.accelBiasRandomWalk * Math.sqrt(dt);
      for (let i = 0; i < 3; i++) {
        // The generators are advanced even when a density is zero, so that
        // switching one error term off does not change the others' samples.
        this.gyroBias[i] += gyroStep * this.gyroWalk.normal();
        this.accelBias[i] += accelStep * this.accelWalk.normal();
      }
    }
    this.lastTNs = tNs;
    out.tNs = tNs;
    for (let i = 0; i < 3; i++) {
      out.gyro[i] =
        trueAngularVelocityImu[i] + this.gyroBias[i] + this.gyroSigma * this.gyroNoise.normal();
      out.accel[i] =
        trueSpecificForceImu[i] + this.accelBias[i] + this.accelSigma * this.accelNoise.normal();
    }
    return out;
  }
}
