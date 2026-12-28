import { describe, expect, it } from 'vitest';
import { Rng, linalg } from '../../math/index.js';
import { chiSquareQuantile, normalQuantile } from './chi-square.js';
import {
  backSubstituteTransposed,
  choleskyInPlace,
  forwardSubstitute,
  pivotedCholesky,
} from './dense.js';
import { ImuBuffer } from './imu-buffer.js';

const { Matrix } = linalg;

/** A random m×n matrix in a buffer with row stride `stride`. */
function random(rng: Rng, m: number, n: number): linalg.Matrix {
  const A = Matrix.zeros(m, n);
  for (let i = 0; i < m * n; i++) A.data[i] = rng.normal();
  return A;
}

describe('in-place factorisations', () => {
  it('Cholesky matches the reference and respects the row stride', () => {
    const rng = new Rng(1);
    const n = 9;
    const stride = 13;
    const B = random(rng, n + 4, n);
    const A = linalg.tMul(B, B);
    const a = new Float64Array(stride * stride).fill(NaN);
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) a[i * stride + j] = A.get(i, j);
    expect(choleskyInPlace(a, n, stride)).toBe(true);
    const L = linalg.cholesky(A);
    expect(L).not.toBeNull();
    for (let i = 0; i < n; i++) {
      for (let j = 0; j <= i; j++) expect(a[i * stride + j]).toBeCloseTo(L!.get(i, j), 12);
    }
    // Solve A x = b by the two substitutions.
    const b = new Float64Array(n);
    for (let i = 0; i < n; i++) b[i] = rng.normal();
    const x = b.slice();
    forwardSubstitute(a, n, stride, x);
    backSubstituteTransposed(a, n, stride, x);
    const check = linalg.mul(A, Matrix.column(x));
    for (let i = 0; i < n; i++) expect(check.data[i]).toBeCloseTo(b[i], 10);
  });

  it('Cholesky refuses a matrix that is not positive definite', () => {
    const a = new Float64Array([1, 2, 2, 1]);
    expect(choleskyInPlace(a, 2, 2)).toBe(false);
    expect(choleskyInPlace(new Float64Array([NaN]), 1, 1)).toBe(false);
  });

  it('substitution works on a column of a matrix', () => {
    const l = new Float64Array([2, 0, 1, 3]);
    // Solve L Y = B for the second column of the 2×2 matrix B.
    const B = new Float64Array([9, 4, 9, 11]);
    forwardSubstitute(l, 2, 2, B, 1, 2);
    expect(Array.from(B)).toEqual([9, 2, 9, 3]);
  });

  it('pivoted Cholesky reveals the rank and reproduces the matrix', () => {
    const rng = new Rng(2);
    const n = 12;
    const stride = 15;
    for (const rank of [12, 7, 1]) {
      const B = random(rng, rank, n);
      const A = linalg.tMul(B, B);
      const a = new Float64Array(stride * stride);
      for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) a[i * stride + j] = A.get(i, j);
      const perm = new Int32Array(n);
      let largest = 0;
      for (let i = 0; i < n; i++) largest = Math.max(largest, A.get(i, i));
      const r = pivotedCholesky(a, n, stride, perm, 1e-12 * largest);
      expect(r).toBe(rank);
      expect([...perm].sort((x, y) => x - y)).toEqual([...Array(n).keys()]);
      // A[perm[i], perm[j]] = Σ_k L[i, k] L[j, k]
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) {
          let s = 0;
          for (let k = 0; k < r; k++) s += a[i * stride + k] * a[j * stride + k];
          expect(s).toBeCloseTo(A.get(perm[i], perm[j]), 9);
        }
        // Lower trapezoidal: nothing above the diagonal.
        for (let k = i + 1; k < n; k++) expect(a[i * stride + k]).toBe(0);
      }
    }
  });

  it('pivoted Cholesky of HᵀH is the triangular factor a QR of H would give', () => {
    // The compression step relies on this: the R of H = QR satisfies RᵀR = HᵀH,
    // and Qᵀr restricted to the range is R⁻ᵀ Hᵀ r.
    const rng = new Rng(3);
    const m = 40;
    const n = 6;
    const H = random(rng, m, n);
    const r = random(rng, m, 1);
    const A = linalg.tMul(H, H);
    const b = linalg.tMul(H, r);
    const a = A.data.slice();
    const perm = new Int32Array(n);
    const rank = pivotedCholesky(a, n, n, perm, 1e-12);
    expect(rank).toBe(n);
    const rc = new Float64Array(n);
    for (let i = 0; i < n; i++) rc[i] = b.data[perm[i]];
    forwardSubstitute(a, n, n, rc);
    // Reference: Householder QR of H with its columns in the same order.
    const Hp = Matrix.zeros(m, n);
    for (let i = 0; i < m; i++) for (let j = 0; j < n; j++) Hp.set(i, j, H.get(i, perm[j]));
    const carried = r.clone();
    linalg.householderQR(Hp, [carried]);
    for (let i = 0; i < n; i++) {
      // Rows of R are determined up to sign.
      const sign = Math.sign(Hp.get(i, i)) * Math.sign(a[i * n + i]);
      expect(carried.data[i] * sign).toBeCloseTo(rc[i], 9);
      for (let j = i; j < n; j++) expect(Hp.get(i, j) * sign).toBeCloseTo(a[j * n + i], 9);
    }
  });
});

