/**
 * Anchor patches: keeping a long track from drifting.
 *
 * Tracking frame to frame compares each image with the one before, so every
 * step's small error is inherited by the next. Worse, a tracker that only
 * estimates a shift is biased whenever the patch also rotates or changes size
 * between frames, and that bias has the same sign for as long as the motion
 * lasts: the track creeps steadily away from the point it started on.
 *
 * The cure is to keep the patch from the frame in which the feature was first
 * seen, the anchor, and to align every later image with it under an affine
 * warp, which can represent the rotation, scaling and foreshortening that a
 * small flat piece of the world goes through as the camera moves. Shi & Tomasi
 * ("Good features to track", 1994) made that comparison to decide whether a
 * feature was still the same feature; the alignment also says where the
 * feature is, and here that is what corrects its position. The position then
 * refers back to the same pixels every time and its error does not grow.
 *
 * The alignment is the inverse-compositional algorithm of Baker & Matthews
 * (2004) for a six-parameter affine warp, at full resolution only, started
 * from the frame-to-frame result. Everything that depends only on the anchor
 * (its gradients, the 6×6 normal matrix and its inverse) is computed once when
 * the anchor is made.
 *
 * Three ways in which the image may differ from the anchor without the
 * feature having moved are kept out of the estimate, by projecting them out of
 * the steepest-descent images as Baker & Matthews do for any linear change of
 * appearance: a brightness offset, a contrast change, and a difference in
 * sharpness. The last matters more than it looks. The anchor is read at whole
 * pixels and is as sharp as the image; the current image is read between
 * pixels, where linear interpolation blurs it, and it may be seen larger or
 * smaller, in or out of focus, smeared by motion. An affine fit explains a
 * blurrier patch as a slightly larger one, and a wrong size moves the centre
 * of any patch whose detail is not centred: left alone, interpolation alone
 * costs about 0.15 pixels on sharp images. So the blur that interpolation is
 * known to add is applied to the anchor sample by sample, and whatever
 * difference in sharpness remains (to first order, a multiple of the anchor's
 * Laplacian) is ignored like a brightness change.
 */

import type { BrightnessModel } from './lk.js';
import { TrackStatus } from './lk.js';
import { samplePatch } from './patch.js';
import type { PyramidLevel } from './pyramid.js';

export interface AnchorOptions {
  /** Half the side of the anchor patch, pixels. */
  halfWindow: number;
  /** Most iterations of one alignment. */
  maxIterations: number;
  /** Stop when the position changes by less than this, pixels. */
  epsilon: number;
  /**
   * Smallest acceptable eigenvalue of the patch's structure tensor per pixel,
   * (grey levels / pixel)²: as for `LucasKanade`, a patch that cannot fix a
   * position cannot be an anchor.
   */
  minEigenvalue: number;
  /** Largest acceptable RMS difference between anchor and aligned image, grey levels. */
  maxResidual: number;
  /** Brightness change the alignment ignores. */
  brightness: BrightnessModel;
  /** With 'gain-bias': the contrast ratio must lie between this and its inverse. */
  minGain: number;
  /** Also ignore a difference in sharpness between the anchor and the image. */
  ignoreBlur: boolean;
  /**
   * The patch may have shrunk to this fraction of its size in the anchor, or
   * grown to `maxScale` times it, in any direction, before the anchor is
   * considered worn out. Beyond that the two no longer show the same detail.
   */
  minScale: number;
  maxScale: number;
}

export const DEFAULT_ANCHOR_OPTIONS: AnchorOptions = {
  halfWindow: 7,
  maxIterations: 6,
  epsilon: 0.02,
  minEigenvalue: 1,
  maxResidual: 12,
  brightness: 'gain-bias',
  minGain: 0.5,
  ignoreBlur: true,
  minScale: 0.5,
  maxScale: 2,
};

/**
 * Damping of the four shape parameters, added to their diagonal entries of
 * the normal matrix: (σₙ / σ_D)² for image noise σₙ = 3 grey levels and a
 * shape change of σ_D = 0.05 per step. A patch with ordinary texture outweighs
 * it a hundredfold and is unaffected. A patch that leaves some deformation
 * undetermined, such as a round blob, which looks the same at any rotation,
 * would otherwise have that part of its shape thrown about by noise; damped,
 * each step moves it very little from the prediction.
 */
const SHAPE_DAMPING = (3 / 0.05) ** 2;

/** Numbers kept per slot besides the images: see `create`. */
const MOMENTS = 5;

