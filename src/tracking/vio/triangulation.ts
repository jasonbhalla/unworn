/**
 * Triangulation: the position of a feature from its observations in several
 * cameras whose poses are known.
 *
 * Two stages, as in the appendix of Mourikis and Roumeliotis (ICRA 2007):
 *
 * 1. A linear start. Each observation is a ray; the point nearest to all the
 *    rays solves a 3×3 system. If the rays are close to parallel the system is
 *    singular, the feature has no measurable depth, and it is refused.
 *
 * 2. Gauss–Newton refinement (with Levenberg–Marquardt damping) of the
 *    reprojection error, parametrised by inverse depth in the frame of the
 *    first camera that saw the feature: the point is (α, β, −1) / ρ there.
 *    In that parametrisation the projection into every other camera is
 *    h = R (α, β, −1)ᵀ + ρ t, close to linear in the unknowns even when the
 *    depth is poorly known, which is what makes the iteration well behaved.
 *
 * Observations are in normalised image coordinates (x = X/−Z to the right,
 * y = −Y/−Z down), each with a 2×2 whitening matrix W that turns a residual
 * into units of its own standard deviation.
 */

import type { Vec3 } from '../../math/index.js';
import type { VioTriangulationOptions } from './types.js';

export const TriangulationStatus = {
  Ok: 0,
  /** Rays too close to parallel to fix a depth. */
  LowParallax: 1,
  /** The estimate fell behind a camera that observed it. */
  Behind: 2,
  /** Nearer or further than the configured limits. */
  DepthRange: 3,
  /** The inverse depth is too uncertain. */
  IllConditioned: 4,
  /** The refinement did not settle. */
  NotConverged: 5,
} as const;
export type TriangulationStatus = (typeof TriangulationStatus)[keyof typeof TriangulationStatus];

/**
 * Camera poses and measurements for one feature. The arrays are shared
 * workspaces: observation i uses the camera pose with index `poseIndex[i]`,
 * that is `rotations[9 * poseIndex[i] ...]` (localFromCamera, row-major) and
 * `positions[3 * poseIndex[i] ...]` (the camera centre in local).
 */
export interface TriangulationInput {
  count: number;
  poseIndex: Int32Array;
  rotations: Float64Array;
  positions: Float64Array;
  /** Normalised image coordinates, two per observation. */
  xy: Float64Array;
  /** Whitening matrices, four per observation, row-major. */
  whitening: Float64Array;
}

/** Reusable workspace and result of a triangulation. */
export class Triangulator {
  /** The feature in the local frame. Valid when the status is Ok. */
  readonly point = new Float64Array(3) as Vec3;
  /** Inverse depth in the anchor camera, 1/m. */
  inverseDepth = 0;
  /** One-sigma uncertainty of the inverse depth, 1/m. */
  inverseDepthSigma = 0;
  /** Sum of squared whitened residuals at the solution. */
  cost = 0;
  iterations = 0;

  private readonly options: VioTriangulationOptions;
  /** Per observation: rotation anchor→camera (9) and translation (3). */
  private rel: Float64Array;
  private readonly jtj = new Float64Array(9);
  private readonly jte = new Float64Array(3);
  private readonly inv = new Float64Array(9);

  constructor(options: VioTriangulationOptions, maxObservations: number) {
    this.options = options;
    this.rel = new Float64Array(12 * maxObservations);
  }

