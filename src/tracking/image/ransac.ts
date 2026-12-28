/**
 * Rejecting wrong matches between two views from one moving camera.
 *
 * Whatever the scene, a static point seen from two positions obeys the
 * epipolar constraint: its two bearings and the line between the two camera
 * positions lie in one plane. Matches that do not obey it are wrong, or belong
 * to something that moved. The camera's motion is not known here, so it is
 * found by RANSAC (Fischler & Bolles 1981): guess the motion from a minimal
 * random sample of matches, count the matches that agree, keep the best.
 *
 * Two estimators are provided.
 *
 * `twoPoint`: when the rotation between the views is known (a headset has a
 * gyroscope), only the direction of translation is unknown, and two matches
 * determine it. This is the idea of Troiani, Martinelli, Laugier & Scaramuzza,
 * "2-Point-based Outlier Rejection for Camera-IMU Systems with applications
 * to Micro Aerial Vehicles" (ICRA 2014). A two-point sample is far more often
 * free of outliers than a five- or eight-point one, so few iterations are
 * needed. The formulation here is our own: with the rotation removed, each
 * match gives the normal n = f₁ × f₂ of its epipolar plane, the translation
 * is perpendicular to every normal, so two matches give t ∝ n₁ × n₂; a
 * positive-depth test then fixes the sign of t and rejects matches that move
 * the wrong way along their epipolar line.
 *
 * `eightPoint`: when the rotation is not known, the 3×3 matrix E of the
 * constraint f₂ᵀ E f₁ = 0 is found linearly from eight matches
 * (Longuet-Higgins 1981). The matrix is used only to separate inliers from
 * outliers, so the constraints that make it a true essential matrix are not
 * enforced.
 *
 * Errors are angles between a bearing and an epipolar plane, so the tests
 * work for any lens.
 */

import { Matrix, linalg, v3, type Rng, type Vec3 } from '../../math/index.js';

export interface RansacOptions {
  /**
   * Largest angular distance, radians, of a bearing from its epipolar plane
   * for the match to count as agreeing. A pixel or two, converted to an
   * angle.
   */
  threshold: number;
  /** Upper limit on the number of random samples. */
  maxIterations: number;
  /** Stop once a sample free of outliers has been drawn with this probability. */
  confidence: number;
  /**
   * `twoPoint` only. A translation is believed only if at least this many
   * matches with measurable parallax agree with it (and at least half of all
   * that have parallax).
   */
  minSupport: number;
  /**
   * `twoPoint` only. When no translation is believed, matches whose
   * rotation-compensated displacement is below `parallaxSlack × threshold`
   * are kept anyway: a few near points start to show parallax before a
   * translation can be confirmed.
   */
  parallaxSlack: number;
}

export const DEFAULT_RANSAC_OPTIONS: RansacOptions = {
  threshold: 0.005,
  maxIterations: 100,
  confidence: 0.99,
  minSupport: 5,
  parallaxSlack: 3,
};

export type TwoPointModel =
  /** Fewer than two matches: nothing could be tested, everything is kept. */
  | 'untested'
  /** The views differ by the known rotation only, as far as the matches can tell. */
  | 'rotation-only'
  /** A translation direction was found. */
  | 'translation';

export interface TwoPointResult {
  model: TwoPointModel;
  inlierCount: number;
  /**
   * Unit direction from the first camera position to the second, in the first
   * camera's frame. Meaningful only when `model` is 'translation'.
   */
  translation: Vec3;
}

export interface EightPointResult {
  /** False when there were too few matches to test; everything is kept. */
  tested: boolean;
  inlierCount: number;
  /** The matrix of f₂ᵀ E f₁ = 0, row-major, unit Frobenius norm. Meaningful only when `tested`. */
  matrix: Float64Array;
}

/** Fewest matches for which the eight-point test says anything. */
const EIGHT_POINT_MIN_MATCHES = 12;

/**
 * Holds the working memory of both tests so that running them every frame
 * allocates (almost) nothing. One instance can serve any number of cameras.
 */
