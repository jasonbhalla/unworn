/**
 * Unit quaternions as rotations.
 *
 * Storage is [x, y, z, w]. The convention is Hamilton's: `rotate(q, v)` computes
 * q v q*, and `mul(a, b)` is the rotation that applies b first and then a. A
 * quaternion named `aFromB` therefore turns vectors expressed in frame b into
 * frame a.
 */

import { vec3, type Vec3, type Vec3Like } from './vec3.js';

export type Quat = Float64Array;
export type QuatLike = ArrayLike<number>;

export function quat(x = 0, y = 0, z = 0, w = 1): Quat {
  const q = new Float64Array(4);
  q[0] = x;
  q[1] = y;
  q[2] = z;
  q[3] = w;
  return q;
}

export function clone(a: QuatLike): Quat {
  return quat(a[0], a[1], a[2], a[3]);
}

export function copy(a: QuatLike, out: Quat): Quat {
  out[0] = a[0];
  out[1] = a[1];
  out[2] = a[2];
  out[3] = a[3];
  return out;
}

export function identity(out: Quat = quat()): Quat {
  out[0] = 0;
  out[1] = 0;
  out[2] = 0;
  out[3] = 1;
  return out;
}

/** a ⊗ b: the rotation that applies b, then a. */
export function mul(a: QuatLike, b: QuatLike, out: Quat = quat()): Quat {
  const ax = a[0],
    ay = a[1],
    az = a[2],
    aw = a[3];
  const bx = b[0],
    by = b[1],
    bz = b[2],
    bw = b[3];
  out[0] = aw * bx + ax * bw + ay * bz - az * by;
  out[1] = aw * by - ax * bz + ay * bw + az * bx;
  out[2] = aw * bz + ax * by - ay * bx + az * bw;
  out[3] = aw * bw - ax * bx - ay * by - az * bz;
  return out;
}

/** The inverse rotation (for a unit quaternion). */
export function conj(a: QuatLike, out: Quat = quat()): Quat {
  out[0] = -a[0];
  out[1] = -a[1];
  out[2] = -a[2];
  out[3] = a[3];
  return out;
}

export function normalize(a: QuatLike, out: Quat = quat()): Quat {
  const n = Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2] + a[3] * a[3]);
  if (n === 0) return identity(out);
  const s = 1 / n;
  out[0] = a[0] * s;
  out[1] = a[1] * s;
  out[2] = a[2] * s;
  out[3] = a[3] * s;
  return out;
}

/** Rotate v by q. */
export function rotate(q: QuatLike, v: Vec3Like, out: Vec3 = vec3()): Vec3 {
  const qx = q[0],
    qy = q[1],
    qz = q[2],
    qw = q[3];
  const vx = v[0],
    vy = v[1],
    vz = v[2];
  // t = 2 q_v × v ;  v' = v + w t + q_v × t
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  out[0] = vx + qw * tx + (qy * tz - qz * ty);
  out[1] = vy + qw * ty + (qz * tx - qx * tz);
  out[2] = vz + qw * tz + (qx * ty - qy * tx);
  return out;
}

/** Rotate v by the inverse of q. */
export function rotateInverse(q: QuatLike, v: Vec3Like, out: Vec3 = vec3()): Vec3 {
  const qx = -q[0],
    qy = -q[1],
    qz = -q[2],
    qw = q[3];
  const vx = v[0],
    vy = v[1],
    vz = v[2];
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  out[0] = vx + qw * tx + (qy * tz - qz * ty);
  out[1] = vy + qw * ty + (qz * tx - qx * tz);
  out[2] = vz + qw * tz + (qx * ty - qy * tx);
  return out;
}

export function fromAxisAngle(axis: Vec3Like, angle: number, out: Quat = quat()): Quat {
  const n = Math.hypot(axis[0], axis[1], axis[2]);
  if (n === 0) return identity(out);
  const s = Math.sin(angle / 2) / n;
  out[0] = axis[0] * s;
  out[1] = axis[1] * s;
  out[2] = axis[2] * s;
  out[3] = Math.cos(angle / 2);
  return out;
}

/**
 * Exponential map: the rotation by |w| radians about w. Accurate for small
 * angles, which is where filters call it.
 */
export function fromRotVec(w: Vec3Like, out: Quat = quat()): Quat {
  const theta2 = w[0] * w[0] + w[1] * w[1] + w[2] * w[2];
  let s: number, c: number;
  if (theta2 < 1e-12) {
    // sin(θ/2)/θ and cos(θ/2), to fourth order
    s = 0.5 - theta2 / 48;
    c = 1 - theta2 / 8;
  } else {
    const theta = Math.sqrt(theta2);
    s = Math.sin(theta / 2) / theta;
    c = Math.cos(theta / 2);
  }
  out[0] = w[0] * s;
  out[1] = w[1] * s;
  out[2] = w[2] * s;
  out[3] = c;
  return out;
}

