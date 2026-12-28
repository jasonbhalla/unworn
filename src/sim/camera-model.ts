/**
 * Lens models for the tracking cameras.
 *
 * Both models work in the project's camera frame (+X right, +Y up, looking
 * down −Z) and its image convention (pixel origin at the top-left corner, u to
 * the right, v down). A point (X, Y, Z) in front of the camera has normalised
 * image coordinates
 *
 *     x = X / −Z   (to the right),     y = −Y / −Z   (down),
 *
 * and a lens model is a map from (x, y), or from the angle off the optical
 * axis, to pixels.
 *
 * - `PinholeCamera`: the perspective projection with optional radial and
 *   tangential distortion (the Brown–Conrady model, coefficients k1, k2, p1,
 *   p2, k3 in the order OpenCV uses).
 * - `FisheyeCamera`: the Kannala–Brandt model, in which the distance from the
 *   image centre is a polynomial in the angle off the axis. It can image a
 *   field of view of 180° and beyond, which a pinhole cannot.
 *
 * References:
 *   D. C. Brown, "Decentering distortion of lenses", Photogrammetric
 *   Engineering 32(3), 1966.
 *   J. Kannala and S. S. Brandt, "A generic camera model and calibration
 *   method for conventional, wide-angle, and fish-eye lenses", IEEE TPAMI
 *   28(8), 2006.
 */

import { v3 } from '../math/index.js';
import type { Vec3, Vec3Like } from '../math/index.js';
import type { CameraModel } from '../tracking/types.js';

/** A point must be at least this far in front of a pinhole camera to be imaged, metres. */
const MIN_DEPTH = 1e-9;

export interface PinholeParameters {
  width: number;
  height: number;
  /** Focal lengths, pixels. */
  fx: number;
  fy: number;
  /** Principal point, pixels. */
  cx: number;
  cy: number;
  /** Radial distortion coefficients. Default 0. */
  k1?: number;
  k2?: number;
  k3?: number;
  /** Tangential distortion coefficients. Default 0. */
  p1?: number;
  p2?: number;
}

/**
 * Perspective camera with Brown–Conrady distortion:
 *
 *     r² = x² + y²,   s = 1 + k1 r² + k2 r⁴ + k3 r⁶
 *     x' = x s + 2 p1 x y + p2 (r² + 2 x²)
 *     y' = y s + p1 (r² + 2 y²) + 2 p2 x y
 *     u = fx x' + cx,   v = fy y' + cy
 */
export class PinholeCamera implements CameraModel {
  readonly width: number;
  readonly height: number;
  readonly fx: number;
  readonly fy: number;
  readonly cx: number;
  readonly cy: number;
  readonly k1: number;
  readonly k2: number;
  readonly k3: number;
  readonly p1: number;
  readonly p2: number;
  /** True when every distortion coefficient is zero. */
  readonly ideal: boolean;
  /**
   * Largest r² the distortion polynomial is used for. Strong barrel distortion
   * folds back on itself beyond some radius (two directions land on one
   * pixel); points outside that radius are reported as not imaged.
   */
  readonly maxRadiusSq: number;

  constructor(parameters: PinholeParameters) {
    this.width = parameters.width;
    this.height = parameters.height;
    this.fx = parameters.fx;
    this.fy = parameters.fy;
    this.cx = parameters.cx;
    this.cy = parameters.cy;
    this.k1 = parameters.k1 ?? 0;
    this.k2 = parameters.k2 ?? 0;
    this.k3 = parameters.k3 ?? 0;
    this.p1 = parameters.p1 ?? 0;
    this.p2 = parameters.p2 ?? 0;
    this.ideal = this.k1 === 0 && this.k2 === 0 && this.k3 === 0 && this.p1 === 0 && this.p2 === 0;
    this.maxRadiusSq = monotonicLimit(
      (s) => 1 + s * (3 * this.k1 + s * (5 * this.k2 + s * 7 * this.k3)),
    );
  }

  /**
   * An ideal pinhole camera with square pixels, the principal point at the
   * image centre and the given horizontal field of view.
   */
  static fromFov(width: number, height: number, horizontalFovRadians: number): PinholeCamera {
    const f = width / 2 / Math.tan(horizontalFovRadians / 2);
    return new PinholeCamera({ width, height, fx: f, fy: f, cx: width / 2, cy: height / 2 });
  }

