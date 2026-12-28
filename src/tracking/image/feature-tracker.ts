/**
 * The image front end of the head tracker.
 *
 * `FeatureTracker` takes each synchronised set of camera images and returns
 * the pixel positions of a few hundred corner features, each with an id that
 * stays the same for as long as the feature is followed and is shared by the
 * cameras that see the same point. Those observations are all the
 * visual-inertial filter sees of the images.
 *
 * Per frame, for every camera:
 *
 * 1. build an image pyramid;
 * 2. follow the features of the previous frame into this one with pyramidal
 *    Lucas–Kanade, starting from where the gyroscope says they went;
 * 3. re-align each result with the feature's anchor, the patch from the frame
 *    it was first seen in, so that positions do not drift; a result the anchor
 *    does not confirm is tracked back into the previous image instead, and
 *    kept only if it returns to where it started;
 * 4. reject the matches that no camera motion explains (RANSAC);
 * 5. place each feature that two cameras share in the second camera by
 *    aligning that camera's image with the first camera's anchor, and drop it
 *    there if the pair no longer obeys the rig's geometry;
 * 6. detect new corners where the image has room;
 * 7. look for each unpaired feature in the cameras that overlap this one,
 *    along its epipolar curve.
 *
 * docs/feature-tracking.md explains each step, what it costs and what goes
 * wrong without it.
 */

import { Rng, m3, quat, v3, type Mat3, type QuatLike, type Vec3Like } from '../../math/index.js';
import type {
  CameraModel,
  FeatureFrame,
  FeatureObservation,
  GrayImage,
  RigCamera,
} from '../types.js';
import { AnchorStore, DEFAULT_ANCHOR_OPTIONS, type AnchorOptions } from './anchor.js';
import {
  DEFAULT_CORNER_DETECTOR_OPTIONS,
  GridCornerDetector,
  type CornerDetectorOptions,
} from './detector.js';
import { StereoGeometry, radiansPerPixel } from './geometry.js';
import {
  DEFAULT_LUCAS_KANADE_OPTIONS,
  LucasKanade,
  TrackStatus,
  type LucasKanadeOptions,
} from './lk.js';
import { ImagePyramid, maxPyramidLevels } from './pyramid.js';
import { DEFAULT_RANSAC_OPTIONS, EpipolarRansac, type RansacOptions } from './ransac.js';
import { EpipolarSearch } from './stereo.js';

export interface MotionCheckOptions {
  /** Reject matches that the camera's motion between two frames does not explain. */
  enabled: boolean;
  /** How far, in pixels, a match may be from its epipolar line. */
  thresholdPixels: number;
  /** Upper limit on RANSAC samples per camera and frame. */
  maxIterations: number;
  /** Probability of having drawn an outlier-free sample when RANSAC stops. */
  confidence: number;
}

export interface StereoOptions {
  /** Nearest depth at which features are looked for in another camera, metres. */
  minDepth: number;
  /** How far, in pixels, a stereo match may be from its epipolar line. */
  epipolarThresholdPixels: number;
  /**
   * Place the second camera's feature, when it is matched and in every frame
   * after, by aligning its image with the anchor patch the first camera holds
   * for the point, so that the two positions refer to the same piece of the
   * world to a few hundredths of a pixel and cannot drift apart. (Without
   * drift correction: by re-aligning with the first camera's current patch.)
   */
  refine: boolean;
  /** Frames to wait before looking again for a feature that was not found in another camera. */
  retryInterval: number;
  /** Smallest correlation for a candidate in the coarse search along the epipolar curve. */
  minCorrelation: number;
}

export interface AnchorCheckOptions {
  /**
   * Re-align every tracked feature with the patch from the frame it was first
   * seen in (see `AnchorStore`), so that long tracks do not drift.
   */
  enabled: boolean;
  /**
   * If aligning with the anchor moves a feature further than this, pixels,
   * from where frame-to-frame tracking put it, the anchor is not trusted and
   * a new one is taken.
   */
  maxCorrection: number;
  /** Most iterations of one alignment. */
  maxIterations: number;
  /** The patch may shrink to this fraction of its anchor's size, or grow to `maxScale` times it. */
  minScale: number;
  maxScale: number;
  /**
   * Ignore a difference in sharpness between a patch and its anchor (a patch
   * seen larger, out of focus or smeared by motion) instead of letting it
   * pass for a change of size.
   */
  ignoreBlur: boolean;
}

export interface FeatureTrackerConfig {
  /** The cameras of the rig. Images are passed to `process` in this order. */
  cameras: RigCamera[];
  /** Pairs of camera indices whose views overlap; features are matched between them. */
  stereoPairs?: [number, number][];
  /** Most features followed per camera. */
  maxFeatures?: number;
  /** Pyramid levels including full resolution; fewer are used for small images. */
  pyramidLevels?: number;
  /**
   * Corner detection. `cellSize` and `minDistance` default to values derived
   * from `maxFeatures` and the image size; `border` is raised to what the
   * tracker needs.
   */
  detector?: Partial<CornerDetectorOptions>;
  /** Lucas–Kanade tracking. */
  tracker?: Partial<LucasKanadeOptions>;
  /**
   * Largest distance, pixels, between a feature and its forward-then-backward
   * track. 0 switches the check off.
   */
  maxForwardBackwardError?: number;
  /** Coarsest pyramid level of the backward pass. */
  backwardTopLevel?: number;
  /** Rejection of matches inconsistent with the camera's motion. */
  motionCheck?: Partial<MotionCheckOptions>;
  /** Matching between the cameras of each stereo pair. */
  stereo?: Partial<StereoOptions>;
  /**
   * Which results the forward-backward check is run on. 'unconfirmed'
   * (default): only those the feature's anchor did not confirm, which with
   * drift correction on is a few per frame, since a result that still matches
   * the feature's first patch needs no second opinion. 'always': every one.
   * Without drift correction every result is checked either way.
   */
  forwardBackward?: 'unconfirmed' | 'always';
  /** Drift correction against each feature's first patch. */
  anchor?: Partial<AnchorCheckOptions>;
  /**
   * When the gyroscope predicts that a patch will appear rotated or stretched
   * (the head rolled, or the lens distorts), the template is warped to match
   * before tracking. A predicted warp whose entries differ from the identity
   * by less than this is ignored, which is faster. Ignoring a warp shifts the
   * frame-to-frame result by about three pixels times the ignored amount; the
   * anchors take that out again, so the default is 0.02 with drift correction
   * on and 0.003 without it, where the shifts would add up.
   */
  warpThreshold?: number;
  /** Past positions remembered per feature, for drawing trails. */
  historyLength?: number;
  /** Seed of the random sampling in outlier rejection. */
  seed?: number;
  /**
   * A clock in milliseconds (for example `() => performance.now()`). When
   * given, `timings` reports how long each step of the last frame took. It
   * never affects the result.
   */
  clock?: () => number;
}

/** A feature as a visualisation needs it. */
export interface TrackedFeature {
  /** Identity of the physical point; shared by the cameras that see it. */
  id: number;
  camera: number;
  /** Position, pixel coordinates. */
  u: number;
  v: number;
  /** Frames since the feature first appeared in this camera; 0 means it is new in this frame. */
  age: number;
  /** True when another camera of the rig is following the same point. */
  stereo: boolean;
  /** Recent positions as (u, v) pairs, oldest first, ending with the current one. */
  history: Float32Array;
  /**
   * How the patch has deformed since its anchor was taken: the row-major 2×2
   * Jacobian d(now) / d(anchor). Null for a feature without an anchor (drift
   * correction is off, or the feature is positioned from another camera's).
   */
  deformation: Float64Array | null;
}