export class EpipolarRansac {
  private normals = new Float64Array(0);
  private moving = new Int32Array(0);
  private bestFlags = new Uint8Array(0);
  private readonly t = v3.vec3();
  private readonly bestT = v3.vec3();
  private readonly twoPointResult: TwoPointResult = {
    model: 'untested',
    inlierCount: 0,
    translation: v3.vec3(),
  };

  private order = new Int32Array(0);
  private readonly system = new Float64Array(8 * 9);
  private readonly columns = new Int32Array(9);
  private readonly e = new Float64Array(9);
  private readonly bestE = new Float64Array(9);
  private readonly eightPointResult: EightPointResult = {
    tested: false,
    inlierCount: 0,
    matrix: new Float64Array(9),
  };

  private reserve(count: number): void {
    if (this.moving.length >= count) return;
    const n = Math.max(count, 2 * this.moving.length, 64);
    this.normals = new Float64Array(3 * n);
    this.moving = new Int32Array(n);
    this.bestFlags = new Uint8Array(n);
    this.order = new Int32Array(n);
  }

  /**
   * Outlier rejection with a known rotation.
   *
   * @param count number of matches
   * @param first bearing of each match in the first view: 3 numbers per match, unit vectors
   * @param second bearing of each match in the second view, already rotated
   *   into the first view's frame by the known rotation
   * @param inliers receives 1 for matches to keep and 0 for matches to reject
   * @returns the model that was accepted; the object is reused by the next call
   */
  twoPoint(
    count: number,
    first: ArrayLike<number>,
    second: ArrayLike<number>,
    inliers: Uint8Array,
    rng: Rng,
    options: RansacOptions = DEFAULT_RANSAC_OPTIONS,
  ): TwoPointResult {
    const result = this.twoPointResult;
    result.model = 'untested';
    result.inlierCount = count;
    if (count < 2) {
      for (let i = 0; i < count; i++) inliers[i] = 1;
      return result;
    }
    this.reserve(count);
    const normals = this.normals;
    const moving = this.moving;
    const threshold = options.threshold;

    // The normal of each match's epipolar plane. Its length is the sine of the
    // angle the bearing moved by once the rotation is removed: the parallax.
    let movingCount = 0;
    for (let i = 0; i < count; i++) {
      const ax = first[3 * i],
        ay = first[3 * i + 1],
        az = first[3 * i + 2];
      const bx = second[3 * i],
        by = second[3 * i + 1],
        bz = second[3 * i + 2];
      const nx = ay * bz - az * by;
      const ny = az * bx - ax * bz;
      const nz = ax * by - ay * bx;
      normals[3 * i] = nx;
      normals[3 * i + 1] = ny;
      normals[3 * i + 2] = nz;
      // A match that did not move is consistent with any translation (a far
      // point), so it is always kept; the rest decide the translation.
      if (nx * nx + ny * ny + nz * nz < threshold * threshold) inliers[i] = 1;
      else {
        inliers[i] = 0;
        moving[movingCount++] = i;
      }
    }
    const staticCount = count - movingCount;
    result.model = 'rotation-only';
    result.inlierCount = staticCount;
    if (movingCount === 0) return result;

    // RANSAC over the matches that have parallax.
    const t = this.t;
    const bestT = this.bestT;
    let best = 0;
    if (movingCount >= 2) {
      let iterations = options.maxIterations;
      for (let it = 0; it < iterations; it++) {
        const a = moving[rng.int(movingCount)];
        let pick = rng.int(movingCount - 1);
        if (moving[pick] === a) pick = movingCount - 1;
        const b = moving[pick];
        if (!this.translationFromPair(first, a, b)) continue;
        const support = this.countSupport(first, movingCount, threshold, t, null);
        if (support > best) {
          best = support;
          v3.copy(t, bestT);
          // Enough samples to have drawn two inliers with the asked confidence?
          const w = best / movingCount;
          const pBad = 1 - w * w;
          const needed =
            pBad <= 1e-12 ? 1 : Math.ceil(Math.log(1 - options.confidence) / Math.log(pBad));
          if (needed < iterations) iterations = Math.max(needed, it + 1);
        }
      }
    }

    const required = Math.max(options.minSupport, Math.ceil(0.5 * movingCount));
    if (best >= required) {
      // Polish the direction on everything that agrees with it, then decide.
      const flags = this.bestFlags;
      this.countSupport(first, movingCount, threshold, bestT, flags);
      if (this.refineTranslation(first, movingCount, flags, bestT, t)) {
        const refined = this.countSupport(first, movingCount, threshold, t, null);
        if (refined >= best) {
          best = refined;
          v3.copy(t, bestT);
        }
      }
      this.countSupport(first, movingCount, threshold, bestT, flags);
      for (let k = 0; k < movingCount; k++) inliers[moving[k]] = flags[k];
      result.model = 'translation';
      result.inlierCount = staticCount + best;
      v3.copy(bestT, result.translation);
      return result;
    }

    // No believable translation: keep what moved only a little.
    const slack = options.parallaxSlack * threshold;
    let kept = 0;
    for (let k = 0; k < movingCount; k++) {
      const i = moving[k];
      const nx = normals[3 * i],
        ny = normals[3 * i + 1],
        nz = normals[3 * i + 2];
      if (nx * nx + ny * ny + nz * nz < slack * slack) {
        inliers[i] = 1;
        kept++;
      }
    }
    result.inlierCount = staticCount + kept;
    return result;
  }

