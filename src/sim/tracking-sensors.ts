/**
 * The headset's tracking sensors, simulated: an inertial sensor on the
 * wearer's head and the tracking cameras, on the device's own timing.
 *
 * This is the simulator's side of the line between truth and estimate. It
 * knows where the head really is, and turns that into what the hardware would
 * deliver: an inertial sample every millisecond, and thirty times a second the
 * output of the cameras, which arrives a little after its exposure. The head
 * tracker is handed that output and the device's calibration, and nothing
 * else.
 *
 * What the cameras deliver is one of two things (`features`):
 *
 * - `'images'`: pictures. At each exposure a `TrackingImageSource` draws what
 *   every camera sees from where the head truly is, and the pictures reach the
 *   head tracker `latencyMs` later, where its feature tracker
 *   (`src/tracking/image`) finds and follows points in them. Drawing needs a
 *   graphics card, so the source is handed in by whoever has one
 *   (`TrackingCameraRenderer` in `src/gl`).
 * - `'emulated'`: features with no pictures behind them. `EmulatedFrontEnd`
 *   projects landmarks scattered over the room's surfaces and reports them
 *   with pixel noise, as a stand-in for the cameras and the feature tracker
 *   together. This is the default, and what runs where nothing can draw.
 */

import type { DeviceProfile } from '../display/profile.js';
import { pose, v3 } from '../math/index.js';
import type { Pose } from '../math/index.js';
import type {
  CameraModel,
  FeatureFrame,
  GrayImage,
  ImuNoiseModel,
  ImuSample,
} from '../tracking/types.js';
import { FisheyeCamera, PinholeCamera } from './camera-model.js';
import { NS_PER_MS } from './clock.js';
import { hash32 } from './depth-camera.js';
import { EmulatedFrontEnd, type EmulatedFrontEndOptions } from './emulated-front-end.js';
import type { Handedness, Hands } from './hands.js';
import { HeadImu } from './head-imu.js';
import { WorldRaycaster, type RayHit } from './raycast.js';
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

/**
 * The standard deviation, in pixels along each image axis, of the positions
 * the feature tracker reports for points it follows in the tracking cameras'
 * pictures: what the device's calibration says when `features` is `'images'`.
 * Measured: for the 96 sightings in 100 that stay within two pixels of their
 * point of the room it is 0.25 to 0.27 px; most of the rest are features that
 * slide along an edge, which no single figure describes (see "On the headset's
 * own cameras" in docs/feature-tracking.md). The head tracker does not tell
 * its filter less than 0.5 px, which covers some of that.
 */
export const IMAGE_FEATURE_PIXEL_NOISE = 0.3;

/** Where the wearer's body and hands truly are: what a camera on the headset can see of its wearer. */
export interface WearerInView {
  /** Where the body stands, which way the torso faces, and the height of the eyes. */
  torso: { x: number; z: number; yaw: number; eyeHeight: number };
  /** A hand with `joints` is empty: its 25 joints, wrist first, and how thick the hand is at each. */
  hands: {
    name: Handedness;
    worldFromGrip: Pose;
    worldFromRay: Pose;
    joints?: { worldFromJoint: readonly Pose[]; radii: readonly number[] };
  }[];
}

/** One exposure of the tracking cameras: everything a picture of it is drawn from. All of it is truth. */
export interface TrackingExposure {
  /** Which exposure this is, counted from 0. */
  index: number;
  /** The middle of the exposure, integer nanoseconds. */
  tNs: number;
  /**
   * A whole number below 2³¹ that seeds the sensor noise of this exposure:
   * different for every exposure and every seed, the same when a run is
   * repeated.
   */
  key: number;
  /** The cameras: the lens of each, and where it truly is at the middle of the exposure. */
  cameras: { model: CameraModel; worldFromCamera: Pose }[];
  /** Where the head truly is. */
  worldFromHead: Pose;
  /** The wearer's body and hands, or null if they are not simulated. */
  wearer: WearerInView | null;
}

