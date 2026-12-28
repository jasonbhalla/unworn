/**
 * A stand-in for the tracker's eyes: what a feature tracker would report from
 * the tracking cameras, produced without rendering or processing any image.
 *
 * A real front end finds corners in each camera image and follows them from
 * frame to frame. This one knows where the room's landmarks are (the
 * simulator's truth) and reports where each camera would see them: projected
 * through the camera's lens, hidden when something is in the way or when the
 * surface is seen too obliquely, followed for as long as they stay in view,
 * and with the pixel error a tracker makes. A landmark that leaves view and
 * comes back is a new feature, as from a front end that only follows what it
 * sees from frame to frame. With `recognition` set, a returning landmark is
 * instead reported under the id it had before, with that probability, as a
 * front end that knows a place again would report it.
 *
 * The output has the same form as a real front end's, a `FeatureFrame` of
 * pixel positions, so the tracker cannot tell the difference; but the hard
 * part of seeing is skipped, and anything that says the headset tracks itself
 * while this is in use says so. It also runs with no GPU, which is what lets
 * the whole headset be tested in Node.
 */

import { pose, Rng } from '../math/index.js';
import type { Pose } from '../math/index.js';
import type { CameraModel, FeatureFrame, FeatureObservation } from '../tracking/types.js';
import { isInImage } from '../tracking/types.js';
import { sampleLandmarks, type Landmarks } from './landmarks.js';
import { WorldRaycaster } from './raycast.js';
import type { World } from './world.js';

export interface FrontEndCamera {
  model: CameraModel;
  headFromCamera: Pose;
}

export interface EmulatedFrontEndOptions {
  world: World;
  cameras: FrontEndCamera[];
  seed?: number;
  /** Landmarks scattered over the room. Default 4000. */
  landmarks?: number;
  /** Features followed in each camera. Default 120. */
  featuresPerCamera?: number;
  /** Standard deviation of the error in each pixel coordinate. Default 0.7. */
  pixelNoise?: number;
  /** Nearer or further than this, a landmark is not followed, metres. Defaults 0.25 and 10. */
  minRange?: number;
  maxRange?: number;
  /** Features this close to the edge of the image are lost, pixels. Default 6. */
  borderMargin?: number;
  /** A surface seen at more than this angle from its normal is not followed, radians. Default 75°. */
  maxObliquity?: number;
  /**
   * The chance that a landmark coming back into view is reported under the
   * feature id it had before: what a front end that knows a place again would
   * do, and what lets a tracker with a map correct its drift when the wearer
   * returns. Default 0: a landmark that returns is a new feature.
   */
  recognition?: number;
}

export class EmulatedFrontEnd {
  readonly landmarks: Landmarks;
  readonly cameras: readonly FrontEndCamera[];
  /** Landmarks being followed now: index of the landmark → id of the feature. */
  readonly followed = new Map<number, number>();
  /** Landmarks reported again under the id they had before, so far. */
  recognitions = 0;

  private readonly rays: WorldRaycaster;
  private readonly noise: Rng;
  private readonly choice: Rng;
  private readonly recognise: Rng;
  /** Index of a landmark → the id it was last followed under. Kept only when recognising. */
  private readonly lastId = new Map<number, number>();
  private readonly order: Uint32Array;
  private nextId = 1;
  private readonly options: Required<Omit<EmulatedFrontEndOptions, 'world' | 'cameras'>>;

  private readonly worldFromCamera: Pose[];
  private readonly cameraFromWorld: Pose[];
  private readonly uv = new Float64Array(2);
  private readonly inCamera = new Float64Array(3);

  constructor(options: EmulatedFrontEndOptions) {
    this.options = {
      seed: options.seed ?? 1,
      landmarks: options.landmarks ?? 4000,
      featuresPerCamera: options.featuresPerCamera ?? 120,
      pixelNoise: options.pixelNoise ?? 0.7,
      minRange: options.minRange ?? 0.25,
      maxRange: options.maxRange ?? 10,
      borderMargin: options.borderMargin ?? 6,
      maxObliquity: options.maxObliquity ?? (75 * Math.PI) / 180,
      recognition: Math.min(1, Math.max(0, options.recognition ?? 0)),
    };
    this.cameras = options.cameras;
    this.landmarks = sampleLandmarks(options.world, this.options.landmarks, this.options.seed);
    this.rays = new WorldRaycaster(options.world.mesh);
    const rng = new Rng(this.options.seed).fork('front end');
    this.noise = rng.fork('pixels');
    this.choice = rng.fork('choice');
    this.recognise = rng.fork('recognition');
    // A fixed shuffle of the landmarks: new features are looked for along it.
    this.order = new Uint32Array(this.landmarks.count);
    for (let i = 0; i < this.order.length; i++) this.order[i] = i;
    for (let i = this.order.length - 1; i > 0; i--) {
      const j = this.choice.int(i + 1);
      [this.order[i], this.order[j]] = [this.order[j], this.order[i]];
    }
    this.worldFromCamera = this.cameras.map(() => pose.identity());
    this.cameraFromWorld = this.cameras.map(() => pose.identity());
  }

