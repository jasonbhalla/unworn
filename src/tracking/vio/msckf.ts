/**
 * The Multi-State Constraint Kalman Filter: the estimator at the centre of
 * the tracker.
 *
 * The filter's state is the IMU state (orientation, position, velocity and
 * the two sensor biases) together with a sliding window of past IMU poses,
 * one cloned at each camera frame. Tracked image features are never put in
 * the state. When a feature's track is ready to be used, the feature is
 * triangulated from the window, its residuals are linearised in the poses
 * and in the feature position, and the feature is then removed from the
 * equations by projecting them onto the left null space of the feature's
 * Jacobian. What is left constrains the poses that saw the feature, with
 * each other and nothing else: a "multi-state constraint". The cost of an
 * update is linear in the number of features.
 *
 * The method is that of Mourikis and Roumeliotis (ICRA 2007), with the
 * rotation error defined in the local frame and Jacobians evaluated at first
 * estimates as in Li and Mourikis (IJRR 2013) for consistency, extended to a
 * rig of several cameras with known extrinsics, and with a keyframe rule for
 * which poses to keep. docs/visual-inertial-odometry.md derives each step and
 * lists where this implementation departs from the papers.
 */

import { m3, quat, v3 } from '../../math/index.js';
import type { Mat3, Quat, Vec3 } from '../../math/index.js';
import type { FeatureFrame } from '../types.js';
import { chiSquareQuantile } from './chi-square.js';
import type { ResolvedVioConfig } from './config.js';
import {
  backSubstituteTransposed,
  choleskyInPlace,
  forwardSubstitute,
  pivotedCholesky,
} from './dense.js';
import type { ImuBuffer } from './imu-buffer.js';
import { IMU_DIM, ImuPropagator, ImuState, POS, THETA } from './imu-propagation.js';
import type { InitialState } from './initializer.js';
import { TriangulationStatus, Triangulator } from './triangulation.js';
import type { TriangulationInput } from './triangulation.js';
import type { FrameReport } from './types.js';

/** Error-state dimensions of one cloned pose: rotation, then position. */
export const CLONE_DIM = 6;

/** A past IMU pose kept in the window. */
export interface Clone {
  /** Unique, increasing. */
  id: number;
  tNs: number;
  /** localFromImu at the time of the frame. */
  q: Quat;
  p: Vec3;
  /** The position as first estimated (before any update), used in Jacobians. */
  pFirst: Vec3;
  /** Kept because the headset had moved since the keyframe before it. */
  keyframe: boolean;
}

/** The sightings of one feature that are still inside the window. */
class Track {
  count = 0;
  /** Number of frames since the track began, whether or not they are still in the window. */
  readonly cloneId: number[] = [];
  readonly camera: number[] = [];
  /** Normalised image coordinates. */
  readonly x: number[] = [];
  readonly y: number[] = [];
  /** 2×2 whitening matrix of each observation, row-major. */
  readonly w: number[] = [];

  constructor(readonly id: number) {}

  get lastCloneId(): number {
    return this.cloneId[this.count - 1];
  }

  add(cloneId: number, camera: number, x: number, y: number, w: ArrayLike<number>): void {
    this.cloneId.push(cloneId);
    this.camera.push(camera);
    this.x.push(x);
    this.y.push(y);
    this.w.push(w[0], w[1], w[2], w[3]);
    this.count++;
  }

  remove(index: number): void {
    this.cloneId.splice(index, 1);
    this.camera.splice(index, 1);
    this.x.splice(index, 1);
    this.y.splice(index, 1);
    this.w.splice(4 * index, 4);
    this.count--;
  }

  /** Drop every observation made from one clone. */
  removeClone(cloneId: number): void {
    for (let i = this.count - 1; i >= 0; i--) {
      if (this.cloneId[i] === cloneId) this.remove(i);
    }
  }

  hasClone(cloneId: number): boolean {
    for (let i = 0; i < this.count; i++) if (this.cloneId[i] === cloneId) return true;
    return false;
  }
}

const emptyReport = (tNs: number): FrameReport => ({
  tNs,
  status: 'processed',
  observationsAccepted: 0,
  observationsRejected: 0,
  featuresUsed: 0,
  featuresRejected: 0,
  rejections: { tooShort: 0, triangulation: 0, chiSquare: 0, overBudget: 0 },
  observationsRemoved: 0,
  residualRows: 0,
  compressedRows: 0,
  clones: 0,
  liveTracks: 0,
});

export class Msckf {
  readonly config: ResolvedVioConfig;
  /** The IMU state at the filter's time. */
  readonly imu = new ImuState();
  /** Time of the state: that of the last frame processed. */
  tNs = 0;
  /** The window, oldest first. */
  readonly clones: Clone[] = [];
  /**
   * Covariance of the error state [IMU (15), clone 0 (6), clone 1 (6), ...],
   * row-major with a fixed row stride of `stride`; the leading `dim` rows and
   * columns are in use.
   */
  readonly covariance: Float64Array;
  readonly stride: number;
  dim = IMU_DIM;

  /** Ids and positions (local frame) of the features used in the last update. */
  readonly usedFeatureIds: number[] = [];
  readonly usedFeaturePoints: number[] = [];

  /** Use the Joseph form of the covariance update (see `applyUpdate`). */
  josephForm = true;

  private readonly propagator: ImuPropagator;
  /** First estimates of position and velocity at the filter's time. */
  private readonly pFirst = v3.vec3();
  private readonly vFirst = v3.vec3();
  private readonly tracks = new Map<number, Track>();
  private nextCloneId = 1;

  private readonly maxClones: number;
  private readonly cameraCount: number;
  private readonly maxObservations: number;
  private readonly sigmaInverse: number;
  private readonly cosMaxView: number;
  /** Chi-square gate by degrees of freedom. */
  private readonly gate: Float64Array;
  private readonly triangulator: Triangulator;

  // Camera extrinsics as matrices.
  private readonly imuFromCameraR: Float64Array; // 9 per camera
  private readonly imuFromCameraP: Float64Array; // 3 per camera
  // Per clone and camera, refreshed each frame: localFromCamera and the camera centre in local.
  private readonly cameraR: Float64Array;
  private readonly cameraP: Float64Array;
  private readonly cloneR: Float64Array;

  // Workspace for one feature.
  private readonly input: TriangulationInput;
  private readonly obsClone: Int32Array; // window index of each active observation
  private readonly obsTrackIndex: Int32Array; // index into the track of each active observation
  private readonly jx: Float64Array; // 2×6 per observation: [∂/∂θ, ∂/∂p] of its clone
  private readonly jf: Float64Array; // (2n)×3: ∂/∂feature
  private readonly residual: Float64Array;
  private readonly cmat: Float64Array; // (2n)×(2n)
  private readonly uvec: Float64Array;
  private readonly umat: Float64Array; // (2n)×3
  private readonly q1: Float64Array; // (2n)×3
  private readonly ublock: Float64Array; // 3 × (6 clones)
  private readonly touched: Uint8Array;

