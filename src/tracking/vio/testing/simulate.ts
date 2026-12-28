/**
 * Turns a true trajectory into what the headset's sensors would report: IMU
 * samples and frames of tracked image features, in the order a tracker would
 * receive them.
 *
 * The feature tracker is emulated, not run: landmarks of the room are
 * projected through each camera, pixel noise is added, and a landmark keeps
 * its feature id for as long as some camera sees it without interruption,
 * as a real tracker would follow a corner until it leaves the image. The
 * image-processing front end (src/tracking/image) is tested separately.
 */

import { Rng, quat, v3 } from '../../../math/index.js';
import type { Pose } from '../../../math/index.js';
import { CONSUMER_MEMS_IMU, ImuSimulator } from '../../../sim/imu.js';
import type { ImuNoiseModel } from '../../../sim/imu.js';
import type { FeatureFrame, FeatureObservation, ImuSample, RigCamera } from '../../types.js';
import { isInImage } from '../../types.js';
import { emptyTrajectorySample } from './trajectory.js';
import type { HeadTrajectory } from './trajectory.js';

/** A span of simulated time, seconds. */
export interface TimeSpan {
  start: number;
  end: number;
}

export interface SimulationOptions {
  trajectory: HeadTrajectory;
  rig: RigCamera[];
  /** Landmark positions in the world, flat [x0, y0, z0, x1, ...]. */
  landmarks: Float64Array;
  /** Every random stream of the run is forked from this seed. */
  seed: number;
  /** Length of the run, seconds. */
  duration: number;
  /** IMU samples per second. Default 1000. */
  imuRate?: number;
  /** Camera frames per second. Default 30. */
  frameRate?: number;
  /** Noise of the inertial sensor. Default `CONSUMER_MEMS_IMU`. */
  imuNoise?: ImuNoiseModel;
  /** Biases at switch-on. Default zero. */
  initialGyroBias?: ArrayLike<number>;
  initialAccelBias?: ArrayLike<number>;
  /** Standard deviation of the noise on each pixel coordinate. Default 1. */
  pixelNoise?: number;
  /** The tracker follows about this many features in each camera. Default 150. */
  featuresPerCamera?: number;
  /** A feature frame is delivered this long after its exposure, seconds. Default 0. */
  frameLatency?: number;
  /** Features nearer than this or further than `maxRange` are not tracked, metres. Defaults 0.3 and 20. */
  minRange?: number;
  maxRange?: number;
  /** Features this close to the image border are lost, pixels. Default 4. */
  borderMargin?: number;
  /**
   * Spans in which each observation is, with the given probability, a
   * mismatch: displaced by 10 to 80 pixels in a random direction.
   */
  outliers?: (TimeSpan & { probability: number })[];
  /** Spans in which a camera (or, with 'all', every camera) sees nothing. */
  blackouts?: (TimeSpan & { camera: number | 'all' })[];
  /** Spans in which no feature frame is produced at all. */
  frameGaps?: TimeSpan[];
}

export type SimulationEvent =
  { kind: 'imu'; sample: ImuSample } | { kind: 'frame'; frame: FeatureFrame };

const inSpan = (spans: TimeSpan[] | undefined, t: number): boolean =>
  spans !== undefined && spans.some((s) => t >= s.start && t < s.end);

/**
 * Simulates the sensors along a trajectory. `events()` yields IMU samples and
 * feature frames in delivery order; the true biases of the IMU can be read at
 * any point for evaluation.
 */
export class SensorSimulation {
  readonly options: SimulationOptions;
  readonly imu: ImuSimulator;
  readonly imuPeriodNs: number;
  readonly framePeriodNs: number;

  private readonly pixelRng: Rng;
  private readonly selectRng: Rng;
  private readonly outlierRng: Rng;
  /** landmark index → feature id, for the landmarks being tracked. */
  private readonly tracked = new Map<number, number>();
  private nextFeatureId = 1;
  private readonly truth = emptyTrajectorySample();

  constructor(options: SimulationOptions) {
    this.options = options;
    const rng = new Rng(options.seed);
    const imuRate = options.imuRate ?? 1000;
    this.imuPeriodNs = Math.round(1e9 / imuRate);
    this.framePeriodNs = 1e9 / (options.frameRate ?? 30);
    this.imu = new ImuSimulator(options.imuNoise ?? CONSUMER_MEMS_IMU, imuRate, rng.fork('imu'), {
      initialGyroBias: options.initialGyroBias,
      initialAccelBias: options.initialAccelBias,
    });
    this.pixelRng = rng.fork('pixels');
    this.selectRng = rng.fork('selection');
    this.outlierRng = rng.fork('outliers');
  }