/** What happened to one camera's features in the last frame. */
export interface CameraFrameStats {
  /** Features followed from the previous frame into this one. */
  tracked: number;
  /** New corners detected. */
  detected: number;
  /** Features added because another camera's feature was found in this image. */
  stereoMatched: number;
  /** Features dropped, in total and by the test that dropped them. */
  lost: number;
  /** Left the part of the image where a tracking window fits. */
  lostOutOfBounds: number;
  /** The patch no longer had enough texture. */
  lostLowTexture: number;
  /** The tracker did not converge. */
  lostNotConverged: number;
  /** The patch no longer matched. */
  lostResidual: number;
  /** Failed the forward-backward check. */
  lostForwardBackward: number;
  /** Rejected as inconsistent with the camera's motion (RANSAC). */
  lostMotion: number;
  /** Rejected as inconsistent with the stereo geometry. */
  lostStereo: number;
  /**
   * Turned out to be the same point as an older feature of another camera
   * and was replaced by it: the point goes on being followed under that id
   * (and is counted in `stereoMatched`).
   */
  lostDuplicate: number;
  /** Features whose anchor patch no longer matched and was replaced (they are not lost). */
  reanchored: number;
  /** Features alive at the end of the frame. */
  live: number;
  /** Of those, how many another camera also follows. */
  stereo: number;
}

/** Milliseconds spent in each step of the last frame (all zero without a clock). */
export interface FrameTimings {
  pyramid: number;
  /** Frame-to-frame tracking, including the forward-backward check. */
  track: number;
  /** Re-alignment with the anchors. */
  anchor: number;
  motionCheck: number;
  stereo: number;
  detect: number;
  total: number;
}

interface ResolvedConfig {
  maxFeatures: number;
  pyramidLevels: number;
  maxForwardBackwardError: number;
  backwardTopLevel: number;
  forwardBackward: 'unconfirmed' | 'always';
  motionCheck: MotionCheckOptions;
  stereo: StereoOptions;
  anchor: AnchorCheckOptions;
  warpThreshold: number;
  historyLength: number;
  seed: number;
}

/**
 * If fewer than this fraction of a camera's features survive a frame and the
 * motion check cannot test them (no rotation was given, or there is a single
 * survivor), the survivors are dropped.
 */
const UNVERIFIABLE_REMNANT = 0.2;

/** A stereo match this close (pixels) to another feature is taken to be that feature. */
const SAME_FEATURE_DISTANCE = 4;

function emptyStats(): CameraFrameStats {
  return {
    tracked: 0,
    detected: 0,
    stereoMatched: 0,
    lost: 0,
    lostOutOfBounds: 0,
    lostLowTexture: 0,
    lostNotConverged: 0,
    lostResidual: 0,
    lostForwardBackward: 0,
    lostMotion: 0,
    lostStereo: 0,
    lostDuplicate: 0,
    reanchored: 0,
    live: 0,
    stereo: 0,
  };
}

/** Everything the tracker keeps for one camera. Arrays are sized once and reused. */
class CameraState {
  readonly index: number;
  readonly model: CameraModel;
  readonly width: number;
  readonly height: number;
  readonly cameraFromImu: Float64Array;
  readonly imuFromCamera: Float64Array;
  readonly radPerPixel: number;
  readonly detector: GridCornerDetector;
  readonly capacity: number;
  readonly historyLength: number;
  previous: ImagePyramid;
  current: ImagePyramid;

  count = 0;
  readonly id: Float64Array;
  readonly xy: Float64Array;
  readonly age: Int32Array;
  readonly retryAt: Int32Array;
  readonly history: Float32Array;
  readonly historyCount: Int32Array;
  readonly indexOfId = new Map<number, number>();
  /** Anchor patches (null when drift correction is off), each feature's slot (−1: none) and deformation. */
  readonly anchors: AnchorStore | null;
  readonly slot: Int32Array;
  readonly deform: Float64Array;
  /**
   * For a feature placed from another camera's anchor: how a patch of that
   * camera's current image appears in this one's (row-major 2×2), and which
   * camera that is (−1: none). It depends on the depth and tilt of the surface
   * and changes slowly, so the last value starts the next alignment.
   */
  readonly cross: Float64Array;
  readonly crossFrom: Int16Array;
  private readonly freeSlots: Int32Array;
  private freeCount = 0;

  // Working memory.
  readonly to: Float64Array;
  readonly warps: Float64Array;
  readonly status: Uint8Array;
  readonly residual: Float32Array;
  readonly keep: Uint8Array;
  readonly renew: Uint8Array;
  readonly bearing: Float64Array;
  readonly sampleA: Float64Array;
  readonly sampleB: Float64Array;
  readonly sampleIndex: Int32Array;
  readonly flags: Uint8Array;
  readonly detected: Float64Array;
  stats = emptyStats();

  constructor(
    index: number,
    camera: RigCamera,
    capacity: number,
    levels: number,
    padding: number,
    historyLength: number,
    detector: Partial<CornerDetectorOptions>,
    anchor: Partial<AnchorOptions> | null,
  ) {
    this.index = index;
    this.model = camera.model;
    this.width = camera.model.width;
    this.height = camera.model.height;
    this.imuFromCamera = quat.normalize(camera.imuFromCamera.q);
    this.cameraFromImu = quat.conj(this.imuFromCamera);
    this.radPerPixel = radiansPerPixel(camera.model);
    this.capacity = capacity;
    this.historyLength = historyLength;
    const usable = Math.min(levels, maxPyramidLevels(this.width, this.height));
    this.previous = new ImagePyramid(this.width, this.height, usable, padding);
    this.current = new ImagePyramid(this.width, this.height, usable, padding);
    this.detector = new GridCornerDetector(this.width, this.height, detector);
    this.id = new Float64Array(capacity);
    this.xy = new Float64Array(2 * capacity);
    this.age = new Int32Array(capacity);
    this.retryAt = new Int32Array(capacity);
    this.history = new Float32Array(2 * capacity * historyLength);
    this.historyCount = new Int32Array(capacity);
    this.anchors = anchor ? new AnchorStore(capacity, anchor) : null;
    this.slot = new Int32Array(capacity).fill(-1);
    this.deform = new Float64Array(4 * capacity);
    this.cross = new Float64Array(4 * capacity);
    this.crossFrom = new Int16Array(capacity).fill(-1);
    this.freeSlots = new Int32Array(capacity);
    this.resetSlots();
    this.to = new Float64Array(2 * capacity);
    this.warps = new Float64Array(4 * capacity);
    this.status = new Uint8Array(capacity);
    this.residual = new Float32Array(capacity);
    this.keep = new Uint8Array(capacity);
    this.renew = new Uint8Array(capacity);
    this.bearing = new Float64Array(3 * capacity);
    this.sampleA = new Float64Array(3 * capacity);
    this.sampleB = new Float64Array(3 * capacity);
    this.sampleIndex = new Int32Array(capacity);
    this.flags = new Uint8Array(capacity);
    this.detected = new Float64Array(2 * capacity);
  }

  clear(): void {
    this.count = 0;
    this.indexOfId.clear();
    this.stats = emptyStats();
    this.resetSlots();
    this.detector.reset();
  }

  private resetSlots(): void {
    // Popped from the end, so slots are handed out in increasing order.
    for (let k = 0; k < this.capacity; k++) this.freeSlots[k] = this.capacity - 1 - k;
    this.freeCount = this.capacity;
    this.slot.fill(-1);
  }

  /**
   * Take the patch around feature k in the current image as its anchor,
   * replacing any it had. Without one (too little texture, or drift correction
   * off) the feature is simply tracked frame to frame.
   */
  anchor(k: number): void {
    const anchors = this.anchors;
    if (anchors === null) return;
    let slot = this.slot[k];
    if (slot < 0) {
      if (this.freeCount === 0) return;
      slot = this.freeSlots[--this.freeCount];
    }
    if (anchors.create(slot, this.current.levels[0], this.xy[2 * k], this.xy[2 * k + 1])) {
      this.slot[k] = slot;
      this.deform[4 * k] = 1;
      this.deform[4 * k + 1] = 0;
      this.deform[4 * k + 2] = 0;
      this.deform[4 * k + 3] = 1;
    } else {
      this.slot[k] = -1;
      this.freeSlots[this.freeCount++] = slot;
    }
  }

