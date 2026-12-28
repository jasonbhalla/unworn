/**
 * Pyramidal Lucas–Kanade feature tracking.
 *
 * Given a point in one image, find where the small patch around it went in
 * another image, to a fraction of a pixel.
 *
 * The method is Lucas & Kanade's (1981): slide the patch until the sum of
 * squared differences between it and the image underneath is smallest, by
 * Gauss–Newton steps. It is run coarse to fine over an image pyramid so that
 * large motions are found (Bouguet 2000), and in the inverse form (Hager &
 * Belhumeur 1998; the inverse-compositional algorithm of Baker & Matthews
 * 2004): the gradients and the 2×2 normal matrix come from the *template*
 * patch, so they are computed once per level and every iteration only samples
 * the other image. For a pure translation this coincides with Bouguet's
 * formulation.
 *
 * Beyond the textbook algorithm:
 *
 * - Brightness changes are ignored. A gain and an offset between the two
 *   patches are projected out of the gradient images, as in Baker & Matthews'
 *   treatment of linear appearance variation, so that exposure changes,
 *   vignetting and differences between two cameras do not bias the result.
 * - The template can be pre-warped by a 2×2 matrix when the caller knows how
 *   the patch will be rotated, scaled or sheared in the other image (from the
 *   gyroscope, or from the geometry of a stereo pair). Only the translation is
 *   estimated.
 *
 * Positions are in the project's pixel coordinates: the centre of the first
 * pixel is (0.5, 0.5).
 */

import { samplePatch, samplePatchWarped } from './patch.js';
import type { ImagePyramid, PyramidLevel } from './pyramid.js';

/** What happened to one feature. Anything but `Ok` means the result must not be used. */
export const TrackStatus = {
  Ok: 0,
  /** The feature, or the search for it, left the part of the image where a full window fits. */
  OutOfBounds: 1,
  /** The template has too little texture to fix a position in both directions. */
  LowTexture: 2,
  /** The iteration did not settle. */
  NotConverged: 3,
  /** The patches still differ too much after alignment: it is no longer the same thing. */
  HighResidual: 4,
  /** Tracking back from the result did not return to the starting point. */
  ForwardBackward: 5,
} as const;
export type TrackStatus = (typeof TrackStatus)[keyof typeof TrackStatus];

/** How much brightness change between the two images the matching ignores. */
export type BrightnessModel = 'none' | 'bias' | 'gain-bias';

export interface LucasKanadeOptions {
  /** Half the window: the patch is (2·halfWindow + 1)² pixels at every level. */
  halfWindow: number;
  /** Most iterations per pyramid level. */
  maxIterations: number;
  /** Stop iterating at level 0 when the update is shorter than this, pixels. */
  epsilon: number;
  /** The same for the levels above 0, in pixels of that level; they need less precision. */
  coarseEpsilon: number;
  /**
   * Smallest acceptable eigenvalue of the window's structure tensor, divided
   * by the number of pixels: the mean squared gradient along the direction in
   * which the patch varies least, (grey levels / pixel)².
   */
  minEigenvalue: number;
  /** Largest acceptable RMS difference between the aligned patches, grey levels. */
  maxResidual: number;
  /**
   * 'none' compares raw intensities; 'bias' ignores a brightness offset;
   * 'gain-bias' also ignores a contrast change.
   */
  brightness: BrightnessModel;
  /** With 'gain-bias': the contrast ratio must lie between this and its inverse. */
  minGain: number;
}

export const DEFAULT_LUCAS_KANADE_OPTIONS: LucasKanadeOptions = {
  halfWindow: 7,
  maxIterations: 10,
  epsilon: 0.01,
  coarseEpsilon: 0.05,
  minEigenvalue: 1,
  maxResidual: 12,
  brightness: 'gain-bias',
  minGain: 0.5,
};