  /**
   * The translation direction implied by matches a and b, written to `this.t`.
   * False when the two do not determine one, or disagree about its sign.
   */
  private translationFromPair(first: ArrayLike<number>, a: number, b: number): boolean {
    const n = this.normals;
    const ax = n[3 * a],
      ay = n[3 * a + 1],
      az = n[3 * a + 2];
    const bx = n[3 * b],
      by = n[3 * b + 1],
      bz = n[3 * b + 2];
    // t is perpendicular to both normals.
    let tx = ay * bz - az * by;
    let ty = az * bx - ax * bz;
    let tz = ax * by - ay * bx;
    const len2 = tx * tx + ty * ty + tz * tz;
    const scale2 = (ax * ax + ay * ay + az * az) * (bx * bx + by * by + bz * bz);
    // Nearly parallel normals: both matches lie in one epipolar plane and say nothing more.
    if (!(len2 > 1e-4 * scale2)) return false;
    const inv = 1 / Math.sqrt(len2);
    tx *= inv;
    ty *= inv;
    tz *= inv;
    // A point at positive depth moves away from the direction of travel:
    // n is along t × f₁, not against it. That fixes the sign of t.
    const sa = cheirality(first, a, tx, ty, tz, ax, ay, az);
    const sb = cheirality(first, b, tx, ty, tz, bx, by, bz);
    if (sa * sb <= 0) return false;
    if (sa < 0) {
      tx = -tx;
      ty = -ty;
      tz = -tz;
    }
    this.t[0] = tx;
    this.t[1] = ty;
    this.t[2] = tz;
    return true;
  }

  /**
   * Count the matches with parallax that agree with translation direction t:
   * the second bearing is within the threshold of the epipolar plane of the
   * first, and on the positive-depth side. Optionally records which.
   */
  private countSupport(
    first: ArrayLike<number>,
    movingCount: number,
    threshold: number,
    t: Vec3,
    flags: Uint8Array | null,
  ): number {
    const n = this.normals;
    const moving = this.moving;
    const tx = t[0],
      ty = t[1],
      tz = t[2];
    const th2 = threshold * threshold;
    let support = 0;
    for (let k = 0; k < movingCount; k++) {
      const i = moving[k];
      const fx = first[3 * i],
        fy = first[3 * i + 1],
        fz = first[3 * i + 2];
      // m = t × f₁, the normal the epipolar plane should have.
      const mx = ty * fz - tz * fy;
      const my = tz * fx - tx * fz;
      const mz = tx * fy - ty * fx;
      const m2 = mx * mx + my * my + mz * mz;
      const nx = n[3 * i],
        ny = n[3 * i + 1],
        nz = n[3 * i + 2];
      let ok: boolean;
      if (m2 < 1e-8) {
        // Looking straight along the direction of travel: any radial motion fits.
        ok = true;
      } else {
        // f₂ · m = t · n: the out-of-plane part of the second bearing.
        const out = tx * nx + ty * ny + tz * nz;
        ok = out * out <= th2 * m2 && nx * mx + ny * my + nz * mz > 0;
      }
      if (ok) support++;
      if (flags) flags[k] = ok ? 1 : 0;
    }
    return support;
  }

