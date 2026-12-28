/**
 * 3×3 matrices, row-major: element (row r, column c) is m[3 * r + c].
 *
 * Used for rotation matrices and the small Jacobians of rotation that the
 * estimators need. (Mat4, by contrast, is column-major because it exists to
 * be handed to the GPU.)
 */

import { vec3, type Vec3, type Vec3Like } from './vec3.js';
import { quat, type Quat, type QuatLike } from './quat.js';

export type Mat3 = Float64Array;
export type Mat3Like = ArrayLike<number>;

export function mat3(): Mat3 {
  return new Float64Array(9);
}

export function identity(out: Mat3 = mat3()): Mat3 {
  out.fill(0);
  out[0] = 1;
  out[4] = 1;
  out[8] = 1;
  return out;
}

export function copy(a: Mat3Like, out: Mat3): Mat3 {
  for (let i = 0; i < 9; i++) out[i] = a[i];
  return out;
}

export function mul(a: Mat3Like, b: Mat3Like, out: Mat3 = mat3()): Mat3 {
  const a0 = a[0],
    a1 = a[1],
    a2 = a[2],
    a3 = a[3],
    a4 = a[4],
    a5 = a[5],
    a6 = a[6],
    a7 = a[7],
    a8 = a[8];
  const b0 = b[0],
    b1 = b[1],
    b2 = b[2],
    b3 = b[3],
    b4 = b[4],
    b5 = b[5],
    b6 = b[6],
    b7 = b[7],
    b8 = b[8];
  out[0] = a0 * b0 + a1 * b3 + a2 * b6;
  out[1] = a0 * b1 + a1 * b4 + a2 * b7;
  out[2] = a0 * b2 + a1 * b5 + a2 * b8;
  out[3] = a3 * b0 + a4 * b3 + a5 * b6;
  out[4] = a3 * b1 + a4 * b4 + a5 * b7;
  out[5] = a3 * b2 + a4 * b5 + a5 * b8;
  out[6] = a6 * b0 + a7 * b3 + a8 * b6;
  out[7] = a6 * b1 + a7 * b4 + a8 * b7;
  out[8] = a6 * b2 + a7 * b5 + a8 * b8;
  return out;
}

export function transpose(a: Mat3Like, out: Mat3 = mat3()): Mat3 {
  const a1 = a[1],
    a2 = a[2],
    a3 = a[3],
    a5 = a[5],
    a6 = a[6],
    a7 = a[7];
  out[0] = a[0];
  out[1] = a3;
  out[2] = a6;
  out[3] = a1;
  out[4] = a[4];
  out[5] = a7;
  out[6] = a2;
  out[7] = a5;
  out[8] = a[8];
  return out;
}

export function mulVec(m: Mat3Like, v: Vec3Like, out: Vec3 = vec3()): Vec3 {
  const x = v[0],
    y = v[1],
    z = v[2];
  out[0] = m[0] * x + m[1] * y + m[2] * z;
  out[1] = m[3] * x + m[4] * y + m[5] * z;
  out[2] = m[6] * x + m[7] * y + m[8] * z;
  return out;
}

/** mᵀ v */
export function mulVecT(m: Mat3Like, v: Vec3Like, out: Vec3 = vec3()): Vec3 {
  const x = v[0],
    y = v[1],
    z = v[2];
  out[0] = m[0] * x + m[3] * y + m[6] * z;
  out[1] = m[1] * x + m[4] * y + m[7] * z;
  out[2] = m[2] * x + m[5] * y + m[8] * z;
  return out;
}

/** The cross-product matrix: skew(a) b = a × b. */
export function skew(a: Vec3Like, out: Mat3 = mat3()): Mat3 {
  out[0] = 0;
  out[1] = -a[2];
  out[2] = a[1];
  out[3] = a[2];
  out[4] = 0;
  out[5] = -a[0];
  out[6] = -a[1];
  out[7] = a[0];
  out[8] = 0;
  return out;
}

export function fromQuat(q: QuatLike, out: Mat3 = mat3()): Mat3 {
  const x = q[0],
    y = q[1],
    z = q[2],
    w = q[3];
  const xx = x * x,
    yy = y * y,
    zz = z * z;
  const xy = x * y,
    xz = x * z,
    yz = y * z;
  const wx = w * x,
    wy = w * y,
    wz = w * z;
  out[0] = 1 - 2 * (yy + zz);
  out[1] = 2 * (xy - wz);
  out[2] = 2 * (xz + wy);
  out[3] = 2 * (xy + wz);
  out[4] = 1 - 2 * (xx + zz);
  out[5] = 2 * (yz - wx);
  out[6] = 2 * (xz - wy);
  out[7] = 2 * (yz + wx);
  out[8] = 1 - 2 * (xx + yy);
  return out;
}

