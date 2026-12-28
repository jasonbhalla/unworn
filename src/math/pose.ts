/**
 * Rigid transforms (elements of SE(3)) as a position and a unit quaternion.
 *
 * Naming rule used throughout the project: a pose called `aFromB` maps a point
 * expressed in frame b to the same point expressed in frame a,
 *
 *     p_a = rotate(aFromB.q, p_b) + aFromB.p
 *
 * so `aFromB.p` is the origin of b seen from a, and transforms chain by
 * matching the inner names: compose(aFromB, bFromC) is aFromC.
 */

import * as v3 from './vec3.js';
import * as quat from './quat.js';
import * as m4 from './mat4.js';
import type { Vec3, Vec3Like } from './vec3.js';
import type { Quat } from './quat.js';
import type { Mat4 } from './mat4.js';

export interface Pose {
  /** Position: the origin of the local frame, in the parent frame. */
  p: Vec3;
  /** Orientation: rotates local vectors into the parent frame. */
  q: Quat;
}

export interface PoseLike {
  readonly p: Vec3Like;
  readonly q: ArrayLike<number>;
}

export function pose(p: Vec3Like = [0, 0, 0], q: ArrayLike<number> = [0, 0, 0, 1]): Pose {
  return { p: v3.clone(p), q: quat.clone(q) };
}

export function identity(): Pose {
  return { p: v3.vec3(), q: quat.quat() };
}

export function clone(a: PoseLike): Pose {
  return { p: v3.clone(a.p), q: quat.clone(a.q) };
}

export function copy(a: PoseLike, out: Pose): Pose {
  v3.copy(a.p, out.p);
  quat.copy(a.q, out.q);
  return out;
}

/** aFromC = aFromB ∘ bFromC */
export function compose(aFromB: PoseLike, bFromC: PoseLike, out: Pose = identity()): Pose {
  const p = quat.rotate(aFromB.q, bFromC.p);
  v3.add(p, aFromB.p, p);
  quat.mul(aFromB.q, bFromC.q, out.q);
  quat.normalize(out.q, out.q);
  v3.copy(p, out.p);
  return out;
}

/** bFromA from aFromB */
export function inverse(aFromB: PoseLike, out: Pose = identity()): Pose {
  const qi = quat.conj(aFromB.q);
  const p = quat.rotate(qi, aFromB.p);
  v3.negate(p, out.p);
  quat.copy(qi, out.q);
  return out;
}

/** Map a point from the local frame to the parent frame. */
export function transformPoint(aFromB: PoseLike, pB: Vec3Like, out: Vec3 = v3.vec3()): Vec3 {
  quat.rotate(aFromB.q, pB, out);
  return v3.add(out, aFromB.p, out);
}

/** Map a point from the parent frame to the local frame. */
export function inverseTransformPoint(aFromB: PoseLike, pA: Vec3Like, out: Vec3 = v3.vec3()): Vec3 {
  v3.sub(pA, aFromB.p, out);
  return quat.rotateInverse(aFromB.q, out, out);
}

/** Map a direction from the local frame to the parent frame. */
export function transformDirection(aFromB: PoseLike, vB: Vec3Like, out: Vec3 = v3.vec3()): Vec3 {
  return quat.rotate(aFromB.q, vB, out);
}

/** Interpolate position linearly and orientation along the shorter arc. */
export function interpolate(a: PoseLike, b: PoseLike, t: number, out: Pose = identity()): Pose {
  v3.lerp(a.p, b.p, t, out.p);
  quat.slerp(a.q, b.q, t, out.q);
  return out;
}

/** The 4×4 matrix that maps local coordinates to parent coordinates. */
export function toMat4(aFromB: PoseLike, out: Mat4 = m4.mat4()): Mat4 {
  return m4.fromRotationTranslation(aFromB.q, aFromB.p, out);
}

/** The 4×4 matrix that maps parent coordinates to local coordinates (a view matrix). */
export function toInverseMat4(aFromB: PoseLike, out: Mat4 = m4.mat4()): Mat4 {
  m4.fromRotationTranslation(aFromB.q, aFromB.p, out);
  return m4.invertRigid(out, out);
}

/** Distance between origins, and the angle between orientations in radians. */
export function difference(a: PoseLike, b: PoseLike): { distance: number; angle: number } {
  return { distance: v3.distance(a.p, b.p), angle: quat.angleBetween(a.q, b.q) };
}