/** A batch of features to track. All arrays are owned by the caller. */
export interface TrackRequest {
  /** Number of features. */
  count: number;
  /** Where each feature is in the first image: (u, v) pairs. */
  from: Float64Array;
  /**
   * Where each feature is in the second image: (u, v) pairs. Read as the
   * starting guess when `useInitialGuess` is set; written with the result
   * (left unchanged for features that fail).
   */
  to: Float64Array;
  /** Start from `to` instead of assuming the feature has not moved. */
  useInitialGuess?: boolean;
  /**
   * Optional predicted deformation of each patch: four numbers per feature,
   * the row-major 2×2 Jacobian d(second image) / d(first image) of the
   * mapping around the feature. The identity means "no warp".
   */
  warps?: Float64Array | null;
  /** Receives a `TrackStatus` per feature. */
  status: Uint8Array;
  /** Receives the RMS difference of the aligned patches at level 0, grey levels. */
  residual: Float32Array;
  /** Coarsest pyramid level to start from; default is the coarsest both pyramids have. */
  topLevel?: number;
}

export interface BidirectionalTrackRequest extends TrackRequest {
  /** Largest distance, pixels, between a feature and its forward-then-backward track. */
  maxForwardBackwardError: number;
  /** Coarsest level of the backward pass (it starts from the right answer, so 1 is plenty). */
  backwardTopLevel?: number;
  /** Optionally receives the forward-backward distance per feature (NaN where not measured). */
  forwardBackwardError?: Float32Array;
}

export class LucasKanade {
  readonly options: LucasKanadeOptions;

  private readonly half: number;
  private readonly size: number;
  private readonly area: number;
  /** The template with a one-pixel rim, (size + 2)². */
  private readonly rimmed: Float32Array;
  /** Template intensities, size². */
  private readonly tpl: Float32Array;
  /** Template gradients, size² each. */
  private readonly gx: Float32Array;
  private readonly gy: Float32Array;

  // Per-level template quantities.
  private hxx = 0;
  private hxy = 0;
  private hyy = 0;
  private tplMean = 0;
  private tplVar = 0; // Σ (T − mean)²
  // What the brightness model removes from each gradient image: its mean and
  // its component along the zero-mean template.
  private meanGx = 0;
  private meanGy = 0;
  private alongGx = 0;
  private alongGy = 0;

  // Results of the last pass over the window.
  private bx = 0;
  private by = 0;
  private sumE = 0;
  private sumEE = 0;
  private sumET = 0;

  // Results of the last trackOne.
  private outX = 0;
  private outY = 0;
  private outResidual = 0;

  constructor(options: Partial<LucasKanadeOptions> = {}) {
    const o = { ...DEFAULT_LUCAS_KANADE_OPTIONS, ...options };
    if (!(Number.isInteger(o.halfWindow) && o.halfWindow >= 1)) {
      throw new Error('LucasKanade: halfWindow must be a whole number of at least 1');
    }
    if (!(o.minGain > 0 && o.minGain <= 1))
      throw new Error('LucasKanade: minGain must be in (0, 1]');
    this.options = o;
    this.half = o.halfWindow;
    this.size = 2 * o.halfWindow + 1;
    this.area = this.size * this.size;
    this.rimmed = new Float32Array((this.size + 2) * (this.size + 2));
    this.tpl = new Float32Array(this.area);
    this.gx = new Float32Array(this.area);
    this.gy = new Float32Array(this.area);
  }

  /**
   * The margin a feature must keep from the edge of the full-resolution image
   * to be trackable, pixels: the window, one pixel for the gradient and one
   * for interpolation.
   */
  get border(): number {
    return this.half + 2;
  }