/** A pool of anchor patches, one per slot. Memory is allocated once. */
export class AnchorStore {
  readonly options: AnchorOptions;
  readonly capacity: number;

  /** Position found by the last successful `align`, pixel coordinates. */
  u = 0;
  v = 0;
  /** Deformation found by the last successful `align`: row-major d(image) / d(anchor). */
  readonly deformation = new Float64Array(4);
  /** RMS difference after the last `align`, grey levels (NaN if it did not get that far). */
  residual = NaN;
  /**
   * How much blurrier than its anchor the patch was at the last successful
   * `align`, as a variance in pixels² of the anchor (negative: sharper), not
   * counting the blur of interpolation. A first-order estimate. Zero unless
   * `ignoreBlur` is set.
   */
  blur = 0;

  private readonly half: number;
  private readonly size: number;
  private readonly area: number;
  private readonly rimmed: Float32Array;
  private readonly tpl: Float32Array;
  private readonly gx: Float32Array;
  private readonly gy: Float32Array;
  /** Second differences of the template along x and y. */
  private readonly txx: Float32Array;
  private readonly tyy: Float32Array;
  /** The sharpness image: the template's Laplacian, lightly smoothed. */
  private readonly lap: Float32Array;
  private readonly rawLap: Float32Array;
  /** Per slot: inverse of the 6×6 normal matrix. */
  private readonly inverse: Float64Array;
  /**
   * Per slot, for each of the six steepest-descent images: its mean, its
   * component along the zero-mean template, and its component along the
   * sharpness image.
   */
  private readonly projection: Float64Array;
  /**
   * Per slot: template mean, Σ T̃² (0 when contrast is not ignored), and the
   * sharpness image's mean, component along T̃ and squared length after
   * removing both (0 when sharpness is not ignored).
   */
  private readonly moments: Float64Array;
  /** Per slot: contrast of the image relative to the anchor at the last alignment. */
  private readonly contrast: Float32Array;
  private readonly normal = new Float64Array(36);
  private readonly b = new Float64Array(6);
  private readonly dp = new Float64Array(6);
  private readonly sd = new Float64Array(6);
  private readonly withT = new Float64Array(6);
  private readonly withL = new Float64Array(6);

  constructor(capacity: number, options: Partial<AnchorOptions> = {}) {
    const o = { ...DEFAULT_ANCHOR_OPTIONS, ...options };
    if (!(Number.isInteger(o.halfWindow) && o.halfWindow >= 2)) {
      throw new Error('AnchorStore: halfWindow must be a whole number of at least 2');
    }
    this.options = o;
    this.capacity = capacity;
    this.half = o.halfWindow;
    this.size = 2 * o.halfWindow + 1;
    this.area = this.size * this.size;
    this.rimmed = new Float32Array((this.size + 2) * (this.size + 2));
    this.tpl = new Float32Array(capacity * this.area);
    this.gx = new Float32Array(capacity * this.area);
    this.gy = new Float32Array(capacity * this.area);
    this.txx = new Float32Array(capacity * this.area);
    this.tyy = new Float32Array(capacity * this.area);
    this.lap = new Float32Array(capacity * this.area);
    this.rawLap = new Float32Array(this.area);
    this.inverse = new Float64Array(capacity * 36);
    this.projection = new Float64Array(capacity * 18);
    this.moments = new Float64Array(capacity * MOMENTS);
    this.contrast = new Float32Array(capacity).fill(1);
  }

