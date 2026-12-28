/**
 * 3-vectors.
 *
 * Every function takes its inputs first and an optional output last. When the
 * output is omitted a new vector is allocated, so `add(a, b)` reads naturally
 * and `add(a, b, a)` is available for loops that must not allocate. Inputs may
 * alias the output.
 */

export type Vec3 = Float64Array;
export type Vec3Like = ArrayLike<number>;

export function vec3(x = 0, y = 0, z = 0): Vec3 {
  const v = new Float64Array(3);
  v[0] = x;
  v[1] = y;
  v[2] = z;
  return v;
}

export function clone(a: Vec3Like): Vec3 {
  return vec3(a[0], a[1], a[2]);
}

export function copy(a: Vec3Like, out: Vec3): Vec3 {
  out[0] = a[0];
  out[1] = a[1];
  out[2] = a[2];
  return out;
}

export function set(out: Vec3, x: number, y: number, z: number): Vec3 {
  out[0] = x;
  out[1] = y;
  out[2] = z;
  return out;
}

export function add(a: Vec3Like, b: Vec3Like, out: Vec3 = vec3()): Vec3 {
  out[0] = a[0] + b[0];
  out[1] = a[1] + b[1];
  out[2] = a[2] + b[2];
  return out;
}

export function sub(a: Vec3Like, b: Vec3Like, out: Vec3 = vec3()): Vec3 {
  out[0] = a[0] - b[0];
  out[1] = a[1] - b[1];
  out[2] = a[2] - b[2];
  return out;
}

export function scale(a: Vec3Like, s: number, out: Vec3 = vec3()): Vec3 {
  out[0] = a[0] * s;
  out[1] = a[1] * s;
  out[2] = a[2] * s;
  return out;
}

/** out = a + s * b */
export function addScaled(a: Vec3Like, b: Vec3Like, s: number, out: Vec3 = vec3()): Vec3 {
  out[0] = a[0] + s * b[0];
  out[1] = a[1] + s * b[1];
  out[2] = a[2] + s * b[2];
  return out;
}

export function negate(a: Vec3Like, out: Vec3 = vec3()): Vec3 {
  out[0] = -a[0];
  out[1] = -a[1];
  out[2] = -a[2];
  return out;
}

export function dot(a: Vec3Like, b: Vec3Like): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function cross(a: Vec3Like, b: Vec3Like, out: Vec3 = vec3()): Vec3 {
  const ax = a[0],
    ay = a[1],
    az = a[2];
  const bx = b[0],
    by = b[1],
    bz = b[2];
  out[0] = ay * bz - az * by;
  out[1] = az * bx - ax * bz;
  out[2] = ax * by - ay * bx;
  return out;
}

export function lengthSq(a: Vec3Like): number {
  return a[0] * a[0] + a[1] * a[1] + a[2] * a[2];
}

export function length(a: Vec3Like): number {
  return Math.sqrt(lengthSq(a));
}

export function distance(a: Vec3Like, b: Vec3Like): number {
  const x = a[0] - b[0],
    y = a[1] - b[1],
    z = a[2] - b[2];
  return Math.sqrt(x * x + y * y + z * z);
}

/** Unit vector along `a`; the zero vector stays zero. */
export function normalize(a: Vec3Like, out: Vec3 = vec3()): Vec3 {
  const n = length(a);
  const s = n > 0 ? 1 / n : 0;
  out[0] = a[0] * s;
  out[1] = a[1] * s;
  out[2] = a[2] * s;
  return out;
}

export function lerp(a: Vec3Like, b: Vec3Like, t: number, out: Vec3 = vec3()): Vec3 {
  out[0] = a[0] + (b[0] - a[0]) * t;
  out[1] = a[1] + (b[1] - a[1]) * t;
  out[2] = a[2] + (b[2] - a[2]) * t;
  return out;
}

export function min(a: Vec3Like, b: Vec3Like, out: Vec3 = vec3()): Vec3 {
  out[0] = Math.min(a[0], b[0]);
  out[1] = Math.min(a[1], b[1]);
  out[2] = Math.min(a[2], b[2]);
  return out;
}

export function max(a: Vec3Like, b: Vec3Like, out: Vec3 = vec3()): Vec3 {
  out[0] = Math.max(a[0], b[0]);
  out[1] = Math.max(a[1], b[1]);
  out[2] = Math.max(a[2], b[2]);
  return out;
}

export function equals(a: Vec3Like, b: Vec3Like, tolerance = 0): boolean {
  return (
    Math.abs(a[0] - b[0]) <= tolerance &&
    Math.abs(a[1] - b[1]) <= tolerance &&
    Math.abs(a[2] - b[2]) <= tolerance
  );
}
