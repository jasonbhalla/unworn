/**
 * The headset's inertial sensor, riding on the wearer's head.
 *
 * Turns the true motion of the head into what a gyroscope and an accelerometer
 * mounted at a given place in the headset would report: the angular velocity
 * and the specific force (acceleration minus gravity) at the sensor, in the
 * sensor's own frame, with the sensor's noise and wandering biases added by
 * `ImuSimulator`.
 *
 * The true rates are taken from the wearer's poses one step before and one
 * step after the present, by central differences of the sensor's own pose, so
 * that they are exactly consistent with the poses: integrating a noise-free
 * sensor's readings reproduces the head's path. The sensor does not sit at the
 * centre of rotation, and the differences of its own position include the
 * forces that come from that: the pull toward the neck as the head turns, and
 * the push as it speeds up.
 */

import { pose, quat, Rng, v3 } from '../math/index.js';
import type { Pose, Vec3Like } from '../math/index.js';
import type { ImuNoiseModel, ImuSample } from '../tracking/types.js';
import { NS_PER_MS } from './clock.js';
import { ImuSimulator } from './imu.js';
import type { Wearer } from './wearer.js';

/** Standard gravity, m/s². The world's gravity is this much along −Y. */
export const STANDARD_GRAVITY = 9.80665;

const STEP_NS = NS_PER_MS;
const STEP_S = 1e-3;

export interface HeadImuOptions {
  /** Where the sensor is in the head's frame. Default: at the head's origin, axes aligned. */
  headFromImu?: Pose;
  noise: ImuNoiseModel;
  /** Seed for the sensor's noise. */
  seed?: number | string;
  /** Biases at switch-on. Default zero. */
  initialGyroBias?: Vec3Like;
  initialAccelBias?: Vec3Like;
}

export class HeadImu {
  readonly headFromImu: Pose;
  /** The noise generator. Its true biases can be read from it, for evaluation only. */
  readonly sensor: ImuSimulator;
  /** Samples a second: one for each step of the wearer. */
  readonly rateHz = 1000;

  private readonly before = pose.identity();
  private readonly now = pose.identity();
  private readonly after = pose.identity();
  private readonly head = pose.identity();
  private readonly trueRate = v3.vec3();
  private readonly trueForce = v3.vec3();
  private readonly relative = quat.identity();
  private readonly inverse = quat.identity();

  constructor(
    private readonly wearer: Wearer,
    options: HeadImuOptions,
  ) {
    this.headFromImu = options.headFromImu ? pose.clone(options.headFromImu) : pose.identity();
    this.sensor = new ImuSimulator(options.noise, this.rateHz, new Rng(options.seed ?? 1), {
      initialGyroBias: options.initialGyroBias,
      initialAccelBias: options.initialAccelBias,
    });
  }

  /** The true pose of the sensor in the world at a time near the present. For evaluation only. */
  truePoseAt(tNs: number, out: Pose = pose.identity()): Pose {
    return pose.compose(this.wearer.poseAt(tNs, this.head), this.headFromImu, out);
  }

  /**
   * The sensor's reading for the wearer's present step. Call it once for each
   * step of the wearer, in order: the biases wander with each call.
   */
  read(out?: ImuSample): ImuSample {
    const t = this.wearer.tNs;
    const a = this.truePoseAt(t - STEP_NS, this.before);
    const b = this.truePoseAt(t, this.now);
    const c = this.truePoseAt(t + STEP_NS, this.after);

    // Angular velocity in the sensor's frame: the turn from the step before to the step after.
    quat.mul(quat.conj(a.q, this.inverse), c.q, this.relative);
    quat.toRotVec(this.relative, this.trueRate);
    v3.scale(this.trueRate, 1 / (2 * STEP_S), this.trueRate);

    // Specific force: the sensor's acceleration less gravity, turned into its frame.
    const f = this.trueForce;
    for (let k = 0; k < 3; k++) f[k] = (a.p[k] - 2 * b.p[k] + c.p[k]) / (STEP_S * STEP_S);
    f[1] += STANDARD_GRAVITY;
    quat.rotateInverse(b.q, f, f);

    return this.sensor.measure(t, this.trueRate, f, out);
  }
}