  /** Give up feature k's anchor, if it has one. */
  unanchor(k: number): void {
    const slot = this.slot[k];
    if (slot >= 0) {
      this.freeSlots[this.freeCount++] = slot;
      this.slot[k] = -1;
    }
  }

  /** Append a feature seen for the first time in this camera. Returns its index. */
  add(id: number, u: number, v: number, frame: number): number {
    const k = this.count++;
    this.id[k] = id;
    this.xy[2 * k] = u;
    this.xy[2 * k + 1] = v;
    this.age[k] = 0;
    this.retryAt[k] = frame;
    this.slot[k] = -1;
    this.crossFrom[k] = -1;
    const h = 2 * k * this.historyLength;
    this.history[h] = u;
    this.history[h + 1] = v;
    this.historyCount[k] = 1;
    this.indexOfId.set(id, k);
    return k;
  }

  /**
   * Put a feature seen for the first time in this camera in the place of
   * feature k, which turned out to be the same point under another id.
   */
  replace(k: number, id: number, u: number, v: number, frame: number): void {
    this.unanchor(k);
    this.indexOfId.delete(this.id[k]);
    this.id[k] = id;
    this.xy[2 * k] = u;
    this.xy[2 * k + 1] = v;
    this.age[k] = 0;
    this.retryAt[k] = frame;
    this.crossFrom[k] = -1;
    const h = 2 * k * this.historyLength;
    this.history[h] = u;
    this.history[h + 1] = v;
    this.historyCount[k] = 1;
    this.indexOfId.set(id, k);
  }

  /** Move a feature to a new position within the same frame (stereo re-alignment). */
  move(k: number, u: number, v: number): void {
    this.xy[2 * k] = u;
    this.xy[2 * k + 1] = v;
    const h = 2 * (k * this.historyLength + this.historyCount[k] - 1);
    this.history[h] = u;
    this.history[h + 1] = v;
  }

  /** Record a feature's position in a new frame. */
  advance(k: number, u: number, v: number): void {
    this.xy[2 * k] = u;
    this.xy[2 * k + 1] = v;
    this.age[k]++;
    const base = 2 * k * this.historyLength;
    let n = this.historyCount[k];
    if (n === this.historyLength) {
      this.history.copyWithin(base, base + 2, base + 2 * n);
      n--;
    }
    this.history[base + 2 * n] = u;
    this.history[base + 2 * n + 1] = v;
    this.historyCount[k] = n + 1;
  }

  /** Drop the features whose `keep` flag is 0, closing the gaps. */
  compact(): void {
    const n = this.count;
    const hl = 2 * this.historyLength;
    let w = 0;
    for (let r = 0; r < n; r++) {
      if (this.keep[r] === 0) {
        this.unanchor(r);
        continue;
      }
      if (w !== r) {
        this.id[w] = this.id[r];
        this.xy[2 * w] = this.xy[2 * r];
        this.xy[2 * w + 1] = this.xy[2 * r + 1];
        this.age[w] = this.age[r];
        this.retryAt[w] = this.retryAt[r];
        this.slot[w] = this.slot[r];
        this.slot[r] = -1;
        this.deform[4 * w] = this.deform[4 * r];
        this.deform[4 * w + 1] = this.deform[4 * r + 1];
        this.deform[4 * w + 2] = this.deform[4 * r + 2];
        this.deform[4 * w + 3] = this.deform[4 * r + 3];
        this.cross[4 * w] = this.cross[4 * r];
        this.cross[4 * w + 1] = this.cross[4 * r + 1];
        this.cross[4 * w + 2] = this.cross[4 * r + 2];
        this.cross[4 * w + 3] = this.cross[4 * r + 3];
        this.crossFrom[w] = this.crossFrom[r];
        this.historyCount[w] = this.historyCount[r];
        this.history.copyWithin(w * hl, r * hl, r * hl + 2 * this.historyCount[r]);
      }
      w++;
    }
    this.count = w;
    this.indexOfId.clear();
    for (let k = 0; k < w; k++) this.indexOfId.set(this.id[k], k);
  }

  /** True when (u, v) leaves room for a tracking window. */
  inside(u: number, v: number, border: number): boolean {
    return u >= border && v >= border && u <= this.width - border && v <= this.height - border;
  }

  /** Index of the nearest feature within `radius` pixels of (u, v), or −1. */
  nearest(u: number, v: number, radius: number): number {
    let best = -1;
    let best2 = radius * radius;
    for (let k = 0; k < this.count; k++) {
      const du = this.xy[2 * k] - u;
      const dv = this.xy[2 * k + 1] - v;
      const d2 = du * du + dv * dv;
      if (d2 <= best2) {
        best2 = d2;
        best = k;
      }
    }
    return best;
  }
}

/** One direction of a stereo pair: features of `from` are looked for in `to`. */
class StereoLink {
  readonly from: CameraState;
  readonly to: CameraState;
  readonly geometry: StereoGeometry;
  readonly search: EpipolarSearch;
  /** Epipolar threshold as an angle in the `to` camera. */
  readonly threshold: number;
  /** False when patches look the same in both cameras, so no warp is ever needed. */
  readonly needsWarp: boolean;

  // Working memory for a batch of matches.
  readonly source: Int32Array;
  readonly target: Int32Array;
  readonly fromXy: Float64Array;
  readonly toXy: Float64Array;
  readonly toXy2: Float64Array;
  readonly hasSecond: Uint8Array;
  readonly warps: Float64Array;
  readonly status: Uint8Array;
  readonly status2: Uint8Array;
  readonly residual: Float32Array;
  readonly residual2: Float32Array;

  constructor(
    from: CameraState,
    to: CameraState,
    cameras: RigCamera[],
    stereo: StereoOptions,
    border: number,
    scanHalfWindow: number,
    warpThreshold: number,
  ) {
    this.from = from;
    this.to = to;
    this.geometry = new StereoGeometry(cameras[from.index], cameras[to.index]);
    this.search = new EpipolarSearch(this.geometry, from.model, to.model, {
      minDepth: stereo.minDepth,
      minCorrelation: stereo.minCorrelation,
      halfWindow: scanHalfWindow,
      border,
    });
    this.threshold = stereo.epipolarThresholdPixels * to.radPerPixel;
    const n = from.capacity;
    this.source = new Int32Array(n);
    this.target = new Int32Array(n);
    this.fromXy = new Float64Array(2 * n);
    this.toXy = new Float64Array(2 * n);
    this.toXy2 = new Float64Array(2 * n);
    this.hasSecond = new Uint8Array(n);
    this.warps = new Float64Array(4 * n);
    this.status = new Uint8Array(n);
    this.status2 = new Uint8Array(n);
    this.residual = new Float32Array(n);
    this.residual2 = new Float32Array(n);

    // Probe the image: if no patch anywhere would be warped noticeably, never compute warps.
    let needsWarp = false;
    const jac = new Float64Array(4);
    for (let gy = 1; gy <= 3 && !needsWarp; gy++) {
      for (let gx = 1; gx <= 3 && !needsWarp; gx++) {
        const u = (from.width * gx) / 4;
        const v = (from.height * gy) / 4;
        for (const rho of [0, 0.5 / stereo.minDepth]) {
          if (
            pixelMapJacobian(
              from.model,
              to.model,
              this.geometry.rotation,
              this.geometry.translation,
              rho,
              u,
              v,
              jac,
              0,
            ) &&
            !isNearIdentity(jac, 0, warpThreshold)
          ) {
            needsWarp = true;
          }
        }
      }
    }
    this.needsWarp = needsWarp;
  }
}