  solve(input: TriangulationInput): TriangulationStatus {
    const { count, poseIndex, rotations, positions, xy } = input;
    const opt = this.options;
    if (this.rel.length < 12 * count) this.rel = new Float64Array(12 * count);

    // --- Linear start: minimise Σ |(I − d dᵀ)(f − c)|² over rays (c, d). ---
    let a00 = 0,
      a01 = 0,
      a02 = 0,
      a11 = 0,
      a12 = 0,
      a22 = 0;
    let b0 = 0,
      b1 = 0,
      b2 = 0;
    for (let i = 0; i < count; i++) {
      const r = 9 * poseIndex[i];
      const c = 3 * poseIndex[i];
      // Ray direction in the camera frame is (x, −y, −1); rotate into local.
      const bx = xy[2 * i],
        by = -xy[2 * i + 1],
        bz = -1;
      let dx = rotations[r] * bx + rotations[r + 1] * by + rotations[r + 2] * bz;
      let dy = rotations[r + 3] * bx + rotations[r + 4] * by + rotations[r + 5] * bz;
      let dz = rotations[r + 6] * bx + rotations[r + 7] * by + rotations[r + 8] * bz;
      const n = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz);
      dx *= n;
      dy *= n;
      dz *= n;
      const m00 = 1 - dx * dx,
        m01 = -dx * dy,
        m02 = -dx * dz,
        m11 = 1 - dy * dy,
        m12 = -dy * dz,
        m22 = 1 - dz * dz;
      const cx = positions[c],
        cy = positions[c + 1],
        cz = positions[c + 2];
      a00 += m00;
      a01 += m01;
      a02 += m02;
      a11 += m11;
      a12 += m12;
      a22 += m22;
      b0 += m00 * cx + m01 * cy + m02 * cz;
      b1 += m01 * cx + m11 * cy + m12 * cz;
      b2 += m02 * cx + m12 * cy + m22 * cz;
    }
    // For two rays at angle φ the smallest eigenvalue of A is 1 − cos φ ≈ φ²/2;
    // 2 √(λ_min / n) is the spread of the rays as an angle.
    const smallest = smallestEigenvalue(a00, a01, a02, a11, a12, a22);
    const parallax = 2 * Math.sqrt(Math.max(0, smallest) / count);
    if (!(parallax >= opt.minParallax)) return TriangulationStatus.LowParallax;
    const A = a11 * a22 - a12 * a12,
      B = a02 * a12 - a01 * a22,
      C = a01 * a12 - a02 * a11;
    const det = a00 * A + a01 * B + a02 * C;
    if (!(Math.abs(det) > 1e-300)) return TriangulationStatus.LowParallax;
    const fx = (A * b0 + B * b1 + C * b2) / det;
    const fy = (B * b0 + (a00 * a22 - a02 * a02) * b1 + (a01 * a02 - a00 * a12) * b2) / det;
    const fz = (C * b0 + (a01 * a02 - a00 * a12) * b1 + (a00 * a11 - a01 * a01) * b2) / det;

    // --- The anchor camera and every other camera relative to it. ---
    const ar = 9 * poseIndex[0];
    const ac = 3 * poseIndex[0];
    const rel = this.rel;
    for (let i = 0; i < count; i++) {
      const r = 9 * poseIndex[i];
      const c = 3 * poseIndex[i];
      const o = 12 * i;
      // R_ia = R_iᵀ R_a (camera i from anchor), t_ia = R_iᵀ (c_a − c_i).
      for (let row = 0; row < 3; row++) {
        for (let col = 0; col < 3; col++) {
          rel[o + 3 * row + col] =
            rotations[r + row] * rotations[ar + col] +
            rotations[r + 3 + row] * rotations[ar + 3 + col] +
            rotations[r + 6 + row] * rotations[ar + 6 + col];
        }
        rel[o + 9 + row] =
          rotations[r + row] * (positions[ac] - positions[c]) +
          rotations[r + 3 + row] * (positions[ac + 1] - positions[c + 1]) +
          rotations[r + 6 + row] * (positions[ac + 2] - positions[c + 2]);
      }
    }
    // The linear estimate in the anchor frame.
    const px = fx - positions[ac],
      py = fy - positions[ac + 1],
      pz = fz - positions[ac + 2];
    const xa = rotations[ar] * px + rotations[ar + 3] * py + rotations[ar + 6] * pz;
    const ya = rotations[ar + 1] * px + rotations[ar + 4] * py + rotations[ar + 7] * pz;
    const za = rotations[ar + 2] * px + rotations[ar + 5] * py + rotations[ar + 8] * pz;
    if (!(za < 0)) return TriangulationStatus.Behind;
    let alpha = xa / -za;
    let beta = ya / -za;
    let rho = 1 / -za;

