/**
 * A few lines of matrix arithmetic for the tests, written out by hand so that the expectations do
 * not lean on the code under test. Matrices are 4×4, column-major, as WebXR hands them out.
 */

/** `m` times the column vector `v`. */
export function apply(
  m: ArrayLike<number>,
  v: readonly [number, number, number, number],
): number[] {
  const out = [0, 0, 0, 0];
  for (let row = 0; row < 4; row++) {
    for (let column = 0; column < 4; column++) out[row] += m[4 * column + row] * v[column];
  }
  return out;
}

/** The matrix product `a b`. */
export function multiply(a: ArrayLike<number>, b: ArrayLike<number>): number[] {
  const out = new Array<number>(16).fill(0);
  for (let column = 0; column < 4; column++) {
    for (let row = 0; row < 4; row++) {
      for (let k = 0; k < 4; k++) out[4 * column + row] += a[4 * k + row] * b[4 * column + k];
    }
  }
  return out;
}

/** The 4×4 identity. */
export const IDENTITY_MATRIX: readonly number[] = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** Project a point given in view space and return its normalised device coordinates. */
export function project(projection: ArrayLike<number>, point: readonly [number, number, number]) {
  const clip = apply(projection, [point[0], point[1], point[2], 1]);
  return { x: clip[0] / clip[3], y: clip[1] / clip[3], z: clip[2] / clip[3], w: clip[3] };
}

/** A unit quaternion [x, y, z, w] for a rotation of `angle` radians about a unit axis. */
export function axisAngle(
  axis: readonly [number, number, number],
  angle: number,
): [number, number, number, number] {
  const s = Math.sin(angle / 2);
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(angle / 2)];
}

/** Assert-friendly comparison: the largest absolute difference between two arrays. */
export function maxDifference(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length) return Infinity;
  let worst = 0;
  for (let i = 0; i < a.length; i++) worst = Math.max(worst, Math.abs(a[i] - b[i]));
  return worst;
}
