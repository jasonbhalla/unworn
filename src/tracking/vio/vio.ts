/**
 * The visual-inertial tracker: IMU samples and tracked image features in, the
 * pose of the headset out.
 *
 * `Vio` is the part an application talks to. It owns the estimator (`Msckf`)
 * and deals with time:
 *
 * - IMU samples arrive as they are measured, at several hundred hertz. Camera
 *   frames arrive tens of milliseconds after they were exposed, because
 *   finding features takes time. The filter can only use a frame at the
 *   frame's own time, so it always lags the present by the camera latency.
 * - Every IMU sample newer than the filter is kept in a buffer. When a frame
 *   arrives, the filter integrates the buffered samples up to the frame's
 *   time, uses the frame, and the pose "now" is then re-integrated from the
 *   corrected state through the samples that came after.
 * - Between frames, each new IMU sample advances the present pose by one
 *   integration step. `predict` extrapolates beyond the newest sample, which
 *   is what a compositor needs to draw for the moment the display will light.
 *
 * The tracker starts when the headset has been at rest for half a second
 * (see `StaticInitializer`). Its local frame is then fixed: origin at the IMU
 * at that moment, +Y up, heading zero.
 */

import { m3, quat, v3 } from '../../math/index.js';
import type { Mat3 } from '../../math/index.js';
import type { FeatureFrame, ImuSample } from '../types.js';
import { resolveConfig } from './config.js';
import type { ResolvedVioConfig } from './config.js';
import { ImuBuffer } from './imu-buffer.js';
import { IMU_DIM, ImuPropagator, ImuState, integrateImu } from './imu-propagation.js';
import { StaticInitializer } from './initializer.js';
import { Msckf } from './msckf.js';
import type {
  CloneDiagnostic,
  FeatureDiagnostic,
  FrameReport,
  VioConfig,
  VioDiagnostics,
  VioState,
} from './types.js';

/** Frames that arrive ahead of the IMU stream wait here; more than this many and the oldest is dropped. */
const MAX_PENDING_FRAMES = 8;
/** IMU samples kept at most. At 1 kHz this is eight seconds; the filter normally needs a few dozen. */
const IMU_BUFFER_CAPACITY = 8192;

export function emptyVioState(): VioState {
  return {
    tNs: 0,
    localFromImu: { p: v3.vec3(), q: quat.quat() },
    velocity: v3.vec3(),
    gyroBias: v3.vec3(),
    accelBias: v3.vec3(),
    angularVelocity: v3.vec3(),
    acceleration: v3.vec3(),
  };
}

function droppedReport(tNs: number, status: FrameReport['status']): FrameReport {
  return {
    tNs,
    status,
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
  };
}

export class Vio {
  /** The configuration in use, with defaults filled in. */
  readonly config: Readonly<ResolvedVioConfig>;

  private readonly filter: Msckf;
  private readonly initializer: StaticInitializer;
  private readonly buffer = new ImuBuffer(IMU_BUFFER_CAPACITY);
  private isInitialized = false;

  /** The state at the newest IMU sample. */
  private readonly head = new ImuState();
  private headNs = 0;
  private readonly headGyro = v3.vec3();
  private readonly headAccel = v3.vec3();
  private newestImuNs = -Infinity;

  private pending: FeatureFrame[] = [];
  private lastFrame: FrameReport | null = null;
  private readonly totals = {
    framesProcessed: 0,
    framesDropped: 0,
    featuresUsed: 0,
    featuresRejected: 0,
    imuSamples: 0,
    imuSamplesDropped: 0,
  };

  // Covariance at the newest IMU sample, computed on demand.
  private readonly headPropagator: ImuPropagator;
  private readonly headCovariance = new Float64Array(IMU_DIM * IMU_DIM);
  private headCovarianceFilterNs = NaN;
  private headCovarianceNs = NaN;
  private headCovarianceVersion = -1;
  private version = 0;

  private readonly scratchState = new ImuState();
  private readonly w0 = v3.vec3();
  private readonly a0 = v3.vec3();
  private readonly w1 = v3.vec3();
  private readonly a1 = v3.vec3();
  private readonly scratchV = v3.vec3();
  private readonly scratchQ = quat.quat();
  private readonly scratchR: Mat3 = m3.mat3();
  private readonly scratchTmp = new Float64Array(IMU_DIM * IMU_DIM);

  constructor(config: VioConfig) {
    this.config = resolveConfig(config);
    this.filter = new Msckf(this.config);
    this.initializer = new StaticInitializer(
      this.config.init,
      this.config.imuNoise,
      this.config.gravity,
    );
    this.headPropagator = new ImuPropagator(this.config.imuNoise, this.config.gravity);
  }

