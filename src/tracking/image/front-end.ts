/**
 * The image front end as a headset runs it: camera pictures and gyroscope
 * samples in, feature frames for the filter out.
 *
 * `FeatureTracker` does the work on the pictures. What it needs besides them
 * is how the rig turned between one exposure and the next, which tells it
 * where to look for each feature and makes outlier rejection a two-point
 * problem. `ImageFrontEnd` keeps the gyroscope's recent samples and integrates
 * them over exactly that interval.
 *
 * It is given what a device has: pictures, inertial samples and the
 * calibration. Nothing here knows where the cameras really are.
 */

import { quat } from '../../math/index.js';
import type { Quat, Vec3Like } from '../../math/index.js';
import type { FeatureFrame, GrayImage, ImuSample, RigCamera } from '../types.js';
import { FeatureTracker, type FeatureTrackerConfig } from './feature-tracker.js';

/** The pictures of one synchronised exposure of the rig, one for each camera. */
export interface CameraImages {
  /** The middle of the exposure, integer nanoseconds. */
  tNs: number;
  images: readonly GrayImage[];
}

export interface ImageFrontEndConfig extends Omit<FeatureTrackerConfig, 'cameras'> {
  /** The cameras of the rig, as calibrated. Pictures are given in this order. */
  cameras: RigCamera[];
  /**
   * Gyroscope samples kept, which must reach back over the time between two
   * exposures and the delay of the pictures. Default 512: half a second at
   * 1000 Hz.
   */
  gyroHistory?: number;
}

/**
 * Pairs of cameras that look nearly the same way from different places, and so
 * see the same things: the pairs between which features are matched when a
 * configuration names none. Two cameras pair up when their optical axes are
 * within 30° of each other.
 */
export function overlappingPairs(cameras: readonly RigCamera[]): [number, number][] {
  const pairs: [number, number][] = [];
  const axis = (c: RigCamera) => quat.rotate(c.imuFromCamera.q, [0, 0, -1]);
  for (let a = 0; a < cameras.length; a++) {
    for (let b = a + 1; b < cameras.length; b++) {
      const p = axis(cameras[a]),
        q = axis(cameras[b]);
      if (p[0] * q[0] + p[1] * q[1] + p[2] * q[2] > Math.cos(Math.PI / 6)) pairs.push([a, b]);
    }
  }
  return pairs;
}

/**
 * The gyroscope's recent samples, and the rotation they add up to between two
 * moments.
 *
 * The angular velocity is taken to vary linearly between samples, and to be
 * constant over each piece of the interval at its value in the middle of the
 * piece (the midpoint rule): each piece contributes the rotation exp(ω Δt),
 * and the pieces are multiplied in order. At 1000 Hz and the rates of a head
 * the error of this is far below what a camera can see.
 */
export class GyroIntegrator {
  private readonly t: Float64Array;
  private readonly w: Float64Array;
  private count = 0;
  private readonly step = quat.quat();
  private readonly rotVec = new Float64Array(3);

  constructor(private readonly capacity = 512) {
    this.t = new Float64Array(capacity);
    this.w = new Float64Array(capacity * 3);
  }

  /** Take in one sample. A sample that is not later than the last, or not finite, is ignored. */
  add(tNs: number, gyro: Vec3Like): void {
    if (this.count > 0 && !(tNs > this.t[(this.count - 1) % this.capacity])) return;
    if (!Number.isFinite(gyro[0] + gyro[1] + gyro[2])) return;
    const i = this.count % this.capacity;
    this.t[i] = tNs;
    this.w[i * 3] = gyro[0];
    this.w[i * 3 + 1] = gyro[1];
    this.w[i * 3 + 2] = gyro[2];
    this.count++;
  }