const scratchF0 = v3.vec3();
const scratchF1 = v3.vec3();
const scratchP = v3.vec3();
const scratchUv0 = new Float64Array(2);
const scratchUv1 = new Float64Array(2);

/**
 * The 2×2 Jacobian of the mapping from pixels of one camera to pixels of
 * another (or of the same camera after a rotation) around (u, v), by finite
 * differences: where do this pixel and its right and lower neighbours land?
 *
 * The scene around the feature is taken to be a small plane facing the first
 * camera at inverse depth `rho`; with `rho` = 0 only the rotation matters.
 * Written row-major to `out[offset … offset+3]`. False if a projection fails.
 */
function pixelMapJacobian(
  first: CameraModel,
  second: CameraModel,
  rotation: Mat3,
  translation: Vec3Like | null,
  rho: number,
  u: number,
  v: number,
  out: Float64Array,
  offset: number,
): boolean {
  const f0 = first.unproject(u, v, scratchF0);
  m3.mulVec(rotation, f0, scratchP);
  if (translation !== null) v3.addScaled(scratchP, translation, rho, scratchP);
  if (!second.project(scratchP, scratchUv0)) return false;
  for (let axis = 0; axis < 2; axis++) {
    const f1 = first.unproject(u + (axis === 0 ? 1 : 0), v + (axis === 0 ? 0 : 1), scratchF1);
    // The neighbour's ray meets the plane through the feature that faces the camera.
    const s = 1 / v3.dot(f0, f1);
    m3.mulVec(rotation, f1, scratchP);
    v3.scale(scratchP, s, scratchP);
    if (translation !== null) v3.addScaled(scratchP, translation, rho, scratchP);
    if (!second.project(scratchP, scratchUv1)) return false;
    out[offset + axis] = scratchUv1[0] - scratchUv0[0];
    out[offset + 2 + axis] = scratchUv1[1] - scratchUv0[1];
  }
  return (
    Number.isFinite(out[offset]) &&
    Number.isFinite(out[offset + 1]) &&
    Number.isFinite(out[offset + 2]) &&
    Number.isFinite(out[offset + 3])
  );
}

function isNearIdentity(m: Float64Array, offset: number, tolerance: number): boolean {
  return (
    Math.abs(m[offset] - 1) < tolerance &&
    Math.abs(m[offset + 1]) < tolerance &&
    Math.abs(m[offset + 2]) < tolerance &&
    Math.abs(m[offset + 3] - 1) < tolerance
  );
}

function setIdentity(m: Float64Array, offset: number): void {
  m[offset] = 1;
  m[offset + 1] = 0;
  m[offset + 2] = 0;
  m[offset + 3] = 1;
}

export class FeatureTracker {
  /** The Lucas–Kanade options in use. */
  readonly trackerOptions: LucasKanadeOptions;
  /** The corner detector options in use, per camera. */
  readonly detectorOptions: readonly CornerDetectorOptions[];

  private readonly settings: ResolvedConfig;
  private readonly cameras: CameraState[];
  private readonly links: StereoLink[];
  /** For each camera, the links that start from it. */
  private readonly linksFrom: StereoLink[][];
  private readonly lk: LucasKanade;
  private readonly border: number;
  private readonly ransac = new EpipolarRansac();
  private readonly ransacOptions: RansacOptions;
  private readonly clock: (() => number) | null;
  private rng: Rng;
  private nextId = 0;
  private frame = -1;
  private readonly timingsValue: FrameTimings = {
    pyramid: 0,
    track: 0,
    anchor: 0,
    motionCheck: 0,
    stereo: 0,
    detect: 0,
    total: 0,
  };

  private readonly rotation: Mat3 = m3.mat3();
  private readonly qPrevFromCurr = quat.quat();
  private readonly qCurrFromPrev = quat.quat();
  private readonly f = v3.vec3();
  private readonly g = v3.vec3();
  private readonly uv = new Float64Array(2);
  private readonly jac = new Float64Array(4);
  /** Result of `alignAcross`: position, and the cross deformation. */
  private readonly crossUv = new Float64Array(2);
  private readonly crossC = new Float64Array(4);

  constructor(config: FeatureTrackerConfig) {
    if (!config.cameras || config.cameras.length === 0) {
      throw new Error('FeatureTracker: needs at least one camera');
    }
    const settings: ResolvedConfig = {
      maxFeatures: Math.max(1, Math.round(config.maxFeatures ?? 150)),
      pyramidLevels: Math.max(1, Math.round(config.pyramidLevels ?? 4)),
      maxForwardBackwardError: config.maxForwardBackwardError ?? 0.5,
      backwardTopLevel: config.backwardTopLevel ?? 1,
      forwardBackward: config.forwardBackward ?? 'unconfirmed',
      motionCheck: {
        enabled: true,
        thresholdPixels: 1.5,
        maxIterations: DEFAULT_RANSAC_OPTIONS.maxIterations,
        confidence: DEFAULT_RANSAC_OPTIONS.confidence,
        ...config.motionCheck,
      },
      stereo: {
        minDepth: 0.25,
        epipolarThresholdPixels: 1.5,
        refine: true,
        retryInterval: 5,
        minCorrelation: 0.7,
        ...config.stereo,
      },
      anchor: {
        enabled: true,
        maxCorrection: 1.5,
        maxIterations: DEFAULT_ANCHOR_OPTIONS.maxIterations,
        minScale: DEFAULT_ANCHOR_OPTIONS.minScale,
        maxScale: DEFAULT_ANCHOR_OPTIONS.maxScale,
        ignoreBlur: DEFAULT_ANCHOR_OPTIONS.ignoreBlur,
        ...config.anchor,
      },
      warpThreshold: config.warpThreshold ?? (config.anchor?.enabled === false ? 0.003 : 0.02),
      historyLength: Math.max(1, Math.round(config.historyLength ?? 30)),
      seed: config.seed ?? 1,
    };
    this.settings = settings;
    this.clock = config.clock ?? null;
    this.trackerOptions = { ...DEFAULT_LUCAS_KANADE_OPTIONS, ...config.tracker };
    this.lk = new LucasKanade(this.trackerOptions);
    this.border = this.lk.border;
    this.ransacOptions = {
      ...DEFAULT_RANSAC_OPTIONS,
      maxIterations: settings.motionCheck.maxIterations,
      confidence: settings.motionCheck.confidence,
    };
    this.rng = new Rng(settings.seed);

    const padding = this.trackerOptions.halfWindow + 2;
    // Anchors are matched with the same window and the same tolerances as the tracker.
    const anchorOptions: Partial<AnchorOptions> | null = settings.anchor.enabled
      ? {
          halfWindow: Math.max(2, this.trackerOptions.halfWindow),
          maxIterations: settings.anchor.maxIterations,
          minScale: settings.anchor.minScale,
          maxScale: settings.anchor.maxScale,
          ignoreBlur: settings.anchor.ignoreBlur,
          minEigenvalue: this.trackerOptions.minEigenvalue,
          maxResidual: this.trackerOptions.maxResidual,
          brightness: this.trackerOptions.brightness,
          minGain: this.trackerOptions.minGain,
        }
      : null;
    const detectorOptions: CornerDetectorOptions[] = [];
    this.cameras = config.cameras.map((camera, index) => {
      const { width, height } = camera.model;
      // About 1.3 cells per wanted feature, so that one corner per cell is nearly enough.
      const cellSize = Math.max(
        8,
        Math.round(Math.sqrt((width * height) / (1.3 * settings.maxFeatures))),
      );
      const options: CornerDetectorOptions = {
        ...DEFAULT_CORNER_DETECTOR_OPTIONS,
        cellSize,
        minDistance: Math.max(4, Math.round(0.4 * cellSize)),
        ...config.detector,
      };
      options.border = Math.max(options.border, this.border);
      detectorOptions.push(options);
      return new CameraState(
        index,
        camera,
        settings.maxFeatures,
        settings.pyramidLevels,
        padding,
        settings.historyLength,
        options,
        anchorOptions,
      );
    });
    this.detectorOptions = detectorOptions;

    this.links = [];
    this.linksFrom = this.cameras.map(() => []);
    const scanHalfWindow = Math.min(3, this.trackerOptions.halfWindow);
    for (const pair of config.stereoPairs ?? []) {
      const [a, b] = pair;
      if (
        !Number.isInteger(a) ||
        !Number.isInteger(b) ||
        a === b ||
        a < 0 ||
        b < 0 ||
        a >= this.cameras.length ||
        b >= this.cameras.length
      ) {
        throw new Error(
          `FeatureTracker: stereo pair [${a}, ${b}] does not name two cameras of the rig`,
        );
      }
      for (const [from, to] of [
        [a, b],
        [b, a],
      ]) {
        const link = new StereoLink(
          this.cameras[from],
          this.cameras[to],
          config.cameras,
          settings.stereo,
          this.border,
          scanHalfWindow,
          settings.warpThreshold,
        );
        this.links.push(link);
        this.linksFrom[from].push(link);
      }
    }
  }

