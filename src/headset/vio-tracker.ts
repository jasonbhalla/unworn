/**
 * The headset's own head tracker: visual-inertial odometry running on the
 * device's sensors.
 *
 * Every millisecond it is handed an inertial sample; thirty times a second,
 * a little after each exposure, the features found in the tracking cameras'
 * images. All of it goes into the filter in `src/tracking/vio`, which answers
 * the one question the rest of the runtime asks: where is the head, and where
 * will it be when the next frame is shown?
 *
 * It sees sensor output and the device's calibration, never the wearer's true
 * pose. Its frame of reference is its own: the origin is where the inertial
 * sensor was when tracking started, level with gravity, with no knowledge of
 * which way the room faces. `placeInWorld` lets whoever runs the simulation
 * line that frame up with the room once, so that a demo can pin content to a
 * place in the room (a real app does that by putting content where the wearer
 * points). After that moment the tracker is on its own, and its drift shows.
 */

import { pose, quat, v3 } from '../math/index.js';
import type { Pose } from '../math/index.js';
import type {
  CameraModel,
  FeatureFrame,
  ImuNoiseModel,
  ImuSample,
  RigCamera,
} from '../tracking/types.js';
import { Vio, emptyVioState } from '../tracking/vio/index.js';
import type { FrameReport, VioConfig } from '../tracking/vio/index.js';
import type { HeadTracker } from './tracker.js';

/** What the tracker is given: the device's calibration and its sensors' output at each step. */
export interface TrackingSensorFeed {
  readonly calibration: {
    headFromImu: Pose;
    imuNoise: ImuNoiseModel;
    cameras: { model: CameraModel; headFromCamera: Pose }[];
    pixelNoise: number;
  };
  /** The inertial sample of the present step. */
  readonly imu: ImuSample;
  /** Camera frames whose features arrived at the present step. */
  readonly arrived: readonly FeatureFrame[];
  /** How the camera features are produced, if not by a feature tracker on real images. */
  readonly features?: string;
}

export interface VioHeadTrackerOptions {
  /** Settings for the filter. */
  vio?: Partial<Omit<VioConfig, 'cameras' | 'imuNoise'>>;
}

export class VioHeadTracker implements HeadTracker {
  readonly name = 'visual-inertial odometry';
  readonly standIn = false;
  readonly worldFromLocal = pose.identity();
  floorY = 0;

  readonly vio: Vio;
  /** The report of the last camera frame the filter took in. */
  lastFrame: FrameReport | null = null;
  /** True once `placeInWorld` has lined the tracker's frame up with the room. */
  placed = false;

  private readonly imuFromHead: Pose;
  private readonly state = emptyVioState();

  constructor(
    private readonly sensors: TrackingSensorFeed,
    options: VioHeadTrackerOptions = {},
  ) {
    const c = sensors.calibration;
    this.imuFromHead = pose.inverse(c.headFromImu);
    const rig: RigCamera[] = c.cameras.map((camera) => ({
      model: camera.model,
      imuFromCamera: pose.compose(this.imuFromHead, camera.headFromCamera),
    }));
    this.vio = new Vio({
      cameras: rig,
      imuNoise: c.imuNoise,
      pixelNoise: Math.max(0.5, c.pixelNoise),
      ...options.vio,
    });
  }

  /** How the camera features it is given are produced: `'emulated'` until images are processed. */
  get features(): string {
    return this.sensors.features ?? 'images';
  }

  /** True once the tracker has a pose to give. It needs half a second of stillness to start. */
  get tracking(): boolean {
    return this.vio.initialized;
  }

  /** Why the tracker has not started, when it has tried and could not. */
  get waitingFor(): string | null {
    return this.tracking ? null : this.vio.diagnostics().initFailure;
  }

  /** Take in what the sensors delivered at this step. */
  step(_nowNs: number): void {
    this.vio.addImu(this.sensors.imu);
    for (const frame of this.sensors.arrived) {
      const report = this.vio.addFeatureFrame(frame);
      if (report.status === 'processed') this.lastFrame = report;
    }
  }

  /**
   * Line the tracker's frame up with the room: a turn about the vertical and a
   * shift, so that where the tracker says the inertial sensor is now is where
   * `trueWorldFromImu` says it is. This is knowledge the tracker does not
   * have. The simulation supplies it once, when tracking starts, to give demo
   * content a place in the room; the tracker's estimate stays its own.
   */
  placeInWorld(trueWorldFromImu: Pose): void {
    const estimate = this.vio.state(this.state).localFromImu;
    // The turn about the vertical that takes the estimated orientation to the true one.
    const relative = quat.mul(trueWorldFromImu.q, quat.conj(estimate.q));
    const yaw = 2 * Math.atan2(relative[1], relative[3]);
    quat.fromYawPitchRoll(yaw, 0, 0, this.worldFromLocal.q);
    const turned = quat.rotate(this.worldFromLocal.q, estimate.p);
    v3.sub(trueWorldFromImu.p, turned, this.worldFromLocal.p);
    // The floor is where it is: the wearer of a real device confirms it once when setting up.
    this.floorY = -this.worldFromLocal.p[1];
    this.placed = true;
  }

  poseAt(tNs: number, extrapolate: boolean, out: Pose = pose.identity()): Pose {
    if (!this.tracking) return pose.copy(pose.identity(), out);
    const now = this.vio.state(this.state);
    const s = extrapolate && tNs > now.tNs ? this.vio.predict(tNs, this.state) : now;
    return pose.compose(s.localFromImu, this.imuFromHead, out);
  }
}
