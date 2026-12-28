/**
 * The headset's tracking sensors, simulated: an inertial sensor on the
 * wearer's head and the tracking cameras, on the device's own timing.
 *
 * This is the simulator's side of the line between truth and estimate. It
 * knows where the head really is, and turns that into what the hardware would
 * deliver: an inertial sample every millisecond, and thirty times a second a
 * frame of camera features, which arrives a little after its exposure. The
 * head tracker is handed that output and the device's calibration, and
 * nothing else.
 *
 * The camera features are produced by `EmulatedFrontEnd`, which projects the
 * room's landmarks instead of finding corners in rendered images
 * (`features: 'emulated'`).
 */

import type { DeviceProfile } from '../display/profile.js';
import { pose, v3 } from '../math/index.js';
import type { Pose } from '../math/index.js';
import type { CameraModel, FeatureFrame, ImuNoiseModel, ImuSample } from '../tracking/types.js';
import { FisheyeCamera, PinholeCamera } from './camera-model.js';
import { NS_PER_MS } from './clock.js';
import { EmulatedFrontEnd, type EmulatedFrontEndOptions } from './emulated-front-end.js';
import { HeadImu } from './head-imu.js';
import type { Wearer } from './wearer.js';
import type { World } from './world.js';

/** What the device knows about its own sensors from the factory. */
export interface TrackingCalibration {
  /** Where the inertial sensor is in the head's frame. */
  headFromImu: Pose;
  imuNoise: ImuNoiseModel;
  cameras: { model: CameraModel; headFromCamera: Pose }[];
  /** Standard deviation of the error in a feature's pixel position. */
  pixelNoise: number;
}

export interface TrackingSensorsOptions {
  seed?: number;
  /** Biases of the inertial sensor at switch-on. Defaults: a typical part, 0.02 rad/s and 0.05 m/s². */
  initialGyroBias?: [number, number, number];
  initialAccelBias?: [number, number, number];
  /** Settings for the emulated front end, such as the number of features or the pixel noise. */
  frontEnd?: Partial<Omit<EmulatedFrontEndOptions, 'world' | 'cameras'>>;
}

export class TrackingSensors {
  readonly calibration: TrackingCalibration;
  /** How camera features are produced: projected from the room's landmarks, not found in images. */
  readonly features = 'emulated' as const;
  /** The inertial sample of the present step. */
  readonly imu: ImuSample = { tNs: 0, gyro: v3.vec3(), accel: v3.vec3() };
  /** Camera frames whose features arrived at the present step: usually none, sometimes one. */
  arrived: FeatureFrame[] = [];
  /** The features of the latest exposure, for drawing. */
  lastExposure: FeatureFrame | null = null;

  /** The simulated parts, for inspection: their true biases, the landmarks being followed. */
  readonly headImu: HeadImu;
  readonly frontEnd: EmulatedFrontEnd;

  private readonly framePeriodNs: number;
  private readonly latencyNs: number;
  private nextExposureNs = 0;
  private readonly inFlight: FeatureFrame[] = [];

  constructor(
    private readonly wearer: Wearer,
    world: World,
    profile: DeviceProfile,
    options: TrackingSensorsOptions = {},
  ) {
    const t = profile.tracking;
    const seed = options.seed ?? 1;
    const headFromImu = pose.pose(t.imu.position, t.imu.orientation);
    const cameras = t.cameras.map((c) => ({
      model:
        c.lens === 'fisheye'
          ? FisheyeCamera.fromFov(c.width, c.height, c.fov)
          : PinholeCamera.fromFov(c.width, c.height, c.fov),
      headFromCamera: pose.pose(c.position, c.orientation),
    }));
    this.headImu = new HeadImu(wearer, {
      headFromImu,
      noise: t.imu.noise,
      seed: `imu ${seed}`,
      initialGyroBias: options.initialGyroBias ?? [0.012, -0.015, 0.008],
      initialAccelBias: options.initialAccelBias ?? [0.03, -0.035, 0.02],
    });
    this.frontEnd = new EmulatedFrontEnd({ world, cameras, seed, ...options.frontEnd });
    this.calibration = {
      headFromImu,
      imuNoise: t.imu.noise,
      cameras,
      pixelNoise: options.frontEnd?.pixelNoise ?? 0.7,
    };
    this.framePeriodNs = 1e9 / t.rateHz;
    this.latencyNs = Math.round(t.latencyMs * NS_PER_MS);
  }

  /** Advance to the present, after the wearer has moved: once for each of its steps. */
  step(nowNs: number): void {
    this.headImu.read(this.imu);
    if (nowNs >= this.nextExposureNs) {
      // The cameras expose now; their features come out of the pipeline a little later.
      const frame = this.frontEnd.observe(nowNs, this.wearer.kinematics.worldFromHead);
      this.lastExposure = frame;
      this.inFlight.push(frame);
      while (this.nextExposureNs <= nowNs) this.nextExposureNs += this.framePeriodNs;
    }
    this.arrived = [];
    while (this.inFlight.length > 0 && this.inFlight[0].tNs + this.latencyNs <= nowNs) {
      this.arrived.push(this.inFlight.shift()!);
    }
  }

  /** Where the inertial sensor truly is. For measurement, and for placing a demo's content. */
  trueImuPose(tNs: number, out?: Pose): Pose {
    return this.headImu.truePoseAt(tNs, out);
  }
}
