/**
 * Configuration, outputs and diagnostics of the visual-inertial tracker.
 */

import type { Pose, Vec3 } from '../../math/index.js';
import type { ImuNoiseModel, RigCamera } from '../types.js';

/** How the tracker decides that the headset is at rest, and how sure it is of its first state. */
export interface VioInitOptions {
  /** Length of the window of IMU samples that must be at rest, seconds. */
  windowSeconds: number;
  /**
   * Largest motion allowed inside the window, after the scatter expected from
   * sensor noise is taken out: root-mean-square deviation of the gyroscope
   * (rad/s) and of the accelerometer (m/s²) from their means.
   */
  maxGyroScatter: number;
  maxAccelScatter: number;
  /** Largest change in the mean gyroscope / accelerometer reading between the two halves of the window. */
  maxGyroDrift: number;
  maxAccelDrift: number;
  /** Largest mean rotation rate that is still taken for gyroscope bias, rad/s. */
  maxGyroBias: number;
  /** The mean specific force must be within this of gravity, m/s². */
  gravityTolerance: number;
  /** One-sigma prior on each axis of the accelerometer bias, m/s². */
  accelBiasSigma: number;
  /**
   * One-sigma uncertainty of the first gyroscope bias beyond averaging noise,
   * rad/s: a head "at rest" still sways, and the sway is read as bias.
   */
  gyroBiasSigma: number;
  /** One-sigma uncertainty of the assumption that the first velocity is zero, m/s. */
  velocitySigma: number;
  /** One-sigma tilt uncertainty beyond what accelerometer bias explains, radians. */
  tiltSigma: number;
}

/** Limits on triangulated features. */
export interface VioTriangulationOptions {
  /** A feature must lie between these distances from the camera that first saw it, metres. */
  minDepth: number;
  maxDepth: number;
  /** Rays must spread by at least this angle for a first linear estimate, radians. */
  minParallax: number;
  /** Largest one-sigma uncertainty of a feature's inverse depth, as a fraction of the inverse depth. */
  maxRelativeDepthSigma: number;
  /** Gauss–Newton iterations at most. */
  maxIterations: number;
}

/** The statistical test each feature must pass before it is used. */
export interface VioGatingOptions {
  /**
   * Probability mass of the chi-square distribution inside the gate. A
   * feature whose residual is less likely than 1 − this under the filter's
   * own uncertainty is treated as an outlier.
   */
  chiSquareProbability: number;
  /**
   * When a feature fails the gate, drop its worst observation and try again,
   * up to this many times. 0 rejects the feature at once.
   */
  maxObservationRemovals: number;
}

export interface VioConfig {
  /** The cameras of the rig, with their poses relative to the IMU. Indexed by `FeatureObservation.camera`. */
  cameras: RigCamera[];
  /** Noise densities of the inertial sensor. */
  imuNoise: ImuNoiseModel;
  /** Standard deviation of feature measurement noise, pixels. Default 1. */
  pixelNoise?: number;
  /** Largest number of past poses kept in the sliding window. Default 12. */
  windowSize?: number;
  /**
   * How many of the newest frames are always kept in the window, whether or
   * not the headset moved between them. Older frames stay only as keyframes.
   * Default 4. `windowSize − 1` keeps every frame (the classic sliding window).
   */
  recentFrames?: number;
  /** A frame becomes a keyframe when the headset has moved this far from the previous one, metres. Default 0.05. */
  keyframeTranslation?: number;
  /** ... or turned this far, radians. Default 5°. */
  keyframeRotation?: number;
  /**
   * ... or when this long has passed since the previous keyframe, seconds, so
   * that a headset at rest still takes a keyframe now and then. Default 0.3.
   */
  maxKeyframeInterval?: number;
  /** Features used in one update at most; bounds the cost of a frame. Default 40. */
  maxFeaturesPerUpdate?: number;
  /**
   * When fewer tracks than this are due in a frame (because nothing has left
   * view and no keyframe is leaving the window), the longest live tracks are
   * used early to make up the number, so that the filter is corrected every
   * frame. Default 2; 0 uses tracks only when they are due.
   */
  minFeaturesPerUpdate?: number;
  /** A track needs this many observations before it is used. Default 3. */
  minTrackObservations?: number;
  /** Observations further than this from the optical axis are ignored, radians. Default 80°. */
  maxViewAngle?: number;
  /**
   * Evaluate Jacobians at first estimates so that the filter does not gain
   * false information about heading and position (see the documentation).
   * Default true; false gives the textbook EKF and shows what breaks.
   */
  firstEstimateJacobians?: boolean;
  /**
   * If no feature frame has arrived for this long, the filter stops waiting
   * and moves on by inertial data alone; a frame older than that is then too
   * late to use. Seconds. Default 0.25.
   */
  maxFrameDelay?: number;
  /** `predict` extrapolates at most this far beyond the newest IMU sample, seconds. Default 0.1. */
  maxPrediction?: number;
  /** Magnitude of gravity, m/s². Default standard gravity. */
  gravity?: number;
  init?: Partial<VioInitOptions>;
  triangulation?: Partial<VioTriangulationOptions>;
  gating?: Partial<VioGatingOptions>;
}