  /**
   * Least-squares translation over the flagged matches: the unit t minimising
   * Σ (t · nᵢ)² / |t × fᵢ|², with the weights taken at the current estimate.
   * Written to `out`. False if the fit is degenerate.
   */
  private refineTranslation(
    first: ArrayLike<number>,
    movingCount: number,
    flags: Uint8Array,
    current: Vec3,
    out: Vec3,
  ): boolean {
    const n = this.normals;
    const moving = this.moving;
    const tx = current[0],
      ty = current[1],
      tz = current[2];
    let xx = 0,
      xy = 0,
      xz = 0,
      yy = 0,
      yz = 0,
      zz = 0;
    let used = 0;
    for (let k = 0; k < movingCount; k++) {
      if (flags[k] === 0) continue;
      const i = moving[k];
      const fx = first[3 * i],
        fy = first[3 * i + 1],
        fz = first[3 * i + 2];
      const mx = ty * fz - tz * fy;
      const my = tz * fx - tx * fz;
      const mz = tx * fy - ty * fx;
      const m2 = mx * mx + my * my + mz * mz;
      if (m2 < 1e-8) continue;
      const w = 1 / m2;
      const nx = n[3 * i],
        ny = n[3 * i + 1],
        nz = n[3 * i + 2];
      xx += w * nx * nx;
      xy += w * nx * ny;
      xz += w * nx * nz;
      yy += w * ny * ny;
      yz += w * ny * nz;
      zz += w * nz * nz;
      used++;
    }
    if (used < 3) return false;
    const eig = linalg.eigenSymmetric(
      new Matrix(3, 3, new Float64Array([xx, xy, xz, xy, yy, yz, xz, yz, zz])),
    );
    // The eigenvector of the smallest eigenvalue; keep the side `current` is on.
    let ox = eig.vectors.data[0],
      oy = eig.vectors.data[3],
      oz = eig.vectors.data[6];
    if (ox * tx + oy * ty + oz * tz < 0) {
      ox = -ox;
      oy = -oy;
      oz = -oz;
    }
    const len = Math.hypot(ox, oy, oz);
    if (!(len > 0)) return false;
    out[0] = ox / len;
    out[1] = oy / len;
    out[2] = oz / len;
    return true;
  }

  /**
   * Outlier rejection without a known rotation: RANSAC on the linear
   * eight-point estimate of the epipolar constraint.
   *
   * @param first bearing of each match in the first view (3 per match, unit)
   * @param second bearing of each match in the second view, in that view's own frame
   * @param inliers receives 1 for matches to keep and 0 for matches to reject
   * @returns the object is reused by the next call
   */
  eightPoint(
    count: number,
    first: ArrayLike<number>,
    second: ArrayLike<number>,
    inliers: Uint8Array,
    rng: Rng,
    options: RansacOptions = DEFAULT_RANSAC_OPTIONS,
  ): EightPointResult {
    const result = this.eightPointResult;
    result.tested = false;
    result.inlierCount = count;
    if (count < EIGHT_POINT_MIN_MATCHES) {
      for (let i = 0; i < count; i++) inliers[i] = 1;
      return result;
    }
    this.reserve(count);
    const order = this.order;
    for (let i = 0; i < count; i++) order[i] = i;
    const system = this.system;
    const e = this.e;
    const bestE = this.bestE;
    const threshold = options.threshold;
    let best = -1;
    let iterations = options.maxIterations;
    for (let it = 0; it < iterations; it++) {
      // Eight distinct matches: the first steps of a shuffle.
      for (let k = 0; k < 8; k++) {
        const j = k + rng.int(count - k);
        const swap = order[k];
        order[k] = order[j];
        order[j] = swap;
        fillConstraintRow(system, 9 * k, first, second, order[k]);
      }
      if (!nullVector(system, 8, this.columns, e)) continue;
      const support = countEpipolarInliers(count, first, second, e, threshold, null);
      if (support > best) {
        best = support;
        bestE.set(e);
        const w = best / count;
        const pBad = 1 - Math.pow(w, 8);
        const needed =
          pBad <= 1e-12 ? 1 : Math.ceil(Math.log(1 - options.confidence) / Math.log(pBad));
        if (needed < iterations) iterations = Math.max(needed, it + 1);
      }
    }
    if (best < 0) {
      // Every sample was degenerate; nothing can be said.
      for (let i = 0; i < count; i++) inliers[i] = 1;
      return result;
    }

    // Refit on everything that agrees, and keep the refit if it explains at least as much.
    countEpipolarInliers(count, first, second, bestE, threshold, inliers);
    if (best >= 9 && fitEpipolarMatrix(count, first, second, inliers, e)) {
      const refined = countEpipolarInliers(count, first, second, e, threshold, null);
      if (refined >= best) {
        best = refined;
        bestE.set(e);
      }
    }
    countEpipolarInliers(count, first, second, bestE, threshold, inliers);
    result.tested = true;
    result.inlierCount = best;
    result.matrix.set(bestE);
    return result;
  }
}

