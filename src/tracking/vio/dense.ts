/**
 * Dense factorisations on flat row-major arrays, in place and without
 * allocation: the inner loops of the filter update.
 *
 * `src/math/linalg.ts` has the same algorithms in a form meant to be read and
 * used freely; these exist because the update runs every camera frame on
 * matrices that live in preallocated workspaces with a fixed row stride.
 */

/**
 * Cholesky factorisation of the leading n×n block of `a` (row stride
 * `stride`), in place: on return the lower triangle holds L with A = L Lᵀ.
 * The strict upper triangle is not touched. Returns false, leaving `a`
 * partly overwritten, if A is not positive definite.
 */
export function choleskyInPlace(a: Float64Array, n: number, stride: number): boolean {
  for (let i = 0; i < n; i++) {
    const ri = i * stride;
    for (let j = 0; j <= i; j++) {
      const rj = j * stride;
      let s = a[ri + j];
      for (let k = 0; k < j; k++) s -= a[ri + k] * a[rj + k];
      if (i === j) {
        if (!(s > 0)) return false;
        a[ri + i] = Math.sqrt(s);
      } else {
        a[ri + j] = s / a[rj + j];
      }
    }
  }
  return true;
}

/**
 * Solve L y = b in place for a lower-triangular L (leading n×n block, row
 * stride `stride`), where b is a vector stored with step `step` from `offset`.
 */
export function forwardSubstitute(
  l: Float64Array,
  n: number,
  stride: number,
  b: Float64Array,
  offset = 0,
  step = 1,
): void {
  for (let i = 0; i < n; i++) {
    const ri = i * stride;
    let s = b[offset + i * step];
    for (let k = 0; k < i; k++) s -= l[ri + k] * b[offset + k * step];
    b[offset + i * step] = s / l[ri + i];
  }
}

/** Solve Lᵀ x = y in place for a lower-triangular L (leading n×n block). */
export function backSubstituteTransposed(
  l: Float64Array,
  n: number,
  stride: number,
  b: Float64Array,
  offset = 0,
  step = 1,
): void {
  for (let i = n - 1; i >= 0; i--) {
    let s = b[offset + i * step];
    for (let k = i + 1; k < n; k++) s -= l[k * stride + i] * b[offset + k * step];
    b[offset + i * step] = s / l[i * stride + i];
  }
}

/**
 * Cholesky factorisation with diagonal pivoting of a symmetric positive
 * semi-definite matrix (leading n×n block of `a`, row stride `stride`, both
 * triangles filled). It stops when the largest remaining diagonal element is
 * at most `tolerance`, which reveals the rank r. On return
 *
 *     A[perm[i], perm[j]] = Σ_k<r L[i, k] L[j, k]
 *
 * where L is the lower-trapezoidal n×r matrix left in the first r columns of
 * `a` (entries above its diagonal are zeroed). Returns r.
 */
export function pivotedCholesky(
  a: Float64Array,
  n: number,
  stride: number,
  perm: Int32Array,
  tolerance: number,
): number {
  for (let i = 0; i < n; i++) perm[i] = i;
  let rank = n;
  for (let k = 0; k < n; k++) {
    let pivot = k;
    let best = a[k * stride + k];
    for (let i = k + 1; i < n; i++) {
      const d = a[i * stride + i];
      if (d > best) {
        best = d;
        pivot = i;
      }
    }
    if (!(best > tolerance)) {
      rank = k;
      break;
    }
    if (pivot !== k) {
      const rk = k * stride,
        rp = pivot * stride;
      for (let j = 0; j < n; j++) {
        const t = a[rk + j];
        a[rk + j] = a[rp + j];
        a[rp + j] = t;
      }
      for (let i = 0; i < n; i++) {
        const t = a[i * stride + k];
        a[i * stride + k] = a[i * stride + pivot];
        a[i * stride + pivot] = t;
      }
      const t = perm[k];
      perm[k] = perm[pivot];
      perm[pivot] = t;
    }
    const rk = k * stride;
    const d = Math.sqrt(best);
    a[rk + k] = d;
    const inv = 1 / d;
    for (let i = k + 1; i < n; i++) a[i * stride + k] *= inv;
    // Symmetric rank-one downdate of the trailing block (both triangles, so
    // that later pivots can swap whole rows and columns).
    for (let i = k + 1; i < n; i++) {
      const ri = i * stride;
      const lik = a[ri + k];
      if (lik === 0) continue;
      for (let j = k + 1; j < n; j++) a[ri + j] -= lik * a[j * stride + k];
    }
  }
  for (let i = 0; i < n; i++) {
    const ri = i * stride;
    const from = i < rank ? i + 1 : rank;
    for (let j = from; j < n; j++) a[ri + j] = 0;
  }
  return rank;
}
