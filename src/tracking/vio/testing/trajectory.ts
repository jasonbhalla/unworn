/**
 * An analytic head trajectory for testing the tracker.
 *
 * Position and the three head angles (yaw, pitch, roll) are each a sum of
 * sinusoids, switched on and off by smooth envelopes. Everything a perfect
 * inertial sensor would measure follows in closed form: velocity and
 * acceleration from the derivatives of position, angular velocity from the
 * angles and their rates. There is no numerical differentiation, so the
 * simulated IMU's "true" input is exact to rounding and any error left after
 * integrating it is the integrator's.
 *
 * The frame being moved is the IMU frame; the result is `worldFromImu`.
 */

import { GRAVITY, pose, quat, v3 } from '../../../math/index.js';
import type { Pose, Rng, Vec3 } from '../../../math/index.js';

/** One term of a channel: envelope(t) · amplitude · sin(2π · frequency · t + phase). */
export interface SineTerm {
  amplitude: number;
  /** Hertz. */
  frequency: number;
  /** Radians. */
  phase: number;
  /** The term is zero before this time and fades in over `ramp` seconds. Default 0. */
  start?: number;
  /** The term fades out over the `ramp` seconds before this time and is zero after. Default never. */
  end?: number;
  /** Fade time, seconds. Default 1. */
  ramp?: number;
}

export interface HeadTrajectoryOptions {
  /** Pose of the IMU at rest, before any term is switched on. */
  worldFromImuAtRest: Pose;
  /** Terms added to the rest position along world X, Y and Z, metres. */
  position: [SineTerm[], SineTerm[], SineTerm[]];
  /** Terms for yaw, pitch and roll, radians, added to the angles of the rest orientation. */
  angles: [SineTerm[], SineTerm[], SineTerm[]];
  /** Magnitude of gravity, m/s². Default standard gravity. */
  gravity?: number;
}

/** The true state of the IMU frame at one instant. */
export interface TrajectorySample {
  /** Seconds. */
  t: number;
  worldFromImu: Pose;
  /** Velocity of the IMU origin in the world, m/s. */
  velocity: Vec3;
  /** Acceleration of the IMU origin in the world, m/s². */
  acceleration: Vec3;
  /** Angular velocity in the IMU frame, rad/s: what a perfect gyroscope reads. */
  angularVelocity: Vec3;
  /** Specific force in the IMU frame, m/s²: what a perfect accelerometer reads. */
  specificForce: Vec3;
}

export function emptyTrajectorySample(): TrajectorySample {
  return {
    t: 0,
    worldFromImu: pose.identity(),
    velocity: v3.vec3(),
    acceleration: v3.vec3(),
    angularVelocity: v3.vec3(),
    specificForce: v3.vec3(),
  };
}

/** Options for `HeadTrajectory.natural`. */
export interface NaturalMotionOptions {
  /** The head is at rest for this long before it starts to move, seconds. Default 1. */
  stationarySeconds?: number;
  /** Where the IMU rests, world coordinates, metres. Default [0, 1.6, 0]. */
  restPosition?: ArrayLike<number>;
  /** Yaw, pitch and roll at rest, radians. Default [0, 0, 0]. */
  restAngles?: ArrayLike<number>;
  /** Scales how far and how fast the head travels. Default 1: about 0.7 m/s. */
  translationScale?: number;
  /** Scales how far the head turns. Default 1: typically 40°/s, peaks near 100°/s. */
  rotationScale?: number;
  /**
   * A burst of fast side-to-side looking: [start, end] in seconds and the peak
   * yaw rate it adds, rad/s. Default none.
   */
  fastRotation?: { start: number; end: number; peakRate: number };
}

export class HeadTrajectory {
  private readonly rest: Pose;
  private readonly restAngles: [number, number, number];
  private readonly position: [SineTerm[], SineTerm[], SineTerm[]];
  private readonly angles: [SineTerm[], SineTerm[], SineTerm[]];
  private readonly gravity: number;
  private readonly channel = new Float64Array(3);