/** Sign of n · (t × f): positive when the match moves the way a point at positive depth does. */
function cheirality(
  first: ArrayLike<number>,
  i: number,
  tx: number,
  ty: number,
  tz: number,
  nx: number,
  ny: number,
  nz: number,
): number {
  const fx = first[3 * i],
    fy = first[3 * i + 1],
    fz = first[3 * i + 2];
  return nx * (ty * fz - tz * fy) + ny * (tz * fx - tx * fz) + nz * (tx * fy - ty * fx);
}

/** One row of the linear system for E: the products f₂ᵣ f₁꜀, so that row · vec(E) = f₂ᵀ E f₁. */
function fillConstraintRow(
  system: Float64Array,
  offset: number,
  first: ArrayLike<number>,
  second: ArrayLike<number>,
  i: number,
): void {
  const ax = first[3 * i],
    ay = first[3 * i + 1],
    az = first[3 * i + 2];
  const bx = second[3 * i],
    by = second[3 * i + 1],
    bz = second[3 * i + 2];
  system[offset] = bx * ax;
  system[offset + 1] = bx * ay;
  system[offset + 2] = bx * az;
  system[offset + 3] = by * ax;
  system[offset + 4] = by * ay;
  system[offset + 5] = by * az;
  system[offset + 6] = bz * ax;
  system[offset + 7] = bz * ay;
  system[offset + 8] = bz * az;
}

/**
 * A unit vector x with A x = 0, for a `rows × 9` matrix with fewer than nine
 * rows, by Gauss–Jordan elimination with complete pivoting. `a` is destroyed.
 * When the rows are dependent the null space has several dimensions and one
 * member of it is returned. False only if A is all zeros or not finite.
 */
function nullVector(a: Float64Array, rows: number, columns: Int32Array, x: Float64Array): boolean {
  const n = 9;
  for (let c = 0; c < n; c++) columns[c] = c;
  let largest = 0;
  for (let i = 0; i < rows * n; i++) {
    const v = Math.abs(a[i]);
    if (v > largest) largest = v;
  }
  if (!(largest > 0) || !Number.isFinite(largest)) return false;
  const tiny = 1e-12 * largest;
  let rank = 0;
  for (; rank < rows; rank++) {
    // Largest remaining entry becomes the pivot.
    let pr = rank;
    let pc = rank;
    let pv = 0;
    for (let r = rank; r < rows; r++) {
      for (let c = rank; c < n; c++) {
        const v = Math.abs(a[r * n + c]);
        if (v > pv) {
          pv = v;
          pr = r;
          pc = c;
        }
      }
    }
    if (!(pv > tiny)) break;
    if (pr !== rank) {
      for (let c = 0; c < n; c++) {
        const swap = a[rank * n + c];
        a[rank * n + c] = a[pr * n + c];
        a[pr * n + c] = swap;
      }
    }
    if (pc !== rank) {
      for (let r = 0; r < rows; r++) {
        const swap = a[r * n + rank];
        a[r * n + rank] = a[r * n + pc];
        a[r * n + pc] = swap;
      }
      const swap = columns[rank];
      columns[rank] = columns[pc];
      columns[pc] = swap;
    }
    const inv = 1 / a[rank * n + rank];
    for (let c = rank; c < n; c++) a[rank * n + c] *= inv;
    for (let r = 0; r < rows; r++) {
      if (r === rank) continue;
      const factor = a[r * n + rank];
      if (factor === 0) continue;
      for (let c = rank; c < n; c++) a[r * n + c] -= factor * a[rank * n + c];
    }
  }
  // Column `rank` (in pivoted order) is free: set it to 1, the other free ones to 0.
  let norm2 = 1;
  x.fill(0);
  x[columns[rank]] = 1;
  for (let r = 0; r < rank; r++) {
    const v = -a[r * n + rank];
    x[columns[r]] = v;
    norm2 += v * v;
  }
  const inv = 1 / Math.sqrt(norm2);
  for (let c = 0; c < n; c++) x[c] *= inv;
  return true;
}

