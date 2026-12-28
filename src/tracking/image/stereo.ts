/**
 * Finding a feature of one camera in the image of another camera of the rig.
 *
 * The rig's geometry is known, so the feature can only be on one curve in the
 * other image: the images of the points along its viewing ray, from the
 * nearest plausible depth out to infinity. `EpipolarSearch` walks that curve
 * in a small level of the pyramid, comparing a patch at each step by
 * zero-mean normalised cross-correlation, and returns the best one or two
 * places. The caller then refines them to sub-pixel accuracy with
 * Lucas–Kanade and checks the epipolar constraint.
 *
 * Walking the curve, rather than starting Lucas–Kanade from one guessed
 * depth, covers the whole depth range at a fixed small cost and notices when
 * two places look alike.
 */

import { v3 } from '../../math/index.js';
import type { CameraModel } from '../types.js';
import type { StereoGeometry } from './geometry.js';
import { samplePatch, samplePatchWarped } from './patch.js';
import type { ImagePyramid } from './pyramid.js';

export interface EpipolarSearchOptions {
  /** Nearest depth searched, metres. Nearer points have more disparity than is looked for. */
  minDepth: number;
  /** Half the side of the patch compared along the curve, in pixels of the search level. */
  halfWindow: number;
  /** Smallest correlation (−1 … 1) for a place to be a candidate. */
  minCorrelation: number;
  /**
   * A second, separate place is also reported when its correlation is at
   * least this fraction of the best: the match is then ambiguous at this
   * scale and the caller must decide.
   */
  ambiguityRatio: number;
  /** Most steps along the curve. */
  maxSteps: number;
  /** Features must stay this far from the edge of the other image, pixels. */
  border: number;
}

export const DEFAULT_EPIPOLAR_SEARCH_OPTIONS: EpipolarSearchOptions = {
  minDepth: 0.25,
  halfWindow: 3,
  minCorrelation: 0.7,
  ambiguityRatio: 0.9,
  maxSteps: 96,
  border: 9,
};

/** Spacing of the steps along the curve, in pixels of the search level. */
const STEP = 0.75;

export class EpipolarSearch {
  readonly options: EpipolarSearchOptions;
  /** Number of candidates found by the last `search`: 0, 1 or 2, best first. */
  count = 0;
  /** Candidate positions in the second image, pixel coordinates: (u, v) pairs. */
  readonly position = new Float64Array(4);
  /** Correlation of each candidate. */
  readonly correlation = new Float64Array(2);
  /** Inverse depth (1/metres) at which each candidate was found. */
  readonly inverseDepth = new Float64Array(2);

  private readonly geometry: StereoGeometry;
  private readonly first: CameraModel;
  private readonly second: CameraModel;
  private readonly size: number;
  private readonly template: Float32Array;
  private readonly patch: Float32Array;
  private readonly scores: Float64Array;
  private readonly stepU: Float64Array;
  private readonly stepV: Float64Array;
  private readonly bearing = v3.vec3();
  private readonly point = v3.vec3();
  private readonly uv = new Float64Array(2);

  constructor(
    geometry: StereoGeometry,
    first: CameraModel,
    second: CameraModel,
    options: Partial<EpipolarSearchOptions> = {},
  ) {
    this.options = { ...DEFAULT_EPIPOLAR_SEARCH_OPTIONS, ...options };
    if (!(this.options.minDepth > 0)) throw new Error('EpipolarSearch: minDepth must be positive');
    this.geometry = geometry;
    this.first = first;
    this.second = second;
    this.size = 2 * this.options.halfWindow + 1;
    this.template = new Float32Array(this.size * this.size);
    this.patch = new Float32Array(this.size * this.size);
    const steps = Math.max(2, this.options.maxSteps);
    this.scores = new Float64Array(steps);
    this.stepU = new Float64Array(steps);
    this.stepV = new Float64Array(steps);
  }