  /**
   * Make the patch of `level` (a full-resolution image) around (u, v) the
   * anchor of `slot`. Returns false, leaving the slot unusable, when the
   * window does not fit in the image or the patch has too little structure to
   * pin down an affine warp.
   */
  create(slot: number, level: PyramidLevel, u: number, v: number): boolean {
    const h = this.half;
    const n = this.size;
    const m = n + 2;
    const area = this.area;
    const cx = u - 0.5;
    const cy = v - 0.5;
    const margin = Math.max(0, h + 2 - level.padding);
    if (!(
      cx >= margin &&
      cy >= margin &&
      cx <= level.width - 1 - margin &&
      cy <= level.height - 1 - margin
    )) {
      return false;
    }
    const rimmed = this.rimmed;
    samplePatch(level, cx, cy, m, rimmed);
    const base = slot * area;
    const tpl = this.tpl;
    const gx = this.gx;
    const gy = this.gy;
    const txx = this.txx;
    const tyy = this.tyy;

    // The template T, its gradients and second differences.
    const rawLap = this.rawLap;
    let k = base;
    for (let j = 0; j < n; j++) {
      let r = (j + 1) * m + 1;
      for (let i = 0; i < n; i++, r++, k++) {
        const t = rimmed[r];
        const dxx = rimmed[r + 1] - 2 * t + rimmed[r - 1];
        const dyy = rimmed[r + m] - 2 * t + rimmed[r - m];
        tpl[k] = t;
        gx[k] = 0.5 * (rimmed[r + 1] - rimmed[r - 1]);
        gy[k] = 0.5 * (rimmed[r + m] - rimmed[r - m]);
        txx[k] = dxx;
        tyy[k] = dyy;
        rawLap[k - base] = dxx + dyy;
      }
    }
    // The sharpness image L: what a little blur adds to the patch, which is
    // its Laplacian. Taken from pixel differences the Laplacian is mostly
    // image noise, and noise that the template shares with itself would leak
    // into the estimate; a [1 2 1] smoothing each way keeps the structure and
    // removes most of that.
    const lap = this.lap;
    for (let j = 0; j < n; j++) {
      const up = j > 0 ? j - 1 : j;
      const down = j < n - 1 ? j + 1 : j;
      for (let i = 0; i < n; i++) {
        const left = i > 0 ? i - 1 : i;
        const right = i < n - 1 ? i + 1 : i;
        lap[base + j * n + i] =
          (rawLap[up * n + left] + 2 * rawLap[up * n + i] + rawLap[up * n + right]) / 16 +
          (rawLap[j * n + left] + 2 * rawLap[j * n + i] + rawLap[j * n + right]) / 8 +
          (rawLap[down * n + left] + 2 * rawLap[down * n + i] + rawLap[down * n + right]) / 16;
      }
    }

    // Sums over the six steepest-descent images s = (gx·x, gy·x, gx·y, gy·y,
    // gx, gy): how the patch changes with each parameter of the affine warp.
    const normal = this.normal.fill(0);
    const sums = this.b.fill(0);
    const withT = this.withT.fill(0);
    const withL = this.withL.fill(0);
    const s = this.sd;
    let sumT = 0;
    let sumTT = 0;
    let sumL = 0;
    let sumLT = 0;
    let sumLL = 0;
    k = base;
    for (let j = 0; j < n; j++) {
      const y = j - h;
      for (let i = 0; i < n; i++, k++) {
        const x = i - h;
        const t = tpl[k];
        const dx = gx[k];
        const dy = gy[k];
        const l = lap[k];
        sumT += t;
        sumTT += t * t;
        sumL += l;
        sumLT += l * t;
        sumLL += l * l;
        s[0] = dx * x;
        s[1] = dy * x;
        s[2] = dx * y;
        s[3] = dy * y;
        s[4] = dx;
        s[5] = dy;
        for (let a = 0; a < 6; a++) {
          const sa = s[a];
          sums[a] += sa;
          withT[a] += sa * t;
          withL[a] += sa * l;
          for (let c = a; c < 6; c++) normal[6 * a + c] += sa * s[c];
        }
      }
    }
    const mean = sumT / area;
    const tt = sumTT - sumT * mean; // Σ T̃², T̃ = T − mean
    const o = this.options;
    const useBias = o.brightness !== 'none';
    const useGain = o.brightness === 'gain-bias' && tt > 1e-9;

    // What is ignored spans up to three images: the constant 1 (offset), T̃
    // (contrast) and L (sharpness). 1 and T̃ are orthogonal; L is made
    // orthogonal to those in use: L' = L − mL − cL·T̃.
    const lT = sumLT - mean * sumL; // Σ L T̃
    const mL = useBias ? sumL / area : 0;
    const cL = useGain ? lT / tt : 0;
    let ll = sumLL - 2 * mL * sumL + area * mL * mL - 2 * cL * lT + cL * cL * tt; // Σ L'²
    if (!o.ignoreBlur || !(ll > 1e-6 * sumLL) || !(ll > 1e-9)) ll = 0;

    const q = MOMENTS * slot;
    this.moments[q] = mean;
    this.moments[q + 1] = useGain ? tt : 0;
    this.moments[q + 2] = mL;
    this.moments[q + 3] = cL;
    this.moments[q + 4] = ll;
    this.contrast[slot] = 1;

    // Remove from each steepest-descent image its components along those:
    // s' = s − m − c·T̃ − d·L', so Σ s'ₐ s'꜀ = Σ sₐ s꜀ − N mₐ m꜀ − cₐ c꜀ Σ T̃² − dₐ d꜀ Σ L'².
    const p = 18 * slot;
    const proj = this.projection;
    for (let a = 0; a < 6; a++) {
      const sT = withT[a] - mean * sums[a]; // Σ sₐ T̃
      const ma = useBias ? sums[a] / area : 0;
      const ca = useGain ? sT / tt : 0;
      const da = ll > 0 ? (withL[a] - mL * sums[a] - cL * sT) / ll : 0;
      proj[p + a] = ma;
      proj[p + 6 + a] = ca;
      proj[p + 12 + a] = da;
    }
    const gainWeight = useGain ? tt : 0;
    for (let a = 0; a < 6; a++) {
      for (let c = a; c < 6; c++) {
        const value =
          normal[6 * a + c] -
          area * proj[p + a] * proj[p + c] -
          gainWeight * proj[p + 6 + a] * proj[p + 6 + c] -
          ll * proj[p + 12 + a] * proj[p + 12 + c];
        normal[6 * a + c] = value;
        normal[6 * c + a] = value;
      }
    }
    // The translation block is the structure tensor: it must fix a position.
    const hxx = normal[28];
    const hxy = normal[29];
    const hyy = normal[35];
    const minEig = 0.5 * (hxx + hyy - Math.sqrt((hxx - hyy) * (hxx - hyy) + 4 * hxy * hxy));
    if (!(minEig / area >= o.minEigenvalue)) return false;
    for (let a = 0; a < 4; a++) normal[7 * a] += SHAPE_DAMPING;
    return invertSymmetric6(normal, this.inverse, 36 * slot);
  }