/**
 * Takes the tracking cameras' pictures. The headset's simulation never draws;
 * whoever can (a WebGL context in a browser) hands one of these in.
 */
export interface TrackingImageSource {
  /**
   * Take one exposure: write the picture of each camera into `images`, which
   * are already of the cameras' sizes, in the cameras' order. Called at the
   * simulated time of the exposure, once for every exposure, in order.
   */
  capture(exposure: TrackingExposure, images: GrayImage[]): void;
}

/** The pictures of one exposure, one for each camera. */
export interface TrackingImages {
  /** The middle of the exposure, integer nanoseconds. */
  tNs: number;
  /**
   * 8-bit grey images, row-major, top row first. They belong to the sensors
   * and are overwritten a few exposures later: copy what must be kept longer
   * than until the next pictures arrive.
   */
  images: GrayImage[];
}

export interface TrackingSensorsOptions {
  seed?: number;
  /** Biases of the inertial sensor at switch-on. Defaults: a typical part, 0.02 rad/s and 0.05 m/s². */
  initialGyroBias?: [number, number, number];
  initialAccelBias?: [number, number, number];
  /**
   * What draws the tracking cameras' pictures. Given one, the cameras deliver
   * pictures and the head tracker finds its features in them (`features:
   * 'images'`). Without one, features are emulated.
   */
  images?: TrackingImageSource;
  /**
   * The pixel noise the calibration states when the cameras deliver pictures.
   * Default `IMAGE_FEATURE_PIXEL_NOISE`.
   */
  imagePixelNoise?: number;
  /** Settings for the emulated front end, such as the number of features or the pixel noise. */
  frontEnd?: Partial<Omit<EmulatedFrontEndOptions, 'world' | 'cameras'>>;
}

/** The camera models and mountings a device profile describes. */
export function trackingCameras(
  profile: DeviceProfile,
): { model: CameraModel; headFromCamera: Pose }[] {
  return profile.tracking.cameras.map((c) => ({
    model:
      c.lens === 'fisheye'
        ? FisheyeCamera.fromFov(c.width, c.height, c.fov)
        : PinholeCamera.fromFov(c.width, c.height, c.fov),
    headFromCamera: pose.pose(c.position, c.orientation),
  }));
}

/** How many past exposures the true camera poses are remembered for. */
const REMEMBERED_EXPOSURES = 16;

export class TrackingSensors {
  readonly calibration: TrackingCalibration;
  /**
   * What the cameras deliver. `'images'`: pictures, in which the head tracker
   * finds its features. `'emulated'`: features projected from the room's
   * landmarks, with no pictures behind them.
   */
  readonly features: 'emulated' | 'images';
  /** The inertial sample of the present step. */
  readonly imu: ImuSample = { tNs: 0, gyro: v3.vec3(), accel: v3.vec3() };
  /** Emulated camera frames whose features arrived at the present step: usually none, sometimes one. */
  arrived: FeatureFrame[] = [];
  /** Exposures whose pictures arrived at the present step: usually none, sometimes one. */
  arrivedImages: TrackingImages[] = [];
  /** The emulated features of the latest exposure, for drawing. Null when the cameras deliver pictures. */
  lastExposure: FeatureFrame | null = null;
  /** The pictures of the latest exposure, for drawing. Null when features are emulated. */
  lastImages: TrackingImages | null = null;

  /** The simulated parts, for inspection: their true biases, the landmarks being followed. */
  readonly headImu: HeadImu;
  /** The emulated front end; null when the cameras deliver pictures. */
  readonly frontEnd: EmulatedFrontEnd | null;

  private readonly framePeriodNs: number;
  private readonly latencyNs: number;
  private nextExposureNs = 0;
  private readonly inFlight: FeatureFrame[] = [];

