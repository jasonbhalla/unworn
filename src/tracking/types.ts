/**
 * The data that flows from the headset's sensors into its tracker.
 *
 * These types are the boundary between the simulated hardware (src/sim), the
 * image front end (src/tracking/image) and the estimator (src/tracking/vio).
 * Nothing here carries ground truth: it is what a real device would have.
 */

import type { Pose, Vec3, Vec3Like } from '../math/index.js';

/** One inertial measurement, expressed in the IMU frame. */
export interface ImuSample {
  /** Time of the sample, integer nanoseconds of simulated time. */
  tNs: number;
  /** Angular velocity, rad/s. */
  gyro: Vec3;
  /**
   * Specific force, m/s²: acceleration minus gravity. An IMU at rest reads
   * about +9.81 along the world's up axis as seen from the IMU frame.
   */
  accel: Vec3;
}

/** An 8-bit greyscale image, row-major, top row first. */
/**
 * Continuous-time noise densities of an inertial sensor, per axis: what a
 * datasheet or an Allan-variance analysis gives, and what a tracker needs to
 * know to weigh inertial samples against images.
 */
export interface ImuNoiseModel {
  /** Gyroscope white noise (angle random walk), rad/s/√Hz. */
  gyroNoiseDensity: number;
  /** Gyroscope bias random walk (rate random walk), rad/s²/√Hz. */
  gyroBiasRandomWalk: number;
  /** Accelerometer white noise (velocity random walk), m/s²/√Hz. */
  accelNoiseDensity: number;
  /** Accelerometer bias random walk, m/s³/√Hz. */
  accelBiasRandomWalk: number;
}

export interface GrayImage {
  width: number;
  height: number;
  data: Uint8Array;
}

/**
 * A camera's projection: between points in the camera frame (+X right, +Y up,
 * looking down −Z) and pixel coordinates (origin at the top-left corner of the
 * top-left pixel, u right, v down).
 */
export interface CameraModel {
  readonly width: number;
  readonly height: number;
  /**
   * Project a point in the camera frame to pixel coordinates, written to
   * `outUv`. Returns false when the model cannot image the point (behind the
   * camera, or outside the field of view the model is valid for). A true
   * result may still lie outside the image rectangle; use `isInImage`.
   */
  project(point: Vec3Like, outUv: Float64Array): boolean;
  /** The unit direction in the camera frame that a pixel looks along. */
  unproject(u: number, v: number, out?: Vec3): Vec3;
  /**
   * Jacobian of `project` with respect to the point: 2×3, row-major, written
   * to `outJ` (6 numbers). Returns false where `project` would.
   */
  projectJacobian(point: Vec3Like, outJ: Float64Array): boolean;
}

/** One camera of a rig: its projection and where it sits relative to the IMU. */
export interface RigCamera {
  model: CameraModel;
  /** Maps points in the camera frame to the IMU frame. */
  imuFromCamera: Pose;
}

/** One sighting of a tracked image feature. */
export interface FeatureObservation {
  /**
   * Identity of the physical point being tracked. The same id seen by two
   * cameras at the same time is a stereo observation; the same id over time is
   * a track.
   */
  id: number;
  /** Index of the camera in the rig. */
  camera: number;
  /** Pixel coordinates. */
  u: number;
  v: number;
}

/** All feature sightings from one synchronised exposure of the rig. */
export interface FeatureFrame {
  /** Mid-exposure time, integer nanoseconds. */
  tNs: number;
  observations: FeatureObservation[];
}

export function isInImage(model: CameraModel, u: number, v: number, margin = 0): boolean {
  return u >= margin && v >= margin && u < model.width - margin && v < model.height - margin;
}
