/**
 * The geometry of two views of one point, on bearing vectors.
 *
 * Everything here works with unit direction vectors in camera frames
 * ("bearings", from `CameraModel.unproject`), not with pixels, so it holds for
 * any lens: a wide-angle camera has no single image plane to draw epipolar
 * lines on, but a point, the two camera centres and the two bearings still lie
 * in one plane.
 */

import { m3, pose, v3, type Mat3, type Pose, type Vec3, type Vec3Like } from '../../math/index.js';
import type { CameraModel, RigCamera } from '../types.js';

const scratchA = v3.vec3();
const scratchB = v3.vec3();

/**
 * The angle one pixel subtends at the centre of the image, radians. Used to
 * turn thresholds given in pixels into angles between bearings.
 */
export function radiansPerPixel(model: CameraModel): number {
  const cu = model.width / 2;
  const cv = model.height / 2;
  const a = model.unproject(cu - 0.5, cv, scratchA);
  const b = model.unproject(cu + 0.5, cv, scratchB);
  const sin = v3.length(v3.cross(a, b));
  return Math.asin(Math.min(1, sin));
}

/**
 * The fixed geometry between two cameras of a rig, for checking and predicting
 * matches between their images.
 */
export class StereoGeometry {
  /** Maps points in the first camera's frame to the second's. */
  readonly secondFromFirst: Pose;
  /** Rotation part of `secondFromFirst`, row-major. */
  readonly rotation: Mat3;
  /** Position of the first camera's centre in the second camera's frame, metres. */
  readonly translation: Vec3;
  /** Distance between the two camera centres, metres. */
  readonly baseline: number;

  private readonly ray = v3.vec3();
  private readonly normal = v3.vec3();

  constructor(first: RigCamera, second: RigCamera) {
    this.secondFromFirst = pose.compose(pose.inverse(second.imuFromCamera), first.imuFromCamera);
    this.rotation = m3.fromQuat(this.secondFromFirst.q);
    this.translation = v3.clone(this.secondFromFirst.p);
    this.baseline = v3.length(this.translation);
  }

  /**
   * Where a point seen along `bearing` in the first camera lies in the second
   * camera's frame, if its inverse distance from the first camera is
   * `inverseDepth` (1/metres; 0 is a point at infinity). The result is not
   * normalised: R f + ρ t, which is the point itself scaled by ρ, and is what
   * `CameraModel.project` needs.
   */
  pointInSecond(bearing: Vec3Like, inverseDepth: number, out: Vec3 = v3.vec3()): Vec3 {
    m3.mulVec(this.rotation, bearing, out);
    return v3.addScaled(out, this.translation, inverseDepth, out);
  }

  /**
   * How far the pair of bearings is from satisfying the epipolar constraint:
   * the sine of the angle between the second bearing and the plane that
   * contains both camera centres and the first bearing. Zero for a perfect
   * match. (For small errors this is the distance from the epipolar line, in
   * radians.)
   */
  epipolarError(first: Vec3Like, second: Vec3Like): number {
    const r = m3.mulVec(this.rotation, first, this.ray);
    const n = v3.cross(this.translation, r, this.normal);
    const length = v3.length(n);
    // A bearing along the baseline has no epipolar plane: every direction is consistent.
    if (!(length > 1e-9 * this.baseline)) return 0;
    return Math.abs(v3.dot(second, n)) / length;
  }

  /**
   * Distance from the first camera, metres, of the point where the two rays
   * come closest. `Infinity` when the rays are parallel to within `tolerance`
   * (a sine); negative when they diverge, which no real point can cause.
   */
  depth(first: Vec3Like, second: Vec3Like, tolerance = 1e-9): number {
    const r = m3.mulVec(this.rotation, first, this.ray);
    const t = this.translation;
    const c = v3.dot(r, second);
    const d = 1 - c * c;
    if (!(d > tolerance * tolerance)) return c > 0 ? Infinity : -1;
    const tr = v3.dot(t, r);
    const ts = v3.dot(t, second);
    const along1 = (c * ts - tr) / d;
    const along2 = (ts - c * tr) / d;
    // In front of both cameras, or the match is impossible.
    return along2 > 0 ? along1 : -Math.abs(along1);
  }

  /**
   * True when the two bearings can be views of one point: they satisfy the
   * epipolar constraint to within `threshold` (a sine, about radians) and the
   * point they meet at is in front of both cameras and no nearer than
   * `minDepth`.
   */
  isConsistent(first: Vec3Like, second: Vec3Like, threshold: number, minDepth = 0): boolean {
    if (!(this.epipolarError(first, second) <= threshold)) return false;
    return this.depth(first, second, threshold) >= minDepth;
  }
}