  private readonly source: TrackingImageSource | null;
  private readonly noiseSeed: number;
  private exposureCount = 0;
  /** Picture buffers, used in turn: enough that pictures in flight and just delivered are never overwritten. */
  private readonly slots: TrackingImages[] = [];
  private readonly imagesInFlight: TrackingImages[] = [];
  /** Where the cameras truly were at the latest exposures, newest last. */
  private readonly pastExposures: { tNs: number; worldFromCamera: Pose[] }[] = [];
  private truth: FeatureTruth | null = null;

  constructor(
    private readonly wearer: Wearer,
    private readonly world: World,
    profile: DeviceProfile,
    options: TrackingSensorsOptions = {},
    private readonly hands: Hands | null = null,
  ) {
    const t = profile.tracking;
    const seed = options.seed ?? 1;
    const headFromImu = pose.pose(t.imu.position, t.imu.orientation);
    const cameras = trackingCameras(profile);
    this.headImu = new HeadImu(wearer, {
      headFromImu,
      noise: t.imu.noise,
      seed: `imu ${seed}`,
      initialGyroBias: options.initialGyroBias ?? [0.012, -0.015, 0.008],
      initialAccelBias: options.initialAccelBias ?? [0.03, -0.035, 0.02],
    });
    this.framePeriodNs = 1e9 / t.rateHz;
    this.latencyNs = Math.round(t.latencyMs * NS_PER_MS);
    this.source = options.images ?? null;
    this.noiseSeed = hash32((seed ^ 0x51ed270b) >>> 0);
    if (this.source) {
      this.features = 'images';
      this.frontEnd = null;
      const slotCount = Math.ceil(this.latencyNs / this.framePeriodNs) + 2;
      for (let s = 0; s < slotCount; s++) {
        this.slots.push({
          tNs: 0,
          images: cameras.map(({ model }) => ({
            width: model.width,
            height: model.height,
            data: new Uint8Array(model.width * model.height),
          })),
        });
      }
    } else {
      this.features = 'emulated';
      this.frontEnd = new EmulatedFrontEnd({ world, cameras, seed, ...options.frontEnd });
    }
    this.calibration = {
      headFromImu,
      imuNoise: t.imu.noise,
      cameras,
      pixelNoise: this.source
        ? (options.imagePixelNoise ?? IMAGE_FEATURE_PIXEL_NOISE)
        : (options.frontEnd?.pixelNoise ?? 0.7),
    };
  }

  /** Advance to the present, after the wearer has moved: once for each of its steps. */
  step(nowNs: number): void {
    this.headImu.read(this.imu);
    if (nowNs >= this.nextExposureNs) {
      // The cameras expose now; what they saw comes out of the pipeline a little later.
      if (this.source) {
        this.imagesInFlight.push(this.expose(this.source, nowNs));
      } else if (this.frontEnd) {
        const frame = this.frontEnd.observe(nowNs, this.wearer.kinematics.worldFromHead);
        this.lastExposure = frame;
        this.inFlight.push(frame);
      }
      while (this.nextExposureNs <= nowNs) this.nextExposureNs += this.framePeriodNs;
    }
    this.arrived = [];
    while (this.inFlight.length > 0 && this.inFlight[0].tNs + this.latencyNs <= nowNs) {
      this.arrived.push(this.inFlight.shift()!);
    }
    if (this.source) {
      this.arrivedImages = [];
      const waiting = this.imagesInFlight;
      while (waiting.length > 0 && waiting[0].tNs + this.latencyNs <= nowNs) {
        this.arrivedImages.push(waiting.shift()!);
      }
    }
  }

  /** Take the cameras' pictures of the present moment. */
  private expose(source: TrackingImageSource, nowNs: number): TrackingImages {
    const index = this.exposureCount++;
    const worldFromHead = this.wearer.kinematics.worldFromHead;
    const cameras = this.calibration.cameras.map(({ model, headFromCamera }) => ({
      model,
      worldFromCamera: pose.compose(worldFromHead, headFromCamera),
    }));
    const slot = this.slots[index % this.slots.length];
    slot.tNs = nowNs;
    source.capture(
      {
        index,
        tNs: nowNs,
        key: hash32((this.noiseSeed + index) >>> 0) & 0x7fffffff,
        cameras,
        worldFromHead,
        wearer: this.wearerInView(),
      },
      slot.images,
    );
    this.pastExposures.push({ tNs: nowNs, worldFromCamera: cameras.map((c) => c.worldFromCamera) });
    if (this.pastExposures.length > REMEMBERED_EXPOSURES) this.pastExposures.shift();
    this.lastImages = slot;
    return slot;
  }

