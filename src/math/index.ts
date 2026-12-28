/**
 * The math used by every part of the headset. No dependencies.
 *
 * Conventions (see docs/conventions.md):
 * - Right-handed coordinates, +Y up, −Z forward, metres, radians, seconds.
 * - Quaternions are [x, y, z, w], Hamilton convention.
 * - A pose named `aFromB` maps points in frame b to frame a.
 */

export * as v3 from './vec3.js';
export * as quat from './quat.js';
export * as m3 from './mat3.js';
export * as m4 from './mat4.js';
export * as pose from './pose.js';
export * as linalg from './linalg.js';
export { Matrix } from './linalg.js';
export { Rng } from './rng.js';
export type { Vec3, Vec3Like } from './vec3.js';
export type { Quat, QuatLike } from './quat.js';
export type { Mat3, Mat3Like } from './mat3.js';
export type { Mat4, Mat4Like } from './mat4.js';
export type { Pose, PoseLike } from './pose.js';

/** Standard gravity, m/s². */
export const GRAVITY = 9.80665;

export const DEG = Math.PI / 180;

export function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** Hermite smoothstep on [0, 1]. */
export function smoothstep(t: number): number {
  const x = clamp(t, 0, 1);
  return x * x * (3 - 2 * x);
}
