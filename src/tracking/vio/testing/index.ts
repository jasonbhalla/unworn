/**
 * A simulated room, head motion and sensors for exercising the tracker
 * without a headset: everything the tests in this folder run on.
 */

export { HeadTrajectory, emptyTrajectorySample } from './trajectory.js';
export type {
  HeadTrajectoryOptions,
  NaturalMotionOptions,
  SineTerm,
  TrajectorySample,
} from './trajectory.js';
export { makeRoomLandmarks, monoRig, quadRig, stereoRig } from './room.js';
export type { RoomOptions, StereoRigOptions } from './room.js';
export { SensorSimulation } from './simulate.js';
export type { SimulationEvent, SimulationOptions, TimeSpan } from './simulate.js';
export { alignAtStart, nees3, poseError } from './evaluate.js';
export type { PoseError } from './evaluate.js';
export { runTracker } from './run.js';
export type { RunOptions, RunResult, RunSample } from './run.js';