  /** Number of cameras in the rig. */
  get cameraCount(): number {
    return this.cameras.length;
  }

  /** Most features followed per camera. */
  get maxFeatures(): number {
    return this.settings.maxFeatures;
  }

  /** Forget every feature and start again; the next frame is treated as the first. */
  reset(): void {
    for (const camera of this.cameras) camera.clear();
    this.rng = new Rng(this.settings.seed);
    this.nextId = 0;
    this.frame = -1;
    const t = this.timingsValue;
    t.pyramid = t.track = t.anchor = t.motionCheck = t.stereo = t.detect = t.total = 0;
  }

  /**
   * Process one synchronised set of images, one per camera.
   *
   * @param tNs mid-exposure time, integer nanoseconds
   * @param images one image per camera, in the order of the configuration;
   *   they are copied, so the caller may reuse the buffers
   * @param prevImuFromCurrImu optional rotation of the IMU frame between the
   *   previous frame and this one (maps vectors in the current IMU frame to
   *   the previous one), integrated from the gyroscope by the caller. It is
   *   used to predict where features moved and to make outlier rejection a
   *   two-point problem.
   * @returns every feature currently followed, in every camera
   */
  process(tNs: number, images: GrayImage[], prevImuFromCurrImu?: QuatLike): FeatureFrame {
    const cameras = this.cameras;
    if (images.length !== cameras.length) {
      throw new Error(`FeatureTracker: expected ${cameras.length} images, got ${images.length}`);
    }
    // Checked before anything changes, so that a rejected call leaves the tracker as it was.
    for (let c = 0; c < cameras.length; c++) {
      const image = images[c];
      const camera = cameras[c];
      if (
        !image ||
        image.width !== camera.width ||
        image.height !== camera.height ||
        image.data.length < camera.width * camera.height
      ) {
        throw new Error(
          `FeatureTracker: image ${c} must be ${camera.width}×${camera.height}, the size of its camera model`,
        );
      }
    }
    const clock = this.clock;
    const timings = this.timingsValue;
    const start = clock ? clock() : 0;
    let mark = start;
    timings.pyramid = timings.track = timings.anchor = timings.motionCheck = 0;
    timings.stereo = timings.detect = 0;

    const first = this.frame < 0;
    this.frame++;
    for (let c = 0; c < cameras.length; c++) {
      const camera = cameras[c];
      const swap = camera.previous;
      camera.previous = camera.current;
      camera.current = swap;
      camera.current.build(images[c]);
      camera.stats = emptyStats();
    }
    if (clock) {
      const now = clock();
      timings.pyramid = now - mark;
      mark = now;
    }

    // A rotation that is not a usable quaternion is treated as not given.
    let rotation: QuatLike | undefined = undefined;
    if (prevImuFromCurrImu) {
      const n = Math.hypot(
        prevImuFromCurrImu[0],
        prevImuFromCurrImu[1],
        prevImuFromCurrImu[2],
        prevImuFromCurrImu[3],
      );
      if (n > 1e-6 && Number.isFinite(n)) rotation = prevImuFromCurrImu;
    }

    if (!first) {
      for (const camera of cameras) this.trackTemporal(camera, rotation);
      if (clock) {
        const now = clock();
        // trackTemporal times the anchor alignment and the motion check on its own.
        timings.track = now - mark - timings.motionCheck - timings.anchor;
        mark = now;
      }
      this.maintainStereo();
      if (clock) {
        const now = clock();
        timings.stereo += now - mark;
        mark = now;
      }
    }

    for (let c = 0; c < cameras.length; c++) {
      this.detect(cameras[c], images[c]);
      if (clock) {
        const now = clock();
        timings.detect += now - mark;
        mark = now;
      }
      for (const link of this.linksFrom[c]) this.matchStereo(link);
      if (clock) {
        const now = clock();
        timings.stereo += now - mark;
        mark = now;
      }
    }

    const observations: FeatureObservation[] = [];
    for (const camera of cameras) {
      let stereo = 0;
      for (let k = 0; k < camera.count; k++) {
        const id = camera.id[k];
        observations.push({
          id,
          camera: camera.index,
          u: camera.xy[2 * k],
          v: camera.xy[2 * k + 1],
        });
        if (this.seenElsewhere(id, camera.index)) stereo++;
      }
      camera.stats.live = camera.count;
      camera.stats.stereo = stereo;
    }
    if (clock) timings.total = clock() - start;
    return { tNs, observations };
  }

  /** The features currently followed in one camera, with what is needed to draw them. */
  features(camera: number): TrackedFeature[] {
    const state = this.cameras[camera];
    if (!state) throw new Error(`FeatureTracker: no camera ${camera}`);
    const out: TrackedFeature[] = [];
    const hl = 2 * state.historyLength;
    for (let k = 0; k < state.count; k++) {
      out.push({
        id: state.id[k],
        camera,
        u: state.xy[2 * k],
        v: state.xy[2 * k + 1],
        age: state.age[k],
        stereo: this.seenElsewhere(state.id[k], camera),
        history: state.history.slice(k * hl, k * hl + 2 * state.historyCount[k]),
        deformation: state.slot[k] >= 0 ? state.deform.slice(4 * k, 4 * k + 4) : null,
      });
    }
    return out;
  }

  /** Counters for one camera from the last frame. */
  stats(camera: number): Readonly<CameraFrameStats> {
    const state = this.cameras[camera];
    if (!state) throw new Error(`FeatureTracker: no camera ${camera}`);
    return state.stats;
  }

  /** Time spent in each step of the last frame, if a clock was configured. */
  get timings(): Readonly<FrameTimings> {
    return this.timingsValue;
  }

  private seenElsewhere(id: number, camera: number): boolean {
    for (const other of this.cameras) {
      if (other.index !== camera && other.indexOfId.has(id)) return true;
    }
    return false;
  }