  /**
   * Look for the feature at (u, v) of the first image along its epipolar curve
   * in the second image, at pyramid level `level` of both.
   *
   * @param warp optional row-major 2×2 Jacobian d(second) / d(first) of the
   *   expected mapping between the images around the feature
   * @returns the number of candidates, also left in `count`
   */
  search(
    first: ImagePyramid,
    second: ImagePyramid,
    u: number,
    v: number,
    level: number,
    warp: ArrayLike<number> | null = null,
  ): number {
    this.count = 0;
    const o = this.options;
    const n = this.size;
    const h = o.halfWindow;
    const src = first.levels[level];
    const dst = second.levels[level];
    const scale = 1 / (1 << level);

    // The template, from the first image at the search level.
    const tx = (u - 0.5) * scale;
    const ty = (v - 0.5) * scale;
    const tMargin = Math.max(0, h + 1 - src.padding);
    if (!(
      tx >= tMargin &&
      ty >= tMargin &&
      tx <= src.width - 1 - tMargin &&
      ty <= src.height - 1 - tMargin
    )) {
      return 0;
    }
    const template = this.template;
    if (warp === null) {
      samplePatch(src, tx, ty, n, template);
    } else {
      const det = warp[0] * warp[3] - warp[1] * warp[2];
      if (!(Math.abs(det) > 1e-12)) return 0;
      samplePatchWarped(
        src,
        tx,
        ty,
        n,
        warp[3] / det,
        -warp[1] / det,
        -warp[2] / det,
        warp[0] / det,
        template,
      );
    }
    const area = n * n;
    let mean = 0;
    for (let k = 0; k < area; k++) mean += template[k];
    mean /= area;
    let tt = 0;
    for (let k = 0; k < area; k++) {
      template[k] -= mean;
      tt += template[k] * template[k];
    }
    // A patch with no contrast at this scale cannot be told apart from anything.
    if (!(tt > area)) return 0;

    // The ends of the curve decide how finely to step along it.
    const bearing = this.first.unproject(u, v, this.bearing);
    const maxInverseDepth = 1 / o.minDepth;
    const uv = this.uv;
    let steps = o.maxSteps >> 1;
    const farOk = this.second.project(this.geometry.pointInSecond(bearing, 0, this.point), uv);
    const farU = uv[0];
    const farV = uv[1];
    const nearOk = this.second.project(
      this.geometry.pointInSecond(bearing, maxInverseDepth, this.point),
      uv,
    );
    if (farOk && nearOk) {
      const length = Math.hypot(uv[0] - farU, uv[1] - farV) * scale;
      steps = Math.ceil(length / STEP) + 1;
    }
    steps = Math.max(2, Math.min(o.maxSteps, steps));

    // Where the window centre may be in the second image.
    const pMargin = Math.max(0, h + 1 - dst.padding);
    const maxX = dst.padding > 0 ? dst.width - 1e-3 : dst.width - 1 - pMargin;
    const maxY = dst.padding > 0 ? dst.height - 1e-3 : dst.height - 1 - pMargin;
    const width0 = second.width;
    const height0 = second.height;

    const scores = this.scores;
    const patch = this.patch;
    let best = -1;
    for (let k = 0; k < steps; k++) {
      scores[k] = -2;
      const rho = (maxInverseDepth * k) / (steps - 1);
      if (!this.second.project(this.geometry.pointInSecond(bearing, rho, this.point), uv)) continue;
      const pu = uv[0];
      const pv = uv[1];
      if (!(
        pu >= o.border &&
        pv >= o.border &&
        pu <= width0 - o.border &&
        pv <= height0 - o.border
      )) {
        continue;
      }
      const x = (pu - 0.5) * scale;
      const y = (pv - 0.5) * scale;
      if (!(x >= pMargin && y >= pMargin && x <= maxX && y <= maxY)) continue;
      this.stepU[k] = pu;
      this.stepV[k] = pv;
      samplePatch(dst, x, y, n, patch);
      let sum = 0;
      let sumSq = 0;
      let cross = 0;
      for (let i = 0; i < area; i++) {
        const p = patch[i];
        sum += p;
        sumSq += p * p;
        cross += p * template[i];
      }
      const pp = sumSq - (sum * sum) / area;
      if (!(pp > area)) continue;
      const score = cross / Math.sqrt(pp * tt);
      scores[k] = score;
      if (best < 0 || score > scores[best]) best = k;
    }
    if (best < 0 || !(scores[best] >= o.minCorrelation)) return 0;
    this.write(0, best, maxInverseDepth, steps);
    this.count = 1;

    // A second peak, away from the first, that is nearly as good.
    let second2 = -1;
    for (let k = 0; k < steps; k++) {
      if (Math.abs(k - best) < 3 || scores[k] < o.minCorrelation) continue;
      const left = k > 0 ? scores[k - 1] : -2;
      const right = k < steps - 1 ? scores[k + 1] : -2;
      if (scores[k] < left || scores[k] < right) continue;
      if (second2 < 0 || scores[k] > scores[second2]) second2 = k;
    }
    if (second2 >= 0 && scores[second2] >= o.ambiguityRatio * scores[best]) {
      this.write(1, second2, maxInverseDepth, steps);
      this.count = 2;
    }
    return this.count;
  }

  private write(slot: number, step: number, maxInverseDepth: number, steps: number): void {
    this.position[2 * slot] = this.stepU[step];
    this.position[2 * slot + 1] = this.stepV[step];
    this.correlation[slot] = this.scores[step];
    this.inverseDepth[slot] = (maxInverseDepth * step) / (steps - 1);
  }
}