  /** Track every feature of the request from `first` to `second`. */
  track(first: ImagePyramid, second: ImagePyramid, request: TrackRequest): void {
    const top = this.checkPyramids(first, second, request.topLevel);
    const { count, from, to, status, residual } = request;
    const warps = request.warps ?? null;
    const guess = request.useInitialGuess === true;
    for (let k = 0; k < count; k++) {
      const u = from[2 * k];
      const v = from[2 * k + 1];
      let a = 1,
        b = 0,
        c = 0,
        d = 1;
      if (warps !== null) {
        a = warps[4 * k];
        b = warps[4 * k + 1];
        c = warps[4 * k + 2];
        d = warps[4 * k + 3];
      }
      const s = this.trackOne(
        first,
        second,
        u,
        v,
        guess ? to[2 * k] : u,
        guess ? to[2 * k + 1] : v,
        a,
        b,
        c,
        d,
        top,
      );
      status[k] = s;
      residual[k] = this.outResidual;
      if (s === TrackStatus.Ok) {
        to[2 * k] = this.outX;
        to[2 * k + 1] = this.outY;
      }
    }
  }

  /**
   * Track forward, then track each result back into the first image and
   * reject the feature if it does not return to where it started (Kalal et
   * al. 2010). A patch that slid along an edge, jumped to a look-alike or was
   * covered by something rarely tracks back to the same place.
   *
   * The backward pass starts from the feature's known position and, by
   * default, runs on the two finest levels only: it has to confirm an answer,
   * not find one.
   */
  trackBidirectional(
    first: ImagePyramid,
    second: ImagePyramid,
    request: BidirectionalTrackRequest,
  ): void {
    this.track(first, second, request);
    this.verifyBackward(first, second, request);
  }

  /**
   * The backward half of `trackBidirectional` on its own, for results that
   * `track` has already produced: every feature whose status is `Ok` (and,
   * with `only`, whose entry there is not zero) is tracked back from `to` into
   * the first image, and its status becomes `ForwardBackward` if it does not
   * arrive within `maxForwardBackwardError` of `from`.
   */
  verifyBackward(
    first: ImagePyramid,
    second: ImagePyramid,
    request: BidirectionalTrackRequest,
    only?: Uint8Array | null,
  ): void {
    const top = this.checkPyramids(second, first, request.backwardTopLevel ?? 1);
    const { count, from, to, status, forwardBackwardError } = request;
    const warps = request.warps ?? null;
    const limit2 = request.maxForwardBackwardError * request.maxForwardBackwardError;
    for (let k = 0; k < count; k++) {
      if (forwardBackwardError) forwardBackwardError[k] = NaN;
      if (status[k] !== TrackStatus.Ok) continue;
      if (only && only[k] === 0) continue;
      const u = from[2 * k];
      const v = from[2 * k + 1];
      // The backward pass uses the inverse of the predicted deformation.
      let a = 1,
        b = 0,
        c = 0,
        d = 1;
      if (warps !== null) {
        const w00 = warps[4 * k],
          w01 = warps[4 * k + 1],
          w10 = warps[4 * k + 2],
          w11 = warps[4 * k + 3];
        const det = w00 * w11 - w01 * w10;
        if (Math.abs(det) > 1e-12) {
          a = w11 / det;
          b = -w01 / det;
          c = -w10 / det;
          d = w00 / det;
        }
      }
      const s = this.trackOne(second, first, to[2 * k], to[2 * k + 1], u, v, a, b, c, d, top);
      if (s !== TrackStatus.Ok) {
        status[k] = TrackStatus.ForwardBackward;
        continue;
      }
      const du = this.outX - u;
      const dv = this.outY - v;
      const e2 = du * du + dv * dv;
      if (forwardBackwardError) forwardBackwardError[k] = Math.sqrt(e2);
      if (!(e2 <= limit2)) status[k] = TrackStatus.ForwardBackward;
    }
  }

  private checkPyramids(a: ImagePyramid, b: ImagePyramid, topLevel: number | undefined): number {
    // The two pyramids may differ in size (two cameras); each level is read on its own.
    const available = Math.min(a.levels.length, b.levels.length) - 1;
    const top = Math.max(0, Math.min(available, topLevel ?? available));
    for (let l = 1; l <= top; l++) {
      if (a.levels[l].padding < this.half + 2 || b.levels[l].padding < this.half + 2) {
        throw new Error(
          `LucasKanade: pyramid padding must be at least halfWindow + 2 = ${this.half + 2}`,
        );
      }
    }
    return top;
  }