  project(point: Vec3Like, outUv: Float64Array): boolean {
    const depth = -point[2];
    if (!(depth > MIN_DEPTH)) return false;
    const x = point[0] / depth;
    const y = -point[1] / depth;
    if (this.ideal) {
      outUv[0] = this.fx * x + this.cx;
      outUv[1] = this.fy * y + this.cy;
      return true;
    }
    const r2 = x * x + y * y;
    if (r2 > this.maxRadiusSq) return false;
    const s = 1 + r2 * (this.k1 + r2 * (this.k2 + r2 * this.k3));
    const xd = x * s + 2 * this.p1 * x * y + this.p2 * (r2 + 2 * x * x);
    const yd = y * s + this.p1 * (r2 + 2 * y * y) + 2 * this.p2 * x * y;
    outUv[0] = this.fx * xd + this.cx;
    outUv[1] = this.fy * yd + this.cy;
    return true;
  }

  unproject(u: number, v: number, out: Vec3 = v3.vec3()): Vec3 {
    const xd = (u - this.cx) / this.fx;
    const yd = (v - this.cy) / this.fy;
    let x = xd;
    let y = yd;
    if (!this.ideal) {
      // Newton's method on the distortion map, starting from the distorted point.
      const { k1, k2, k3, p1, p2 } = this;
      for (let i = 0; i < 30; i++) {
        const r2 = x * x + y * y;
        const s = 1 + r2 * (k1 + r2 * (k2 + r2 * k3));
        const ds = k1 + r2 * (2 * k2 + r2 * 3 * k3); // ds / d(r²)
        const fx = x * s + 2 * p1 * x * y + p2 * (r2 + 2 * x * x) - xd;
        const fy = y * s + p1 * (r2 + 2 * y * y) + 2 * p2 * x * y - yd;
        const a = s + 2 * x * x * ds + 2 * p1 * y + 6 * p2 * x;
        const b = 2 * x * y * ds + 2 * p1 * x + 2 * p2 * y;
        const d = s + 2 * y * y * ds + 6 * p1 * y + 2 * p2 * x;
        const det = a * d - b * b;
        if (!(Math.abs(det) > 1e-300)) break;
        const dx = (d * fx - b * fy) / det;
        const dy = (a * fy - b * fx) / det;
        x -= dx;
        y -= dy;
        if (dx * dx + dy * dy < 1e-30) break;
      }
    }
    const n = 1 / Math.sqrt(x * x + y * y + 1);
    out[0] = x * n;
    out[1] = -y * n;
    out[2] = -n;
    return out;
  }

  projectJacobian(point: Vec3Like, outJ: Float64Array): boolean {
    const depth = -point[2];
    if (!(depth > MIN_DEPTH)) return false;
    const inv = 1 / depth;
    const x = point[0] * inv;
    const y = -point[1] * inv;
    // d(x, y) / d(X, Y, Z):  x = X / −Z,  y = −Y / −Z
    const xX = inv,
      xZ = x * inv,
      yY = -inv,
      yZ = y * inv;
    let a = 1,
      b = 0,
      c = 0,
      d = 1; // d(x', y') / d(x, y)
    if (!this.ideal) {
      const { k1, k2, k3, p1, p2 } = this;
      const r2 = x * x + y * y;
      if (r2 > this.maxRadiusSq) return false;
      const s = 1 + r2 * (k1 + r2 * (k2 + r2 * k3));
      const ds = k1 + r2 * (2 * k2 + r2 * 3 * k3);
      a = s + 2 * x * x * ds + 2 * p1 * y + 6 * p2 * x;
      b = 2 * x * y * ds + 2 * p1 * x + 2 * p2 * y;
      c = b;
      d = s + 2 * y * y * ds + 6 * p1 * y + 2 * p2 * x;
    }
    outJ[0] = this.fx * a * xX;
    outJ[1] = this.fx * b * yY;
    outJ[2] = this.fx * (a * xZ + b * yZ);
    outJ[3] = this.fy * c * xX;
    outJ[4] = this.fy * d * yY;
    outJ[5] = this.fy * (c * xZ + d * yZ);
    return true;
  }
}

