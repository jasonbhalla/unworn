/**
 * Dense linear algebra for the estimators: matrices of a few hundred rows at
 * most, stored row-major in a Float64Array.
 *
 * Only what the headset's filters and solvers need is here, written to be
 * read: products, Cholesky and LU solves, Householder QR that carries
 * right-hand sides along (the form the Kalman update uses for null-space
 * projection and measurement compression), and a Jacobi eigensolver for small
 * symmetric matrices.
 */

export class Matrix {
  readonly rows: number;
  readonly cols: number;
  readonly data: Float64Array;

  constructor(rows: number, cols: number, data?: Float64Array) {
    this.rows = rows;
    this.cols = cols;
    this.data = data ?? new Float64Array(rows * cols);
    if (this.data.length !== rows * cols) {
      throw new Error(`Matrix: expected ${rows * cols} elements, got ${this.data.length}`);
    }
  }

  static zeros(rows: number, cols: number): Matrix {
    return new Matrix(rows, cols);
  }

  static identity(n: number): Matrix {
    const m = new Matrix(n, n);
    for (let i = 0; i < n; i++) m.data[i * n + i] = 1;
    return m;
  }

  static fromRows(rows: ArrayLike<ArrayLike<number>>): Matrix {
    const r = rows.length;
    const c = r > 0 ? rows[0].length : 0;
    const m = new Matrix(r, c);
    for (let i = 0; i < r; i++) for (let j = 0; j < c; j++) m.data[i * c + j] = rows[i][j];
    return m;
  }

  static column(values: ArrayLike<number>): Matrix {
    const m = new Matrix(values.length, 1);
    for (let i = 0; i < values.length; i++) m.data[i] = values[i];
    return m;
  }

  static diagonal(values: ArrayLike<number>): Matrix {
    const n = values.length;
    const m = new Matrix(n, n);
    for (let i = 0; i < n; i++) m.data[i * n + i] = values[i];
    return m;
  }

  get(i: number, j: number): number {
    return this.data[i * this.cols + j];
  }

  set(i: number, j: number, value: number): void {
    this.data[i * this.cols + j] = value;
  }

  clone(): Matrix {
    return new Matrix(this.rows, this.cols, this.data.slice());
  }

  toRows(): number[][] {
    const out: number[][] = [];
    for (let i = 0; i < this.rows; i++) {
      out.push(Array.from(this.data.subarray(i * this.cols, (i + 1) * this.cols)));
    }
    return out;
  }
}

function assertShape(condition: boolean, what: string): void {
  if (!condition) throw new Error(`linalg: shape mismatch in ${what}`);
}

/** A B */
export function mul(A: Matrix, B: Matrix, out?: Matrix): Matrix {
  assertShape(A.cols === B.rows, 'mul');
  const n = A.rows,
    m = A.cols,
    p = B.cols;
  const C = out ?? new Matrix(n, p);
  assertShape(C.rows === n && C.cols === p && C !== A && C !== B, 'mul output');
  const a = A.data,
    b = B.data,
    c = C.data;
  c.fill(0);
  for (let i = 0; i < n; i++) {
    const ci = i * p;
    for (let k = 0; k < m; k++) {
      const aik = a[i * m + k];
      if (aik === 0) continue;
      const bk = k * p;
      for (let j = 0; j < p; j++) c[ci + j] += aik * b[bk + j];
    }
  }
  return C;
}

/** A Bᵀ */
export function mulT(A: Matrix, B: Matrix, out?: Matrix): Matrix {
  assertShape(A.cols === B.cols, 'mulT');
  const n = A.rows,
    m = A.cols,
    p = B.rows;
  const C = out ?? new Matrix(n, p);
  assertShape(C.rows === n && C.cols === p && C !== A && C !== B, 'mulT output');
  const a = A.data,
    b = B.data,
    c = C.data;
  for (let i = 0; i < n; i++) {
    const ai = i * m;
    for (let j = 0; j < p; j++) {
      const bj = j * m;
      let s = 0;
      for (let k = 0; k < m; k++) s += a[ai + k] * b[bj + k];
      c[i * p + j] = s;
    }
  }
  return C;
}