  /**
   * IMU samples and feature frames in the order they reach the tracker: by
   * time, with each frame held back by `frameLatency` after its exposure. An
   * IMU sample and a frame delivery at the same instant arrive IMU first.
   */
  *events(): Generator<SimulationEvent> {
    const { trajectory, duration } = this.options;
    const latencyNs = Math.round((this.options.frameLatency ?? 0) * 1e9);
    const endNs = Math.round(duration * 1e9);
    let frameIndex = 0;
    let frameNs = 0;
    for (let tNs = 0; tNs <= endNs; tNs += this.imuPeriodNs) {
      // Frames whose delivery time has passed go out before this IMU sample.
      while (frameNs + latencyNs < tNs && frameNs <= endNs) {
        const frame = this.frameAt(frameNs);
        if (frame) yield { kind: 'frame', frame };
        frameIndex++;
        frameNs = Math.round(frameIndex * this.framePeriodNs);
      }
      const truth = trajectory.sample(tNs * 1e-9, this.truth);
      const sample = this.imu.measure(tNs, truth.angularVelocity, truth.specificForce);
      yield { kind: 'imu', sample };
    }
  }

  /** The feature frame exposed at `tNs`, or null inside a frame gap. */
  private frameAt(tNs: number): FeatureFrame | null {
    const o = this.options;
    const t = tNs * 1e-9;
    if (inSpan(o.frameGaps, t)) {
      // With no images the tracker loses every feature it was following.
      this.tracked.clear();
      return null;
    }
    const { rig, landmarks } = o;
    const worldFromImu = o.trajectory.sample(t, this.truth).worldFromImu;
    const count = landmarks.length / 3;
    const minRange = o.minRange ?? 0.3;
    const maxRange = o.maxRange ?? 20;
    const margin = o.borderMargin ?? 4;
    const target = o.featuresPerCamera ?? 150;

    // Which cameras are dark, and the true pixel of every landmark in every other camera.
    const dark = rig.map((_, c) =>
      (o.blackouts ?? []).some(
        (b) => t >= b.start && t < b.end && (b.camera === 'all' || b.camera === c),
      ),
    );
    const worldFromCamera = rig.map((camera) => composePose(worldFromImu, camera.imuFromCamera));
    const pixels = rig.map(() => new Float64Array(2 * count));
    const visible = rig.map(() => new Uint8Array(count));
    const point = v3.vec3();
    const uv = new Float64Array(2);
    for (let c = 0; c < rig.length; c++) {
      if (dark[c]) continue;
      const { p, q } = worldFromCamera[c];
      const model = rig[c].model;
      for (let i = 0; i < count; i++) {
        point[0] = landmarks[3 * i] - p[0];
        point[1] = landmarks[3 * i + 1] - p[1];
        point[2] = landmarks[3 * i + 2] - p[2];
        const range = v3.length(point);
        if (range < minRange || range > maxRange) continue;
        quat.rotateInverse(q, point, point);
        if (!model.project(point, uv) || !isInImage(model, uv[0], uv[1], margin)) continue;
        pixels[c][2 * i] = uv[0];
        pixels[c][2 * i + 1] = uv[1];
        visible[c][i] = 1;
      }
    }

    // Tracks end when no camera sees the landmark any more.
    for (const landmark of this.tracked.keys()) {
      let seen = false;
      for (let c = 0; c < rig.length && !seen; c++) seen = visible[c][landmark] === 1;
      if (!seen) this.tracked.delete(landmark);
    }
    // Each camera that has room starts tracks on landmarks it can see.
    for (let c = 0; c < rig.length; c++) {
      if (dark[c]) continue;
      let have = 0;
      for (const landmark of this.tracked.keys()) have += visible[c][landmark];
      if (have >= target) continue;
      const candidates: number[] = [];
      for (let i = 0; i < count; i++) {
        if (visible[c][i] === 1 && !this.tracked.has(i)) candidates.push(i);
      }
      // A partial Fisher–Yates shuffle picks the newcomers without bias.
      for (let k = 0; k < candidates.length && have < target; k++, have++) {
        const j = k + this.selectRng.int(candidates.length - k);
        const chosen = candidates[j];
        candidates[j] = candidates[k];
        this.tracked.set(chosen, this.nextFeatureId++);
      }
    }

    const sigma = o.pixelNoise ?? 1;
    const outlierSpan = (o.outliers ?? []).find((s) => t >= s.start && t < s.end);
    const observations: FeatureObservation[] = [];
    for (const [landmark, id] of this.tracked) {
      for (let c = 0; c < rig.length; c++) {
        if (visible[c][landmark] !== 1) continue;
        let u = pixels[c][2 * landmark] + this.pixelRng.normal(0, sigma);
        let v = pixels[c][2 * landmark + 1] + this.pixelRng.normal(0, sigma);
        if (outlierSpan && this.outlierRng.float() < outlierSpan.probability) {
          const distance = this.outlierRng.range(10, 80);
          const direction = this.outlierRng.range(0, 2 * Math.PI);
          u += distance * Math.cos(direction);
          v += distance * Math.sin(direction);
        }
        if (!isInImage(rig[c].model, u, v)) continue;
        observations.push({ id, camera: c, u, v });
      }
    }
    return { tNs, observations };
  }
}

function composePose(aFromB: Pose, bFromC: Pose): Pose {
  const p = quat.rotate(aFromB.q, bFromC.p);
  v3.add(p, aFromB.p, p);
  return { p, q: quat.normalize(quat.mul(aFromB.q, bFromC.q)) };
}