  /** Whether camera `c` sees landmark `i`; if so its pixel position is left in `this.uv`. */
  private sees(c: number, i: number): boolean {
    const { positions, normals } = this.landmarks;
    const o = this.options;
    const point = positions.subarray(i * 3, i * 3 + 3);
    const p = pose.transformPoint(this.cameraFromWorld[c], point, this.inCamera);
    if (p[2] > -o.minRange) return false;
    const distance = Math.hypot(p[0], p[1], p[2]);
    if (distance > o.maxRange) return false;
    const model = this.cameras[c].model;
    if (!model.project(p, this.uv)) return false;
    if (!isInImage(model, this.uv[0], this.uv[1], o.borderMargin)) return false;
    // The surface must face the camera, and not too obliquely.
    const eye = this.worldFromCamera[c].p;
    const facing =
      (normals[i * 3] * (eye[0] - point[0]) +
        normals[i * 3 + 1] * (eye[1] - point[1]) +
        normals[i * 3 + 2] * (eye[2] - point[2])) /
      distance;
    if (facing < Math.cos(o.maxObliquity)) return false;
    return this.rays.visible(eye, point, 2e-3);
  }

  /**
   * What the cameras report for an exposure at `tNs`, with the head truly at
   * `worldFromHead`. Call with increasing times.
   */
  observe(tNs: number, worldFromHead: Pose): FeatureFrame {
    const cameras = this.cameras.length;
    for (let c = 0; c < cameras; c++) {
      pose.compose(worldFromHead, this.cameras[c].headFromCamera, this.worldFromCamera[c]);
      pose.inverse(this.worldFromCamera[c], this.cameraFromWorld[c]);
    }
    const observations: FeatureObservation[] = [];
    const counts = new Array<number>(cameras).fill(0);
    const sigma = this.options.pixelNoise;
    const report = (c: number, id: number) => {
      observations.push({
        id,
        camera: c,
        u: this.uv[0] + sigma * this.noise.normal(),
        v: this.uv[1] + sigma * this.noise.normal(),
      });
      counts[c]++;
    };

    // Features already followed: kept while any camera still sees them.
    for (const [landmark, id] of this.followed) {
      let seen = false;
      for (let c = 0; c < cameras; c++) {
        if (this.sees(c, landmark)) {
          report(c, id);
          seen = true;
        }
      }
      if (!seen) {
        this.followed.delete(landmark);
        if (this.options.recognition > 0) this.lastId.set(landmark, id);
      }
    }

    // Each camera that follows too few picks up new ones, wherever the shuffle lands.
    const n = this.order.length;
    for (let c = 0; c < cameras && n > 0; c++) {
      const wanted = this.options.featuresPerCamera;
      if (counts[c] >= wanted) continue;
      const start = this.choice.int(n);
      for (let k = 0; k < n && counts[c] < wanted; k++) {
        const landmark = this.order[(start + k) % n];
        if (this.followed.has(landmark) || !this.sees(c, landmark)) continue;
        const id = this.startFollowing(landmark);
        report(c, id);
        // The other cameras find the same corner if they can see it: a stereo match.
        for (let other = 0; other < cameras; other++) {
          if (other !== c && this.sees(other, landmark)) report(other, id);
        }
      }
    }
    return { tNs, observations };
  }

  /** Start following a landmark: under a new id, or the one it had before if it is recognised. */
  private startFollowing(landmark: number): number {
    let id = -1;
    if (this.options.recognition > 0) {
      const before = this.lastId.get(landmark);
      if (before !== undefined && this.recognise.float() < this.options.recognition) {
        id = before;
        this.recognitions++;
      }
    }
    if (id < 0) id = this.nextId++;
    this.followed.set(landmark, id);
    return id;
  }
}