  /**
   * Align the current image with the anchor of `slot`.
   *
   * @param level the full-resolution level of the current image
   * @param u, v where the feature is believed to be (from frame-to-frame tracking)
   * @param m00 … m11 the believed deformation of the patch since the anchor
   *   was taken: the Jacobian d(image) / d(anchor)
   * @returns `Ok` with the refined position in `u`, `v` and deformation in
   *   `deformation`; any other status means the anchor no longer serves and
   *   the caller should take a new one
   */
  align(
    slot: number,
    level: PyramidLevel,
    u: number,
    v: number,
    m00: number,
    m01: number,
    m10: number,
    m11: number,
  ): TrackStatus {
    const o = this.options;
    const h = this.half;
    const area = this.area;
    const data = level.data;
    const stride = level.stride;
    const origin = level.origin;
    const maxX = level.width - 1;
    const maxY = level.height - 1;
    const base = slot * area;
    const tpl = this.tpl;
    const gx = this.gx;
    const gy = this.gy;
    const txx = this.txx;
    const tyy = this.tyy;
    const lap = this.lap;
    const inv = this.inverse;
    const iv = 36 * slot;
    const p = 18 * slot;
    const proj = this.projection;
    const q = MOMENTS * slot;
    const mean = this.moments[q];
    const tt = this.moments[q + 1];
    const mL = this.moments[q + 2];
    const cL = this.moments[q + 3];
    const ll = this.moments[q + 4];
    const useBias = o.brightness !== 'none';
    const b = this.b;
    const dp = this.dp;
    const eps2 = o.epsilon * o.epsilon;
    this.residual = NaN;

    let qx = u - 0.5;
    let qy = v - 0.5;
    let converged = false;
    let lastStep2 = Infinity;
    let se = 0;
    let see = 0;
    let cross = 0;
    let alongL = 0;
    // Contrast of the image relative to the anchor: remembered from the last
    // alignment of this anchor, refined in every iteration.
    let contrast = tt > 0 ? this.contrast[slot] : 1;
    for (let iteration = 0; iteration < o.maxIterations; iteration++) {
      // Every sample of the warped window must be inside the image.
      const reachX = h * (Math.abs(m00) + Math.abs(m01)) + 1;
      const reachY = h * (Math.abs(m10) + Math.abs(m11)) + 1;
      if (!(qx - reachX >= 0 && qy - reachY >= 0 && qx + reachX <= maxX && qy + reachY <= maxY)) {
        return TrackStatus.OutOfBounds;
      }
      // The blur of interpolation. A sample taken a fraction f of the way
      // between two pixels is blurred with variance f (1 − f) along that axis
      // of the image; carried into the anchor's pixels through the inverse of
      // the deformation that is a variance along each axis of the anchor
      // (the mixed term averages to nothing over the window and is left out).
      // To first order, blurring by a variance adds half of it times the
      // second derivative.
      const det0 = m00 * m11 - m01 * m10;
      if (!(Math.abs(det0) > 1e-6)) return TrackStatus.NotConverged;
      const half = (0.5 * contrast) / (det0 * det0);
      const kxx = half * m11 * m11;
      const kxy = half * m01 * m01;
      const kyx = half * m10 * m10;
      const kyy = half * m00 * m00;
      let b0 = 0,
        b1 = 0,
        b2 = 0,
        b3 = 0,
        b4 = 0,
        b5 = 0;
      se = 0;
      see = 0;
      let set = 0;
      let sel = 0;
      let k = base;
      for (let j = -h; j <= h; j++) {
        let sx = qx + m01 * j - m00 * h;
        let sy = qy + m11 * j - m10 * h;
        let rowX = 0;
        let rowY = 0;
        for (let i = -h; i <= h; i++, k++) {
          const ix = Math.floor(sx);
          const iy = Math.floor(sy);
          const fx = sx - ix;
          const fy = sy - iy;
          const at = origin + iy * stride + ix;
          const top = data[at] + fx * (data[at + 1] - data[at]);
          const bottom = data[at + stride] + fx * (data[at + stride + 1] - data[at + stride]);
          const t = tpl[k];
          const dxx = txx[k];
          const dyy = tyy[k];
          const vx = fx * (1 - fx);
          const vy = fy * (1 - fy);
          const e =
            top +
            fy * (bottom - top) -
            t -
            (kxx * vx + kxy * vy) * dxx -
            (kyx * vx + kyy * vy) * dyy;
          const ex = e * gx[k];
          const ey = e * gy[k];
          b0 += ex * i;
          b1 += ey * i;
          rowX += ex;
          rowY += ey;
          se += e;
          see += e * e;
          set += e * t;
          sel += e * lap[k];
          sx += m00;
          sy += m10;
        }
        b2 += rowX * j;
        b3 += rowY * j;
        b4 += rowX;
        b5 += rowY;
      }
      // The same sums against the projected steepest-descent images.
      cross = set - mean * se; // Σ e T̃
      alongL = sel - mL * se - cL * cross; // Σ e L'
      b[0] = b0 - proj[p] * se - proj[p + 6] * cross - proj[p + 12] * alongL;
      b[1] = b1 - proj[p + 1] * se - proj[p + 7] * cross - proj[p + 13] * alongL;
      b[2] = b2 - proj[p + 2] * se - proj[p + 8] * cross - proj[p + 14] * alongL;
      b[3] = b3 - proj[p + 3] * se - proj[p + 9] * cross - proj[p + 15] * alongL;
      b[4] = b4 - proj[p + 4] * se - proj[p + 10] * cross - proj[p + 16] * alongL;
      b[5] = b5 - proj[p + 5] * se - proj[p + 11] * cross - proj[p + 17] * alongL;
      // The image's gradients are `contrast` times the anchor's.
      let contrastChange = 0;
      if (tt > 0) {
        const ratio2 = (see - (se * se) / area + 2 * cross + tt) / tt;
        const measured = ratio2 < 0.25 ? 0.5 : ratio2 > 4 ? 2 : Math.sqrt(ratio2);
        contrastChange = Math.abs(measured - contrast);
        contrast = measured;
      }
      for (let a = 0; a < 6; a++) {
        let sum = 0;
        for (let c = 0; c < 6; c++) sum += inv[iv + 6 * a + c] * b[c];
        dp[a] = sum / contrast;
      }
      // Inverse-compositional update: the warp that was found moves the
      // anchor, so its inverse is applied to the image side.
      // W ← W ∘ ΔW⁻¹ with ΔW(x) = (I + D) x + δ.
      const d00 = 1 + dp[0];
      const d10 = dp[1];
      const d01 = dp[2];
      const d11 = 1 + dp[3];
      const det = d00 * d11 - d01 * d10;
      if (!(Math.abs(det) > 0.25)) return TrackStatus.NotConverged;
      const i00 = d11 / det;
      const i01 = -d01 / det;
      const i10 = -d10 / det;
      const i11 = d00 / det;
      const n00 = m00 * i00 + m01 * i10;
      const n01 = m00 * i01 + m01 * i11;
      const n10 = m10 * i00 + m11 * i10;
      const n11 = m10 * i01 + m11 * i11;
      const stepX = n00 * dp[4] + n01 * dp[5];
      const stepY = n10 * dp[4] + n11 * dp[5];
      m00 = n00;
      m01 = n01;
      m10 = n10;
      m11 = n11;
      qx -= stepX;
      qy -= stepY;
      lastStep2 = stepX * stepX + stepY * stepY;
      // Also wait for the corners of the window to settle, not just its
      // centre, and repeat a pass made with a contrast that was well off.
      const shape = h * (Math.abs(dp[0]) + Math.abs(dp[1]) + Math.abs(dp[2]) + Math.abs(dp[3]));
      if (lastStep2 < eps2 && shape < 4 * o.epsilon && contrastChange < 0.1) {
        converged = true;
        break;
      }
      if (!(lastStep2 < h * h)) return TrackStatus.NotConverged;
    }
    if (!converged && !(lastStep2 < 100 * eps2)) return TrackStatus.NotConverged;

    // Has the patch changed size too much for the anchor to stay comparable?
    const trace = m00 * m00 + m01 * m01 + m10 * m10 + m11 * m11;
    const det = m00 * m11 - m01 * m10;
    const disc = Math.sqrt(Math.max(0, trace * trace - 4 * det * det));
    const large = Math.sqrt(0.5 * (trace + disc));
    const small = Math.sqrt(Math.max(0, 0.5 * (trace - disc)));
    if (!(det > 0 && small >= o.minScale && large <= o.maxScale)) return TrackStatus.NotConverged;

    // What is left of the difference once offset, contrast and sharpness are taken out.
    let ss = see;
    if (useBias) ss -= (se * se) / area;
    if (tt > 0) {
      const gain = 1 + cross / tt;
      if (!(gain >= o.minGain && gain <= 1 / o.minGain)) {
        this.residual = Math.sqrt(Math.max(0, ss) / area);
        return TrackStatus.HighResidual;
      }
      ss -= (cross * cross) / tt;
    }
    if (ll > 0) ss -= (alongL * alongL) / ll;
    const rms = Math.sqrt(Math.max(0, ss) / area);
    this.residual = rms;
    if (!(rms <= o.maxResidual)) return TrackStatus.HighResidual;
    this.contrast[slot] = contrast;
    // e ≈ ½ · variance · contrast · ∇²T, so the variance is about twice the
    // fitted multiple of L (about: L is a smoothed ∇²T). For diagnostics.
    this.blur = ll > 0 ? (2 * alongL) / (ll * contrast) : 0;
    this.u = qx + 0.5;
    this.v = qy + 0.5;
    this.deformation[0] = m00;
    this.deformation[1] = m01;
    this.deformation[2] = m10;
    this.deformation[3] = m11;
    return TrackStatus.Ok;
  }
}

