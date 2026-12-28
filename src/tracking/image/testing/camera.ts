/**
 * Small camera models for tests. They implement the `CameraModel` interface
 * and nothing more; the cameras of the simulated headset live in `src/sim`.
 */

import { v3, type Vec3, type Vec3Like } from '../../../math/index.js';
import type { CameraModel } from '../../types.js';

/** An ideal pinhole camera: no lens distortion. */
export class PinholeCamera implements CameraModel {
  readonly width: number;
  readonly height: number;
  /** Focal lengths and principal point, pixels. */
  readonly fx: number;
  readonly fy: number;
  readonly cx: number;
  readonly cy: number;

  constructor(width: number, height: number, fx: number, fy = fx, cx = width / 2, cy = height / 2) {
    this.width = width;
    this.height = height;
    this.fx = fx;
    this.fy = fy;
    this.cx = cx;
    this.cy = cy;
  }

  /** A pinhole camera with square pixels and the given horizontal field of view (radians). */
  static fromFov(width: number, height: number, horizontalFov: number): PinholeCamera {
    return new PinholeCamera(width, height, width / 2 / Math.tan(horizontalFov / 2));
  }

  project(point: Vec3Like, outUv: Float64Array): boolean {
    const depth = -point[2];
    if (!(depth > 1e-9)) return false;
    outUv[0] = this.cx + (this.fx * point[0]) / depth;
    outUv[1] = this.cy - (this.fy * point[1]) / depth;
    return true;
  }

  unproject(u: number, v: number, out: Vec3 = v3.vec3()): Vec3 {
    const x = (u - this.cx) / this.fx;
    const y = -(v - this.cy) / this.fy;
    const s = 1 / Math.sqrt(x * x + y * y + 1);
    out[0] = x * s;
    out[1] = y * s;
    out[2] = -s;
    return out;
  }

  projectJacobian(point: Vec3Like, outJ: Float64Array): boolean {
    const depth = -point[2];
    if (!(depth > 1e-9)) return false;
    const inv = 1 / depth;
    outJ[0] = this.fx * inv;
    outJ[1] = 0;
    outJ[2] = this.fx * point[0] * inv * inv;
    outJ[3] = 0;
    outJ[4] = -this.fy * inv;
    outJ[5] = -this.fy * point[1] * inv * inv;
    return true;
  }
}

/**
 * An equidistant fisheye camera: the distance of a point's image from the
 * principal point is proportional to its angle from the optical axis,
 * r = f·θ. Wide-angle tracking cameras are close to this. It is here so that
 * tests can check that nothing in the front end assumes a pinhole.
 */
export class EquidistantCamera implements CameraModel {
  readonly width: number;
  readonly height: number;
  /** Pixels per radian. */
  readonly f: number;
  readonly cx: number;
  readonly cy: number;
  /** Largest angle from the axis that the model images, radians. */
  readonly maxAngle: number;

  constructor(
    width: number,
    height: number,
    f: number,
    cx = width / 2,
    cy = height / 2,
    maxAngle = (100 * Math.PI) / 180,
  ) {
    this.width = width;
    this.height = height;
    this.f = f;
    this.cx = cx;
    this.cy = cy;
    this.maxAngle = maxAngle;
  }

  project(point: Vec3Like, outUv: Float64Array): boolean {
    const x = point[0];
    const y = -point[1];
    const rho = Math.hypot(x, y);
    const theta = Math.atan2(rho, -point[2]);
    if (!(theta <= this.maxAngle)) return false;
    const k = rho > 1e-12 ? (this.f * theta) / rho : 0;
    outUv[0] = this.cx + k * x;
    outUv[1] = this.cy + k * y;
    return true;
  }

  unproject(u: number, v: number, out: Vec3 = v3.vec3()): Vec3 {
    const x = u - this.cx;
    const y = v - this.cy;
    const r = Math.hypot(x, y);
    const theta = r / this.f;
    const s = r > 1e-12 ? Math.sin(theta) / r : 0;
    out[0] = x * s;
    out[1] = -y * s;
    out[2] = -Math.cos(theta);
    return out;
  }

  projectJacobian(point: Vec3Like, outJ: Float64Array): boolean {
    // Central differences: this model exists for tests, not for speed.
    const uv = new Float64Array(2);
    if (!this.project(point, uv)) return false;
    const h = 1e-6 * Math.max(1, Math.hypot(point[0], point[1], point[2]));
    const p = new Float64Array(3);
    const a = new Float64Array(2);
    const b = new Float64Array(2);
    for (let axis = 0; axis < 3; axis++) {
      p[0] = point[0];
      p[1] = point[1];
      p[2] = point[2];
      p[axis] += h;
      if (!this.project(p, a)) return false;
      p[axis] -= 2 * h;
      if (!this.project(p, b)) return false;
      outJ[axis] = (a[0] - b[0]) / (2 * h);
      outJ[3 + axis] = (a[1] - b[1]) / (2 * h);
    }
    return true;
  }
}
