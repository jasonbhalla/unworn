/**
 * Visual-inertial odometry: the headset's head tracker.
 *
 *     const vio = new Vio({ cameras, imuNoise: CONSUMER_MEMS_IMU, pixelNoise: 1 });
 *     vio.addImu(sample);                // every inertial sample, as it arrives
 *     vio.addFeatureFrame(frame);        // every frame of tracked features
 *     const now = vio.state();           // pose at the newest IMU sample
 *     const soon = vio.predict(tNs);     // pose extrapolated to display time
 *
 * See docs/visual-inertial-odometry.md for how it works.
 */

export { Vio, emptyVioState } from './vio.js';
export type {
  CloneDiagnostic,
  FeatureDiagnostic,
  FrameReport,
  FrameStatus,
  VioConfig,
  VioDiagnostics,
  VioGatingOptions,
  VioInitOptions,
  VioState,
  VioTriangulationOptions,
} from './types.js';
export { DEFAULT_GATING, DEFAULT_INIT, DEFAULT_TRIANGULATION, resolveConfig } from './config.js';
export type { ResolvedVioConfig } from './config.js';

// The parts the tracker is made of, for tools and experiments that want one of them alone.
export { CLONE_DIM, Msckf } from './msckf.js';
export type { Clone } from './msckf.js';
export {
  BA,
  BG,
  IMU_DIM,
  ImuPropagator,
  ImuState,
  POS,
  THETA,
  VEL,
  integrateImu,
} from './imu-propagation.js';
export { StaticInitializer } from './initializer.js';
export type { InitialState } from './initializer.js';
export { TriangulationStatus, Triangulator } from './triangulation.js';
export type { TriangulationInput } from './triangulation.js';
export { ImuBuffer } from './imu-buffer.js';
export { chiSquareQuantile, normalQuantile } from './chi-square.js';
