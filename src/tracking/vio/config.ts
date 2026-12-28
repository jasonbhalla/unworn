/**
 * Defaults for the tracker's configuration.
 */

import { DEG, GRAVITY } from '../../math/index.js';
import type { ImuNoiseModel, RigCamera } from '../types.js';
import type {
  VioConfig,
  VioGatingOptions,
  VioInitOptions,
  VioTriangulationOptions,
} from './types.js';

export const DEFAULT_INIT: Readonly<VioInitOptions> = Object.freeze({
  windowSeconds: 0.5,
  // A person standing or sitting quietly sways by a degree or two a second and
  // a few centimetres a second squared; walking and looking around are well
  // above these limits.
  maxGyroScatter: 0.08,
  maxAccelScatter: 0.3,
  maxGyroDrift: 0.05,
  maxAccelDrift: 0.15,
  maxGyroBias: 0.1,
  gravityTolerance: 0.5,
  accelBiasSigma: 0.1,
  gyroBiasSigma: 0.02,
  velocitySigma: 0.03,
  tiltSigma: 0.005,
});

export const DEFAULT_TRIANGULATION: Readonly<VioTriangulationOptions> = Object.freeze({
  minDepth: 0.1,
  maxDepth: 100,
  minParallax: 0.2 * DEG,
  maxRelativeDepthSigma: 0.25,
  maxIterations: 10,
});

export const DEFAULT_GATING: Readonly<VioGatingOptions> = Object.freeze({
  chiSquareProbability: 0.95,
  maxObservationRemovals: 2,
});

/** A configuration with every option filled in. */
export interface ResolvedVioConfig {
  cameras: RigCamera[];
  imuNoise: ImuNoiseModel;
  pixelNoise: number;
  windowSize: number;
  recentFrames: number;
  keyframeTranslation: number;
  keyframeRotation: number;
  maxKeyframeInterval: number;
  maxFeaturesPerUpdate: number;
  minFeaturesPerUpdate: number;
  minTrackObservations: number;
  maxViewAngle: number;
  firstEstimateJacobians: boolean;
  maxFrameDelay: number;
  maxPrediction: number;
  gravity: number;
  init: VioInitOptions;
  triangulation: VioTriangulationOptions;
  gating: VioGatingOptions;
}

export function resolveConfig(config: VioConfig): ResolvedVioConfig {
  if (!config.cameras || config.cameras.length === 0) {
    throw new Error('Vio: the rig needs at least one camera');
  }
  const windowSize = Math.max(2, Math.floor(config.windowSize ?? 12));
  const resolved: ResolvedVioConfig = {
    cameras: config.cameras,
    imuNoise: { ...config.imuNoise },
    pixelNoise: config.pixelNoise ?? 1,
    windowSize,
    recentFrames: Math.max(0, Math.min(windowSize - 1, Math.floor(config.recentFrames ?? 4))),
    keyframeTranslation: config.keyframeTranslation ?? 0.05,
    keyframeRotation: config.keyframeRotation ?? 5 * DEG,
    maxKeyframeInterval: config.maxKeyframeInterval ?? 0.3,
    maxFeaturesPerUpdate: Math.max(1, Math.floor(config.maxFeaturesPerUpdate ?? 40)),
    minFeaturesPerUpdate: Math.max(0, Math.floor(config.minFeaturesPerUpdate ?? 2)),
    minTrackObservations: Math.max(2, Math.floor(config.minTrackObservations ?? 3)),
    maxViewAngle: Math.min(config.maxViewAngle ?? 80 * DEG, 89 * DEG),
    firstEstimateJacobians: config.firstEstimateJacobians ?? true,
    maxFrameDelay: config.maxFrameDelay ?? 0.25,
    maxPrediction: config.maxPrediction ?? 0.1,
    gravity: config.gravity ?? GRAVITY,
    init: { ...DEFAULT_INIT, ...config.init },
    triangulation: { ...DEFAULT_TRIANGULATION, ...config.triangulation },
    gating: { ...DEFAULT_GATING, ...config.gating },
  };
  if (!(resolved.pixelNoise > 0)) throw new Error('Vio: pixelNoise must be positive');
  const p = resolved.gating.chiSquareProbability;
  if (!(p > 0 && p < 1)) throw new Error('Vio: chiSquareProbability must be between 0 and 1');
  return resolved;
}