  /** True once the tracker has found its first state and is estimating. */
  get initialized(): boolean {
    return this.isInitialized;
  }

  /** Forget everything and wait for the headset to be at rest again. */
  reset(): void {
    this.filter.reset();
    this.initializer.reset();
    this.buffer.clear();
    this.isInitialized = false;
    this.newestImuNs = -Infinity;
    this.headNs = 0;
    this.pending = [];
    this.lastFrame = null;
    this.version++;
    const totals = this.totals;
    totals.framesProcessed = 0;
    totals.framesDropped = 0;
    totals.featuresUsed = 0;
    totals.featuresRejected = 0;
    totals.imuSamples = 0;
    totals.imuSamplesDropped = 0;
  }

  /**
   * Add one inertial sample. Samples must arrive in time order; one that is
   * not newer than the last, or not finite, is dropped.
   */
  addImu(sample: ImuSample): void {
    const t = sample.tNs;
    const w = sample.gyro;
    const a = sample.accel;
    if (
      !(t > this.newestImuNs) ||
      !Number.isFinite(t) ||
      !Number.isFinite(w[0] + w[1] + w[2] + a[0] + a[1] + a[2])
    ) {
      this.totals.imuSamplesDropped++;
      return;
    }
    this.totals.imuSamples++;
    this.newestImuNs = t;

    if (!this.isInitialized) {
      const initial = this.initializer.add(t, w, a);
      if (!initial) return;
      this.filter.initialize(initial);
      this.isInitialized = true;
      this.buffer.clear();
      this.buffer.push(t, w, a);
      this.head.copyFrom(this.filter.imu);
      this.headNs = t;
      v3.copy(w, this.headGyro);
      v3.copy(a, this.headAccel);
      this.pending = [];
      this.version++;
      return;
    }

    const buffer = this.buffer;
    if (buffer.count === buffer.capacity) {
      // Cannot happen at sane rates; if it does, move the filter on instead of losing samples it needs.
      this.advanceFilter(buffer.time(buffer.count >> 1));
    }
    buffer.push(t, w, a);

    // Advance the present state by this one step.
    const dt = (t - this.headNs) * 1e-9;
    integrateImu(this.head, this.headGyro, this.headAccel, w, a, dt, this.config.gravity);
    this.headNs = t;
    v3.copy(w, this.headGyro);
    v3.copy(a, this.headAccel);

    // Frames that were waiting for the IMU to reach their time.
    while (this.pending.length > 0 && this.pending[0].tNs <= t) {
      const frame = this.pending.shift() as FeatureFrame;
      if (frame.tNs > this.filter.tNs) this.process(frame);
      else this.totals.framesDropped++;
    }

    // No frame for a long time: stop waiting for one.
    const delayNs = this.config.maxFrameDelay * 1e9;
    if (t - this.filter.tNs > 2 * delayNs) this.advanceFilter(t - delayNs);
  }

  /**
   * Add the features tracked in one camera frame (all cameras of the rig at
   * one instant). The report says what was done with it. A frame whose time
   * is ahead of the newest IMU sample is kept and used as soon as the IMU
   * stream reaches it; its outcome then appears in `diagnostics().lastFrame`.
   */
  addFeatureFrame(frame: FeatureFrame): FrameReport {
    if (!this.isInitialized) {
      this.totals.framesDropped++;
      return droppedReport(frame.tNs, 'not-initialized');
    }
    if (!(frame.tNs > this.filter.tNs) || !Number.isFinite(frame.tNs)) {
      this.totals.framesDropped++;
      return droppedReport(frame.tNs, 'stale');
    }
    if (frame.tNs > this.newestImuNs) {
      const pending = this.pending;
      if (pending.length > 0 && !(frame.tNs > pending[pending.length - 1].tNs)) {
        this.totals.framesDropped++;
        return droppedReport(frame.tNs, 'stale');
      }
      // The caller may reuse its frame object: keep a copy.
      pending.push({
        tNs: frame.tNs,
        observations: frame.observations.map((o) => ({ ...o })),
      });
      if (pending.length > MAX_PENDING_FRAMES) {
        pending.shift();
        this.totals.framesDropped++;
      }
      return droppedReport(frame.tNs, 'deferred');
    }
    return this.process(frame);
  }