/** Aᵀ B */
export function tMul(A: Matrix, B: Matrix, out?: Matrix): Matrix {
  assertShape(A.rows === B.rows, 'tMul');
  const n = A.cols,
    m = A.rows,
    p = B.cols;
  const C = out ?? new Matrix(n, p);
  assertShape(C.rows === n && C.cols === p && C !== A && C !== B, 'tMul output');
  const a = A.data,
    b = B.data,
    c = C.data;
  c.fill(0);
  for (let k = 0; k < m; k++) {
    const ak = k * n,
      bk = k * p;
    for (let i = 0; i < n; i++) {
      const aki = a[ak + i];
      if (aki === 0) continue;
      const ci = i * p;
      for (let j = 0; j < p; j++) c[ci + j] += aki * b[bk + j];
    }
  }
  return C;
}

export function transpose(A: Matrix): Matrix {
  const T = new Matrix(A.cols, A.rows);
  for (let i = 0; i < A.rows; i++) {
    for (let j = 0; j < A.cols; j++) T.data[j * A.rows + i] = A.data[i * A.cols + j];
  }
  return T;
}

/** A + B (into `out`, which may be A or B). */
export function add(A: Matrix, B: Matrix, out?: Matrix): Matrix {
  assertShape(A.rows === B.rows && A.cols === B.cols, 'add');
  const C = out ?? new Matrix(A.rows, A.cols);
  for (let i = 0; i < C.data.length; i++) C.data[i] = A.data[i] + B.data[i];
  return C;
}

/** A − B (into `out`, which may be A or B). */
export function sub(A: Matrix, B: Matrix, out?: Matrix): Matrix {
  assertShape(A.rows === B.rows && A.cols === B.cols, 'sub');
  const C = out ?? new Matrix(A.rows, A.cols);
  for (let i = 0; i < C.data.length; i++) C.data[i] = A.data[i] - B.data[i];
  return C;
}

export function scale(A: Matrix, s: number, out?: Matrix): Matrix {
  const C = out ?? new Matrix(A.rows, A.cols);
  for (let i = 0; i < C.data.length; i++) C.data[i] = A.data[i] * s;
  return C;
}

/** Copy `src` into `dst` with its top-left corner at (row, col). */
export function setBlock(dst: Matrix, row: number, col: number, src: Matrix): void {
  assertShape(row + src.rows <= dst.rows && col + src.cols <= dst.cols, 'setBlock');
  for (let i = 0; i < src.rows; i++) {
    const d = (row + i) * dst.cols + col;
    const s = i * src.cols;
    for (let j = 0; j < src.cols; j++) dst.data[d + j] = src.data[s + j];
  }
}

/** Copy a 3×3 (row-major, 9 numbers) into `dst` at (row, col), scaled by s. */
export function setBlock3(
  dst: Matrix,
  row: number,
  col: number,
  m: ArrayLike<number>,
  s = 1,
): void {
  for (let i = 0; i < 3; i++) {
    const d = (row + i) * dst.cols + col;
    dst.data[d] = m[3 * i] * s;
    dst.data[d + 1] = m[3 * i + 1] * s;
    dst.data[d + 2] = m[3 * i + 2] * s;
  }
}

export function getBlock(
  src: Matrix,
  row: number,
  col: number,
  rows: number,
  cols: number,
): Matrix {
  assertShape(row + rows <= src.rows && col + cols <= src.cols, 'getBlock');
  const B = new Matrix(rows, cols);
  for (let i = 0; i < rows; i++) {
    const s = (row + i) * src.cols + col;
    for (let j = 0; j < cols; j++) B.data[i * cols + j] = src.data[s + j];
  }
  return B;
}

/** Replace A by (A + Aᵀ)/2, in place. */
export function symmetrize(A: Matrix): Matrix {
  assertShape(A.rows === A.cols, 'symmetrize');
  const n = A.rows,
    a = A.data;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const v = 0.5 * (a[i * n + j] + a[j * n + i]);
      a[i * n + j] = v;
      a[j * n + i] = v;
    }
  }
  return A;
}

/**
 * Cholesky factor of a symmetric positive-definite matrix: lower-triangular L
 * with A = L Lᵀ. Returns null if A is not positive definite.
 */
export function cholesky(A: Matrix): Matrix | null {
  assertShape(A.rows === A.cols, 'cholesky');
  const n = A.rows;
  const L = new Matrix(n, n);
  const a = A.data,
    l = L.data;
  for (let j = 0; j < n; j++) {
    let d = a[j * n + j];
    for (let k = 0; k < j; k++) d -= l[j * n + k] * l[j * n + k];
    if (!(d > 0)) return null;
    const ljj = Math.sqrt(d);
    l[j * n + j] = ljj;
    for (let i = j + 1; i < n; i++) {
      let s = a[i * n + j];
      for (let k = 0; k < j; k++) s -= l[i * n + k] * l[j * n + k];
      l[i * n + j] = s / ljj;
    }
  }
  return L;
}