/** Rotation matrix to unit quaternion (Shepperd's method, w ≥ 0 not enforced). */
export function toQuat(m: Mat3Like, out: Quat = quat()): Quat {
  const m00 = m[0],
    m11 = m[4],
    m22 = m[8];
  const trace = m00 + m11 + m22;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    out[3] = 0.25 / s;
    out[0] = (m[7] - m[5]) * s;
    out[1] = (m[2] - m[6]) * s;
    out[2] = (m[3] - m[1]) * s;
  } else if (m00 > m11 && m00 > m22) {
    const s = 2 * Math.sqrt(1 + m00 - m11 - m22);
    out[3] = (m[7] - m[5]) / s;
    out[0] = 0.25 * s;
    out[1] = (m[1] + m[3]) / s;
    out[2] = (m[2] + m[6]) / s;
  } else if (m11 > m22) {
    const s = 2 * Math.sqrt(1 + m11 - m00 - m22);
    out[3] = (m[2] - m[6]) / s;
    out[0] = (m[1] + m[3]) / s;
    out[1] = 0.25 * s;
    out[2] = (m[5] + m[7]) / s;
  } else {
    const s = 2 * Math.sqrt(1 + m22 - m00 - m11);
    out[3] = (m[3] - m[1]) / s;
    out[0] = (m[2] + m[6]) / s;
    out[1] = (m[5] + m[7]) / s;
    out[2] = 0.25 * s;
  }
  return out;
}

/** Rodrigues' formula: the rotation matrix exp(skew(w)). */
export function fromRotVec(w: Vec3Like, out: Mat3 = mat3()): Mat3 {
  const x = w[0],
    y = w[1],
    z = w[2];
  const theta2 = x * x + y * y + z * z;
  let a: number, b: number; // a = sinθ/θ, b = (1−cosθ)/θ²
  if (theta2 < 1e-10) {
    a = 1 - theta2 / 6;
    b = 0.5 - theta2 / 24;
  } else {
    const theta = Math.sqrt(theta2);
    a = Math.sin(theta) / theta;
    b = (1 - Math.cos(theta)) / theta2;
  }
  out[0] = 1 - b * (y * y + z * z);
  out[1] = -a * z + b * x * y;
  out[2] = a * y + b * x * z;
  out[3] = a * z + b * x * y;
  out[4] = 1 - b * (x * x + z * z);
  out[5] = -a * x + b * y * z;
  out[6] = -a * y + b * x * z;
  out[7] = a * x + b * y * z;
  out[8] = 1 - b * (x * x + y * y);
  return out;
}

/**
 * Right Jacobian of SO(3): exp(w + δ) ≈ exp(w) exp(Jr(w) δ).
 * Jr(w) = I − (1−cosθ)/θ² [w]× + (θ−sinθ)/θ³ [w]×².
 */
export function rightJacobian(w: Vec3Like, out: Mat3 = mat3()): Mat3 {
  const x = w[0],
    y = w[1],
    z = w[2];
  const theta2 = x * x + y * y + z * z;
  let b: number, c: number;
  if (theta2 < 1e-10) {
    b = 0.5 - theta2 / 24;
    c = 1 / 6 - theta2 / 120;
  } else {
    const theta = Math.sqrt(theta2);
    b = (1 - Math.cos(theta)) / theta2;
    c = (theta - Math.sin(theta)) / (theta2 * theta);
  }
  // [w]×² = w wᵀ − θ² I
  out[0] = 1 + c * (x * x - theta2);
  out[1] = b * z + c * x * y;
  out[2] = -b * y + c * x * z;
  out[3] = -b * z + c * x * y;
  out[4] = 1 + c * (y * y - theta2);
  out[5] = b * x + c * y * z;
  out[6] = b * y + c * x * z;
  out[7] = -b * x + c * y * z;
  out[8] = 1 + c * (z * z - theta2);
  return out;
}

export function determinant(m: Mat3Like): number {
  return (
    m[0] * (m[4] * m[8] - m[5] * m[7]) -
    m[1] * (m[3] * m[8] - m[5] * m[6]) +
    m[2] * (m[3] * m[7] - m[4] * m[6])
  );
}

/** General 3×3 inverse. Returns null when the matrix is singular. */
export function invert(m: Mat3Like, out: Mat3 = mat3()): Mat3 | null {
  const a = m[0],
    b = m[1],
    c = m[2],
    d = m[3],
    e = m[4],
    f = m[5],
    g = m[6],
    h = m[7],
    i = m[8];
  const A = e * i - f * h,
    B = f * g - d * i,
    C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (det === 0 || !Number.isFinite(det)) return null;
  const s = 1 / det;
  out[0] = A * s;
  out[1] = (c * h - b * i) * s;
  out[2] = (b * f - c * e) * s;
  out[3] = B * s;
  out[4] = (a * i - c * g) * s;
  out[5] = (c * d - a * f) * s;
  out[6] = C * s;
  out[7] = (b * g - a * h) * s;
  out[8] = (a * e - b * d) * s;
  return out;
}
