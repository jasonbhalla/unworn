/**
 * A test room and the camera rigs that look at it.
 *
 * The room is an empty box with point landmarks scattered over its walls,
 * floor and ceiling, standing in for the corners and texture a feature
 * tracker would find. The camera is always inside the box, so every landmark
 * in front of a camera and inside its image is visible: a convex room has no
 * occlusion.
 */

import { DEG, pose, quat } from '../../../math/index.js';
import type { Rng } from '../../../math/index.js';
import { FisheyeCamera, PinholeCamera } from '../../../sim/camera-model.js';
import type { RigCamera } from '../../types.js';

export interface RoomOptions {
  /** Extent along world X, metres. Default 5. */
  width?: number;
  /** Extent along world Z, metres. Default 4. */
  depth?: number;
  /** Floor to ceiling, metres. Default 2.6. */
  height?: number;
  /** Number of landmarks. Default 1200. */
  count?: number;
}

/**
 * Landmarks spread uniformly over the six faces of a room centred on the
 * world origin in X and Z, with its floor at Y = 0. Returns `count` points as
 * a flat array [x0, y0, z0, x1, ...] in world coordinates.
 */
export function makeRoomLandmarks(rng: Rng, options: RoomOptions = {}): Float64Array {
  const w = options.width ?? 5;
  const d = options.depth ?? 4;
  const h = options.height ?? 2.6;
  const count = options.count ?? 1200;
  const random = rng.fork('landmarks');
  const areas = [w * d, w * d, w * h, w * h, d * h, d * h]; // floor, ceiling, ±Z walls, ±X walls
  const total = areas.reduce((a, b) => a + b, 0);
  const points = new Float64Array(3 * count);
  for (let i = 0; i < count; i++) {
    let pick = random.float() * total;
    let face = 0;
    while (face < 5 && pick >= areas[face]) pick -= areas[face++];
    const a = random.float() - 0.5;
    const b = random.float();
    const c = random.float() - 0.5;
    let x: number, y: number, z: number;
    if (face === 0 || face === 1) {
      x = a * w;
      y = face === 0 ? 0 : h;
      z = c * d;
    } else if (face === 2 || face === 3) {
      x = a * w;
      y = b * h;
      z = face === 2 ? -d / 2 : d / 2;
    } else {
      x = face === 4 ? -w / 2 : w / 2;
      y = b * h;
      z = c * d;
    }
    points[3 * i] = x;
    points[3 * i + 1] = y;
    points[3 * i + 2] = z;
  }
  return points;
}

export interface StereoRigOptions {
  /** Distance between the two cameras, metres. Default 0.1. */
  baseline?: number;
  /** Image size, pixels. Default 640 × 480. */
  width?: number;
  height?: number;
  /** Horizontal field of view of each camera, radians. Default 90°. */
  horizontalFov?: number;
}

/**
 * Two forward-looking pinhole cameras side by side, a little ahead of and
 * above the IMU. Camera 0 is the left one.
 */
export function stereoRig(options: StereoRigOptions = {}): RigCamera[] {
  const half = (options.baseline ?? 0.1) / 2;
  const model = PinholeCamera.fromFov(
    options.width ?? 640,
    options.height ?? 480,
    options.horizontalFov ?? 90 * DEG,
  );
  return [
    { model, imuFromCamera: pose.pose([-half, 0.02, -0.03]) },
    { model, imuFromCamera: pose.pose([half, 0.02, -0.03]) },
  ];
}

/** A single forward-looking pinhole camera. */
export function monoRig(options: StereoRigOptions = {}): RigCamera[] {
  return [stereoRig(options)[0]];
}

/**
 * Four fisheye cameras fanned outward, in the arrangement common on
 * standalone headsets: two looking forward and slightly apart, two looking
 * out to the sides and down. Their fields of view overlap in front, so a
 * landmark there is seen by two cameras at once.
 * Cameras: 0 front-left, 1 front-right, 2 side-left, 3 side-right.
 */
export function quadRig(): RigCamera[] {
  const model = FisheyeCamera.fromFov(640, 480, 130 * DEG, { k1: -0.01, k2: 0.002 });
  const camera = (
    x: number,
    y: number,
    z: number,
    yawDeg: number,
    pitchDeg: number,
  ): RigCamera => ({
    model,
    imuFromCamera: pose.pose([x, y, z], quat.fromYawPitchRoll(yawDeg * DEG, pitchDeg * DEG, 0)),
  });
  return [
    camera(-0.06, 0.02, -0.04, 20, -5),
    camera(0.06, 0.02, -0.04, -20, -5),
    camera(-0.08, -0.02, -0.01, 75, -25),
    camera(0.08, -0.02, -0.01, -75, -25),
  ];
}