  constructor(options: HeadTrajectoryOptions) {
    this.rest = pose.clone(options.worldFromImuAtRest);
    this.restAngles = quat.toYawPitchRoll(this.rest.q);
    this.position = options.position;
    this.angles = options.angles;
    this.gravity = options.gravity ?? GRAVITY;
  }

  /**
   * Motion typical of a person wearing a headset in a room: wandering over a
   * couple of metres while looking around, with slow and quick components on
   * every axis. The shape is fixed; the seed sets the phases, so different
   * seeds give different paths with the same statistics. With the default
   * scales the head stays within ±1.5 m (x), ±1.25 m (z) and ±0.13 m (height)
   * of its rest position.
   */
  static natural(rng: Rng, options: NaturalMotionOptions = {}): HeadTrajectory {
    const start = options.stationarySeconds ?? 1;
    const ts = options.translationScale ?? 1;
    const rs = options.rotationScale ?? 1;
    const phases = rng.fork('trajectory');
    const term = (amplitude: number, frequency: number): SineTerm => ({
      amplitude,
      frequency,
      phase: phases.range(0, 2 * Math.PI),
      start,
      ramp: 1.5,
    });
    const angles: [SineTerm[], SineTerm[], SineTerm[]] = [
      [term(1.0 * rs, 0.08), term(0.35 * rs, 0.29), term(0.1 * rs, 0.9)],
      [term(0.25 * rs, 0.13), term(0.12 * rs, 0.41), term(0.05 * rs, 1.1)],
      [term(0.08 * rs, 0.17), term(0.05 * rs, 0.53), term(0.02 * rs, 1.3)],
    ];
    if (options.fastRotation) {
      const { start: from, end: to, peakRate } = options.fastRotation;
      const frequency = 0.85;
      angles[0].push({
        amplitude: peakRate / (2 * Math.PI * frequency),
        frequency,
        phase: phases.range(0, 2 * Math.PI),
        start: from,
        end: to,
        ramp: Math.min(1, (to - from) / 3),
      });
    }
    const restAngles = options.restAngles ?? [0, 0, 0];
    return new HeadTrajectory({
      worldFromImuAtRest: pose.pose(
        options.restPosition ?? [0, 1.6, 0],
        quat.fromYawPitchRoll(restAngles[0], restAngles[1], restAngles[2]),
      ),
      position: [
        [term(1.0 * ts, 0.09), term(0.3 * ts, 0.31), term(0.08 * ts, 0.83)],
        [term(0.06 * ts, 0.21), term(0.04 * ts, 0.67), term(0.02 * ts, 1.7)],
        [term(0.8 * ts, 0.07), term(0.25 * ts, 0.27), term(0.08 * ts, 0.71)],
      ],
      angles,
    });
  }

  /** A head that never moves. */
  static stationary(worldFromImu: Pose): HeadTrajectory {
    return new HeadTrajectory({
      worldFromImuAtRest: worldFromImu,
      position: [[], [], []],
      angles: [[], [], []],
    });
  }