/** Solve (L Lᵀ) X = B given the Cholesky factor L. */
export function choleskySolve(L: Matrix, B: Matrix): Matrix {
  assertShape(L.rows === B.rows, 'choleskySolve');
  const n = L.rows,
    m = B.cols;
  const X = B.clone();
  const l = L.data,
    x = X.data;
  for (let c = 0; c < m; c++) {
    // forward: L y = b
    for (let i = 0; i < n; i++) {
      let s = x[i * m + c];
      for (let k = 0; k < i; k++) s -= l[i * n + k] * x[k * m + c];
      x[i * m + c] = s / l[i * n + i];
    }
    // backward: Lᵀ x = y
    for (let i = n - 1; i >= 0; i--) {
      let s = x[i * m + c];
      for (let k = i + 1; k < n; k++) s -= l[k * n + i] * x[k * m + c];
      x[i * m + c] = s / l[i * n + i];
    }
  }
  return X;
}

/** Solve A X = B for symmetric positive-definite A. Null if A is not SPD. */
export function solveSPD(A: Matrix, B: Matrix): Matrix | null {
  const L = cholesky(A);
  return L ? choleskySolve(L, B) : null;
}

/** Inverse of a symmetric positive-definite matrix. Null if A is not SPD. */
export function invertSPD(A: Matrix): Matrix | null {
  return solveSPD(A, Matrix.identity(A.rows));
}

/**
 * Solve A X = B for a general square A by LU decomposition with partial
 * pivoting. Returns null if A is singular to working precision.
 */
export function solve(A: Matrix, B: Matrix): Matrix | null {
  assertShape(A.rows === A.cols && A.rows === B.rows, 'solve');
  const n = A.rows,
    m = B.cols;
  const lu = A.data.slice();
  const X = B.clone();
  const x = X.data;
  for (let k = 0; k < n; k++) {
    let pivot = k,
      best = Math.abs(lu[k * n + k]);
    for (let i = k + 1; i < n; i++) {
      const v = Math.abs(lu[i * n + k]);
      if (v > best) {
        best = v;
        pivot = i;
      }
    }
    if (!(best > 1e-300)) return null;
    if (pivot !== k) {
      for (let j = 0; j < n; j++) {
        const t = lu[k * n + j];
        lu[k * n + j] = lu[pivot * n + j];
        lu[pivot * n + j] = t;
      }
      for (let j = 0; j < m; j++) {
        const t = x[k * m + j];
        x[k * m + j] = x[pivot * m + j];
        x[pivot * m + j] = t;
      }
    }
    const inv = 1 / lu[k * n + k];
    for (let i = k + 1; i < n; i++) {
      const f = lu[i * n + k] * inv;
      if (f === 0) continue;
      for (let j = k + 1; j < n; j++) lu[i * n + j] -= f * lu[k * n + j];
      for (let j = 0; j < m; j++) x[i * m + j] -= f * x[k * m + j];
    }
  }
  for (let i = n - 1; i >= 0; i--) {
    const inv = 1 / lu[i * n + i];
    for (let j = 0; j < m; j++) {
      let s = x[i * m + j];
      for (let k = i + 1; k < n; k++) s -= lu[i * n + k] * x[k * m + j];
      x[i * m + j] = s * inv;
    }
  }
  return X;
}

/**
 * Householder QR, in place. A (m×n) is overwritten by R: upper triangular in
 * its first min(m, n) rows, zero below. Each matrix in `carry` (m rows) is
 * overwritten by Qᵀ times itself, so that afterwards
 *
 *     R x = Qᵀ b      is the triangular system for    min ‖A x − b‖
 *
 * and the rows of Qᵀ b below row n are the part of b outside the range of A.
 * That second fact is what the Kalman update uses to project a measurement
 * onto the left null space of a Jacobian without forming Q.
 */