export interface FisheyeParameters {
  width: number;
  height: number;
  /** Focal lengths, pixels per radian at the image centre. */
  fx: number;
  fy: number;
  /** Principal point, pixels. */
  cx: number;
  cy: number;
  /** Coefficients of θ³, θ⁵, θ⁷ and θ⁹. Default 0: the ideal equidistant lens. */
  k1?: number;
  k2?: number;
  k3?: number;
  k4?: number;
  /**
   * Full field of view the lens images, radians. Points further off the axis
   * than half of this are reported as not imaged. Default: the angle reached
   * at the corners of the image.
   */
  maxFov?: number;
}

/**
 * Kannala–Brandt fisheye camera. With θ the angle between the ray and the
 * optical axis,
 *
 *     d(θ) = θ + k1 θ³ + k2 θ⁵ + k3 θ⁷ + k4 θ⁹
 *     u = fx d(θ) cos φ + cx,   v = fy d(θ) sin φ + cy
 *
 * where φ is the direction of the ray around the axis, measured from +u
 * towards +v. All coefficients zero gives the equidistant projection r = f θ.
 */
export class FisheyeCamera implements CameraModel {
  readonly width: number;
  readonly height: number;
  readonly fx: number;
  readonly fy: number;
  readonly cx: number;
  readonly cy: number;
  readonly k1: number;
  readonly k2: number;
  readonly k3: number;
  readonly k4: number;
  /** Largest angle off the axis that the model images, radians. */
  readonly maxTheta: number;
  /** Largest angle at which d(θ) is still increasing (capped just short of π). */
  private readonly invertibleTheta: number;

  constructor(parameters: FisheyeParameters) {
    this.width = parameters.width;
    this.height = parameters.height;
    this.fx = parameters.fx;
    this.fy = parameters.fy;
    this.cx = parameters.cx;
    this.cy = parameters.cy;
    this.k1 = parameters.k1 ?? 0;
    this.k2 = parameters.k2 ?? 0;
    this.k3 = parameters.k3 ?? 0;
    this.k4 = parameters.k4 ?? 0;
    // d(θ) must keep increasing over the field of view, or two angles share a pixel.
    const { k1, k2, k3, k4 } = this;
    const monotonic = Math.sqrt(
      monotonicLimit((s) => 1 + s * (3 * k1 + s * (5 * k2 + s * (7 * k3 + s * 9 * k4)))),
    );
    let limit = Math.min(monotonic, Math.PI * 0.999);
    this.invertibleTheta = limit;
    if (parameters.maxFov !== undefined) {
      limit = Math.min(limit, parameters.maxFov / 2);
    } else {
      // The angle at the image corner furthest from the principal point.
      const mx = Math.max(this.cx, this.width - this.cx) / this.fx;
      const my = Math.max(this.cy, this.height - this.cy) / this.fy;
      const corner = this.thetaFromDistance(Math.hypot(mx, my), limit);
      limit = Math.min(limit, corner);
    }
    this.maxTheta = limit;
  }

  /**
   * An equidistant fisheye with square pixels and the principal point at the
   * image centre, whose image is `horizontalFovRadians` wide. Distortion
   * coefficients may be added.
   */
  static fromFov(
    width: number,
    height: number,
    horizontalFovRadians: number,
    coefficients: { k1?: number; k2?: number; k3?: number; k4?: number } = {},
  ): FisheyeCamera {
    const half = horizontalFovRadians / 2;
    const { k1 = 0, k2 = 0, k3 = 0, k4 = 0 } = coefficients;
    const h2 = half * half;
    const d = half * (1 + h2 * (k1 + h2 * (k2 + h2 * (k3 + h2 * k4))));
    const f = width / 2 / d;
    return new FisheyeCamera({
      width,
      height,
      fx: f,
      fy: f,
      cx: width / 2,
      cy: height / 2,
      k1,
      k2,
      k3,
      k4,
    });
  }

  project(point: Vec3Like, outUv: Float64Array): boolean {
    const X = point[0],
      Y = point[1],
      w = -point[2];
    const rho = Math.sqrt(X * X + Y * Y);
    if (rho < 1e-300) {
      if (!(w > 0)) return false;
      outUv[0] = this.cx;
      outUv[1] = this.cy;
      return true;
    }
    const theta = Math.atan2(rho, w);
    if (theta > this.maxTheta) return false;
    const t2 = theta * theta;
    const d = theta * (1 + t2 * (this.k1 + t2 * (this.k2 + t2 * (this.k3 + t2 * this.k4))));
    const s = d / rho;
    outUv[0] = this.fx * s * X + this.cx;
    outUv[1] = -this.fy * s * Y + this.cy;
    return true;
  }

