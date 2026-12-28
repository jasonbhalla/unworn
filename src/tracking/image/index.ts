/**
 * The image front end of the head tracker: from camera images to tracked
 * feature points.
 *
 * `FeatureTracker` is the whole pipeline and the only class most callers need.
 * The parts it is made of are exported too, each usable on its own: the image
 * pyramid, the FAST corner detector and the grid that spreads corners over the
 * image, the pyramidal Lucas–Kanade tracker, anchor patches for drift-free
 * tracks, and the geometric tests that reject wrong matches. `ImageFrontEnd`
 * is the tracker as a headset runs it: fed the pictures of each exposure and
 * the gyroscope's samples, it works out the turn between two exposures itself.
 *
 * docs/feature-tracking.md explains how it works.
 */

export {
  FeatureTracker,
  type AnchorCheckOptions,
  type CameraFrameStats,
  type FeatureTrackerConfig,
  type FrameTimings,
  type MotionCheckOptions,
  type StereoOptions,
  type TrackedFeature,
} from './feature-tracker.js';

export {
  ImagePyramid,
  imageGradients,
  levelSize,
  maxPyramidLevels,
  type PyramidLevel,
} from './pyramid.js';
export { sampleBilinear, samplePatch, samplePatchWarped } from './patch.js';

export {
  CornerList,
  FAST_BORDER,
  FAST_RING_DX,
  FAST_RING_DY,
  FastDetector,
  detectFastCorners,
  fastScoreAt,
  fastScoreFromDifferences,
} from './fast.js';
export {
  DEFAULT_CORNER_DETECTOR_OPTIONS,
  GridCornerDetector,
  type CornerDetectorOptions,
} from './detector.js';

export {
  DEFAULT_LUCAS_KANADE_OPTIONS,
  LucasKanade,
  TrackStatus,
  type BidirectionalTrackRequest,
  type BrightnessModel,
  type LucasKanadeOptions,
  type TrackRequest,
} from './lk.js';
export { AnchorStore, DEFAULT_ANCHOR_OPTIONS, type AnchorOptions } from './anchor.js';

export {
  GyroIntegrator,
  ImageFrontEnd,
  overlappingPairs,
  type CameraImages,
  type ImageFrontEndConfig,
} from './front-end.js';

export { StereoGeometry, radiansPerPixel } from './geometry.js';
export {
  DEFAULT_RANSAC_OPTIONS,
  EpipolarRansac,
  type EightPointResult,
  type RansacOptions,
  type TwoPointModel,
  type TwoPointResult,
} from './ransac.js';
export {
  DEFAULT_EPIPOLAR_SEARCH_OPTIONS,
  EpipolarSearch,
  type EpipolarSearchOptions,
} from './stereo.js';
