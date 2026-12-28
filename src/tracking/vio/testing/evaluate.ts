/**
 * Comparing a tracker's estimate with the truth.
 *
 * A visual-inertial tracker cannot know where it is in the world or which way
 * is north: it reports poses in its own `local` frame, whose origin and
 * heading it fixed at start-up. Its tilt, though, is measured against real
 * gravity. So the fair comparison aligns `local` to `world` once, at the
 * start, by a translation and a rotation about the vertical (four numbers),
 * and never again: everything the estimate does after that, including drift,
 * counts as error.
 */

import { pose, quat, v3 } from '../../../math/index.js';
import type { Pose, PoseLike, Quat, Vec3 } from '../../../math/index.js';

/**
 * The `worldFromLocal` transform that makes an estimate agree with the truth
 * at one instant as well as a translation and a turn about +Y can: positions
 * coincide and the rotation left over between the two orientations has no
 * component about the vertical.
 */
export function alignAtStart(trueWorldFromImu: PoseLike, estimatedLocalFromImu: PoseLike): Pose {
  // worldFromLocal as a full rotation, then keep only its twist about +Y.
  const full = quat.mul(trueWorldFromImu.q, quat.conj(estimatedLocalFromImu.q));
  const twist = quat.normalize([0, full[1], 0, full[3]]);
  const p = quat.rotate(twist, estimatedLocalFromImu.p);
  v3.sub(trueWorldFromImu.p, p, p);
  return { p, q: twist };
}

export interface PoseError {
  /** True minus estimated position, in the local frame, metres. */
  position: Vec3;
  /**
   * Rotation vector θ with R_true = exp(θ) R_estimated, in the local frame,
   * radians. Its Y component is the heading error; X and Z are the tilt error.
   */
  rotation: Vec3;
  /** Distance between true and estimated positions, metres. */
  distance: number;
  /** Angle between true and estimated orientations, radians. */
  angle: number;
  /** Angle between the true and the estimated direction of gravity, radians: the roll-and-pitch error. */
  tilt: number;
  /** Heading error, radians (signed). */
  yaw: number;
}

const scratchPose = pose.identity();
const scratchQuat: Quat = quat.quat();

/**
 * Error of an estimated pose against the truth, with both expressed in the
 * tracker's local frame through `worldFromLocal`. The sign convention (true
 * relative to estimate, rotation error on the left) is the one the filter's
 * covariance uses, so these vectors can be tested against it directly.
 */
export function poseError(
  worldFromLocal: PoseLike,
  trueWorldFromImu: PoseLike,
  estimatedLocalFromImu: PoseLike,
): PoseError {
  // The true pose in the local frame.
  const localFromWorld = pose.inverse(worldFromLocal, scratchPose);
  const truePosition = pose.transformPoint(localFromWorld, trueWorldFromImu.p);
  const trueOrientation = quat.mul(localFromWorld.q, trueWorldFromImu.q);
  const position = v3.sub(truePosition, estimatedLocalFromImu.p, truePosition);
  const delta = quat.mul(trueOrientation, quat.conj(estimatedLocalFromImu.q, scratchQuat));
  const rotation = quat.toRotVec(delta);
  // Gravity is along local −Y for both; compare "up" as each sees it from the IMU frame.
  const upTrue = quat.rotateInverse(trueOrientation, [0, 1, 0]);
  const upEstimated = quat.rotateInverse(estimatedLocalFromImu.q, [0, 1, 0]);
  const tilt = Math.atan2(v3.length(v3.cross(upTrue, upEstimated)), v3.dot(upTrue, upEstimated));
  return {
    position,
    rotation,
    distance: v3.length(position),
    angle: v3.length(rotation),
    tilt,
    yaw: rotation[1],
  };
}

/**
 * Normalised estimation error squared, eᵀ C⁻¹ e, of a 3-vector error against
 * a 3×3 covariance (row-major, 9 numbers). For a consistent estimator its
 * mean over many trials is 3.
 */
export function nees3(error: ArrayLike<number>, covariance: ArrayLike<number>): number {
  const [a, b, c, d, e, f, g, h, i] = covariance as unknown as number[];
  const A = e * i - f * h,
    B = f * g - d * i,
    C = d * h - e * g;
  const det = a * A + b * B + c * C;
  const x = error[0],
    y = error[1],
    z = error[2];
  // Solve by the adjugate.
  const sx = A * x + (c * h - b * i) * y + (b * f - c * e) * z;
  const sy = B * x + (a * i - c * g) * y + (c * d - a * f) * z;
  const sz = C * x + (b * g - a * h) * y + (a * e - b * d) * z;
  return (x * sx + y * sy + z * sz) / det;
}