  private wearerInView(): WearerInView | null {
    const hands = this.hands;
    if (!hands) return null;
    const stance = this.wearer.stance;
    return {
      torso: { x: stance.x, z: stance.z, yaw: stance.torsoYaw, eyeHeight: stance.eyeHeight },
      hands: (['left', 'right'] as const).map((name) => {
        const state = hands.state(name);
        return {
          name,
          worldFromGrip: state.worldFromGrip,
          worldFromRay: state.worldFromRay,
          joints: state.holding === 'nothing' ? hands.joints(name) : undefined,
        };
      }),
    };
  }

  /** Where the inertial sensor truly is. For measurement, and for placing a demo's content. */
  trueImuPose(tNs: number, out?: Pose): Pose {
    return this.headImu.truePoseAt(tNs, out);
  }

  /**
   * Where each camera truly was at the exposure in the middle of which `tNs`
   * lies, or null if that exposure is no longer remembered (the latest sixteen
   * are) or the cameras deliver no pictures. For measurement.
   */
  trueCameraPoses(tNs: number): Pose[] | null {
    for (let i = this.pastExposures.length - 1; i >= 0; i--) {
      if (this.pastExposures[i].tNs === tNs) return this.pastExposures[i].worldFromCamera;
    }
    return null;
  }

  /**
   * Which point of the room each feature of the head tracker is, as far as the
   * simulator can tell: for measuring the feature tracker and for drawing what
   * it follows. Hand it the tracker's feature frames as they are made.
   */
  get featureTruth(): FeatureTruth {
    this.truth ??= new FeatureTruth(
      new WorldRaycaster(this.world.mesh),
      this.calibration.cameras.map((c) => c.model),
      (tNs) => this.trueCameraPoses(tNs),
    );
    return this.truth;
  }
}

/** How far a camera looks for the surface a feature lies on, metres. */
const TRUTH_RANGE = 100;
/** The error counted for a sighting of a feature whose fitted point the camera could not have imaged, pixels. */
const UNSEEN_PIXELS = 10;

/** What `FeatureTruth.summary` reports. Pixel figures are along one image axis unless said. */
export interface FeatureTruthSummary {
  /** Camera frames recorded, and sightings of features in them. */
  frames: number;
  observations: number;
  /** Features (ids) recorded, and how many of them were seen in `minFrames` frames or more. */
  tracks: number;
  measuredTracks: number;
  /** How many frames a feature was followed for: mean, median, and the longest. */
  meanTrackFrames: number;
  medianTrackFrames: number;
  longestTrackFrames: number;
  /** Sightings per frame and camera, on average. */
  featuresPerImage: number;
  /**
   * The error of a sighting: its distance from where the one fixed point of
   * the room that fits the feature's whole track best would appear. Root mean
   * square over both axes of all sightings of measured tracks, divided by √2:
   * the standard deviation along one axis, if the errors were Gaussian.
   */
  rmsPixels: number;
  /** The same over the sightings whose error is below `inlierPixels`: the core of the distribution. */
  coreRmsPixels: number;
  /** Median and 95th percentile of the error's length (both axes together), pixels. */
  medianPixels: number;
  p95Pixels: number;
  /** Fraction of sightings whose error is longer than `inlierPixels`. */
  outlierFraction: number;
  /** Fraction of measured tracks whose own root-mean-square error is beyond `inlierPixels`. */
  outlierTrackFraction: number;
}