export function householderQR(A: Matrix, carry: Matrix[] = []): void {
  const m = A.rows,
    n = A.cols,
    a = A.data;
  for (const C of carry) assertShape(C.rows === m, 'householderQR carry');
  const steps = Math.min(m - 1, n);
  const v = new Float64Array(m);
  for (let k = 0; k < steps; k++) {
    let norm2 = 0;
    for (let i = k; i < m; i++) norm2 += a[i * n + k] * a[i * n + k];
    if (norm2 === 0) continue;
    const akk = a[k * n + k];
    const alpha = akk > 0 ? -Math.sqrt(norm2) : Math.sqrt(norm2);
    // v = x − alpha e1; vᵀv = 2 (norm2 − alpha akk)
    for (let i = k; i < m; i++) v[i] = a[i * n + k];
    v[k] -= alpha;
    const vtv = 2 * (norm2 - alpha * akk);
    if (vtv === 0) continue;
    const beta = 2 / vtv;
    for (let j = k + 1; j < n; j++) {
      let s = 0;
      for (let i = k; i < m; i++) s += v[i] * a[i * n + j];
      s *= beta;
      if (s === 0) continue;
      for (let i = k; i < m; i++) a[i * n + j] -= s * v[i];
    }
    a[k * n + k] = alpha;
    for (let i = k + 1; i < m; i++) a[i * n + k] = 0;
    for (const C of carry) {
      const c = C.data,
        p = C.cols;
      for (let j = 0; j < p; j++) {
        let s = 0;
        for (let i = k; i < m; i++) s += v[i] * c[i * p + j];
        s *= beta;
        if (s === 0) continue;
        for (let i = k; i < m; i++) c[i * p + j] -= s * v[i];
      }
    }
  }
}

/** Solve R X = B for upper-triangular R (uses the top-left n×n of R and top n rows of B). */
export function solveUpperTriangular(R: Matrix, B: Matrix): Matrix | null {
  const n = R.cols,
    m = B.cols;
  assertShape(R.rows >= n && B.rows >= n, 'solveUpperTriangular');
  const X = new Matrix(n, m);
  const r = R.data,
    b = B.data,
    x = X.data;
  for (let i = n - 1; i >= 0; i--) {
    const d = r[i * R.cols + i];
    if (!(Math.abs(d) > 1e-300)) return null;
    for (let j = 0; j < m; j++) {
      let s = b[i * m + j];
      for (let k = i + 1; k < n; k++) s -= r[i * R.cols + k] * x[k * m + j];
      x[i * m + j] = s / d;
    }
  }
  return X;
}

/** Least-squares solution of A x ≈ b by QR. Null if A is rank deficient. */
export function leastSquares(A: Matrix, B: Matrix): Matrix | null {
  assertShape(A.rows >= A.cols && A.rows === B.rows, 'leastSquares');
  const R = A.clone();
  const QtB = B.clone();
  householderQR(R, [QtB]);
  return solveUpperTriangular(R, QtB);
}

/**
 * Eigen-decomposition of a symmetric matrix by cyclic Jacobi rotations.
 * Returns eigenvalues in ascending order and the matching unit eigenvectors as
 * the columns of `vectors`. Meant for small matrices (covariances, 3×3 fits).
 */
export function eigenSymmetric(A: Matrix): { values: Float64Array; vectors: Matrix } {
  assertShape(A.rows === A.cols, 'eigenSymmetric');
  const n = A.rows;
  const a = A.data.slice();
  const V = Matrix.identity(n);
  const v = V.data;
  for (let sweep = 0; sweep < 64; sweep++) {
    let off = 0;
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) off += a[i * n + j] * a[i * n + j];
    if (off < 1e-30) break;
    for (let p = 0; p < n; p++) {
      for (let q = p + 1; q < n; q++) {
        const apq = a[p * n + q];
        if (Math.abs(apq) < 1e-300) continue;
        const theta = (a[q * n + q] - a[p * n + p]) / (2 * apq);
        const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1);
        const s = t * c;
        for (let k = 0; k < n; k++) {
          const akp = a[k * n + p],
            akq = a[k * n + q];
          a[k * n + p] = c * akp - s * akq;
          a[k * n + q] = s * akp + c * akq;
        }
        for (let k = 0; k < n; k++) {
          const apk = a[p * n + k],
            aqk = a[q * n + k];
          a[p * n + k] = c * apk - s * aqk;
          a[q * n + k] = s * apk + c * aqk;
        }
        for (let k = 0; k < n; k++) {
          const vkp = v[k * n + p],
            vkq = v[k * n + q];
          v[k * n + p] = c * vkp - s * vkq;
          v[k * n + q] = s * vkp + c * vkq;
        }
      }
    }
  }
  const order = Array.from({ length: n }, (_, i) => i).sort((i, j) => a[i * n + i] - a[j * n + j]);
  const values = new Float64Array(n);
  const vectors = new Matrix(n, n);
  for (let c = 0; c < n; c++) {
    const src = order[c];
    values[c] = a[src * n + src];
    for (let r = 0; r < n; r++) vectors.data[r * n + c] = v[r * n + src];
  }
  return { values, vectors };
}