  /**
   * Track one feature. Returns its status and leaves the position (pixel
   * coordinates) and residual in `outX`, `outY`, `outResidual`.
   *
   * (w00 w01; w10 w11) is the predicted Jacobian of the mapping from the first
   * image to the second around the feature.
   */
  private trackOne(
    first: ImagePyramid,
    second: ImagePyramid,
    fromU: number,
    fromV: number,
    guessU: number,
    guessV: number,
    w00: number,
    w01: number,
    w10: number,
    w11: number,
    topLevel: number,
  ): TrackStatus {
    const o = this.options;
    const h = this.half;
    this.outResidual = NaN;
    // Index coordinates at level 0: pixel centres at whole numbers.
    const px0 = fromU - 0.5;
    const py0 = fromV - 0.5;
    let qx0 = guessU - 0.5;
    let qy0 = guessV - 0.5;

    // The template samples the first image at p + W⁻¹ x.
    const identity = w00 === 1 && w01 === 0 && w10 === 0 && w11 === 1;
    let i00 = 1,
      i01 = 0,
      i10 = 0,
      i11 = 1;
    if (!identity) {
      const det = w00 * w11 - w01 * w10;
      if (!(Math.abs(det) > 1e-12)) return TrackStatus.LowTexture;
      i00 = w11 / det;
      i01 = -w01 / det;
      i10 = -w10 / det;
      i11 = w00 / det;
    }

    // The source point must have a full window (with rim) in the first image.
    const base = first.levels[0];
    const tm = Math.max(0, h + 2 - base.padding);
    if (
      !(px0 >= tm && py0 >= tm && px0 <= base.width - 1 - tm && py0 <= base.height - 1 - tm) ||
      !(Number.isFinite(qx0) && Number.isFinite(qy0))
    ) {
      return TrackStatus.OutOfBounds;
    }

    let converged = false;
    let lastStep2 = Infinity;
    for (let level = topLevel; level >= 0; level--) {
      const scale = 1 / (1 << level);
      const src = first.levels[level];
      const dst = second.levels[level];
      const usable = this.buildTemplate(
        src,
        px0 * scale,
        py0 * scale,
        identity,
        i00,
        i01,
        i10,
        i11,
      );
      if (!usable) {
        if (level === 0) return TrackStatus.LowTexture;
        continue; // nothing to hold on to at this scale: leave the estimate to the finer levels
      }
      // Where the window centre may be in the second image at this level.
      const qm = Math.max(0, h + 1 - dst.padding);
      const maxX = dst.padding > 0 ? dst.width - 1e-3 : dst.width - 1 - qm;
      const maxY = dst.padding > 0 ? dst.height - 1e-3 : dst.height - 1 - qm;
      const eps = level === 0 ? o.epsilon : o.coarseEpsilon;
      const eps2 = eps * eps;
      const det = this.hxx * this.hyy - this.hxy * this.hxy;
      const startX = qx0 * scale;
      const startY = qy0 * scale;
      let x = startX;
      let y = startY;
      let ranAway = false;
      converged = false;
      for (let iteration = 0; iteration < o.maxIterations; iteration++) {
        if (!(x >= qm && y >= qm && x <= maxX && y <= maxY)) return TrackStatus.OutOfBounds;
        this.accumulate(dst, x, y);
        // The step that would align the patches if the image were locally linear.
        let dx = -(this.hyy * this.bx - this.hxy * this.by) / det;
        let dy = -(this.hxx * this.by - this.hxy * this.bx) / det;
        if (o.brightness === 'gain-bias') {
          // The image's gradients are `contrast` times the template's: rescale the step.
          const g = this.contrast();
          dx /= g;
          dy /= g;
        }
        x += dx;
        y += dy;
        lastStep2 = dx * dx + dy * dy;
        if (lastStep2 < eps2) {
          converged = true;
          break;
        }
        if (!(Math.abs(x - startX) <= h && Math.abs(y - startY) <= h)) {
          ranAway = true;
          break;
        }
      }
      if (ranAway) {
        // A step longer than the window is outside what the linearisation can know.
        if (level === 0) return TrackStatus.NotConverged;
        x = startX;
        y = startY;
      }
      qx0 = x / scale;
      qy0 = y / scale;
    }

    // Accept a run that used up its iterations only if it had all but stopped.
    if (!converged && !(lastStep2 < 100 * o.epsilon * o.epsilon)) return TrackStatus.NotConverged;
    const dst0 = second.levels[0];
    const qm0 = Math.max(0, h + 1 - dst0.padding);
    if (!(
      qx0 >= qm0 &&
      qy0 >= qm0 &&
      qx0 <= dst0.width - 1 - qm0 &&
      qy0 <= dst0.height - 1 - qm0
    )) {
      return TrackStatus.OutOfBounds;
    }

    // How well the patches agree, measured on the last pass (one sub-0.01-pixel step ago).
    const n = this.area;
    let ss = this.sumEE;
    if (o.brightness !== 'none') ss -= (this.sumE * this.sumE) / n;
    if (o.brightness === 'gain-bias') {
      const gain = this.gain();
      if (!(gain >= o.minGain && gain <= 1 / o.minGain)) {
        this.outResidual = Math.sqrt(Math.max(0, ss) / n);
        return TrackStatus.HighResidual;
      }
      const cross = this.sumET - this.tplMean * this.sumE;
      ss -= (cross * cross) / this.tplVar;
    }
    const rms = Math.sqrt(Math.max(0, ss) / n);
    this.outResidual = rms;
    if (!(rms <= o.maxResidual)) return TrackStatus.HighResidual;
    this.outX = qx0 + 0.5;
    this.outY = qy0 + 0.5;
    return TrackStatus.Ok;
  }