  private process(frame: FeatureFrame): FrameReport {
    const filter = this.filter;
    filter.propagate(this.buffer, frame.tNs);
    const report = filter.processFrame(frame);
    this.lastFrame = report;
    this.totals.framesProcessed++;
    this.totals.featuresUsed += report.featuresUsed;
    this.totals.featuresRejected += report.featuresRejected;
    this.afterFilterMoved();
    if (!this.finite()) {
      // The last line of defence: an estimate that is not a number helps nobody.
      this.reset();
      this.initializer.failure = 'the filter diverged and was reset';
    }
    return report;
  }

  /** Move the filter forward on inertial data alone. */
  private advanceFilter(tNs: number): void {
    this.filter.propagate(this.buffer, tNs);
    this.buffer.dropBefore(this.filter.tNs);
    this.version++;
  }

  /** After a frame: recompute the present state from the corrected filter state. */
  private afterFilterMoved(): void {
    const { buffer, filter, head } = this;
    buffer.dropBefore(filter.tNs);
    head.copyFrom(filter.imu);
    this.integrate(head, filter.tNs, this.headNs, null);
    this.version++;
  }

  /**
   * Integrate `state` from `fromNs` to `toNs` through the buffered samples,
   * accumulating Φ and Q in `propagator` if one is given.
   */
  private integrate(
    state: ImuState,
    fromNs: number,
    toNs: number,
    propagator: ImuPropagator | null,
  ): void {
    const { buffer, w0, a0, w1, a1 } = this;
    let i = buffer.firstAfter(fromNs);
    let t = fromNs;
    buffer.interpolate(i, t, w0, a0);
    while (t < toNs) {
      const next = i < buffer.count ? Math.min(toNs, buffer.time(i)) : toNs;
      buffer.interpolate(i, next, w1, a1);
      const dt = (next - t) * 1e-9;
      if (propagator) propagator.step(state, w0, a0, w1, a1, dt);
      else integrateImu(state, w0, a0, w1, a1, dt, this.config.gravity);
      v3.copy(w1, w0);
      v3.copy(a1, a0);
      t = next;
      if (i < buffer.count && next === buffer.time(i)) i++;
    }
  }

  private finite(): boolean {
    const { q, p, v, bg, ba } = this.head;
    const sum =
      q[0] + q[1] + q[2] + q[3] + p[0] + p[1] + p[2] + v[0] + v[1] + v[2] + bg[0] + bg[1] + bg[2];
    return Number.isFinite(sum + ba[0] + ba[1] + ba[2]);
  }

  /**
   * The estimate at the newest IMU sample. Before initialisation the pose is
   * the identity. Pass `out` to avoid an allocation.
   */
  state(out: VioState = emptyVioState()): VioState {
    const head = this.head;
    if (!this.isInitialized) {
      out.tNs = Number.isFinite(this.newestImuNs) ? this.newestImuNs : 0;
      v3.set(out.localFromImu.p, 0, 0, 0);
      quat.identity(out.localFromImu.q);
      v3.set(out.velocity, 0, 0, 0);
      v3.set(out.gyroBias, 0, 0, 0);
      v3.set(out.accelBias, 0, 0, 0);
      v3.set(out.angularVelocity, 0, 0, 0);
      v3.set(out.acceleration, 0, 0, 0);
      return out;
    }
    out.tNs = this.headNs;
    v3.copy(head.p, out.localFromImu.p);
    quat.copy(head.q, out.localFromImu.q);
    v3.copy(head.v, out.velocity);
    v3.copy(head.bg, out.gyroBias);
    v3.copy(head.ba, out.accelBias);
    v3.sub(this.headGyro, head.bg, out.angularVelocity);
    // Acceleration = R (a_measured − bias) + gravity, gravity = (0, −g, 0).
    const f = v3.sub(this.headAccel, head.ba, this.scratchV);
    quat.rotate(head.q, f, out.acceleration);
    out.acceleration[1] -= this.config.gravity;
    return out;
  }

  /**
   * The estimate extrapolated to `tNs`, assuming the angular velocity (in the
   * headset's frame) and the acceleration (in the local frame) stay what they
   * are at the newest IMU sample. The extrapolation is limited to
   * `maxPrediction` either side of that sample; the returned `tNs` is the
   * time actually predicted for.
   */
  predict(tNs: number, out: VioState = emptyVioState()): VioState {
    this.state(out);
    if (!this.isInitialized || !Number.isFinite(tNs)) return out;
    const limit = this.config.maxPrediction;
    const dt = Math.max(-limit, Math.min(limit, (tNs - this.headNs) * 1e-9));
    const w = out.angularVelocity;
    const rotation = v3.scale(w, dt, this.scratchV);
    const dq = quat.fromRotVec(rotation, this.scratchQ);
    quat.mul(out.localFromImu.q, dq, out.localFromImu.q);
    quat.normalize(out.localFromImu.q, out.localFromImu.q);
    const p = out.localFromImu.p;
    const v = out.velocity;
    const a = out.acceleration;
    for (let i = 0; i < 3; i++) {
      p[i] += v[i] * dt + 0.5 * a[i] * dt * dt;
      v[i] += a[i] * dt;
    }
    out.tNs = this.headNs + Math.round(dt * 1e9);
    return out;
  }

