/**
 * 4×4 matrices, column-major (element (row r, column c) is m[4 * c + r]), the
 * layout WebGL expects. Used for rendering only; estimators use Mat3 and the
 * dense matrices in linalg.ts.
 *
 * Clip space follows WebGL: x, y, z in [−1, 1] after the divide, camera looking
 * down −Z.
 */

import { vec3, type Vec3, type Vec3Like } from './vec3.js';
import type { QuatLike } from './quat.js';

export type Mat4 = Float64Array;
export type Mat4Like = ArrayLike<number>;

export function mat4(): Mat4 {
  return new Float64Array(16);
}

export function identity(out: Mat4 = mat4()): Mat4 {
  out.fill(0);
  out[0] = 1;
  out[5] = 1;
  out[10] = 1;
  out[15] = 1;
  return out;
}

export function copy(a: Mat4Like, out: Mat4): Mat4 {
  for (let i = 0; i < 16; i++) out[i] = a[i];
  return out;
}

export function mul(a: Mat4Like, b: Mat4Like, out: Mat4 = mat4()): Mat4 {
  const r = out === a || out === b ? mat4() : out;
  for (let c = 0; c < 4; c++) {
    const b0 = b[4 * c],
      b1 = b[4 * c + 1],
      b2 = b[4 * c + 2],
      b3 = b[4 * c + 3];
    r[4 * c] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    r[4 * c + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    r[4 * c + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    r[4 * c + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
  return r === out ? out : copy(r, out);
}

/** Rigid transform from rotation q and translation p (local → parent). */
export function fromRotationTranslation(q: QuatLike, p: Vec3Like, out: Mat4 = mat4()): Mat4 {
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
  out[1] = 2 * (xy + wz);
  out[2] = 2 * (xz - wy);
  out[3] = 0;
  out[4] = 2 * (xy - wz);
  out[5] = 1 - 2 * (xx + zz);
  out[6] = 2 * (yz + wx);
  out[7] = 0;
  out[8] = 2 * (xz + wy);
  out[9] = 2 * (yz - wx);
  out[10] = 1 - 2 * (xx + yy);
  out[11] = 0;
  out[12] = p[0];
  out[13] = p[1];
  out[14] = p[2];
  out[15] = 1;
  return out;
}

/** Rigid transform with a per-axis scale applied first (model matrices). */
export function fromRotationTranslationScale(
  q: QuatLike,
  p: Vec3Like,
  s: Vec3Like,
  out: Mat4 = mat4(),
): Mat4 {
  fromRotationTranslation(q, p, out);
  for (let r = 0; r < 3; r++) {
    out[r] *= s[0];
    out[4 + r] *= s[1];
    out[8 + r] *= s[2];
  }
  return out;
}

/** Inverse of a rigid transform (rotation + translation only). */
export function invertRigid(m: Mat4Like, out: Mat4 = mat4()): Mat4 {
  const r00 = m[0],
    r10 = m[1],
    r20 = m[2];
  const r01 = m[4],
    r11 = m[5],
    r21 = m[6];
  const r02 = m[8],
    r12 = m[9],
    r22 = m[10];
  const tx = m[12],
    ty = m[13],
    tz = m[14];
  out[0] = r00;
  out[1] = r01;
  out[2] = r02;
  out[3] = 0;
  out[4] = r10;
  out[5] = r11;
  out[6] = r12;
  out[7] = 0;
  out[8] = r20;
  out[9] = r21;
  out[10] = r22;
  out[11] = 0;
  out[12] = -(r00 * tx + r10 * ty + r20 * tz);
  out[13] = -(r01 * tx + r11 * ty + r21 * tz);
  out[14] = -(r02 * tx + r12 * ty + r22 * tz);
  out[15] = 1;
  return out;
}

/** General inverse. Returns null when the matrix is singular. */
export function invert(m: Mat4Like, out: Mat4 = mat4()): Mat4 | null {
  const a00 = m[0],
    a01 = m[1],
    a02 = m[2],
    a03 = m[3];
  const a10 = m[4],
    a11 = m[5],
    a12 = m[6],
    a13 = m[7];
  const a20 = m[8],
    a21 = m[9],
    a22 = m[10],
    a23 = m[11];
  const a30 = m[12],
    a31 = m[13],
    a32 = m[14],
    a33 = m[15];
  const b00 = a00 * a11 - a01 * a10;
  const b01 = a00 * a12 - a02 * a10;
  const b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11;
  const b04 = a01 * a13 - a03 * a11;
  const b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30;
  const b07 = a20 * a32 - a22 * a30;
  const b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31;
  const b10 = a21 * a33 - a23 * a31;
  const b11 = a22 * a33 - a23 * a32;
  const det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (det === 0 || !Number.isFinite(det)) return null;
  const s = 1 / det;
  out[0] = (a11 * b11 - a12 * b10 + a13 * b09) * s;
  out[1] = (a02 * b10 - a01 * b11 - a03 * b09) * s;
  out[2] = (a31 * b05 - a32 * b04 + a33 * b03) * s;
  out[3] = (a22 * b04 - a21 * b05 - a23 * b03) * s;
  out[4] = (a12 * b08 - a10 * b11 - a13 * b07) * s;
  out[5] = (a00 * b11 - a02 * b08 + a03 * b07) * s;
  out[6] = (a32 * b02 - a30 * b05 - a33 * b01) * s;
  out[7] = (a20 * b05 - a22 * b02 + a23 * b01) * s;
  out[8] = (a10 * b10 - a11 * b08 + a13 * b06) * s;
  out[9] = (a01 * b08 - a00 * b10 - a03 * b06) * s;
  out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * s;
  out[11] = (a21 * b02 - a20 * b04 - a23 * b00) * s;
  out[12] = (a11 * b07 - a10 * b09 - a12 * b06) * s;
  out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * s;
  out[14] = (a31 * b01 - a30 * b03 - a32 * b00) * s;
  out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * s;
  return out;
}

/** Transform a point (w = 1) and apply the perspective divide. */
export function transformPoint(m: Mat4Like, p: Vec3Like, out: Vec3 = vec3()): Vec3 {
  const x = p[0],
    y = p[1],
    z = p[2];
  const w = m[3] * x + m[7] * y + m[11] * z + m[15];
  const s = w !== 0 ? 1 / w : 1;
  out[0] = (m[0] * x + m[4] * y + m[8] * z + m[12]) * s;
  out[1] = (m[1] * x + m[5] * y + m[9] * z + m[13]) * s;
  out[2] = (m[2] * x + m[6] * y + m[10] * z + m[14]) * s;
  return out;
}

/** Transform a direction (w = 0). */
export function transformDirection(m: Mat4Like, v: Vec3Like, out: Vec3 = vec3()): Vec3 {
  const x = v[0],
    y = v[1],
    z = v[2];
  out[0] = m[0] * x + m[4] * y + m[8] * z;
  out[1] = m[1] * x + m[5] * y + m[9] * z;
  out[2] = m[2] * x + m[6] * y + m[10] * z;
  return out;
}

/**
 * Perspective projection from the tangents of the four half-angles of the
 * frustum, the way headsets describe an eye's field of view. All four are
 * positive for an ordinary frustum; they need not be equal (eyes are
 * asymmetric).
 */
export function perspectiveFromTangents(
  tanLeft: number,
  tanRight: number,
  tanUp: number,
  tanDown: number,
  near: number,
  far: number,
  out: Mat4 = mat4(),
): Mat4 {
  const w = tanLeft + tanRight;
  const h = tanUp + tanDown;
  out.fill(0);
  out[0] = 2 / w;
  out[5] = 2 / h;
  out[8] = (tanRight - tanLeft) / w;
  out[9] = (tanUp - tanDown) / h;
  out[11] = -1;
  if (far === Infinity) {
    out[10] = -1;
    out[14] = -2 * near;
  } else {
    out[10] = -(far + near) / (far - near);
    out[14] = (-2 * far * near) / (far - near);
  }
  return out;
}

/** Symmetric perspective projection; fovY is the full vertical angle in radians. */
export function perspective(
  fovY: number,
  aspect: number,
  near: number,
  far: number,
  out: Mat4 = mat4(),
): Mat4 {
  const t = Math.tan(fovY / 2);
  return perspectiveFromTangents(t * aspect, t * aspect, t, t, near, far, out);
}

/** Orthographic projection. */
export function orthographic(
  left: number,
  right: number,
  bottom: number,
  top: number,
  near: number,
  far: number,
  out: Mat4 = mat4(),
): Mat4 {
  out.fill(0);
  out[0] = 2 / (right - left);
  out[5] = 2 / (top - bottom);
  out[10] = -2 / (far - near);
  out[12] = -(right + left) / (right - left);
  out[13] = -(top + bottom) / (top - bottom);
  out[14] = -(far + near) / (far - near);
  out[15] = 1;
  return out;
}

/** View matrix for a camera at `eye` looking at `target`. */
export function lookAt(eye: Vec3Like, target: Vec3Like, up: Vec3Like, out: Mat4 = mat4()): Mat4 {
  let zx = eye[0] - target[0],
    zy = eye[1] - target[1],
    zz = eye[2] - target[2];
  let n = Math.hypot(zx, zy, zz) || 1;
  zx /= n;
  zy /= n;
  zz /= n;
  let xx = up[1] * zz - up[2] * zy,
    xy = up[2] * zx - up[0] * zz,
    xz = up[0] * zy - up[1] * zx;
  n = Math.hypot(xx, xy, xz) || 1;
  xx /= n;
  xy /= n;
  xz /= n;
  const yx = zy * xz - zz * xy,
    yy = zz * xx - zx * xz,
    yz = zx * xy - zy * xx;
  out[0] = xx;
  out[1] = yx;
  out[2] = zx;
  out[3] = 0;
  out[4] = xy;
  out[5] = yy;
  out[6] = zy;
  out[7] = 0;
  out[8] = xz;
  out[9] = yz;
  out[10] = zz;
  out[11] = 0;
  out[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2]);
  out[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2]);
  out[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2]);
  out[15] = 1;
  return out;
}

/** Copy into a Float32Array for upload to the GPU. */
export function toFloat32(m: Mat4Like, out: Float32Array = new Float32Array(16)): Float32Array {
  for (let i = 0; i < 16; i++) out[i] = m[i];
  return out;
}