  /** The true state at time `t` seconds. */
  sample(t: number, out: TrajectorySample = emptyTrajectorySample()): TrajectorySample {
    out.t = t;
    const c = this.channel;
    for (let axis = 0; axis < 3; axis++) {
      evaluate(this.position[axis], t, c);
      out.worldFromImu.p[axis] = this.rest.p[axis] + c[0];
      out.velocity[axis] = c[1];
      out.acceleration[axis] = c[2];
    }
    evaluate(this.angles[0], t, c);
    const yaw = this.restAngles[0] + c[0];
    const yawRate = c[1];
    evaluate(this.angles[1], t, c);
    const pitch = this.restAngles[1] + c[0];
    const pitchRate = c[1];
    evaluate(this.angles[2], t, c);
    const roll = this.restAngles[2] + c[0];
    const rollRate = c[1];
    const q = quat.fromYawPitchRoll(yaw, pitch, roll, out.worldFromImu.q);

    // With R = Ry(yaw) Rx(pitch) Rz(roll), the angular velocity in the body
    // frame is  roll' ez + Rz(roll)ᵀ (pitch' ex + Rx(pitch)ᵀ yaw' ey).
    const cp = Math.cos(pitch),
      sp = Math.sin(pitch);
    const cr = Math.cos(roll),
      sr = Math.sin(roll);
    out.angularVelocity[0] = cr * pitchRate + sr * cp * yawRate;
    out.angularVelocity[1] = -sr * pitchRate + cr * cp * yawRate;
    out.angularVelocity[2] = rollRate - sp * yawRate;

    // Specific force: acceleration minus gravity, seen from the IMU frame.
    const f = out.specificForce;
    f[0] = out.acceleration[0];
    f[1] = out.acceleration[1] + this.gravity;
    f[2] = out.acceleration[2];
    quat.rotateInverse(q, f, f);
    return out;
  }

  /** Length of the path of the IMU origin between two times, by fine sampling, metres. */
  pathLength(from: number, to: number, step = 0.005): number {
    const sample = emptyTrajectorySample();
    let length = 0;
    // Simpson's rule on the speed.
    const n = Math.max(2, 2 * Math.ceil((to - from) / step / 2));
    const h = (to - from) / n;
    for (let i = 0; i <= n; i++) {
      const speed = v3.length(this.sample(from + i * h, sample).velocity);
      length += speed * (i === 0 || i === n ? 1 : i % 2 === 1 ? 4 : 2);
    }
    return (length * h) / 3;
  }
}

/**
 * A step from 0 to 1 with zero first and second derivatives at both ends:
 * writes [value, first derivative, second derivative] with respect to x.
 */
function smoothStep(x: number, out: Float64Array): void {
  if (x <= 0) {
    out[0] = 0;
    out[1] = 0;
    out[2] = 0;
  } else if (x >= 1) {
    out[0] = 1;
    out[1] = 0;
    out[2] = 0;
  } else {
    const x2 = x * x;
    out[0] = x2 * x * (10 + x * (-15 + 6 * x));
    out[1] = 30 * x2 * (1 - x) * (1 - x);
    out[2] = 60 * x * (1 - x) * (1 - 2 * x);
  }
}

const stepUp = new Float64Array(3);
const stepDown = new Float64Array(3);

/** Sum of the terms of one channel at time t: writes [value, rate, second derivative]. */
function evaluate(terms: SineTerm[], t: number, out: Float64Array): void {
  let value = 0;
  let rate = 0;
  let second = 0;
  for (const term of terms) {
    const ramp = term.ramp ?? 1;
    const start = term.start ?? 0;
    if (t <= start) continue;
    if (term.end !== undefined && t >= term.end) continue;
    // Envelope e(t) = up(t) · (1 − down(t)) and its first two derivatives.
    smoothStep((t - start) / ramp, stepUp);
    let e = stepUp[0];
    let e1 = stepUp[1] / ramp;
    let e2 = stepUp[2] / (ramp * ramp);
    if (term.end !== undefined) {
      smoothStep((t - (term.end - ramp)) / ramp, stepDown);
      const d = 1 - stepDown[0];
      const d1 = -stepDown[1] / ramp;
      const d2 = -stepDown[2] / (ramp * ramp);
      const product = e * d;
      const product1 = e1 * d + e * d1;
      const product2 = e2 * d + 2 * e1 * d1 + e * d2;
      e = product;
      e1 = product1;
      e2 = product2;
    }
    const w = 2 * Math.PI * term.frequency;
    const angle = w * t + term.phase;
    const s = term.amplitude * Math.sin(angle);
    const s1 = term.amplitude * w * Math.cos(angle);
    const s2 = -w * w * s;
    value += e * s;
    rate += e1 * s + e * s1;
    second += e2 * s + 2 * e1 * s1 + e * s2;
  }
  out[0] = value;
  out[1] = rate;
  out[2] = second;
}