/**
 * Which point of the room each feature is: the simulator's check on a feature
 * tracker.
 *
 * A feature tracker reports where it sees each point it follows. Nothing tells
 * it which point of the room that is; the simulator can tell, by casting a ray
 * from where the camera truly was through the pixel. `observe` does that for
 * each new feature, which is enough to draw what is being followed. With
 * `record` on it also keeps every sighting, and `summary` then measures how
 * well each track agrees with one fixed point of the room: the pixel error
 * that the filter downstream is told to expect.
 */
export class FeatureTruth {
  /** Keep every sighting for `summary`. Off by default: the record grows without bound. */
  record = false;
  /** Where each feature now followed lies in the room: id → world position. */
  readonly points = new Map<number, Float64Array>();

  private lastTNs = -1;
  private readonly hit: RayHit = { distance: 0, triangle: 0 };
  private readonly direction = new Float64Array(3);
  private readonly uv = new Float64Array(2);
  private readonly jacobian = new Float64Array(6);
  private readonly inCamera = new Float64Array(3);
  private readonly frames: {
    worldFromCamera: Pose[];
    /** Four numbers for each sighting: id, camera, u, v. */
    sightings: Float64Array;
  }[] = [];

  constructor(
    private readonly raycaster: WorldRaycaster,
    private readonly models: readonly CameraModel[],
    private readonly cameraPoses: (tNs: number) => Pose[] | null,
  ) {}

  /**
   * Take in one frame of a feature tracker's output. A frame already taken in
   * is ignored, so this can be called at every step with the tracker's latest
   * frame. Returns false if the frame was not taken in: it is not new, or the
   * true camera poses of its exposure are no longer known.
   */
  observe(frame: FeatureFrame | null | undefined): boolean {
    if (!frame || frame.tNs <= this.lastTNs) return false;
    const worldFromCamera = this.cameraPoses(frame.tNs);
    if (!worldFromCamera) return false;
    this.lastTNs = frame.tNs;
    const seen = new Set<number>();
    const d = this.direction;
    for (const o of frame.observations) {
      seen.add(o.id);
      if (this.points.has(o.id)) continue;
      // A new feature: the point of the room this camera sees at its pixel.
      const camera = worldFromCamera[o.camera];
      const model = this.models[o.camera];
      if (!camera || !model) continue;
      pose.transformDirection(camera, model.unproject(o.u, o.v, d), d);
      if (!this.raycaster.cast(camera.p, d, TRUTH_RANGE, this.hit)) continue;
      const s = this.hit.distance;
      this.points.set(
        o.id,
        Float64Array.of(camera.p[0] + d[0] * s, camera.p[1] + d[1] * s, camera.p[2] + d[2] * s),
      );
    }
    for (const id of this.points.keys()) if (!seen.has(id)) this.points.delete(id);
    if (this.record) {
      const sightings = new Float64Array(frame.observations.length * 4);
      frame.observations.forEach((o, i) => sightings.set([o.id, o.camera, o.u, o.v], i * 4));
      this.frames.push({ worldFromCamera: worldFromCamera.map((p) => pose.clone(p)), sightings });
    }
    return true;
  }

  /** The points now followed, packed three numbers each, for drawing. */
  positions(): Float64Array {
    const out = new Float64Array(this.points.size * 3);
    let i = 0;
    for (const p of this.points.values()) out.set(p, 3 * i++);
    return out;
  }

  /** Forget the record (not the points now followed). */
  clearRecord(): void {
    this.frames.length = 0;
  }