/**
 * Count the matches within `threshold` of the epipolar constraint f₂ᵀ E f₁ = 0:
 * the second bearing within that angle of the plane with normal E f₁, and the
 * first within it of the plane with normal Eᵀ f₂. Optionally records which.
 */
function countEpipolarInliers(
  count: number,
  first: ArrayLike<number>,
  second: ArrayLike<number>,
  e: Float64Array,
  threshold: number,
  flags: Uint8Array | null,
): number {
  const e0 = e[0],
    e1 = e[1],
    e2 = e[2],
    e3 = e[3],
    e4 = e[4],
    e5 = e[5],
    e6 = e[6],
    e7 = e[7],
    e8 = e[8];
  const th2 = threshold * threshold;
  let support = 0;
  for (let i = 0; i < count; i++) {
    const ax = first[3 * i],
      ay = first[3 * i + 1],
      az = first[3 * i + 2];
    const bx = second[3 * i],
      by = second[3 * i + 1],
      bz = second[3 * i + 2];
    // l₂ = E f₁ and l₁ = Eᵀ f₂.
    const px = e0 * ax + e1 * ay + e2 * az;
    const py = e3 * ax + e4 * ay + e5 * az;
    const pz = e6 * ax + e7 * ay + e8 * az;
    const qx = e0 * bx + e3 * by + e6 * bz;
    const qy = e1 * bx + e4 * by + e7 * bz;
    const qz = e2 * bx + e5 * by + e8 * bz;
    const s = bx * px + by * py + bz * pz;
    const p2 = px * px + py * py + pz * pz;
    const q2 = qx * qx + qy * qy + qz * qz;
    const ok = s * s <= th2 * (p2 < q2 ? p2 : q2);
    if (ok) support++;
    if (flags) flags[i] = ok ? 1 : 0;
  }
  return support;
}

/** Least-squares E over the flagged matches: the smallest eigenvector of AᵀA. */
function fitEpipolarMatrix(
  count: number,
  first: ArrayLike<number>,
  second: ArrayLike<number>,
  flags: Uint8Array,
  out: Float64Array,
): boolean {
  const ata = new Matrix(9, 9);
  const row = new Float64Array(9);
  let used = 0;
  for (let i = 0; i < count; i++) {
    if (flags[i] === 0) continue;
    fillConstraintRow(row, 0, first, second, i);
    for (let r = 0; r < 9; r++) {
      const v = row[r];
      for (let c = r; c < 9; c++) ata.data[r * 9 + c] += v * row[c];
    }
    used++;
  }
  if (used < 9) return false;
  for (let r = 0; r < 9; r++) for (let c = 0; c < r; c++) ata.data[r * 9 + c] = ata.data[c * 9 + r];
  const eig = linalg.eigenSymmetric(ata);
  let norm2 = 0;
  for (let k = 0; k < 9; k++) {
    out[k] = eig.vectors.data[k * 9];
    norm2 += out[k] * out[k];
  }
  if (!(norm2 > 0) || !Number.isFinite(norm2)) return false;
  const inv = 1 / Math.sqrt(norm2);
  for (let k = 0; k < 9; k++) out[k] *= inv;
  return true;
}
