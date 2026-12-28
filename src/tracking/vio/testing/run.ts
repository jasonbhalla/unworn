/**
 * Runs the tracker over a simulated sequence and scores it against the truth.
 */

import { quat, v3 } from '../../../math/index.js';
import type { ImuNoiseModel } from '../../../sim/imu.js';
import { CONSUMER_MEMS_IMU } from '../../../sim/imu.js';
import type { VioConfig } from '../types.js';
import { Vio, emptyVioState } from '../vio.js';
import { alignAtStart, nees3, poseError } from './evaluate.js';
import type { PoseError } from './evaluate.js';
import { SensorSimulation } from './simulate.js';
import type { SimulationOptions } from './simulate.js';
import { emptyTrajectorySample } from './trajectory.js';

export interface RunOptions {
  simulation: SimulationOptions;
  /** Tracker configuration; cameras default to the simulated rig, noise to the simulated noise. */
  vio?: Partial<VioConfig>;
  /** Record the error this often, seconds. Default 0.1. */
  samplePeriod?: number;
  /** Called after every event with the tracker, for tests that poke at it mid-run. */
  onEvent?: (vio: Vio, tNs: number, kind: 'imu' | 'frame') => void;
}

export interface RunSample {
  /** Seconds since the start of the sequence. */
  t: number;
  error: PoseError;
  /** Normalised estimation error squared of position and of orientation (three degrees of freedom each). */
  positionNees: number;
  rotationNees: number;
  /** The same for heading alone (one degree of freedom). */
  yawNees: number;
  /** One-sigma heading uncertainty the tracker reports, radians. */
  yawSigma: number;
  /** One-sigma position uncertainty the tracker reports (root of the covariance trace), metres. */
  positionSigma: number;
  /** One-sigma orientation uncertainty the tracker reports, radians. */
  rotationSigma: number;
  /** Magnitude of the velocity error, m/s. */
  velocityError: number;
  /** Distance travelled since the tracker initialised, metres. */
  distance: number;
}

export interface RunResult {
  vio: Vio;
  simulation: SensorSimulation;
  /** When the tracker initialised, seconds; NaN if it never did. */
  initializedAt: number;
  samples: RunSample[];
  /** The last sample: the error at the end of the sequence. */
  final: RunSample;
  /** True path length from initialisation to the end, metres. */
  pathLength: number;
  /** Final position error as a fraction of the path length. */
  driftFraction: number;
  /** Averages over the samples. */
  meanPositionNees: number;
  meanRotationNees: number;
  meanYawNees: number;
  /** Root-mean-square position error over the samples, metres. */
  rmsPosition: number;
  /** Largest errors over the samples. */
  maxPosition: number;
  maxRotation: number;
  maxTilt: number;
  framesProcessed: number;
  featuresUsed: number;
  /** Wall-clock time spent in addFeatureFrame and addImu, milliseconds. */
  frameMs: number;
  imuMs: number;
  frames: number;
  imuSamples: number;
}

/** Run the tracker over a simulated sequence. */
export function runTracker(options: RunOptions): RunResult {
  const simulation = new SensorSimulation(options.simulation);
  const imuNoise: ImuNoiseModel = options.simulation.imuNoise ?? CONSUMER_MEMS_IMU;
  const vio = new Vio({
    cameras: options.simulation.rig,
    imuNoise,
    pixelNoise: options.simulation.pixelNoise ?? 1,
    ...options.vio,
  });
  const trajectory = options.simulation.trajectory;
  const periodNs = Math.round((options.samplePeriod ?? 0.1) * 1e9);
  const truth = emptyTrajectorySample();
  const state = emptyVioState();
  const covariance = new Float64Array(36);
  const block = new Float64Array(9);
  const samples: RunSample[] = [];
  let worldFromLocal: ReturnType<typeof alignAtStart> | null = null;
  let initializedAt = NaN;
  let nextSampleNs = 0;
  let frameMs = 0;
  let imuMs = 0;
  let frames = 0;
  let imuSamples = 0;

  for (const event of simulation.events()) {
    if (event.kind === 'frame') {
      const start = performance.now();
      vio.addFeatureFrame(event.frame);
      frameMs += performance.now() - start;
      frames++;
      options.onEvent?.(vio, event.frame.tNs, 'frame');
      continue;
    }
    const tNs = event.sample.tNs;
    const start = performance.now();
    vio.addImu(event.sample);
    imuMs += performance.now() - start;
    imuSamples++;
    options.onEvent?.(vio, tNs, 'imu');
    if (!vio.initialized) continue;
    if (!worldFromLocal) {
      vio.state(state);
      trajectory.sample(state.tNs * 1e-9, truth);
      worldFromLocal = alignAtStart(truth.worldFromImu, state.localFromImu);
      initializedAt = state.tNs * 1e-9;
      nextSampleNs = tNs + periodNs;
      continue;
    }
    if (tNs < nextSampleNs) continue;
    nextSampleNs += periodNs;
    vio.state(state);
    trajectory.sample(state.tNs * 1e-9, truth);
    const error = poseError(worldFromLocal, truth.worldFromImu, state.localFromImu);
    vio.poseCovariance(covariance);
    for (let i = 0; i < 3; i++)
      for (let j = 0; j < 3; j++) block[3 * i + j] = covariance[6 * i + j];
    const rotationNees = nees3(error.rotation, block);
    const rotationSigma = Math.sqrt(block[0] + block[4] + block[8]);
    const yawVariance = block[4];
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) block[3 * i + j] = covariance[6 * (i + 3) + j + 3];
    }
    const positionNees = nees3(error.position, block);
    const trueVelocity = quat.rotateInverse(worldFromLocal.q, truth.velocity);
    samples.push({
      velocityError: v3.distance(trueVelocity, state.velocity),
      t: state.tNs * 1e-9,
      error,
      positionNees,
      rotationNees,
      yawNees: (error.yaw * error.yaw) / yawVariance,
      yawSigma: Math.sqrt(yawVariance),
      positionSigma: Math.sqrt(block[0] + block[4] + block[8]),
      rotationSigma,
      distance: trajectory.pathLength(initializedAt, state.tNs * 1e-9),
    });
  }

  if (samples.length === 0) {
    throw new Error(
      'runTracker: the tracker never initialised, or the run was too short to sample',
    );
  }
  const final = samples[samples.length - 1];
  const mean = (f: (s: RunSample) => number) =>
    samples.reduce((sum, s) => sum + f(s), 0) / samples.length;
  const max = (f: (s: RunSample) => number) => samples.reduce((m, s) => Math.max(m, f(s)), 0);
  const totals = vio.diagnostics().totals;
  return {
    vio,
    simulation,
    initializedAt,
    samples,
    final,
    pathLength: final.distance,
    driftFraction: final.error.distance / final.distance,
    meanPositionNees: mean((s) => s.positionNees),
    meanRotationNees: mean((s) => s.rotationNees),
    meanYawNees: mean((s) => s.yawNees),
    rmsPosition: Math.sqrt(mean((s) => s.error.distance ** 2)),
    maxPosition: max((s) => s.error.distance),
    maxRotation: max((s) => s.error.angle),
    maxTilt: max((s) => s.error.tilt),
    framesProcessed: totals.framesProcessed,
    featuresUsed: totals.featuresUsed,
    frameMs,
    imuMs,
    frames,
    imuSamples,
  };
}