  /**
   * Measure the record. For each feature seen in at least `minFrames` frames,
   * the fixed point of the room that fits all its sightings best is found
   * (least squares on the pixel error, with the cameras where they truly
   * were); what is left over is the error of each sighting. A feature that
   * does not belong to one point of the room (the edge of one thing in front
   * of another, a wrong match) shows as a track with large errors.
   */
  summary(options: { minFrames?: number; inlierPixels?: number } = {}): FeatureTruthSummary {
    const minFrames = options.minFrames ?? 5;
    const inlier = options.inlierPixels ?? 2;
    // Gather each feature's sightings: frame, camera, u, v.
    const tracks = new Map<number, number[]>();
    const framesOf = new Map<number, number>();
    let observations = 0;
    this.frames.forEach((frame, f) => {
      const s = frame.sightings;
      const inFrame = new Set<number>();
      for (let i = 0; i < s.length; i += 4) {
        let list = tracks.get(s[i]);
        if (!list) tracks.set(s[i], (list = []));
        list.push(f, s[i + 1], s[i + 2], s[i + 3]);
        inFrame.add(s[i]);
        observations++;
      }
      for (const id of inFrame) framesOf.set(id, (framesOf.get(id) ?? 0) + 1);
    });
    const lengths = [...framesOf.values()].sort((a, b) => a - b);
    const errors: number[] = [];
    let sumSq = 0,
      coreSq = 0,
      core = 0,
      measuredTracks = 0,
      outlierTracks = 0;
    for (const [id, list] of tracks) {
      if ((framesOf.get(id) ?? 0) < minFrames) continue;
      const point = this.fit(list);
      if (!point) continue;
      measuredTracks++;
      let trackSq = 0;
      for (let i = 0; i < list.length; i += 4) {
        const e = this.residual(point, list, i);
        const sq = e ? e[0] * e[0] + e[1] * e[1] : UNSEEN_PIXELS * UNSEEN_PIXELS;
        errors.push(Math.sqrt(sq));
        sumSq += sq;
        trackSq += sq;
        if (sq < inlier * inlier) {
          coreSq += sq;
          core++;
        }
      }
      if (Math.sqrt(trackSq / (list.length / 4)) > inlier) outlierTracks++;
    }
    errors.sort((a, b) => a - b);
    const at = (sorted: number[], q: number) =>
      sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : 0;
    const n = errors.length;
    return {
      frames: this.frames.length,
      observations,
      tracks: tracks.size,
      measuredTracks,
      meanTrackFrames: lengths.length ? lengths.reduce((a, b) => a + b, 0) / lengths.length : 0,
      medianTrackFrames: at(lengths, 0.5),
      longestTrackFrames: lengths.length ? lengths[lengths.length - 1] : 0,
      featuresPerImage:
        this.frames.length && this.models.length
          ? observations / this.frames.length / this.models.length
          : 0,
      rmsPixels: n ? Math.sqrt(sumSq / n / 2) : 0,
      coreRmsPixels: core ? Math.sqrt(coreSq / core / 2) : 0,
      medianPixels: at(errors, 0.5),
      p95Pixels: at(errors, 0.95),
      outlierFraction: n ? 1 - core / n : 0,
      outlierTrackFraction: measuredTracks ? outlierTracks / measuredTracks : 0,
    };
  }

  /** The pixel error of sighting `i` of a track against a world point; null if the point is not imaged. */
  private residual(point: ArrayLike<number>, list: number[], i: number): [number, number] | null {
    const frame = this.frames[list[i]];
    const camera = list[i + 1];
    const p = pose.inverseTransformPoint(frame.worldFromCamera[camera], point, this.inCamera);
    if (!this.models[camera].project(p, this.uv)) return null;
    return [list[i + 2] - this.uv[0], list[i + 3] - this.uv[1]];
  }