  /**
   * Covariance of the pose error at the newest IMU sample, 6×6 row-major, in
   * the order [rotation (3), position (3)]. The rotation error δθ is a small
   * rotation vector in the local frame, R_true = exp(δθ) R_estimated, in
   * radians; the position error is p_true − p_estimated in metres.
   */
  poseCovariance(out: Float64Array = new Float64Array(36)): Float64Array {
    const P = this.stateCovariance(this.scratchTmp);
    // Rotation is at 0..2 and position at 3..5 of the IMU error state.
    for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) out[6 * i + j] = P[IMU_DIM * i + j];
    return out;
  }

  /**
   * Covariance of the whole IMU error state at the newest IMU sample, 15×15
   * row-major, in the order [rotation, position, velocity, gyroscope bias,
   * accelerometer bias]. Zero before initialisation.
   */
  stateCovariance(out: Float64Array = new Float64Array(IMU_DIM * IMU_DIM)): Float64Array {
    if (!this.isInitialized) return out.fill(0);
    const cached = this.headCovariance;
    const filter = this.filter;
    if (
      this.headCovarianceVersion !== this.version ||
      this.headCovarianceNs !== this.headNs ||
      this.headCovarianceFilterNs !== filter.tNs
    ) {
      // P_now = Φ P Φᵀ + Q from the filter's time to the newest sample.
      const propagator = this.headPropagator;
      propagator.reset();
      const scratch = this.scratchState.copyFrom(filter.imu);
      this.integrate(scratch, filter.tNs, this.headNs, propagator);
      const { phi, noise } = propagator;
      const P = filter.covariance;
      const S = filter.stride;
      const tmp = this.scratchTmp;
      for (let i = 0; i < IMU_DIM; i++) {
        for (let j = 0; j < IMU_DIM; j++) {
          let s = 0;
          for (let k = 0; k < IMU_DIM; k++) s += phi[i * IMU_DIM + k] * P[k * S + j];
          tmp[i * IMU_DIM + j] = s;
        }
      }
      for (let i = 0; i < IMU_DIM; i++) {
        for (let j = i; j < IMU_DIM; j++) {
          let s = noise[i * IMU_DIM + j];
          for (let k = 0; k < IMU_DIM; k++) s += tmp[i * IMU_DIM + k] * phi[j * IMU_DIM + k];
          cached[i * IMU_DIM + j] = s;
          cached[j * IMU_DIM + i] = s;
        }
      }
      this.headCovarianceVersion = this.version;
      this.headCovarianceNs = this.headNs;
      this.headCovarianceFilterNs = filter.tNs;
    }
    out.set(cached);
    return out;
  }

  /** A snapshot of the filter's internals, for drawing and debugging. */
  diagnostics(): VioDiagnostics {
    const filter = this.filter;
    const clones: CloneDiagnostic[] = this.isInitialized
      ? filter.clones.map((clone) => ({
          tNs: clone.tNs,
          localFromImu: { p: v3.clone(clone.p), q: quat.clone(clone.q) },
          keyframe: clone.keyframe,
        }))
      : [];
    const features: FeatureDiagnostic[] = [];
    if (this.isInitialized) {
      for (let i = 0; i < filter.usedFeatureIds.length; i++) {
        features.push({
          id: filter.usedFeatureIds[i],
          position: v3.vec3(
            filter.usedFeaturePoints[3 * i],
            filter.usedFeaturePoints[3 * i + 1],
            filter.usedFeaturePoints[3 * i + 2],
          ),
        });
      }
    }
    return {
      initialized: this.isInitialized,
      initFailure: this.initializer.failure,
      filterTimeNs: this.isInitialized ? filter.tNs : 0,
      clones,
      lastUpdateFeatures: features,
      liveTracks: this.isInitialized ? filter.liveTracks : 0,
      lastFrame: this.lastFrame
        ? { ...this.lastFrame, rejections: { ...this.lastFrame.rejections } }
        : null,
      totals: { ...this.totals },
    };
  }

  /**
   * The estimator itself, for tests and tools that need more than the
   * diagnostics: the full covariance, the window, and switches such as
   * `josephForm`.
   */
  get estimator(): Msckf {
    return this.filter;
  }
}