    // --- Levenberg–Marquardt on (α, β, ρ). ---
    const { jtj, jte } = this;
    let cost = this.linearise(input, alpha, beta, rho);
    if (!Number.isFinite(cost)) return TriangulationStatus.Behind;
    let lambda = 1e-3;
    let converged = false;
    let iteration = 0;
    for (; iteration < opt.maxIterations && !converged; iteration++) {
      let improved = false;
      for (let attempt = 0; attempt < 8 && !improved; attempt++) {
        const d0 = jtj[0] * (1 + lambda),
          d1 = jtj[4] * (1 + lambda),
          d2 = jtj[8] * (1 + lambda);
        const m01 = jtj[1],
          m02 = jtj[2],
          m12 = jtj[5];
        const cA = d1 * d2 - m12 * m12,
          cB = m02 * m12 - m01 * d2,
          cC = m01 * m12 - m02 * d1;
        const dd = d0 * cA + m01 * cB + m02 * cC;
        if (!(Math.abs(dd) > 1e-300)) {
          lambda *= 10;
          continue;
        }
        const s0 = (cA * jte[0] + cB * jte[1] + cC * jte[2]) / dd;
        const s1 =
          (cB * jte[0] + (d0 * d2 - m02 * m02) * jte[1] + (m01 * m02 - d0 * m12) * jte[2]) / dd;
        const s2 =
          (cC * jte[0] + (m01 * m02 - d0 * m12) * jte[1] + (d0 * d1 - m01 * m01) * jte[2]) / dd;
        const trial = this.costAt(input, alpha + s0, beta + s1, rho + s2);
        if (trial <= cost) {
          const step = Math.sqrt(s0 * s0 + s1 * s1 + (s2 * s2) / (rho * rho + 1e-300));
          const decrease = cost - trial;
          alpha += s0;
          beta += s1;
          rho += s2;
          cost = this.linearise(input, alpha, beta, rho);
          lambda = Math.max(lambda * 0.1, 1e-12);
          improved = true;
          if (step < 1e-9 || decrease <= 1e-12 * (1 + cost)) converged = true;
        } else {
          lambda *= 10;
        }
      }
      if (!improved) {
        // No step lowers the cost: we are at a minimum to working precision.
        converged = true;
      }
    }
    this.iterations = iteration;
    this.cost = cost;
    this.inverseDepth = rho;
    if (!converged) return TriangulationStatus.NotConverged;
    if (!(rho > 0)) return TriangulationStatus.Behind;
    const depth = 1 / rho;
    if (!(depth >= opt.minDepth && depth <= opt.maxDepth)) return TriangulationStatus.DepthRange;
    // In front of every camera that saw it.
    for (let i = 0; i < count; i++) {
      const o = 12 * i;
      const hz = rel[o + 6] * alpha + rel[o + 7] * beta - rel[o + 8] + rho * rel[o + 11];
      if (!(hz < 0)) return TriangulationStatus.Behind;
    }
    // Uncertainty of the inverse depth from the inverse of JᵀJ.
    const inv = this.inv;
    if (!invertSymmetric3(jtj, inv)) return TriangulationStatus.IllConditioned;
    const variance = inv[8];
    if (!(variance >= 0)) return TriangulationStatus.IllConditioned;
    this.inverseDepthSigma = Math.sqrt(variance);
    if (!(this.inverseDepthSigma <= opt.maxRelativeDepthSigma * rho)) {
      return TriangulationStatus.IllConditioned;
    }
    // Back to the local frame: f = c_a + R_a (α, β, −1) / ρ.
    const ux = alpha * depth,
      uy = beta * depth,
      uz = -depth;
    this.point[0] =
      positions[ac] + rotations[ar] * ux + rotations[ar + 1] * uy + rotations[ar + 2] * uz;
    this.point[1] =
      positions[ac + 1] + rotations[ar + 3] * ux + rotations[ar + 4] * uy + rotations[ar + 5] * uz;
    this.point[2] =
      positions[ac + 2] + rotations[ar + 6] * ux + rotations[ar + 7] * uy + rotations[ar + 8] * uz;
    return TriangulationStatus.Ok;
  }

  /**
   * Residuals and their Jacobian at (α, β, ρ): fills JᵀJ and Jᵀe and returns
   * the cost Σ |e|². Infinity if the point is behind a camera.
   */
  private linearise(input: TriangulationInput, alpha: number, beta: number, rho: number): number {
    const { count, xy, whitening } = input;
    const rel = this.rel;
    const { jtj, jte } = this;
    jtj.fill(0);
    jte.fill(0);
    let cost = 0;
    for (let i = 0; i < count; i++) {
      const o = 12 * i;
      const hx = rel[o] * alpha + rel[o + 1] * beta - rel[o + 2] + rho * rel[o + 9];
      const hy = rel[o + 3] * alpha + rel[o + 4] * beta - rel[o + 5] + rho * rel[o + 10];
      const hz = rel[o + 6] * alpha + rel[o + 7] * beta - rel[o + 8] + rho * rel[o + 11];
      if (!(hz < 0)) return Infinity;
      const iz = 1 / hz;
      // Predicted normalised coordinates: (hx / −hz, −hy / −hz).
      const zx = -hx * iz,
        zy = hy * iz;
      const ex = xy[2 * i] - zx,
        ey = xy[2 * i + 1] - zy;
      const w = 4 * i;
      const w00 = whitening[w],
        w01 = whitening[w + 1],
        w10 = whitening[w + 2],
        w11 = whitening[w + 3];
      const e0 = w00 * ex + w01 * ey;
      const e1 = w10 * ex + w11 * ey;
      cost += e0 * e0 + e1 * e1;
      // d(zx, zy) / d(hx, hy, hz) = [−1/hz, 0, hx/hz²; 0, 1/hz, −hy/hz²].
      const a = -iz,
        c = hx * iz * iz,
        d = iz,
        f = -hy * iz * iz;
      // Columns of dh/d(α, β, ρ): R[:, 0], R[:, 1], t.
      for (let k = 0; k < 3; k++) {
        const gx = k === 2 ? rel[o + 9] : rel[o + k];
        const gy = k === 2 ? rel[o + 10] : rel[o + 3 + k];
        const gz = k === 2 ? rel[o + 11] : rel[o + 6 + k];
        const jx = a * gx + c * gz;
        const jy = d * gy + f * gz;
        J[2 * k] = w00 * jx + w01 * jy;
        J[2 * k + 1] = w10 * jx + w11 * jy;
      }
      for (let k = 0; k < 3; k++) {
        jte[k] += J[2 * k] * e0 + J[2 * k + 1] * e1;
        for (let l = k; l < 3; l++) {
          jtj[3 * k + l] += J[2 * k] * J[2 * l] + J[2 * k + 1] * J[2 * l + 1];
        }
      }
    }
    jtj[3] = jtj[1];
    jtj[6] = jtj[2];
    jtj[7] = jtj[5];
    return cost;
  }

  /** The cost alone at (α, β, ρ). */
  private costAt(input: TriangulationInput, alpha: number, beta: number, rho: number): number {
    const { count, xy, whitening } = input;
    const rel = this.rel;
    let cost = 0;
    for (let i = 0; i < count; i++) {
      const o = 12 * i;
      const hx = rel[o] * alpha + rel[o + 1] * beta - rel[o + 2] + rho * rel[o + 9];
      const hy = rel[o + 3] * alpha + rel[o + 4] * beta - rel[o + 5] + rho * rel[o + 10];
      const hz = rel[o + 6] * alpha + rel[o + 7] * beta - rel[o + 8] + rho * rel[o + 11];
      if (!(hz < 0)) return Infinity;
      const ex = xy[2 * i] + hx / hz,
        ey = xy[2 * i + 1] - hy / hz;
      const w = 4 * i;
      const e0 = whitening[w] * ex + whitening[w + 1] * ey;
      const e1 = whitening[w + 2] * ex + whitening[w + 3] * ey;
      cost += e0 * e0 + e1 * e1;
    }
    return cost;
  }
}