  /** Follow one camera's features from its previous image into its current one. */
  private trackTemporal(camera: CameraState, rotation: QuatLike | undefined): void {
    const n = camera.count;
    if (n === 0) return;
    const { model, xy, to, warps, status, keep, bearing, stats } = camera;
    const settings = this.settings;
    const f = this.f;
    const g = this.g;
    const uv = this.uv;

    // Where the gyroscope says each feature went: its bearing, turned by the
    // camera's rotation, projected again.
    let useWarps = false;
    if (rotation) {
      const qPrevFromCurr = this.qPrevFromCurr;
      quat.mul(camera.cameraFromImu, rotation, qPrevFromCurr);
      quat.mul(qPrevFromCurr, camera.imuFromCamera, qPrevFromCurr);
      quat.normalize(qPrevFromCurr, qPrevFromCurr);
      quat.conj(qPrevFromCurr, this.qCurrFromPrev);
      const angle = 2 * Math.acos(Math.min(1, Math.abs(qPrevFromCurr[3])));
      // A rotation by θ changes no entry of a patch's Jacobian by much more than 2θ.
      useWarps = angle > 0.5 * settings.warpThreshold;
      if (useWarps) m3.fromQuat(this.qCurrFromPrev, this.rotation);
      for (let k = 0; k < n; k++) {
        const u = xy[2 * k];
        const v = xy[2 * k + 1];
        model.unproject(u, v, f);
        bearing[3 * k] = f[0];
        bearing[3 * k + 1] = f[1];
        bearing[3 * k + 2] = f[2];
        quat.rotate(this.qCurrFromPrev, f, g);
        if (model.project(g, uv) && Number.isFinite(uv[0]) && Number.isFinite(uv[1])) {
          to[2 * k] = uv[0];
          to[2 * k + 1] = uv[1];
        } else {
          // Turned out of view: an impossible guess makes the tracker drop it.
          to[2 * k] = -1e6;
          to[2 * k + 1] = -1e6;
        }
        if (useWarps) {
          if (
            !pixelMapJacobian(model, model, this.rotation, null, 0, u, v, warps, 4 * k) ||
            isNearIdentity(warps, 4 * k, settings.warpThreshold)
          ) {
            setIdentity(warps, 4 * k);
          }
        }
      }
    } else if (settings.motionCheck.enabled) {
      for (let k = 0; k < n; k++) {
        model.unproject(xy[2 * k], xy[2 * k + 1], f);
        bearing[3 * k] = f[0];
        bearing[3 * k + 1] = f[1];
        bearing[3 * k + 2] = f[2];
      }
    }

    const request = {
      count: n,
      from: xy,
      to,
      useInitialGuess: rotation !== undefined,
      warps: useWarps ? warps : null,
      status,
      residual: camera.residual,
      maxForwardBackwardError: settings.maxForwardBackwardError,
      backwardTopLevel: settings.backwardTopLevel,
    };
    this.lk.track(camera.previous, camera.current, request);
    for (let k = 0; k < n; k++) {
      if (status[k] === TrackStatus.Ok && !camera.inside(to[2 * k], to[2 * k + 1], this.border)) {
        status[k] = TrackStatus.OutOfBounds;
      }
    }

    // Re-align each result with the feature's anchor: frame-to-frame tracking
    // supplies the starting point, the anchor decides the position.
    const renew = camera.renew;
    const anchors = camera.anchors;
    if (anchors !== null) {
      const t0 = this.clock ? this.clock() : 0;
      const level = camera.current.levels[0];
      const deform = camera.deform;
      const maxCorrection2 = settings.anchor.maxCorrection * settings.anchor.maxCorrection;
      for (let k = 0; k < n; k++) {
        renew[k] = 0;
        if (status[k] !== TrackStatus.Ok) continue;
        const slot = camera.slot[k];
        if (slot < 0) {
          renew[k] = 1;
          continue;
        }
        // The patch's deformation since the anchor, carried through this
        // frame's rotation when that is known.
        let m00 = deform[4 * k];
        let m01 = deform[4 * k + 1];
        let m10 = deform[4 * k + 2];
        let m11 = deform[4 * k + 3];
        if (useWarps) {
          const w00 = warps[4 * k];
          const w01 = warps[4 * k + 1];
          const w10 = warps[4 * k + 2];
          const w11 = warps[4 * k + 3];
          const a00 = w00 * m00 + w01 * m10;
          const a01 = w00 * m01 + w01 * m11;
          m10 = w10 * m00 + w11 * m10;
          m11 = w10 * m01 + w11 * m11;
          m00 = a00;
          m01 = a01;
        }
        const u = to[2 * k];
        const v = to[2 * k + 1];
        if (anchors.align(slot, level, u, v, m00, m01, m10, m11) === TrackStatus.Ok) {
          const du = anchors.u - u;
          const dv = anchors.v - v;
          if (
            du * du + dv * dv <= maxCorrection2 &&
            camera.inside(anchors.u, anchors.v, this.border)
          ) {
            to[2 * k] = anchors.u;
            to[2 * k + 1] = anchors.v;
            deform[4 * k] = anchors.deformation[0];
            deform[4 * k + 1] = anchors.deformation[1];
            deform[4 * k + 2] = anchors.deformation[2];
            deform[4 * k + 3] = anchors.deformation[3];
            continue;
          }
        }
        // The anchor did not confirm the result. If the forward-backward check
        // does, the feature goes on from the frame-to-frame position with a
        // new anchor taken there.
        renew[k] = 1;
      }
      if (this.clock) this.timingsValue.anchor += this.clock() - t0;
    }

    // Forward-backward check: of every result, or only of those no anchor vouches for.
    if (settings.maxForwardBackwardError > 0) {
      const everything = anchors === null || settings.forwardBackward === 'always';
      this.lk.verifyBackward(camera.previous, camera.current, request, everything ? null : renew);
    }

    let kept = 0;
    for (let k = 0; k < n; k++) {
      const s = status[k];
      keep[k] = s === TrackStatus.Ok ? 1 : 0;
      switch (s) {
        case TrackStatus.Ok:
          kept++;
          break;
        case TrackStatus.OutOfBounds:
          stats.lostOutOfBounds++;
          break;
        case TrackStatus.LowTexture:
          stats.lostLowTexture++;
          break;
        case TrackStatus.NotConverged:
          stats.lostNotConverged++;
          break;
        case TrackStatus.HighResidual:
          stats.lostResidual++;
          break;
        default:
          stats.lostForwardBackward++;
      }
    }

    if (settings.motionCheck.enabled && kept > 0) {
      const t0 = this.clock ? this.clock() : 0;
      // Bearings of the surviving matches in both frames.
      const a = camera.sampleA;
      const b = camera.sampleB;
      const index = camera.sampleIndex;
      let m = 0;
      for (let k = 0; k < n; k++) {
        if (keep[k] === 0) continue;
        model.unproject(to[2 * k], to[2 * k + 1], f);
        if (rotation) quat.rotate(this.qPrevFromCurr, f, f);
        a[3 * m] = bearing[3 * k];
        a[3 * m + 1] = bearing[3 * k + 1];
        a[3 * m + 2] = bearing[3 * k + 2];
        b[3 * m] = f[0];
        b[3 * m + 1] = f[1];
        b[3 * m + 2] = f[2];
        index[m++] = k;
      }
      const options = this.ransacOptions;
      options.threshold = settings.motionCheck.thresholdPixels * camera.radPerPixel;
      const flags = camera.flags;
      // A handful of survivors of a frame in which nearly everything was lost
      // are more likely to have locked on to something similar than to be
      // right. With a known rotation two matches are enough to test them;
      // without one, a fit with eight unknowns says nothing about so few,
      // and they go too.
      const few = m < UNVERIFIABLE_REMNANT * n;
      const tested = rotation
        ? this.ransac.twoPoint(m, a, b, flags, this.rng, options).model !== 'untested'
        : !few && this.ransac.eightPoint(m, a, b, flags, this.rng, options).tested;
      if (few && !tested) flags.fill(0, 0, m);
      for (let j = 0; j < m; j++) {
        if (flags[j] === 0) {
          keep[index[j]] = 0;
          stats.lostMotion++;
          kept--;
        }
      }
      if (this.clock) this.timingsValue.motionCheck += this.clock() - t0;
    }

    for (let k = 0; k < n; k++) {
      if (keep[k] === 0) continue;
      camera.advance(k, to[2 * k], to[2 * k + 1]);
      if (anchors !== null && renew[k] === 1) {
        if (camera.slot[k] >= 0) stats.reanchored++;
        camera.anchor(k);
      }
    }
    camera.compact();
    stats.tracked = kept;
    stats.lost = n - kept;
  }