  /**
   * The rotation of the sensor between `fromNs` and `toNs` as a quaternion
   * that maps vectors in the sensor's frame at `toNs` to its frame at
   * `fromNs`. `bias` is subtracted from every sample. Returns null if the
   * samples kept do not span the interval.
   */
  rotationBetween(
    fromNs: number,
    toNs: number,
    bias?: Vec3Like,
    out: Quat = quat.quat(),
  ): Quat | null {
    const n = Math.min(this.count, this.capacity);
    if (n < 2 || !(toNs > fromNs)) return null;
    const first = this.count - n;
    const at = (k: number) => (first + k) % this.capacity;
    if (this.t[at(0)] > fromNs || this.t[at(n - 1)] < toNs) return null;
    const bx = bias?.[0] ?? 0,
      by = bias?.[1] ?? 0,
      bz = bias?.[2] ?? 0;
    quat.identity(out);
    const { t, w, rotVec, step } = this;
    for (let k = 0; k + 1 < n; k++) {
      const i0 = at(k),
        i1 = at(k + 1);
      const t0 = t[i0],
        t1 = t[i1];
      if (t1 <= fromNs) continue;
      if (t0 >= toNs) break;
      // The part of this pair of samples that lies inside the interval.
      const a = Math.max(t0, fromNs),
        b = Math.min(t1, toNs);
      const mid = ((a + b) / 2 - t0) / (t1 - t0);
      const dt = (b - a) * 1e-9;
      rotVec[0] = (w[i0 * 3] + (w[i1 * 3] - w[i0 * 3]) * mid - bx) * dt;
      rotVec[1] = (w[i0 * 3 + 1] + (w[i1 * 3 + 1] - w[i0 * 3 + 1]) * mid - by) * dt;
      rotVec[2] = (w[i0 * 3 + 2] + (w[i1 * 3 + 2] - w[i0 * 3 + 2]) * mid - bz) * dt;
      quat.mul(out, quat.fromRotVec(rotVec, step), out);
    }
    return quat.normalize(out, out);
  }
}

export class ImageFrontEnd {
  /** The feature tracker, for its features, counters and timings. */
  readonly tracker: FeatureTracker;
  /** The features of the last exposure processed, as handed to the filter. */
  lastFrame: FeatureFrame | null = null;
  /** The pictures of the last exposure processed: valid for as long as their owner keeps them. */
  lastImages: CameraImages | null = null;
  /** True if the gyroscope gave the rotation leading up to the last exposure processed. */
  hadRotation = false;

  private readonly gyro: GyroIntegrator;
  private readonly rotation = quat.quat();
  private lastTNs: number | null = null;

  constructor(config: ImageFrontEndConfig) {
    const { gyroHistory, ...tracker } = config;
    this.tracker = new FeatureTracker({
      ...tracker,
      stereoPairs: tracker.stereoPairs ?? overlappingPairs(config.cameras),
    });
    this.gyro = new GyroIntegrator(gyroHistory);
  }

  /** Take in one inertial sample. Give every sample, in order, before the pictures it precedes. */
  addImu(sample: ImuSample): void {
    this.gyro.add(sample.tNs, sample.gyro);
  }

  /**
   * Find and follow features in the pictures of one exposure. `gyroBias` is
   * the best estimate of the gyroscope's bias, if there is one (the filter's).
   * Exposures must be given in order of time.
   *
   * Features keep their ids for as long as they are followed, and an id is
   * never given to a second point: the tracker is never reset.
   */
  process(exposure: CameraImages, gyroBias?: Vec3Like): FeatureFrame {
    const rotation =
      this.lastTNs === null
        ? null
        : this.gyro.rotationBetween(this.lastTNs, exposure.tNs, gyroBias, this.rotation);
    this.hadRotation = rotation !== null;
    const frame = this.tracker.process(
      exposure.tNs,
      exposure.images as GrayImage[],
      rotation ?? undefined,
    );
    this.lastTNs = exposure.tNs;
    this.lastFrame = frame;
    this.lastImages = exposure;
    return frame;
  }
}