const J = new Float64Array(6);

/** Smallest eigenvalue of the symmetric 3×3 matrix [a00 a01 a02; · a11 a12; · · a22]. */
export function smallestEigenvalue(
  a00: number,
  a01: number,
  a02: number,
  a11: number,
  a12: number,
  a22: number,
): number {
  // Trigonometric solution of the characteristic cubic.
  const p1 = a01 * a01 + a02 * a02 + a12 * a12;
  const q = (a00 + a11 + a22) / 3;
  const p2 = (a00 - q) ** 2 + (a11 - q) ** 2 + (a22 - q) ** 2 + 2 * p1;
  if (!(p2 > 0)) return q;
  const p = Math.sqrt(p2 / 6);
  const b00 = (a00 - q) / p,
    b11 = (a11 - q) / p,
    b22 = (a22 - q) / p;
  const b01 = a01 / p,
    b02 = a02 / p,
    b12 = a12 / p;
  const detB =
    b00 * (b11 * b22 - b12 * b12) - b01 * (b01 * b22 - b12 * b02) + b02 * (b01 * b12 - b11 * b02);
  const r = Math.max(-1, Math.min(1, detB / 2));
  const phi = Math.acos(r) / 3;
  return q + 2 * p * Math.cos(phi + (2 * Math.PI) / 3);
}

/** Inverse of a symmetric 3×3 matrix (row-major). False if it is singular. */
function invertSymmetric3(m: Float64Array, out: Float64Array): boolean {
  const a = m[0],
    b = m[1],
    c = m[2],
    d = m[4],
    e = m[5],
    f = m[8];
  const A = d * f - e * e,
    B = c * e - b * f,
    C = b * e - c * d;
  const det = a * A + b * B + c * C;
  if (!(Math.abs(det) > 1e-300) || !Number.isFinite(det)) return false;
  const s = 1 / det;
  out[0] = A * s;
  out[1] = B * s;
  out[2] = C * s;
  out[3] = B * s;
  out[4] = (a * f - c * c) * s;
  out[5] = (b * c - a * e) * s;
  out[6] = C * s;
  out[7] = (b * c - a * e) * s;
  out[8] = (a * d - b * b) * s;
  return true;
}