/** The tracker's estimate at one instant. */
export interface VioState {
  /** Time of the estimate, integer nanoseconds. */
  tNs: number;
  /** Pose of the IMU in the tracker's gravity-aligned local frame (+Y up). */
  localFromImu: Pose;
  /** Velocity of the IMU origin in the local frame, m/s. */
  velocity: Vec3;
  /** Estimated gyroscope bias, rad/s. */
  gyroBias: Vec3;
  /** Estimated accelerometer bias, m/s². */
  accelBias: Vec3;
  /** Angular velocity in the IMU frame with the bias removed, rad/s. */
  angularVelocity: Vec3;
  /** Acceleration of the IMU origin in the local frame with bias and gravity removed, m/s². */
  acceleration: Vec3;
}

export type FrameStatus =
  /** The frame was used: the filter is now at the frame's time. */
  | 'processed'
  /** The frame is newer than the newest IMU sample; it will be processed when the IMU catches up. */
  | 'deferred'
  /** The tracker has not initialised yet; the frame was dropped. */
  | 'not-initialized'
  /** The frame is not newer than the filter's state (late, duplicated or out of order); dropped. */
  | 'stale';

/** What happened to one feature frame. */
export interface FrameReport {
  tNs: number;
  status: FrameStatus;
  /** Observations added to tracks. */
  observationsAccepted: number;
  /** Observations ignored: unknown camera, not finite, too far off-axis, or a repeated id. */
  observationsRejected: number;
  /** Features whose tracks went into the filter update. */
  featuresUsed: number;
  /** Features considered for the update and not used, in total and by reason. */
  featuresRejected: number;
  rejections: {
    /** The track ended with too few observations, or from a single pose. */
    tooShort: number;
    /** No well-conditioned position in front of the cameras. */
    triangulation: number;
    /** Failed the chi-square gate: inconsistent with the filter's state. */
    chiSquare: number;
    /** More features were ready than one update may use. */
    overBudget: number;
  };
  /** Single observations discarded so that their feature could pass the gate. */
  observationsRemoved: number;
  /** Rows of the stacked residual after the features were projected out. */
  residualRows: number;
  /** Rows actually applied after compression. */
  compressedRows: number;
  /** Poses in the window after this frame. */
  clones: number;
  /** Features being tracked after this frame. */
  liveTracks: number;
}

/** A past pose kept in the filter's window. */
export interface CloneDiagnostic {
  tNs: number;
  localFromImu: Pose;
  /** True once the pose has been kept as a keyframe. */
  keyframe: boolean;
}

/** A feature used in the last update: its id and triangulated position in the local frame. */
export interface FeatureDiagnostic {
  id: number;
  position: Vec3;
}

/** Read-only view of the filter's internals, for drawing and debugging. */
export interface VioDiagnostics {
  initialized: boolean;
  /** Why the last initialisation attempt failed, if one has. */
  initFailure: string | null;
  /** Time of the filter's state: the last frame processed. */
  filterTimeNs: number;
  /** The sliding window, oldest first. */
  clones: CloneDiagnostic[];
  /** The features that went into the most recent update. */
  lastUpdateFeatures: FeatureDiagnostic[];
  /** Features being tracked now. */
  liveTracks: number;
  /** The report of the last frame processed, if any. */
  lastFrame: FrameReport | null;
  totals: {
    framesProcessed: number;
    framesDropped: number;
    featuresUsed: number;
    featuresRejected: number;
    imuSamples: number;
    imuSamplesDropped: number;
  };
}