  // Workspace for the update.
  private readonly cMax: number;
  private readonly lam: Float64Array; // normal matrix of the clone block
  private readonly bvec: Float64Array;
  private readonly perm: Int32Array;
  private readonly rc: Float64Array;
  private readonly zmat: Float64Array; // k × n
  private readonly smat: Float64Array; // k × k
  private readonly xmat: Float64Array; // k × n
  private readonly vmat: Float64Array; // n × k
  private readonly dx: Float64Array;
  private readonly covNext: Float64Array;
  private readonly propTmp: Float64Array; // 15 × n
  private stackedRows = 0;

  private readonly scratchUv = new Float64Array(2);
  private readonly scratchJ = new Float64Array(6);
  private readonly scratchW = new Float64Array(4);
  private readonly scratchDir = v3.vec3();
  private readonly scratchPoint = v3.vec3();
  private readonly scratchQ = quat.quat();
  private readonly w0 = v3.vec3();
  private readonly a0 = v3.vec3();
  private readonly w1 = v3.vec3();
  private readonly a1 = v3.vec3();
  private readonly candidates: Track[] = [];
  private readonly spare: Track[] = [];

  constructor(config: ResolvedVioConfig) {
    this.config = config;
    this.maxClones = config.windowSize + 1; // the new frame joins before an old one leaves
    this.cameraCount = config.cameras.length;
    this.maxObservations = this.maxClones * this.cameraCount;
    this.stride = IMU_DIM + CLONE_DIM * this.maxClones;
    this.covariance = new Float64Array(this.stride * this.stride);
    this.covNext = new Float64Array(this.stride * this.stride);
    this.propagator = new ImuPropagator(config.imuNoise, config.gravity);
    this.sigmaInverse = 1 / config.pixelNoise;
    this.cosMaxView = Math.cos(config.maxViewAngle);
    this.triangulator = new Triangulator(config.triangulation, this.maxObservations);

    const rows = 2 * this.maxObservations;
    this.gate = new Float64Array(rows + 1);
    for (let dof = 1; dof <= rows; dof++) {
      this.gate[dof] = chiSquareQuantile(config.gating.chiSquareProbability, dof);
    }

    this.imuFromCameraR = new Float64Array(9 * this.cameraCount);
    this.imuFromCameraP = new Float64Array(3 * this.cameraCount);
    const r = m3.mat3();
    config.cameras.forEach((camera, c) => {
      m3.fromQuat(camera.imuFromCamera.q, r);
      this.imuFromCameraR.set(r, 9 * c);
      this.imuFromCameraP.set(camera.imuFromCamera.p, 3 * c);
    });
    this.cameraR = new Float64Array(9 * this.maxObservations);
    this.cameraP = new Float64Array(3 * this.maxObservations);
    this.cloneR = new Float64Array(9 * this.maxClones);

    this.input = {
      count: 0,
      poseIndex: new Int32Array(this.maxObservations),
      rotations: this.cameraR,
      positions: this.cameraP,
      xy: new Float64Array(2 * this.maxObservations),
      whitening: new Float64Array(4 * this.maxObservations),
    };
    this.obsClone = new Int32Array(this.maxObservations);
    this.obsTrackIndex = new Int32Array(this.maxObservations);
    this.jx = new Float64Array(12 * this.maxObservations);
    this.jf = new Float64Array(3 * rows);
    this.residual = new Float64Array(rows);
    this.cmat = new Float64Array(rows * rows);
    this.uvec = new Float64Array(rows);
    this.umat = new Float64Array(3 * rows);
    this.q1 = new Float64Array(3 * rows);
    const cMax = CLONE_DIM * this.maxClones;
    this.cMax = cMax;
    this.ublock = new Float64Array(3 * cMax);
    this.touched = new Uint8Array(this.maxClones);
    this.lam = new Float64Array(cMax * cMax);
    this.bvec = new Float64Array(cMax);
    this.perm = new Int32Array(cMax);
    this.rc = new Float64Array(cMax);
    this.zmat = new Float64Array(cMax * this.stride);
    this.smat = new Float64Array(cMax * cMax);
    this.xmat = new Float64Array(cMax * this.stride);
    this.vmat = new Float64Array(this.stride * cMax);
    this.dx = new Float64Array(this.stride);
    this.propTmp = new Float64Array(IMU_DIM * this.stride);
  }

  /** Number of features being tracked. */
  get liveTracks(): number {
    return this.tracks.size;
  }

  /** Forget everything. */
  reset(): void {
    this.clones.length = 0;
    this.tracks.clear();
    this.dim = IMU_DIM;
    this.covariance.fill(0);
    this.usedFeatureIds.length = 0;
    this.usedFeaturePoints.length = 0;
    this.tNs = 0;
  }