  unproject(u: number, v: number, out: Vec3 = v3.vec3()): Vec3 {
    const mx = (u - this.cx) / this.fx;
    const my = (v - this.cy) / this.fy;
    const d = Math.sqrt(mx * mx + my * my);
    if (d < 1e-300) return v3.set(out, 0, 0, -1);
    const theta = this.thetaFromDistance(d, this.invertibleTheta);
    const s = Math.sin(theta) / d;
    out[0] = mx * s;
    out[1] = -my * s;
    out[2] = -Math.cos(theta);
    return out;
  }

  projectJacobian(point: Vec3Like, outJ: Float64Array): boolean {
    const X = point[0],
      Y = point[1],
      w = -point[2];
    const rho2 = X * X + Y * Y;
    const r2 = rho2 + w * w;
    if (!(r2 > 0)) return false;
    const rho = Math.sqrt(rho2);
    const theta = Math.atan2(rho, w);
    if (theta > this.maxTheta) return false;
    const { k1, k2, k3, k4 } = this;
    const t2 = theta * theta;
    // d(θ) and its derivative.
    const d = theta * (1 + t2 * (k1 + t2 * (k2 + t2 * (k3 + t2 * k4))));
    const dd = 1 + t2 * (3 * k1 + t2 * (5 * k2 + t2 * (7 * k3 + t2 * 9 * k4)));
    // u = fx s X + cx, v = −fy s Y + cy with s = d(θ) / ρ.
    // ∂θ/∂X = w X / (ρ r²), ∂θ/∂Y = w Y / (ρ r²), ∂θ/∂Z = ρ / r².
    let s: number, sX: number, sY: number;
    if (rho < 1e-7 * Math.abs(w)) {
      // On the axis s → 1/w and its gradient across the axis vanishes.
      if (!(w > 0)) return false;
      s = 1 / w;
      sX = 0;
      sY = 0;
    } else {
      s = d / rho;
      const g = (dd * w) / (rho2 * r2) - d / (rho2 * rho);
      sX = g * X;
      sY = g * Y;
    }
    const sZ = dd / r2;
    outJ[0] = this.fx * (s + X * sX);
    outJ[1] = this.fx * X * sY;
    outJ[2] = this.fx * X * sZ;
    outJ[3] = -this.fy * Y * sX;
    outJ[4] = -this.fy * (s + Y * sY);
    outJ[5] = -this.fy * Y * sZ;
    return true;
  }

  /** Invert d(θ) by Newton's method, keeping θ in [0, limit]. */
  private thetaFromDistance(d: number, limit: number): number {
    const { k1, k2, k3, k4 } = this;
    let theta = Math.min(d, limit);
    for (let i = 0; i < 30; i++) {
      const t2 = theta * theta;
      const f = theta * (1 + t2 * (k1 + t2 * (k2 + t2 * (k3 + t2 * k4)))) - d;
      const df = 1 + t2 * (3 * k1 + t2 * (5 * k2 + t2 * (7 * k3 + t2 * 9 * k4)));
      if (!(df > 1e-12)) break;
      const step = f / df;
      theta -= step;
      if (theta < 0) theta = 0;
      if (theta > limit) theta = limit;
      if (Math.abs(step) < 1e-15) break;
    }
    return theta;
  }
}

/**
 * The first s > 0 at which `derivative(s)` stops being positive, or Infinity
 * if it stays positive. `derivative` is the slope of a radial distortion curve
 * as a function of the squared radius (or squared angle); the curve can be
 * inverted only where the slope is positive.
 */
function monotonicLimit(derivative: (s: number) => number): number {
  const limit = 400; // r = 20: 87° off the axis for a pinhole, far past π for a fisheye
  const steps = 4000;
  let lo = 0;
  for (let i = 1; i <= steps; i++) {
    const hi = (limit * i) / steps;
    if (!(derivative(hi) > 0)) {
      let a = lo,
        b = hi;
      for (let k = 0; k < 60; k++) {
        const mid = 0.5 * (a + b);
        if (derivative(mid) > 0) a = mid;
        else b = mid;
      }
      return a * (1 - 1e-6);
    }
    lo = hi;
  }
  return Infinity;
}