  /**
   * Least-squares gain of the image patch relative to the template, from the
   * last pass: the factor a that minimises Σ (image − a·template − b)².
   */
  private gain(): number {
    if (!(this.tplVar > 1e-9)) return 1;
    return 1 + (this.sumET - this.tplMean * this.sumE) / this.tplVar;
  }

  /**
   * Ratio of the standard deviations of the image patch and the template,
   * from the last pass, limited to [0.5, 2]. Unlike the least-squares gain it
   * does not collapse while the patches are still misaligned, so it is the
   * safe choice for scaling a step.
   */
  private contrast(): number {
    const tt = this.tplVar;
    if (!(tt > 1e-9)) return 1;
    const cross = this.sumET - this.tplMean * this.sumE;
    const ee = this.sumEE - (this.sumE * this.sumE) / this.area;
    const ratio2 = (ee + 2 * cross + tt) / tt;
    return ratio2 < 0.25 ? 0.5 : ratio2 > 4 ? 2 : Math.sqrt(ratio2);
  }

  /**
   * Sample the template around (px, py) of `level` and prepare everything the
   * iterations reuse: its gradients (with the brightness model projected out)
   * and the 2×2 normal matrix. Returns false when the patch cannot fix a
   * position (too little texture).
   */
  private buildTemplate(
    level: PyramidLevel,
    px: number,
    py: number,
    identity: boolean,
    i00: number,
    i01: number,
    i10: number,
    i11: number,
  ): boolean {
    const n = this.size;
    const m = n + 2;
    const area = this.area;
    const rimmed = this.rimmed;
    const tpl = this.tpl;
    const gx = this.gx;
    const gy = this.gy;
    if (identity) samplePatch(level, px, py, m, rimmed);
    else samplePatchWarped(level, px, py, m, i00, i01, i10, i11, rimmed);

    // Central differences on the sampled patch. Sampling is linear, so this
    // equals sampling the central-difference gradient image at the same place.
    let sumT = 0;
    let sumGx = 0;
    let sumGy = 0;
    let sumTT = 0;
    let sumGxT = 0;
    let sumGyT = 0;
    let hxx = 0;
    let hxy = 0;
    let hyy = 0;
    let k = 0;
    for (let j = 1; j <= n; j++) {
      let r = j * m + 1;
      for (let i = 0; i < n; i++, r++, k++) {
        const t = rimmed[r];
        const dx = 0.5 * (rimmed[r + 1] - rimmed[r - 1]);
        const dy = 0.5 * (rimmed[r + m] - rimmed[r - m]);
        tpl[k] = t;
        gx[k] = dx;
        gy[k] = dy;
        sumT += t;
        sumGx += dx;
        sumGy += dy;
        sumTT += t * t;
        sumGxT += dx * t;
        sumGyT += dy * t;
        hxx += dx * dx;
        hxy += dx * dy;
        hyy += dy * dy;
      }
    }
    const mean = sumT / area;
    const tt = sumTT - sumT * mean;
    this.tplMean = mean;
    this.tplVar = tt;

    // The brightness model: remove from each gradient image the part that a
    // brightness offset could imitate (its mean) and, for 'gain-bias', the part
    // a contrast change could imitate (its component along the zero-mean
    // template). The gradient images are stored as they are; the removal is
    // applied to the sums made with them, here and in `accumulate`.
    const brightness = this.options.brightness;
    let mgx = 0;
    let mgy = 0;
    let cx = 0;
    let cy = 0;
    if (brightness !== 'none') {
      mgx = sumGx / area;
      mgy = sumGy / area;
      hxx -= area * mgx * mgx;
      hxy -= area * mgx * mgy;
      hyy -= area * mgy * mgy;
      if (brightness === 'gain-bias' && tt > 1e-9) {
        cx = (sumGxT - mean * sumGx) / tt;
        cy = (sumGyT - mean * sumGy) / tt;
        hxx -= cx * cx * tt;
        hxy -= cx * cy * tt;
        hyy -= cy * cy * tt;
      }
    }
    this.meanGx = mgx;
    this.meanGy = mgy;
    this.alongGx = cx;
    this.alongGy = cy;
    this.hxx = hxx;
    this.hxy = hxy;
    this.hyy = hyy;
    // Smaller eigenvalue of the 2×2 structure tensor (Shi & Tomasi 1994).
    const trace = hxx + hyy;
    const diff = hxx - hyy;
    const minEig = 0.5 * (trace - Math.sqrt(diff * diff + 4 * hxy * hxy));
    return minEig / area >= this.options.minEigenvalue && hxx * hyy - hxy * hxy > 0;
  }