  /** Start the filter from a static initialisation. */
  initialize(initial: InitialState): void {
    this.reset();
    const { imu } = this;
    quat.copy(initial.q, imu.q);
    v3.set(imu.p, 0, 0, 0);
    v3.set(imu.v, 0, 0, 0);
    v3.copy(initial.gyroBias, imu.bg);
    v3.set(imu.ba, 0, 0, 0);
    v3.copy(imu.p, this.pFirst);
    v3.copy(imu.v, this.vFirst);
    this.tNs = initial.tNs;
    for (let i = 0; i < IMU_DIM; i++) {
      for (let j = 0; j < IMU_DIM; j++) {
        this.covariance[i * this.stride + j] = initial.covariance[i * IMU_DIM + j];
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Propagation
  // ---------------------------------------------------------------------------

  /**
   * Advance the state and covariance to `tNs` by integrating the buffered IMU
   * samples. Samples are joined by straight lines, so a target between two
   * samples is reached exactly; beyond the newest sample the last reading is
   * held.
   */
  propagate(buffer: ImuBuffer, tNs: number): void {
    if (!(tNs > this.tNs)) return;
    const { propagator, imu, w0, a0, w1, a1 } = this;
    const fej = this.config.firstEstimateJacobians;
    propagator.reset();
    let i = buffer.firstAfter(this.tNs);
    let t = this.tNs;
    buffer.interpolate(i, t, w0, a0);
    let first = true;
    while (t < tNs) {
      const next = i < buffer.count ? Math.min(tNs, buffer.time(i)) : tNs;
      buffer.interpolate(i, next, w1, a1);
      const dt = (next - t) * 1e-9;
      if (first && fej) {
        // The step that leaves an updated state: Φ uses what the state was before the update.
        propagator.step(imu, w0, a0, w1, a1, dt, this.pFirst, this.vFirst);
      } else {
        propagator.step(imu, w0, a0, w1, a1, dt);
      }
      first = false;
      v3.copy(w1, w0);
      v3.copy(a1, a0);
      t = next;
      if (i < buffer.count && next === buffer.time(i)) i++;
    }
    this.tNs = tNs;
    v3.copy(imu.p, this.pFirst);
    v3.copy(imu.v, this.vFirst);
    this.applyTransition(propagator.phi, propagator.noise);
  }

  /** P ← Φ P Φᵀ + Q on the IMU block, and Φ on its correlations with the clones. */
  private applyTransition(phi: Float64Array, noise: Float64Array): void {
    const P = this.covariance;
    const S = this.stride;
    const n = this.dim;
    const tmp = this.propTmp;
    // tmp = Φ P[0:15, 0:n]
    for (let i = 0; i < IMU_DIM; i++) {
      const ti = i * S;
      for (let j = 0; j < n; j++) tmp[ti + j] = 0;
      for (let k = 0; k < IMU_DIM; k++) {
        const f = phi[i * IMU_DIM + k];
        if (f === 0) continue;
        const pk = k * S;
        for (let j = 0; j < n; j++) tmp[ti + j] += f * P[pk + j];
      }
    }
    // IMU block: tmp[:, 0:15] Φᵀ + Q, kept exactly symmetric.
    for (let i = 0; i < IMU_DIM; i++) {
      for (let j = i; j < IMU_DIM; j++) {
        let s = noise[i * IMU_DIM + j];
        const ti = i * S;
        const fj = j * IMU_DIM;
        for (let k = 0; k < IMU_DIM; k++) s += tmp[ti + k] * phi[fj + k];
        P[i * S + j] = s;
        P[j * S + i] = s;
      }
    }
    // Cross terms with the clones.
    for (let i = 0; i < IMU_DIM; i++) {
      for (let j = IMU_DIM; j < n; j++) {
        const value = tmp[i * S + j];
        P[i * S + j] = value;
        P[j * S + i] = value;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // A camera frame
  // ---------------------------------------------------------------------------

  /**
   * Use a frame of feature observations taken at the filter's current time
   * (call `propagate` to the frame's time first).
   */
  processFrame(frame: FeatureFrame): FrameReport {
    const report = emptyReport(frame.tNs);
    const config = this.config;
    this.usedFeatureIds.length = 0;
    this.usedFeaturePoints.length = 0;

    // 1. Clone the current pose into the window.
    const newest = this.addClone(frame.tNs);

    // 2. File the observations under their features.
    this.ingest(frame, newest.id, report);

    // 3. Decide which pose leaves the window, if any.
    //    The newest `recentFrames` poses always stay. The pose that has just
    //    left that set stays only as a keyframe: if the headset has moved
    //    since the keyframe before it, or if that keyframe is getting old.
    //    Otherwise it is redundant and is removed. When there are more
    //    keyframes than the window holds, the oldest goes.
    const count = this.clones.length;
    const candidateIndex = count - (config.recentFrames + 2);
    let removeIndex = -1;
    if (candidateIndex >= 0) {
      const candidate = this.clones[candidateIndex];
      let keep = candidateIndex === 0;
      if (!keep) {
        const previous = this.clones[candidateIndex - 1];
        keep =
          (candidate.tNs - previous.tNs) * 1e-9 >= config.maxKeyframeInterval ||
          v3.distance(candidate.p, previous.p) >= config.keyframeTranslation ||
          quat.angleBetween(candidate.q, previous.q) >= config.keyframeRotation;
      }
      if (keep) candidate.keyframe = true;
      else removeIndex = candidateIndex;
    }
    if (removeIndex < 0 && count > config.windowSize) removeIndex = 0;
    const removeId = removeIndex >= 0 ? this.clones[removeIndex].id : -1;

    // 4. Choose the tracks to use now.
    //    - tracks that have ended: this is the only chance to use them;
    //    - tracks seen from the oldest keyframe, when it is about to leave.
    //    A track seen from a redundant frame keeps going and loses only that
    //    observation: its remaining observations, in keyframes spread over a
    //    longer baseline, are worth more used together later.
    const candidates = this.candidates;
    const spare = this.spare;
    candidates.length = 0;
    spare.length = 0;
    for (const track of this.tracks.values()) {
      const ended = track.lastCloneId !== newest.id;
      if (ended) {
        if (this.usable(track)) candidates.push(track);
        else {
          report.rejections.tooShort++;
          this.tracks.delete(track.id);
        }
      } else if (this.usable(track)) {
        if (removeIndex === 0 && track.hasClone(removeId)) candidates.push(track);
        else spare.push(track);
      }
    }
    // Longest tracks first: they carry the most information.
    candidates.sort(byLength);

    // 5. Triangulate, linearise, project out the feature, gate, and stack.
    this.refreshCameraPoses();
    const c = CLONE_DIM * count;
    for (let i = 0; i < c; i++) {
      const row = i * this.cMax;
      for (let j = 0; j < c; j++) this.lam[row + j] = 0;
      this.bvec[i] = 0;
    }
    this.stackedRows = 0;
    for (let k = 0; k < candidates.length; k++) {
      const track = candidates[k];
      const ended = track.lastCloneId !== newest.id;
      if (report.featuresUsed >= config.maxFeaturesPerUpdate) {
        // Over budget: an ended track is lost; a live one carries on without
        // the observation that is about to leave.
        report.rejections.overBudget++;
        if (ended) this.tracks.delete(track.id);
        continue;
      }
      const outcome = this.useTrack(track, report);
      if (outcome === USED) report.featuresUsed++;
      else if (outcome === NO_POSITION) report.rejections.triangulation++;
      else report.rejections.chiSquare++;
      // Used or refused, its observations are spent: a feature still in view starts a new track.
      this.tracks.delete(track.id);
    }
    // When few tracks are due (the headset is still, or everything stays in
    // view), the filter would run on inertial data alone for a while and
    // drift. Keep it fed: use the longest live tracks early. One that cannot
    // be triangulated yet is left to gather more baseline.
    if (report.featuresUsed < config.minFeaturesPerUpdate && spare.length > 0) {
      spare.sort(byLength);
      const attempts = Math.min(spare.length, 4 * config.minFeaturesPerUpdate);
      for (let k = 0; k < attempts && report.featuresUsed < config.minFeaturesPerUpdate; k++) {
        const track = spare[k];
        const outcome = this.useTrack(track, report);
        if (outcome === NO_POSITION) continue;
        if (outcome === USED) report.featuresUsed++;
        else report.rejections.chiSquare++;
        this.tracks.delete(track.id);
      }
    }

    // 6. Compress the stacked constraints and update the state.
    if (report.featuresUsed > 0) {
      report.residualRows = this.stackedRows;
      report.compressedRows = this.applyUpdate();
    }

    // 7. Retire the pose that is leaving, with the observations made from it.
    if (removeIndex >= 0) {
      for (const track of this.tracks.values()) {
        track.removeClone(removeId);
        if (track.count === 0) this.tracks.delete(track.id);
      }
      this.removeClone(removeIndex);
    }

    report.featuresRejected =
      report.rejections.tooShort +
      report.rejections.triangulation +
      report.rejections.chiSquare +
      report.rejections.overBudget;
    report.clones = this.clones.length;
    report.liveTracks = this.tracks.size;
    return report;
  }

  /** Enough observations, from at least two poses, to say anything about motion. */
  private usable(track: Track): boolean {
    if (track.count < this.config.minTrackObservations) return false;
    const first = track.cloneId[0];
    for (let i = 1; i < track.count; i++) if (track.cloneId[i] !== first) return true;
    return false;
  }

  private addClone(tNs: number): Clone {
    const { imu } = this;
    const clone: Clone = {
      id: this.nextCloneId++,
      tNs,
      q: quat.clone(imu.q),
      p: v3.clone(imu.p),
      // The clone is made before this frame's update: its first estimate is the propagated position.
      pFirst: v3.clone(this.pFirst),
      keyframe: false,
    };
    this.clones.push(clone);
    // The clone's error is a copy of the IMU's rotation and position error.
    const P = this.covariance;
    const S = this.stride;
    const n = this.dim;
    for (let a = 0; a < CLONE_DIM; a++) {
      const src = a < 3 ? THETA + a : POS + (a - 3);
      const dst = n + a;
      for (let j = 0; j < n; j++) {
        const value = P[src * S + j];
        P[dst * S + j] = value;
        P[j * S + dst] = value;
      }
    }
    for (let a = 0; a < CLONE_DIM; a++) {
      const srcA = a < 3 ? THETA + a : POS + (a - 3);
      for (let b = 0; b < CLONE_DIM; b++) {
        const srcB = b < 3 ? THETA + b : POS + (b - 3);
        P[(n + a) * S + n + b] = P[srcA * S + srcB];
      }
    }
    this.dim = n + CLONE_DIM;
    return clone;
  }

  /** Marginalise a clone: for a Gaussian, delete its rows and columns. */
  private removeClone(index: number): void {
    const P = this.covariance;
    const S = this.stride;
    const n = this.dim;
    const from = IMU_DIM + CLONE_DIM * index;
    for (let i = 0; i < n - CLONE_DIM; i++) {
      const si = i < from ? i : i + CLONE_DIM;
      for (let j = 0; j < n - CLONE_DIM; j++) {
        const sj = j < from ? j : j + CLONE_DIM;
        P[i * S + j] = P[si * S + sj];
      }
    }
    this.dim = n - CLONE_DIM;
    this.clones.splice(index, 1);
  }

  private ingest(frame: FeatureFrame, cloneId: number, report: FrameReport): void {
    const cameras = this.config.cameras;
    const dir = this.scratchDir;
    const point = this.scratchPoint;
    const J = this.scratchJ;
    const W = this.scratchW;
    const s = this.sigmaInverse;
    for (const o of frame.observations) {
      const camera = o.camera;
      if (
        !Number.isInteger(camera) ||
        camera < 0 ||
        camera >= cameras.length ||
        !Number.isFinite(o.u) ||
        !Number.isFinite(o.v) ||
        !Number.isFinite(o.id)
      ) {
        report.observationsRejected++;
        continue;
      }
      const model = cameras[camera].model;
      model.unproject(o.u, o.v, dir);
      const forward = -dir[2];
      if (!(forward >= this.cosMaxView) || !(forward > 0)) {
        report.observationsRejected++;
        continue;
      }
      const x = dir[0] / forward;
      const y = -dir[1] / forward;
      // Whitening: a residual in normalised coordinates times d(pixel)/d(normalised),
      // divided by the pixel noise, has unit covariance.
      point[0] = x;
      point[1] = -y;
      point[2] = -1;
      if (!model.projectJacobian(point, J)) {
        report.observationsRejected++;
        continue;
      }
      W[0] = s * J[0];
      W[1] = -s * J[1];
      W[2] = s * J[3];
      W[3] = -s * J[4];
      if (!(Number.isFinite(W[0] + W[1] + W[2] + W[3]) && Number.isFinite(x + y))) {
        report.observationsRejected++;
        continue;
      }
      let track = this.tracks.get(o.id);
      if (!track) {
        track = new Track(o.id);
        this.tracks.set(o.id, track);
      } else {
        // One sighting per camera per frame.
        let duplicate = false;
        for (let i = track.count - 1; i >= 0 && track.cloneId[i] === cloneId; i--) {
          if (track.camera[i] === camera) duplicate = true;
        }
        if (duplicate) {
          report.observationsRejected++;
          continue;
        }
      }
      track.add(cloneId, camera, x, y, W);
      report.observationsAccepted++;
    }
  }

  /** localFromCamera and the camera centre for every clone and camera, from the current estimates. */
  private refreshCameraPoses(): void {
    const C = this.cameraCount;
    for (let j = 0; j < this.clones.length; j++) {
      const clone = this.clones[j];
      const R = this.cloneR.subarray(9 * j, 9 * j + 9) as Mat3;
      m3.fromQuat(clone.q, R);
      for (let c = 0; c < C; c++) {
        const o = 9 * (j * C + c);
        const e = 9 * c;
        const out = this.cameraR;
        const ext = this.imuFromCameraR;
        for (let row = 0; row < 3; row++) {
          for (let col = 0; col < 3; col++) {
            out[o + 3 * row + col] =
              R[3 * row] * ext[e + col] +
              R[3 * row + 1] * ext[e + 3 + col] +
              R[3 * row + 2] * ext[e + 6 + col];
          }
        }
        const px = this.imuFromCameraP[3 * c],
          py = this.imuFromCameraP[3 * c + 1],
          pz = this.imuFromCameraP[3 * c + 2];
        const po = 3 * (j * C + c);
        this.cameraP[po] = clone.p[0] + R[0] * px + R[1] * py + R[2] * pz;
        this.cameraP[po + 1] = clone.p[1] + R[3] * px + R[4] * py + R[5] * pz;
        this.cameraP[po + 2] = clone.p[2] + R[6] * px + R[7] * py + R[8] * pz;
      }
    }
  }

  private cloneIndex(id: number): number {
    const clones = this.clones;
    for (let j = clones.length - 1; j >= 0; j--) if (clones[j].id === id) return j;
    return -1;
  }

  /**
   * Try to turn one track into constraints on the window. Returns USED if it
   * passed every test and was added to the stacked system, NO_POSITION if it
   * could not be triangulated, INCONSISTENT if it failed the chi-square gate.
   */
  private useTrack(track: Track, report: FrameReport): number {
    const C = this.cameraCount;
    const input = this.input;
    let n = 0;
    for (let i = 0; i < track.count; i++) {
      const j = this.cloneIndex(track.cloneId[i]);
      if (j < 0) continue;
      this.obsClone[n] = j;
      this.obsTrackIndex[n] = i;
      input.poseIndex[n] = j * C + track.camera[i];
      input.xy[2 * n] = track.x[i];
      input.xy[2 * n + 1] = track.y[i];
      for (let k = 0; k < 4; k++) input.whitening[4 * n + k] = track.w[4 * i + k];
      n++;
    }
    const maxRemovals = this.config.gating.maxObservationRemovals;
    for (let attempt = 0; ; attempt++) {
      input.count = n;
      const status = this.triangulator.solve(input);
      if (status !== TriangulationStatus.Ok) return NO_POSITION;
      const worst = this.linearise(n);
      if (worst === -2) return NO_POSITION;
      const dof = 2 * n - 3;
      const gamma = this.mahalanobis(n);
      if (gamma >= 0 && gamma <= this.gate[dof]) {
        if (!this.stack(n)) return NO_POSITION;
        report.observationsRemoved += attempt;
        this.usedFeatureIds.push(track.id);
        const f = this.triangulator.point;
        this.usedFeaturePoints.push(f[0], f[1], f[2]);
        return USED;
      }
      // Failed the gate. One bad match can spoil a long track: drop the
      // observation with the largest residual and try again.
      if (attempt >= maxRemovals || n - 1 < this.config.minTrackObservations || worst < 0) {
        return INCONSISTENT;
      }
      for (let i = worst; i < n - 1; i++) {
        this.obsClone[i] = this.obsClone[i + 1];
        this.obsTrackIndex[i] = this.obsTrackIndex[i + 1];
        input.poseIndex[i] = input.poseIndex[i + 1];
        input.xy[2 * i] = input.xy[2 * i + 2];
        input.xy[2 * i + 1] = input.xy[2 * i + 3];
        for (let k = 0; k < 4; k++) input.whitening[4 * i + k] = input.whitening[4 * i + 4 + k];
      }
      n--;
      // What is left must still span two poses.
      let spans = false;
      for (let i = 1; i < n; i++) if (this.obsClone[i] !== this.obsClone[0]) spans = true;
      if (!spans) return INCONSISTENT;
    }
  }

  /**
   * Residuals and Jacobians of the active observations at the triangulated
   * point. For an observation by camera c from clone j, with f the feature,
   * R_j and p_j the clone's pose and (R_c, p_c) the camera's pose in the IMU
   * frame, the point in the camera frame is
   *
   *     X = R_cᵀ (R_jᵀ (f − p_j) − p_c)
   *
   * and the measurement is z = (X_x / −X_z, −X_y / −X_z) + noise. With the
   * rotation error on the left (R_j = exp(δθ) R̂_j):
   *
   *     ∂X/∂f = R_cᵀ R̂_jᵀ,    ∂X/∂p_j = −R_cᵀ R̂_jᵀ,    ∂X/∂θ_j = R_cᵀ R̂_jᵀ [f − p_j]×
   *
   * The residual uses the current estimates. The lever arm f − p_j in the
   * rotation Jacobian uses the clone's first-estimate position, so that a
   * rotation of the whole window about gravity stays in the null space of the
   * stacked Jacobian whatever corrections the clones have received.
   *
   * Returns the index of the observation with the largest residual, or −2 if
   * the point is not in front of a camera.
   */
  private linearise(n: number): number {
    const f = this.triangulator.point;
    const input = this.input;
    const fej = this.config.firstEstimateJacobians;
    let worst = -1;
    let worstValue = -1;
    for (let i = 0; i < n; i++) {
      const pose = input.poseIndex[i];
      const r = 9 * pose;
      const cp = 3 * pose;
      const R = this.cameraR;
      const dx = f[0] - this.cameraP[cp],
        dy = f[1] - this.cameraP[cp + 1],
        dz = f[2] - this.cameraP[cp + 2];
      // X = R_lcᵀ (f − c)
      const X = R[r] * dx + R[r + 3] * dy + R[r + 6] * dz;
      const Y = R[r + 1] * dx + R[r + 4] * dy + R[r + 7] * dz;
      const Z = R[r + 2] * dx + R[r + 5] * dy + R[r + 8] * dz;
      if (!(Z < -1e-9)) return -2;
      const iz = 1 / Z;
      const ex = input.xy[2 * i] + X * iz;
      const ey = input.xy[2 * i + 1] - Y * iz;
      const w = 4 * i;
      const w00 = input.whitening[w],
        w01 = input.whitening[w + 1],
        w10 = input.whitening[w + 2],
        w11 = input.whitening[w + 3];
      const r0 = w00 * ex + w01 * ey;
      const r1 = w10 * ex + w11 * ey;
      this.residual[2 * i] = r0;
      this.residual[2 * i + 1] = r1;
      const magnitude = r0 * r0 + r1 * r1;
      if (magnitude > worstValue) {
        worstValue = magnitude;
        worst = i;
      }
      // D = dz/dX = [−1/Z, 0, X/Z²; 0, 1/Z, −Y/Z²];  G = W D R_lcᵀ.
      const d00 = -iz,
        d02 = X * iz * iz,
        d11 = iz,
        d12 = -Y * iz * iz;
      const clone = this.clones[this.obsClone[i]];
      const lever = fej ? clone.pFirst : clone.p;
      const lx = f[0] - lever[0],
        ly = f[1] - lever[1],
        lz = f[2] - lever[2];
      for (let row = 0; row < 2; row++) {
        // Row of D R_lcᵀ, then whitened.
        let m0: number, m1: number, m2: number;
        if (row === 0) {
          m0 = d00 * R[r] + d02 * R[r + 2];
          m1 = d00 * R[r + 3] + d02 * R[r + 5];
          m2 = d00 * R[r + 6] + d02 * R[r + 8];
        } else {
          m0 = d11 * R[r + 1] + d12 * R[r + 2];
          m1 = d11 * R[r + 4] + d12 * R[r + 5];
          m2 = d11 * R[r + 7] + d12 * R[r + 8];
        }
        G[3 * row] = m0;
        G[3 * row + 1] = m1;
        G[3 * row + 2] = m2;
      }
      for (let row = 0; row < 2; row++) {
        const wa = row === 0 ? w00 : w10;
        const wb = row === 0 ? w01 : w11;
        const g0 = wa * G[0] + wb * G[3];
        const g1 = wa * G[1] + wb * G[4];
        const g2 = wa * G[2] + wb * G[5];
        const jo = 12 * i + 6 * row;
        // ∂/∂θ = g × lever (a row vector times [lever]×), ∂/∂p = −g, ∂/∂f = g.
        this.jx[jo] = g1 * lz - g2 * ly;
        this.jx[jo + 1] = g2 * lx - g0 * lz;
        this.jx[jo + 2] = g0 * ly - g1 * lx;
        this.jx[jo + 3] = -g0;
        this.jx[jo + 4] = -g1;
        this.jx[jo + 5] = -g2;
        const fo = 3 * (2 * i + row);
        this.jf[fo] = g0;
        this.jf[fo + 1] = g1;
        this.jf[fo + 2] = g2;
      }
    }
    return worst;
  }

  /**
   * The chi-square statistic of a feature's residual after the feature is
   * projected out: with A an orthonormal basis of the left null space of H_f,
   *
   *     γ = (Aᵀr)ᵀ (Aᵀ (H_x P H_xᵀ + I) A)⁻¹ (Aᵀr)
   *
   * computed without forming A, from the identity
   *
   *     γ = rᵀC⁻¹r − (H_fᵀC⁻¹r)ᵀ (H_fᵀC⁻¹H_f)⁻¹ (H_fᵀC⁻¹r),   C = H_x P H_xᵀ + I
   *
   * (the weighted residual left after the best feature position under C is
   * fitted). It has 2n − 3 degrees of freedom. Returns −1 on numerical failure.
   */
  private mahalanobis(n: number): number {
    const m = 2 * n;
    const P = this.covariance;
    const S = this.stride;
    const C = this.cmat;
    const jx = this.jx;
    for (let i = 0; i < n; i++) {
      const bi = IMU_DIM + CLONE_DIM * this.obsClone[i];
      for (let a = 0; a < 2; a++) {
        const ja = 12 * i + 6 * a;
        // t = J_i[a, :] P[clone i, ·] restricted to the 6 columns of clone k, for each k ≤ i.
        for (let k = 0; k <= i; k++) {
          const bk = IMU_DIM + CLONE_DIM * this.obsClone[k];
          let t0 = 0,
            t1 = 0,
            t2 = 0,
            t3 = 0,
            t4 = 0,
            t5 = 0;
          for (let d = 0; d < 6; d++) {
            const j = jx[ja + d];
            const row = (bi + d) * S + bk;
            t0 += j * P[row];
            t1 += j * P[row + 1];
            t2 += j * P[row + 2];
            t3 += j * P[row + 3];
            t4 += j * P[row + 4];
            t5 += j * P[row + 5];
          }
          for (let b = 0; b < 2; b++) {
            const jb = 12 * k + 6 * b;
            C[(2 * i + a) * m + 2 * k + b] =
              t0 * jx[jb] +
              t1 * jx[jb + 1] +
              t2 * jx[jb + 2] +
              t3 * jx[jb + 3] +
              t4 * jx[jb + 4] +
              t5 * jx[jb + 5];
          }
        }
        C[(2 * i + a) * m + 2 * i + a] += 1;
      }
    }
    if (!choleskyInPlace(C, m, m)) return -1;
    const u = this.uvec;
    const U = this.umat;
    for (let i = 0; i < m; i++) u[i] = this.residual[i];
    for (let i = 0; i < 3 * m; i++) U[i] = this.jf[i];
    forwardSubstitute(C, m, m, u);
    for (let col = 0; col < 3; col++) forwardSubstitute(C, m, m, U, col, 3);
    let uu = 0;
    let g00 = 0,
      g01 = 0,
      g02 = 0,
      g11 = 0,
      g12 = 0,
      g22 = 0;
    let h0 = 0,
      h1 = 0,
      h2 = 0;
    for (let i = 0; i < m; i++) {
      const a = U[3 * i],
        b = U[3 * i + 1],
        c = U[3 * i + 2];
      const ui = u[i];
      uu += ui * ui;
      g00 += a * a;
      g01 += a * b;
      g02 += a * c;
      g11 += b * b;
      g12 += b * c;
      g22 += c * c;
      h0 += a * ui;
      h1 += b * ui;
      h2 += c * ui;
    }
    // hᵀ G⁻¹ h for the symmetric 3×3 G, by cofactors.
    const cA = g11 * g22 - g12 * g12,
      cB = g02 * g12 - g01 * g22,
      cC = g01 * g12 - g02 * g11;
    const det = g00 * cA + g01 * cB + g02 * cC;
    if (!(det > 0)) return -1;
    const s0 = cA * h0 + cB * h1 + cC * h2;
    const s1 = cB * h0 + (g00 * g22 - g02 * g02) * h1 + (g01 * g02 - g00 * g12) * h2;
    const s2 = cC * h0 + (g01 * g02 - g00 * g12) * h1 + (g00 * g11 - g01 * g01) * h2;
    const fitted = (h0 * s0 + h1 * s1 + h2 * s2) / det;
    const gamma = uu - fitted;
    return Number.isFinite(gamma) ? Math.max(0, gamma) : -1;
  }

  /**
   * Add a feature's constraints to the stacked system, in the form of normal
   * equations on the clone block: with Q₁ an orthonormal basis of the range
   * of H_f, the projection onto its left null space is I − Q₁Q₁ᵀ, and
   *
   *     Λ += H_xᵀ (I − Q₁Q₁ᵀ) H_x,     b += H_xᵀ (I − Q₁Q₁ᵀ) r.
   *
   * H_x has one 2×6 block per observation, so H_xᵀH_x is block diagonal and
   * the projection is a rank-three correction. The projected Jacobian itself
   * (2n − 3 dense rows) is never formed. False if H_f has no rank.
   */
  private stack(n: number): boolean {
    const m = 2 * n;
    const q1 = this.q1;
    const jf = this.jf;
    // Orthonormalise the three columns of H_f: modified Gram–Schmidt, twice.
    for (let i = 0; i < 3 * m; i++) q1[i] = jf[i];
    for (let col = 0; col < 3; col++) {
      let original = 0;
      for (let i = 0; i < m; i++) original += q1[3 * i + col] * q1[3 * i + col];
      for (let pass = 0; pass < 2; pass++) {
        for (let prev = 0; prev < col; prev++) {
          let dot = 0;
          for (let i = 0; i < m; i++) dot += q1[3 * i + prev] * q1[3 * i + col];
          for (let i = 0; i < m; i++) q1[3 * i + col] -= dot * q1[3 * i + prev];
        }
      }
      let norm = 0;
      for (let i = 0; i < m; i++) norm += q1[3 * i + col] * q1[3 * i + col];
      if (!(norm > 1e-20 * original) || !(norm > 0)) return false;
      const inv = 1 / Math.sqrt(norm);
      for (let i = 0; i < m; i++) q1[3 * i + col] *= inv;
    }
    const jx = this.jx;
    const r = this.residual;
    const lam = this.lam;
    const b = this.bvec;
    const cMax = this.cMax;
    const U = this.ublock;
    const touched = this.touched;
    let a0 = 0,
      a1 = 0,
      a2 = 0;
    for (let i = 0; i < m; i++) {
      a0 += q1[3 * i] * r[i];
      a1 += q1[3 * i + 1] * r[i];
      a2 += q1[3 * i + 2] * r[i];
    }
    for (let i = 0; i < n; i++) {
      const j = this.obsClone[i];
      if (touched[j] === 0) {
        touched[j] = 1;
        const o = CLONE_DIM * j;
        for (let k = 0; k < 3; k++) for (let d = 0; d < 6; d++) U[k * cMax + o + d] = 0;
      }
    }
    for (let i = 0; i < n; i++) {
      const o = CLONE_DIM * this.obsClone[i];
      const j0 = 12 * i,
        j1 = 12 * i + 6;
      const r0 = r[2 * i],
        r1 = r[2 * i + 1];
      for (let d = 0; d < 6; d++) {
        const x0 = jx[j0 + d],
          x1 = jx[j1 + d];
        b[o + d] += x0 * r0 + x1 * r1;
        const row = (o + d) * cMax + o;
        for (let e = 0; e < 6; e++) lam[row + e] += x0 * jx[j0 + e] + x1 * jx[j1 + e];
        for (let k = 0; k < 3; k++) {
          U[k * cMax + o + d] += q1[3 * (2 * i) + k] * x0 + q1[3 * (2 * i + 1) + k] * x1;
        }
      }
    }
    const count = this.clones.length;
    for (let j = 0; j < count; j++) {
      if (touched[j] === 0) continue;
      const oj = CLONE_DIM * j;
      for (let d = 0; d < 6; d++) {
        const u0 = U[oj + d],
          u1 = U[cMax + oj + d],
          u2 = U[2 * cMax + oj + d];
        b[oj + d] -= u0 * a0 + u1 * a1 + u2 * a2;
        for (let k = 0; k < count; k++) {
          if (touched[k] === 0) continue;
          const ok = CLONE_DIM * k;
          const row = (oj + d) * cMax + ok;
          for (let e = 0; e < 6; e++) {
            lam[row + e] -= u0 * U[ok + e] + u1 * U[cMax + ok + e] + u2 * U[2 * cMax + ok + e];
          }
        }
      }
    }
    for (let j = 0; j < count; j++) touched[j] = 0;
    this.stackedRows += m - 3;
    return true;
  }

  /**
   * The EKF update from the stacked constraints. Returns the number of rows
   * applied.
   *
   * Compression. The stacked, projected Jacobian H (many rows, 6 columns per
   * clone) enters the update only through HᵀH = Λ and Hᵀr = b. A QR
   * factorisation H = Q [T; 0] would replace it by the triangular T with
   * residual Qᵀr; T is also the Cholesky factor of Λ, which is what is
   * computed here, with diagonal pivoting because Λ is rank deficient (the
   * constraints say nothing about a common shift or turn of the window, nor
   * about clones no feature was seen from). The result is the measurement
   *
   *     r_c = H_c δx + noise,   H_c = [0  Wᵀ],   W Wᵀ = Λ,   W r_c = b,
   *
   * with unit noise and as many rows as Λ has rank.
   *
   * Update. S = H_c P H_cᵀ + I = L Lᵀ, K = P H_cᵀ S⁻¹, δx = K r_c, and the
   * covariance in Joseph form, P ← (I − K H_c) P (I − K H_c)ᵀ + K Kᵀ, which
   * stays symmetric and positive semi-definite in floating point.
   */
  private applyUpdate(): number {
    const count = this.clones.length;
    const c = CLONE_DIM * count;
    const n = this.dim;
    const S = this.stride;
    const cMax = this.cMax;
    const P = this.covariance;
    const lam = this.lam;
    const perm = this.perm;

    let largest = 0;
    for (let i = 0; i < c; i++) largest = Math.max(largest, lam[i * cMax + i]);
    if (!(largest > 0) || !Number.isFinite(largest)) return 0;
    const k = pivotedCholesky(lam, c, cMax, perm, 1e-12 * largest);
    if (k === 0) return 0;
    // r_c from the first k rows of L r_c = Πᵀ b.
    const rc = this.rc;
    for (let i = 0; i < k; i++) rc[i] = this.bvec[perm[i]];
    forwardSubstitute(lam, k, cMax, rc);

    // Z = H_c P = Wᵀ P[clones, :], with W[perm[i], j] = L[i, j].
    const Z = this.zmat;
    for (let j = 0; j < k; j++) {
      const zj = j * S;
      for (let col = 0; col < n; col++) Z[zj + col] = 0;
    }
    for (let i = 0; i < c; i++) {
      const prow = (IMU_DIM + perm[i]) * S;
      const li = i * cMax;
      const top = i < k ? i : k - 1;
      for (let j = 0; j <= top; j++) {
        const l = lam[li + j];
        if (l === 0) continue;
        const zj = j * S;
        for (let col = 0; col < n; col++) Z[zj + col] += l * P[prow + col];
      }
    }
    // S = Z H_cᵀ + I.
    const Sm = this.smat;
    for (let j = 0; j < k; j++) {
      const sj = j * cMax;
      const zj = j * S + IMU_DIM;
      for (let l = 0; l < k; l++) Sm[sj + l] = 0;
      for (let i = 0; i < c; i++) {
        const z = Z[zj + perm[i]];
        if (z === 0) continue;
        const li = i * cMax;
        const top = i < k ? i : k - 1;
        for (let l = 0; l <= top; l++) Sm[sj + l] += z * lam[li + l];
      }
      Sm[sj + j] += 1;
    }
    if (!choleskyInPlace(Sm, k, cMax)) return 0;

    // Y = L⁻¹ Z (k × n), overwriting Z; then δx = Yᵀ (L⁻¹ r_c).
    for (let j = 0; j < k; j++) {
      const zj = j * S;
      const sj = j * cMax;
      for (let l = 0; l < j; l++) {
        const f = Sm[sj + l];
        if (f === 0) continue;
        const zl = l * S;
        for (let col = 0; col < n; col++) Z[zj + col] -= f * Z[zl + col];
      }
      const inv = 1 / Sm[sj + j];
      for (let col = 0; col < n; col++) Z[zj + col] *= inv;
    }
    forwardSubstitute(Sm, k, cMax, rc);
    const dx = this.dx;
    for (let col = 0; col < n; col++) dx[col] = 0;
    for (let j = 0; j < k; j++) {
      const f = rc[j];
      const zj = j * S;
      for (let col = 0; col < n; col++) dx[col] += f * Z[zj + col];
    }
    for (let col = 0; col < n; col++) if (!Number.isFinite(dx[col])) return 0;

    // P₁ = (I − K H_c) P = P − YᵀY.
    const next = this.covNext;
    for (let a = 0; a < n; a++) {
      const na = a * S;
      for (let b = a; b < n; b++) next[na + b] = P[na + b];
    }
    for (let j = 0; j < k; j++) {
      const zj = j * S;
      for (let a = 0; a < n; a++) {
        const f = Z[zj + a];
        if (f === 0) continue;
        const na = a * S;
        for (let b = a; b < n; b++) next[na + b] -= f * Z[zj + b];
      }
    }
    for (let a = 0; a < n; a++) {
      for (let b = a + 1; b < n; b++) next[b * S + a] = next[a * S + b];
    }

    if (this.josephForm) {
      // Kᵀ = L⁻ᵀ Y  (k × n).
      const X = this.xmat;
      for (let j = k - 1; j >= 0; j--) {
        const xj = j * S;
        const zj = j * S;
        for (let col = 0; col < n; col++) X[xj + col] = Z[zj + col];
        for (let l = j + 1; l < k; l++) {
          const f = Sm[l * cMax + j];
          if (f === 0) continue;
          const xl = l * S;
          for (let col = 0; col < n; col++) X[xj + col] -= f * X[xl + col];
        }
        const inv = 1 / Sm[j * cMax + j];
        for (let col = 0; col < n; col++) X[xj + col] *= inv;
      }
      // D = K − P₁ H_cᵀ  (n × k): zero in exact arithmetic; what is left is
      // the rounding error of the gain, which the Joseph form compensates.
      const D = this.vmat;
      for (let a = 0; a < n; a++) {
        const da = a * cMax;
        const pa = a * S + IMU_DIM;
        for (let j = 0; j < k; j++) D[da + j] = X[j * S + a];
        for (let i = 0; i < c; i++) {
          const p1 = next[pa + perm[i]];
          if (p1 === 0) continue;
          const li = i * cMax;
          const top = i < k ? i : k - 1;
          for (let j = 0; j <= top; j++) D[da + j] -= p1 * lam[li + j];
        }
      }
      // P ← P₁ (I − K H_c)ᵀ + K Kᵀ = P₁ + D Kᵀ, symmetrised.
      for (let a = 0; a < n; a++) {
        const da = a * cMax;
        const na = a * S;
        for (let b = a; b < n; b++) {
          const db = b * cMax;
          let s = 0;
          for (let j = 0; j < k; j++) s += D[da + j] * X[j * S + b] + D[db + j] * X[j * S + a];
          const value = next[na + b] + 0.5 * s;
          next[na + b] = value;
          next[b * S + a] = value;
        }
      }
    }

    // Refuse an update that would leave a variance non-positive or not finite.
    for (let a = 0; a < n; a++) {
      const variance = next[a * S + a];
      if (!(variance > 0) || !Number.isFinite(variance)) return 0;
    }
    for (let a = 0; a < n; a++) {
      const na = a * S;
      for (let b = 0; b < n; b++) P[na + b] = next[na + b];
    }

    // Apply the correction: rotations on the left, everything else by addition.
    const { imu } = this;
    this.rotate(imu.q, dx[THETA], dx[THETA + 1], dx[THETA + 2]);
    for (let i = 0; i < 3; i++) {
      imu.p[i] += dx[POS + i];
      imu.v[i] += dx[6 + i];
      imu.bg[i] += dx[9 + i];
      imu.ba[i] += dx[12 + i];
    }
    for (let j = 0; j < count; j++) {
      const o = IMU_DIM + CLONE_DIM * j;
      const clone = this.clones[j];
      this.rotate(clone.q, dx[o], dx[o + 1], dx[o + 2]);
      clone.p[0] += dx[o + 3];
      clone.p[1] += dx[o + 4];
      clone.p[2] += dx[o + 5];
    }
    return k;
  }

  /** q ← exp(θ) ⊗ q */
  private rotate(q: Quat, x: number, y: number, z: number): void {
    const d = this.scratchQ;
    const w = this.scratchDir;
    w[0] = x;
    w[1] = y;
    w[2] = z;
    quat.fromRotVec(w, d);
    quat.mul(d, q, q);
    quat.normalize(q, q);
  }

  /**
   * For tests: the residual and Jacobian blocks of one hypothetical
   * observation, exactly as the update computes them. `out` receives the
   * whitened residual (2), ∂/∂θ and ∂/∂p of the clone (2×6) and ∂/∂f (2×3).
   */
  linearisationForTest(
    cloneIndex: number,
    camera: number,
    feature: ArrayLike<number>,
    x: number,
    y: number,
    whitening: ArrayLike<number>,
  ): { residual: Float64Array; jx: Float64Array; jf: Float64Array } | null {
    this.refreshCameraPoses();
    const input = this.input;
    this.obsClone[0] = cloneIndex;
    input.poseIndex[0] = cloneIndex * this.cameraCount + camera;
    input.xy[0] = x;
    input.xy[1] = y;
    for (let k = 0; k < 4; k++) input.whitening[k] = whitening[k];
    const f = this.triangulator.point;
    f[0] = feature[0];
    f[1] = feature[1];
    f[2] = feature[2];
    if (this.linearise(1) === -2) return null;
    return {
      residual: this.residual.slice(0, 2),
      jx: this.jx.slice(0, 12),
      jf: this.jf.slice(0, 6),
    };
  }
}

const G = new Float64Array(6);

const USED = 0;
const NO_POSITION = 1;
const INCONSISTENT = 2;

/** Longest track first; ties by id so that the order is reproducible. */
const byLength = (a: Track, b: Track): number => b.count - a.count || a.id - b.id;