/** Logarithmic map: the rotation vector of q, with angle in [0, π]. */
export function toRotVec(q: QuatLike, out: Vec3 = vec3()): Vec3 {
  let x = q[0],
    y = q[1],
    z = q[2],
    w = q[3];
  if (w < 0) {
    x = -x;
    y = -y;
    z = -z;
    w = -w;
  }
  const n = Math.sqrt(x * x + y * y + z * z);
  let k: number;
  if (n < 1e-9) {
    // θ / sin(θ/2) → 2 / w (1 + n²/(3w²)) for small n
    k = (2 / w) * (1 - (n * n) / (3 * w * w));
  } else {
    k = (2 * Math.atan2(n, w)) / n;
  }
  out[0] = x * k;
  out[1] = y * k;
  out[2] = z * k;
  return out;
}

/** Angle in radians of the rotation taking a to b, in [0, π]. */
export function angleBetween(a: QuatLike, b: QuatLike): number {
  const d = Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]);
  return 2 * Math.acos(Math.min(1, d));
}

/** Spherical interpolation along the shorter arc. */
export function slerp(a: QuatLike, b: QuatLike, t: number, out: Quat = quat()): Quat {
  let bx = b[0],
    by = b[1],
    bz = b[2],
    bw = b[3];
  let d = a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw;
  if (d < 0) {
    d = -d;
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
  }
  let sa: number, sb: number;
  if (d > 0.9995) {
    sa = 1 - t;
    sb = t;
  } else {
    const theta = Math.acos(d);
    const s = 1 / Math.sin(theta);
    sa = Math.sin((1 - t) * theta) * s;
    sb = Math.sin(t * theta) * s;
  }
  out[0] = sa * a[0] + sb * bx;
  out[1] = sa * a[1] + sb * by;
  out[2] = sa * a[2] + sb * bz;
  out[3] = sa * a[3] + sb * bw;
  return normalize(out, out);
}

/**
 * Head-style Euler angles: yaw about +Y, then pitch about +X, then roll about
 * +Z, each in the frame produced by the one before (q = qYaw ⊗ qPitch ⊗ qRoll).
 * With −Z forward, positive yaw turns left and positive pitch looks up.
 */
export function fromYawPitchRoll(yaw: number, pitch: number, roll = 0, out: Quat = quat()): Quat {
  const cy = Math.cos(yaw / 2),
    sy = Math.sin(yaw / 2);
  const cp = Math.cos(pitch / 2),
    sp = Math.sin(pitch / 2);
  const cr = Math.cos(roll / 2),
    sr = Math.sin(roll / 2);
  out[0] = cy * sp * cr + sy * cp * sr;
  out[1] = sy * cp * cr - cy * sp * sr;
  out[2] = cy * cp * sr - sy * sp * cr;
  out[3] = cy * cp * cr + sy * sp * sr;
  return out;
}

/** Inverse of `fromYawPitchRoll`: returns [yaw, pitch, roll]. */
export function toYawPitchRoll(q: QuatLike): [number, number, number] {
  const x = q[0],
    y = q[1],
    z = q[2],
    w = q[3];
  // Rotation matrix entries needed for the Y-X-Z decomposition.
  const m12 = 2 * (y * z - w * x); // −sin(pitch)
  const m02 = 2 * (x * z + w * y);
  const m22 = 1 - 2 * (x * x + y * y);
  const m10 = 2 * (x * y + w * z);
  const m11 = 1 - 2 * (x * x + z * z);
  const pitch = Math.asin(Math.max(-1, Math.min(1, -m12)));
  const yaw = Math.atan2(m02, m22);
  const roll = Math.atan2(m10, m11);
  return [yaw, pitch, roll];
}

/** The shortest rotation taking unit vector `from` to unit vector `to`. */
export function fromTo(from: Vec3Like, to: Vec3Like, out: Quat = quat()): Quat {
  const d = from[0] * to[0] + from[1] * to[1] + from[2] * to[2];
  if (d < -0.999999) {
    // Opposite: rotate half a turn about any axis perpendicular to `from`.
    let ax = 0,
      ay = -from[2],
      az = from[1];
    if (ay * ay + az * az < 1e-12) {
      ax = -from[2];
      ay = 0;
      az = from[0];
    }
    const n = 1 / Math.hypot(ax, ay, az);
    out[0] = ax * n;
    out[1] = ay * n;
    out[2] = az * n;
    out[3] = 0;
    return out;
  }
  out[0] = from[1] * to[2] - from[2] * to[1];
  out[1] = from[2] * to[0] - from[0] * to[2];
  out[2] = from[0] * to[1] - from[1] * to[0];
  out[3] = 1 + d;
  return normalize(out, out);
}