  /**
   * Features that two cameras share: re-align the second to the first (if
   * configured) and drop the second's when the pair no longer obeys the
   * rig's geometry.
   */
  private maintainStereo(): void {
    const settings = this.settings;
    const f = this.f;
    const g = this.g;
    // Each pair once: the links come in both directions, the first being as configured.
    for (let l = 0; l < this.links.length; l += 2) {
      const link = this.links[l];
      const a = link.from;
      const b = link.to;
      let m = 0;
      for (let i = 0; i < a.count; i++) {
        const j = b.indexOfId.get(a.id[i]);
        if (j === undefined) continue;
        link.source[m] = i;
        link.target[m] = j;
        link.fromXy[2 * m] = a.xy[2 * i];
        link.fromXy[2 * m + 1] = a.xy[2 * i + 1];
        link.toXy[2 * m] = b.xy[2 * j];
        link.toXy[2 * m + 1] = b.xy[2 * j + 1];
        m++;
      }
      if (m === 0) continue;
      const minDepth = 0.8 * settings.stereo.minDepth;
      let dropped = 0;
      for (let k = 0; k < b.count; k++) b.keep[k] = 1;
      if (settings.stereo.refine && a.anchors !== null) {
        // Both cameras look at the same piece of the world, so the second
        // camera's feature is placed by aligning its image with the anchor
        // the first camera holds: the two positions then refer to the very
        // same patch, whatever the surface's depth and tilt.
        for (let k = 0; k < m; k++) {
          const i = link.source[k];
          const j = link.target[k];
          a.model.unproject(link.fromXy[2 * k], link.fromXy[2 * k + 1], f);
          let ok = false;
          if (this.alignAcross(link, i, j, k, link.toXy[2 * k], link.toXy[2 * k + 1])) {
            b.model.unproject(this.crossUv[0], this.crossUv[1], g);
            if (link.geometry.isConsistent(f, g, link.threshold, minDepth)) {
              b.move(j, this.crossUv[0], this.crossUv[1]);
              b.cross.set(this.crossC, 4 * j);
              b.crossFrom[j] = a.index;
              ok = true;
            }
          }
          if (!ok) {
            // Otherwise the position the second camera tracked on its own must do.
            b.crossFrom[j] = -1;
            b.model.unproject(b.xy[2 * j], b.xy[2 * j + 1], g);
            ok = link.geometry.isConsistent(f, g, link.threshold, minDepth);
          }
          if (!ok) {
            b.keep[j] = 0;
            dropped++;
          }
        }
      } else {
        // Without anchors: re-align the second camera's feature with the
        // first camera's current patch, by translation only.
        if (settings.stereo.refine) {
          if (link.needsWarp) {
            for (let k = 0; k < m; k++)
              this.stereoWarp(link, k, link.toXy[2 * k], link.toXy[2 * k + 1]);
          }
          this.lk.track(a.current, b.current, {
            count: m,
            from: link.fromXy,
            to: link.toXy,
            useInitialGuess: true,
            warps: link.needsWarp ? link.warps : null,
            status: link.status,
            residual: link.residual,
            // The second camera's own track is already within a fraction of a
            // pixel: full resolution is enough.
            topLevel: 0,
          });
        }
        for (let k = 0; k < m; k++) {
          const j = link.target[k];
          a.model.unproject(link.fromXy[2 * k], link.fromXy[2 * k + 1], f);
          let ok = false;
          if (
            settings.stereo.refine &&
            link.status[k] === TrackStatus.Ok &&
            b.inside(link.toXy[2 * k], link.toXy[2 * k + 1], this.border)
          ) {
            // The re-aligned position, if the geometry allows it.
            b.model.unproject(link.toXy[2 * k], link.toXy[2 * k + 1], g);
            if (link.geometry.isConsistent(f, g, link.threshold, minDepth)) {
              b.move(j, link.toXy[2 * k], link.toXy[2 * k + 1]);
              ok = true;
            }
          }
          if (!ok) {
            // Otherwise the position the second camera tracked on its own must do.
            b.model.unproject(b.xy[2 * j], b.xy[2 * j + 1], g);
            ok = link.geometry.isConsistent(f, g, link.threshold, minDepth);
          }
          if (!ok) {
            b.keep[j] = 0;
            dropped++;
          }
        }
      }
      if (dropped > 0) {
        b.compact();
        b.stats.lostStereo += dropped;
        b.stats.lost += dropped;
        b.stats.tracked -= dropped;
      }
    }
  }

  /**
   * Place a feature of `link.to` by aligning that camera's image with the
   * anchor that `link.from` holds for the same point (its feature `i`),
   * starting from (u, v). `j` is the feature's index in `link.to`, or −1 if it
   * is not there yet; `k` its index in the link's batch, whose `fromXy` holds
   * the first camera's position.
   *
   * @returns true with the position in `crossUv` and the deformation between
   *   the two cameras' current images in `crossC`; false if the first camera
   *   has no anchor for the feature or the alignment does not hold
   */
  private alignAcross(
    link: StereoLink,
    i: number,
    j: number,
    k: number,
    u: number,
    v: number,
  ): boolean {
    const a = link.from;
    const b = link.to;
    const anchors = a.anchors;
    const slot = a.slot[i];
    if (anchors === null || slot < 0) return false;
    // How a patch of the first camera's current image appears in the second's:
    // as found last time, or else as the rig's geometry predicts for a small
    // surface facing the camera at the matched depth.
    let c00 = 1;
    let c01 = 0;
    let c10 = 0;
    let c11 = 1;
    if (j >= 0 && b.crossFrom[j] === a.index) {
      c00 = b.cross[4 * j];
      c01 = b.cross[4 * j + 1];
      c10 = b.cross[4 * j + 2];
      c11 = b.cross[4 * j + 3];
    } else if (link.needsWarp) {
      this.stereoWarp(link, k, u, v);
      c00 = link.warps[4 * k];
      c01 = link.warps[4 * k + 1];
      c10 = link.warps[4 * k + 2];
      c11 = link.warps[4 * k + 3];
    }
    // From the anchor to the second camera: anchor → first camera now → second camera now.
    const d00 = a.deform[4 * i];
    const d01 = a.deform[4 * i + 1];
    const d10 = a.deform[4 * i + 2];
    const d11 = a.deform[4 * i + 3];
    const det = d00 * d11 - d01 * d10;
    if (!(Math.abs(det) > 1e-9)) return false;
    const status = anchors.align(
      slot,
      b.current.levels[0],
      u,
      v,
      c00 * d00 + c01 * d10,
      c00 * d01 + c01 * d11,
      c10 * d00 + c11 * d10,
      c10 * d01 + c11 * d11,
    );
    if (status !== TrackStatus.Ok) return false;
    const au = anchors.u;
    const av = anchors.v;
    const limit = this.settings.anchor.maxCorrection;
    if (!((au - u) * (au - u) + (av - v) * (av - v) <= limit * limit)) return false;
    if (!b.inside(au, av, this.border)) return false;
    // Back to "first camera now → second camera now" for next time: M D⁻¹.
    const m = anchors.deformation;
    const i00 = d11 / det;
    const i01 = -d01 / det;
    const i10 = -d10 / det;
    const i11 = d00 / det;
    const c = this.crossC;
    c[0] = m[0] * i00 + m[1] * i10;
    c[1] = m[0] * i01 + m[1] * i11;
    c[2] = m[2] * i00 + m[3] * i10;
    c[3] = m[2] * i01 + m[3] * i11;
    this.crossUv[0] = au;
    this.crossUv[1] = av;
    return true;
  }