  /**
   * The world point that fits a track best: least squares on the pixel errors
   * (Levenberg–Marquardt), started where the first sighting's line of sight
   * meets the room. A robust weight (Cauchy, 1 px) keeps a few bad sightings
   * from moving the point. Where the sightings do not tell how far away the
   * point is (one camera that hardly moved), the damping leaves it at the
   * distance of the room's surface.
   */
  private fit(list: number[]): Float64Array | null {
    const first = this.frames[list[0]];
    const camera = first.worldFromCamera[list[1]];
    const d = pose.transformDirection(
      camera,
      this.models[list[1]].unproject(list[2], list[3], this.direction),
      this.direction,
    );
    if (!this.raycaster.cast(camera.p, d, TRUTH_RANGE, this.hit)) return null;
    const s = this.hit.distance;
    const point = Float64Array.of(
      camera.p[0] + d[0] * s,
      camera.p[1] + d[1] * s,
      camera.p[2] + d[2] * s,
    );
    const trial = new Float64Array(3);
    const A = new Float64Array(9);
    const b = new Float64Array(3);
    const J = this.jacobian;
    const row = new Float64Array(3);
    // The robust cost at a point, and with `build` the normal equations A δ = b there.
    const cost = (at: Float64Array, build: boolean): number => {
      let total = 0;
      if (build) {
        A.fill(0);
        b.fill(0);
      }
      for (let i = 0; i < list.length; i += 4) {
        const c = list[i + 1];
        const worldFromCamera = this.frames[list[i]].worldFromCamera[c];
        const p = pose.inverseTransformPoint(worldFromCamera, at, this.inCamera);
        const model = this.models[c];
        if (!model.project(p, this.uv) || (build && !model.projectJacobian(p, J))) {
          total += Math.log(1 + UNSEEN_PIXELS * UNSEEN_PIXELS);
          continue;
        }
        const eu = list[i + 2] - this.uv[0],
          ev = list[i + 3] - this.uv[1];
        const sq = eu * eu + ev * ev;
        total += Math.log(1 + sq);
        if (!build) continue;
        const w = 1 / (1 + sq);
        // The Jacobian with respect to the world point: (∂uv/∂camera point) · Rᵀ.
        for (let axis = 0; axis < 2; axis++) {
          row[0] = J[axis * 3];
          row[1] = J[axis * 3 + 1];
          row[2] = J[axis * 3 + 2];
          const g = pose.transformDirection(worldFromCamera, row, row);
          const e = axis === 0 ? eu : ev;
          for (let r = 0; r < 3; r++) {
            b[r] += w * g[r] * e;
            for (let k = 0; k < 3; k++) A[r * 3 + k] += w * g[r] * g[k];
          }
        }
      }
      return total;
    };
    let lambda = 1e-3;
    let current = cost(point, true);
    for (let iteration = 0; iteration < 30; iteration++) {
      const damped = Array.from(A);
      const scale = Math.max(A[0], A[4], A[8]);
      for (let r = 0; r < 3; r++) damped[r * 4] += lambda * Math.max(A[r * 4], 1e-6 * scale);
      const delta = solve3(damped, [b[0], b[1], b[2]]);
      if (!delta) break;
      trial[0] = point[0] + delta[0];
      trial[1] = point[1] + delta[1];
      trial[2] = point[2] + delta[2];
      const next = cost(trial, false);
      if (next < current) {
        point.set(trial);
        lambda = Math.max(lambda / 3, 1e-9);
        current = cost(point, true);
        if (Math.hypot(delta[0], delta[1], delta[2]) < 1e-7) break;
      } else {
        lambda *= 5;
        if (lambda > 1e9) break;
      }
    }
    return point;
  }
}

/** Solve a 3×3 system given row-major, by Cramer's rule; null if it is singular. */
function solve3(A: number[], b: number[]): [number, number, number] | null {
  const [a, bb, c, d, e, f, g, h, i] = A;
  const det = a * (e * i - f * h) - bb * (d * i - f * g) + c * (d * h - e * g);
  const scale = Math.max(Math.abs(a), Math.abs(e), Math.abs(i));
  if (!(Math.abs(det) > 1e-12 * scale * scale * scale)) return null;
  return [
    (b[0] * (e * i - f * h) - bb * (b[1] * i - f * b[2]) + c * (b[1] * h - e * b[2])) / det,
    (a * (b[1] * i - f * b[2]) - b[0] * (d * i - f * g) + c * (d * b[2] - b[1] * g)) / det,
    (a * (e * b[2] - b[1] * h) - bb * (d * b[2] - b[1] * g) + b[0] * (d * h - e * g)) / det,
  ];
}