  /**
   * One pass over the window at (x, y) of `level`: the difference
   * e = image − template at every pixel, and the sums the update needs.
   */
  private accumulate(level: PyramidLevel, x: number, y: number): void {
    const data = level.data;
    const stride = level.stride;
    const n = this.size;
    const tpl = this.tpl;
    const gx = this.gx;
    const gy = this.gy;
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const fx = x - ix;
    const fy = y - iy;
    const wx0 = 1 - fx;
    const wy0 = 1 - fy;
    let row = level.origin + (iy - this.half) * stride + (ix - this.half);
    let bx = 0;
    let by = 0;
    let se = 0;
    let see = 0;
    let set = 0;
    let k = 0;
    for (let j = 0; j < n; j++) {
      const below = row + stride;
      let left = wy0 * data[row] + fy * data[below];
      for (let i = 1; i <= n; i++, k++) {
        const right = wy0 * data[row + i] + fy * data[below + i];
        const t = tpl[k];
        const e = wx0 * left + fx * right - t;
        left = right;
        bx += e * gx[k];
        by += e * gy[k];
        se += e;
        see += e * e;
        set += e * t;
      }
      row = below;
    }
    // The same sums against the gradient images with the brightness model removed.
    const cross = set - this.tplMean * se;
    this.bx = bx - this.meanGx * se - this.alongGx * cross;
    this.by = by - this.meanGy * se - this.alongGy * cross;
    this.sumE = se;
    this.sumEE = see;
    this.sumET = set;
  }
}