describe('chi-square quantiles', () => {
  it('match tabulated values', () => {
    // Standard tables.
    expect(chiSquareQuantile(0.95, 1)).toBeCloseTo(3.841, 2);
    expect(chiSquareQuantile(0.95, 2)).toBeCloseTo(5.991, 2);
    const table: [number, number, number][] = [
      [0.95, 3, 7.815],
      [0.95, 5, 11.07],
      [0.95, 10, 18.307],
      [0.95, 21, 32.671],
      [0.95, 45, 61.656],
      [0.95, 100, 124.342],
      [0.99, 5, 15.086],
      [0.99, 30, 50.892],
      [0.9, 9, 14.684],
    ];
    for (const [p, dof, value] of table) {
      expect(Math.abs(chiSquareQuantile(p, dof) / value - 1)).toBeLessThan(0.006);
    }
  });

  it('the normal quantile inverts the normal distribution', () => {
    expect(normalQuantile(0.5)).toBeCloseTo(0, 9);
    expect(normalQuantile(0.975)).toBeCloseTo(1.959964, 5);
    expect(normalQuantile(0.025)).toBeCloseTo(-1.959964, 5);
    expect(normalQuantile(0.999)).toBeCloseTo(3.090232, 5);
    expect(normalQuantile(1e-6)).toBeCloseTo(-4.753424, 4);
    expect(normalQuantile(1)).toBe(Infinity);
    expect(normalQuantile(2)).toBeNaN();
  });
});

describe('ImuBuffer', () => {
  const fill = (buffer: ImuBuffer, from: number, to: number) => {
    for (let k = from; k < to; k++) buffer.push(k * 1000, [k, 0, 0], [0, 2 * k, 0]);
  };

  it('keeps samples in order and interpolates between them', () => {
    const buffer = new ImuBuffer(16);
    fill(buffer, 0, 10);
    expect(buffer.count).toBe(10);
    expect(buffer.oldestNs).toBe(0);
    expect(buffer.newestNs).toBe(9000);
    expect(buffer.firstAfter(2500)).toBe(3);
    expect(buffer.firstAfter(3000)).toBe(4);
    expect(buffer.firstAfter(9000)).toBe(10);
    expect(buffer.firstAfter(-1)).toBe(0);
    const w = new Float64Array(3);
    const a = new Float64Array(3);
    buffer.interpolate(3, 2500, w, a);
    expect(w[0]).toBeCloseTo(2.5, 12);
    expect(a[1]).toBeCloseTo(5, 12);
    // Outside the buffer the nearest sample is held.
    buffer.interpolate(10, 12000, w, a);
    expect(w[0]).toBe(9);
    buffer.interpolate(0, -500, w, a);
    expect(w[0]).toBe(0);
  });

  it('drops what is no longer needed, keeping the sample that brackets the time', () => {
    const buffer = new ImuBuffer(16);
    fill(buffer, 0, 10);
    buffer.dropBefore(4500);
    expect(buffer.oldestNs).toBe(4000);
    expect(buffer.count).toBe(6);
    buffer.dropBefore(4000);
    expect(buffer.oldestNs).toBe(4000);
  });

  it('overwrites the oldest sample when full', () => {
    const buffer = new ImuBuffer(8);
    fill(buffer, 0, 20);
    expect(buffer.count).toBe(8);
    expect(buffer.oldestNs).toBe(12000);
    expect(buffer.newestNs).toBe(19000);
    const w = new Float64Array(3);
    const a = new Float64Array(3);
    buffer.read(0, w, a);
    expect(w[0]).toBe(12);
    buffer.clear();
    expect(buffer.count).toBe(0);
    expect(buffer.newestNs).toBe(-Infinity);
  });
});