  /** The predicted deformation of feature k of a stereo batch, into `link.warps`. */
  private stereoWarp(link: StereoLink, k: number, toU: number, toV: number): void {
    const u = link.fromXy[2 * k];
    const v = link.fromXy[2 * k + 1];
    // Inverse depth from the current match when there is one, else mid-range.
    let rho = 0.25 / this.settings.stereo.minDepth;
    if (toU === toU) {
      link.from.model.unproject(u, v, this.f);
      link.to.model.unproject(toU, toV, this.g);
      const depth = link.geometry.depth(this.f, this.g);
      if (depth > 0) rho = Number.isFinite(depth) ? 1 / depth : 0;
    }
    if (
      !pixelMapJacobian(
        link.from.model,
        link.to.model,
        link.geometry.rotation,
        link.geometry.translation,
        rho,
        u,
        v,
        link.warps,
        4 * k,
      ) ||
      isNearIdentity(link.warps, 4 * k, this.settings.warpThreshold)
    ) {
      setIdentity(link.warps, 4 * k);
    }
  }

  /** Find new corners in one camera where its image has room. */
  private detect(camera: CameraState, image: GrayImage): void {
    const room = camera.capacity - camera.count;
    if (room <= 0) return;
    const found = camera.detector.detect(image, camera.xy, camera.count, room, camera.detected);
    for (let k = 0; k < found; k++) {
      camera.anchor(
        camera.add(this.nextId++, camera.detected[2 * k], camera.detected[2 * k + 1], this.frame),
      );
    }
    camera.stats.detected += found;
  }

  /** Look for the unpaired features of `link.from` in the image of `link.to`. */
  private matchStereo(link: StereoLink): void {
    const a = link.from;
    const b = link.to;
    const settings = this.settings;
    const frame = this.frame;
    const searchLevel = Math.min(a.current.levels.length, b.current.levels.length) - 1;

    // Coarse search along each feature's epipolar curve.
    let m = 0;
    let anySecond = false;
    for (let i = 0; i < a.count; i++) {
      if (a.retryAt[i] > frame || b.indexOfId.has(a.id[i])) continue;
      const u = a.xy[2 * i];
      const v = a.xy[2 * i + 1];
      link.fromXy[2 * m] = u;
      link.fromXy[2 * m + 1] = v;
      let warp: Float64Array | null = null;
      if (link.needsWarp) {
        this.stereoWarp(link, m, NaN, NaN);
        warp = link.warps.subarray(4 * m, 4 * m + 4);
      }
      const candidates = link.search.search(a.current, b.current, u, v, searchLevel, warp);
      if (candidates === 0) {
        a.retryAt[i] = frame + settings.stereo.retryInterval;
        continue;
      }
      link.source[m] = i;
      link.toXy[2 * m] = link.search.position[0];
      link.toXy[2 * m + 1] = link.search.position[1];
      link.hasSecond[m] = candidates > 1 ? 1 : 0;
      if (candidates > 1) {
        link.toXy2[2 * m] = link.search.position[2];
        link.toXy2[2 * m + 1] = link.search.position[3];
        anySecond = true;
      } else {
        link.toXy2[2 * m] = -1e6;
        link.toXy2[2 * m + 1] = -1e6;
      }
      m++;
    }
    if (m === 0) return;

    // Refine every candidate to sub-pixel accuracy, starting one level below
    // the search level (the search is good to about a pixel there).
    const topLevel = Math.max(0, searchLevel - 1);
    const fb = settings.maxForwardBackwardError > 0;
    const request = {
      count: m,
      from: link.fromXy,
      to: link.toXy,
      useInitialGuess: true,
      warps: link.needsWarp ? link.warps : null,
      status: link.status,
      residual: link.residual,
      topLevel,
      maxForwardBackwardError: settings.maxForwardBackwardError,
      backwardTopLevel: Math.min(topLevel, settings.backwardTopLevel),
    };
    if (fb) this.lk.trackBidirectional(a.current, b.current, request);
    else this.lk.track(a.current, b.current, request);
    if (anySecond) {
      request.to = link.toXy2;
      request.status = link.status2;
      request.residual = link.residual2;
      if (fb) this.lk.trackBidirectional(a.current, b.current, request);
      else this.lk.track(a.current, b.current, request);
    }

    const f = this.f;
    const g = this.g;
    const minDepth = 0.8 * settings.stereo.minDepth;
    for (let k = 0; k < m; k++) {
      const i = link.source[k];
      a.model.unproject(link.fromXy[2 * k], link.fromXy[2 * k + 1], f);
      let u = link.toXy[2 * k];
      let v = link.toXy[2 * k + 1];
      let ok = link.status[k] === TrackStatus.Ok && b.inside(u, v, this.border);
      if (ok) {
        b.model.unproject(u, v, g);
        ok = link.geometry.isConsistent(f, g, link.threshold, minDepth);
      }
      if (link.hasSecond[k] === 1) {
        const u2 = link.toXy2[2 * k];
        const v2 = link.toXy2[2 * k + 1];
        let ok2 = link.status2[k] === TrackStatus.Ok && b.inside(u2, v2, this.border);
        if (ok2) {
          b.model.unproject(u2, v2, g);
          ok2 = link.geometry.isConsistent(f, g, link.threshold, minDepth);
        }
        if (ok && ok2 && Math.hypot(u2 - u, v2 - v) > 1) {
          // Two different places both fit. Take one only if it fits clearly better.
          const r1 = link.residual[k];
          const r2 = link.residual2[k];
          if (r2 < 0.7 * r1) {
            u = u2;
            v = v2;
          } else if (!(r1 < 0.7 * r2)) {
            ok = false;
          }
        } else if (!ok && ok2) {
          u = u2;
          v = v2;
          ok = true;
        }
      }
      if (!ok) {
        a.retryAt[i] = frame + settings.stereo.retryInterval;
        continue;
      }
      // The match was made by shifting a patch, which is a little off when
      // the two cameras see the surface at different angles. Aligning the
      // second image with the first camera's anchor removes that.
      let crossed = false;
      if (settings.stereo.refine && this.alignAcross(link, i, -1, k, u, v)) {
        b.model.unproject(this.crossUv[0], this.crossUv[1], g);
        if (link.geometry.isConsistent(f, g, link.threshold, minDepth)) {
          u = this.crossUv[0];
          v = this.crossUv[1];
          crossed = true;
        }
      }
      const id = a.id[i];
      const near = b.nearest(u, v, SAME_FEATURE_DISTANCE);
      if (near >= 0) {
        // The other camera already follows something there.
        const otherId = b.id[near];
        if (this.seenElsewhere(otherId, b.index)) {
          // A point that a third camera shares: leave both as they are.
          a.retryAt[i] = frame + 4 * settings.stereo.retryInterval;
        } else if (b.age[near] <= a.age[i]) {
          // The two cameras found the same point independently. The older
          // track keeps its id; the younger feature gives way to it, here.
          if (b.age[near] > 0) {
            b.stats.tracked--;
            b.stats.lost++;
            b.stats.lostDuplicate++;
            b.stats.stereoMatched++;
          }
          b.replace(near, id, u, v, frame);
          b.anchor(near);
          if (crossed) {
            b.crossFrom[near] = a.index;
            b.cross.set(this.crossC, 4 * near);
          }
          b.retryAt[near] = frame + 1;
          a.retryAt[i] = frame + 1;
        } else {
          // The other camera's track is the older one: it will claim this
          // feature when it is looked for from that side, which is made due.
          b.retryAt[near] = frame;
          a.retryAt[i] = frame + settings.stereo.retryInterval;
        }
        continue;
      }
      if (b.count >= b.capacity) {
        a.retryAt[i] = frame + settings.stereo.retryInterval;
        continue;
      }
      const added = b.add(id, u, v, frame);
      b.anchor(added);
      if (crossed) {
        b.crossFrom[added] = a.index;
        b.cross.set(this.crossC, 4 * added);
      }
      b.retryAt[added] = frame + 1;
      a.retryAt[i] = frame + 1;
      b.stats.stereoMatched++;
    }
  }
}