const choleskyScratch = new Float64Array(36);
const solveScratch = new Float64Array(6);

/**
 * Invert a symmetric positive-definite 6×6 matrix by Cholesky factorisation,
 * writing the inverse to `out[offset …]`. False when the matrix is not
 * positive definite to working precision (the patch does not constrain all
 * six parameters).
 */
function invertSymmetric6(a: Float64Array, out: Float64Array, offset: number): boolean {
  const n = 6;
  const l = choleskyScratch.fill(0);
  for (let j = 0; j < n; j++) {
    let d = a[n * j + j];
    for (let k = 0; k < j; k++) d -= l[n * j + k] * l[n * j + k];
    // Relative test: a pivot lost to cancellation means a direction with no information.
    if (!(d > 1e-9 * a[n * j + j]) || !(d > 0)) return false;
    const root = Math.sqrt(d);
    l[n * j + j] = root;
    for (let i = j + 1; i < n; i++) {
      let s = a[n * i + j];
      for (let k = 0; k < j; k++) s -= l[n * i + k] * l[n * j + k];
      l[n * i + j] = s / root;
    }
  }
  // Solve L Lᵀ X = I one column at a time.
  const y = solveScratch;
  for (let c = 0; c < n; c++) {
    for (let i = 0; i < n; i++) {
      let s = i === c ? 1 : 0;
      for (let k = 0; k < i; k++) s -= l[n * i + k] * y[k];
      y[i] = s / l[n * i + i];
    }
    for (let i = n - 1; i >= 0; i--) {
      let s = y[i];
      for (let k = i + 1; k < n; k++) s -= l[n * k + i] * out[offset + n * k + c];
      out[offset + n * i + c] = s / l[n * i + i];
    }
  }
  return true;
}
