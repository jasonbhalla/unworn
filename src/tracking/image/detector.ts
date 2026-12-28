/**
 * Choosing which corners to track.
 *
 * FAST finds thousands of corners in a textured image and they cluster where
 * the texture is strongest. A tracker wants a fixed, modest number of them,
 * spread over the whole image (a pose is poorly constrained by features that
 * all sit in one place), away from the features it already has, and it wants
 * some even where the image is dim.
 *
 * `GridCornerDetector` therefore divides the image into cells and takes the
 * strongest corner of each cell that has room, strongest cells first, keeping
 * a minimum distance between any two features.
 *
 * Most of the time is saved by not looking. Cells that already hold a feature
 * are not scanned. The cells with room are visited in order of how empty their
 * surroundings are, largest holes first, and the visit stops as soon as it has
 * a few more corners to choose from than were asked for: in steady tracking a
 * handful of features are replaced per frame and a handful of cells are
 * searched. A cell that had nothing to offer is left alone for the next few
 * calls.
 */

import type { GrayImage } from '../types.js';
import { CornerList, FAST_BORDER, FastDetector } from './fast.js';

export interface CornerDetectorOptions {
  /** FAST threshold in grey levels: how much brighter or darker the arc must be. */
  threshold: number;
  /**
   * Lower the threshold in cells where nothing is found, so that dim or
   * low-contrast regions still yield features.
   */
  adaptive: boolean;
  /** The lowest threshold the adaptive search may use. Keep it above three times the image noise. */
  minThreshold: number;
  /** Approximate side of a grid cell, pixels. */
  cellSize: number;
  /** Most features in one cell. */
  maxPerCell: number;
  /**
   * A second feature is put into cells that already have one only while the
   * total stays below this fraction of the number asked for; it keeps features
   * spread out when the whole image has texture and fills in when it does not.
   */
  densifyBelow: number;
  /** Smallest distance between two features, pixels. */
  minDistance: number;
  /** Corners closer than this to the image edge are ignored, pixels. */
  border: number;
  /**
   * A cell in which no usable corner was found is not searched again for this
   * many calls (0: search it every time). The detector is called once per
   * frame, and an empty wall does not grow corners in a thirtieth of a second.
   * The rule is suspended while fewer than half of the wanted features are
   * there (more are asked for than exist): then every cell is searched, so
   * that tracking starts, or recovers, in the first frame that has texture.
   */
  rescanInterval: number;
}

export const DEFAULT_CORNER_DETECTOR_OPTIONS: CornerDetectorOptions = {
  threshold: 20,
  adaptive: true,
  minThreshold: 7,
  cellSize: 40,
  maxPerCell: 2,
  densifyBelow: 0.75,
  minDistance: 16,
  border: 12,
  rescanInterval: 3,
};

/** Pixel index at which each of `count` equal cells starts, and where the last one ends. */
function cellStarts(border: number, inner: number, count: number): Int32Array {
  const starts = new Int32Array(count + 1);
  for (let c = 0; c < count; c++) starts[c] = border + Math.floor((c * inner) / count);
  starts[count] = border + inner;
  return starts;
}

/** For every pixel index below `size`, the cell it falls in, or −1 outside the grid. */
function cellLookup(size: number, starts: Int32Array): Int16Array {
  const lookup = new Int16Array(size).fill(-1);
  for (let c = 0; c + 1 < starts.length; c++) {
    for (let i = starts[c]; i < starts[c + 1] && i < size; i++) lookup[i] = c;
  }
  return lookup;
}

/** Candidates remembered per cell, so that a blocked first choice has a fallback. */
const CANDIDATES_PER_CELL = 4;
/** Cell indices are packed into the low 20 bits of sort keys. */
const CELL_BITS = 0x100000;
const CELL_MASK = CELL_BITS - 1;

export class GridCornerDetector {
  readonly width: number;
  readonly height: number;
  readonly options: CornerDetectorOptions;
  /** Number of grid columns and rows. */
  readonly cols: number;
  readonly rows: number;

  private readonly fast: FastDetector;
  private readonly corners = new CornerList(256);
  private readonly border: number;
  /** First pixel column of each grid column, and one past the last; likewise for rows. */
  private readonly colStart: Int32Array;
  private readonly rowStart: Int32Array;
  /** Grid column of each pixel column (−1 in the border); likewise for rows. */
  private readonly colOf: Int16Array;
  private readonly rowOf: Int16Array;

  // Per cell.
  private readonly cellCount: Uint16Array;
  private readonly cellScanned: Uint8Array;
  private readonly candCount: Uint8Array;
  private readonly candNext: Uint8Array;
  private readonly candX: Uint16Array;
  private readonly candY: Uint16Array;
  private readonly candScore: Uint8Array;
  private readonly proposals: Uint32Array;
  private readonly order: Float64Array;
  /** Per cell: the call before which it is not searched again. */
  private readonly skipUntil: Int32Array;
  private calls = 0;

  // Spatial hash of every feature placed so far, for the minimum-distance test.
  private readonly bucketSize: number;
  private readonly bucketCols: number;
  private readonly bucketRows: number;
  private readonly bucketHead: Int32Array;
  private pointNext = new Int32Array(256);
  private pointX = new Float32Array(256);
  private pointY = new Float32Array(256);
  private pointCount = 0;

  constructor(width: number, height: number, options: Partial<CornerDetectorOptions> = {}) {
    const o = { ...DEFAULT_CORNER_DETECTOR_OPTIONS, ...options };
    if (!(o.cellSize >= 4)) throw new Error('GridCornerDetector: cellSize must be at least 4');
    if (!(o.maxPerCell >= 1)) throw new Error('GridCornerDetector: maxPerCell must be at least 1');
    o.minThreshold = Math.max(1, Math.min(o.minThreshold, o.threshold));
    o.minDistance = Math.max(1, o.minDistance);
    this.options = o;
    this.width = width;
    this.height = height;
    this.border = Math.max(FAST_BORDER, Math.ceil(o.border));
    this.fast = new FastDetector(width, height);
    const innerW = Math.max(0, width - 2 * this.border);
    const innerH = Math.max(0, height - 2 * this.border);
    this.cols = Math.max(1, Math.round(innerW / o.cellSize));
    this.rows = Math.max(1, Math.round(innerH / o.cellSize));
    this.colStart = cellStarts(this.border, innerW, this.cols);
    this.rowStart = cellStarts(this.border, innerH, this.rows);
    this.colOf = cellLookup(width, this.colStart);
    this.rowOf = cellLookup(height, this.rowStart);
    const cells = this.cols * this.rows;
    if (cells > CELL_MASK)
      throw new Error('GridCornerDetector: too many cells; use a larger cellSize');
    this.cellCount = new Uint16Array(cells);
    this.cellScanned = new Uint8Array(cells);
    this.candCount = new Uint8Array(cells);
    this.candNext = new Uint8Array(cells);
    this.candX = new Uint16Array(cells * CANDIDATES_PER_CELL);
    this.candY = new Uint16Array(cells * CANDIDATES_PER_CELL);
    this.candScore = new Uint8Array(cells * CANDIDATES_PER_CELL);
    this.proposals = new Uint32Array(cells);
    this.order = new Float64Array(cells);
    this.skipUntil = new Int32Array(cells);
    this.bucketSize = o.minDistance;
    this.bucketCols = Math.max(1, Math.ceil(width / this.bucketSize));
    this.bucketRows = Math.max(1, Math.ceil(height / this.bucketSize));
    this.bucketHead = new Int32Array(this.bucketCols * this.bucketRows);
  }

  /** Forget which cells were found empty in earlier calls. */
  reset(): void {
    this.calls = 0;
    this.skipUntil.fill(0);
  }

  /**
   * Find up to `maxNew` new corners that keep their distance from the features
   * already being tracked.
   *
   * @param existing positions of the current features as (u, v) pairs in pixel coordinates
   * @param existingCount how many pairs of `existing` are in use
   * @param out receives the new corners as (u, v) pairs in pixel coordinates
   *   (the centre of the corner pixel), strongest first within each pass
   * @param outScore optionally receives each corner's FAST score
   * @returns the number of corners written
   */
  detect(
    image: GrayImage,
    existing: ArrayLike<number>,
    existingCount: number,
    maxNew: number,
    out: Float64Array,
    outScore?: Uint8Array,
  ): number {
    if (image.width !== this.width || image.height !== this.height) {
      throw new Error('GridCornerDetector: image size does not match the detector');
    }
    const budget = Math.min(maxNew, out.length >> 1);
    if (budget <= 0 || this.width <= 2 * this.border || this.height <= 2 * this.border) return 0;

    this.cellCount.fill(0);
    this.cellScanned.fill(0);
    this.bucketHead.fill(-1);
    this.pointCount = 0;
    for (let k = 0; k < existingCount; k++) {
      const u = existing[2 * k];
      const v = existing[2 * k + 1];
      if (!(u >= 0 && v >= 0 && u < this.width && v < this.height)) continue;
      this.addPoint(u, v);
      const cell = this.cellOf(u, v);
      if (cell >= 0) this.cellCount[cell]++;
    }

    const capacity = existingCount + budget;
    const o = this.options;
    const call = ++this.calls;
    const order = this.order;
    // Short of half the features: no cell is left out.
    const patient = existingCount >= budget;
    let found = 0;
    for (let pass = 1; pass <= o.maxPerCell && found < budget; pass++) {
      // Later passes double up within cells; only worth it when well short of the target.
      if (pass > 1 && existingCount + found >= o.densifyBelow * capacity) break;
      const eligible = this.orderCells(pass);
      let next = 0;
      while (found < budget && next < eligible) {
        // Visit cells until there is a little more to choose from than is needed.
        const needed = budget - found;
        const want = needed + Math.max(2, needed >> 2);
        let proposed = 0;
        while (next < eligible && proposed < want) {
          const cell = order[next++] % CELL_BITS;
          if (!this.cellScanned[cell]) {
            if (patient && this.skipUntil[cell] > call) continue;
            this.scanCell(image, cell);
            if (this.candCount[cell] === 0) this.skipUntil[cell] = call + o.rescanInterval + 1;
          }
          const score = this.nextFreeCandidate(cell);
          if (score > 0) this.proposals[proposed++] = score * CELL_BITS + cell;
        }
        if (proposed === 0) break;
        // Strongest first; ties go to the higher cell index, which is as good as any fixed rule.
        const ranked = this.proposals.subarray(0, proposed).sort();
        for (let k = proposed - 1; k >= 0 && found < budget; k--) {
          const cell = ranked[k] % CELL_BITS;
          // A neighbour chosen a moment ago may now be too close: fall back
          // within the cell, and if every remembered candidate is blocked, look
          // at the cell once more for corners clear of what has been placed.
          let score = this.nextFreeCandidate(cell);
          if (score === 0 && this.cellScanned[cell] === 1) {
            this.scanCell(image, cell);
            score = this.nextFreeCandidate(cell);
          }
          if (score === 0) continue;
          const slot = cell * CANDIDATES_PER_CELL + this.candNext[cell];
          const u = this.candX[slot] + 0.5;
          const v = this.candY[slot] + 0.5;
          this.candNext[cell]++;
          this.addPoint(u, v);
          this.cellCount[cell]++;
          out[2 * found] = u;
          out[2 * found + 1] = v;
          if (outScore) outScore[found] = score;
          found++;
        }
      }
    }
    return found;
  }

  /**
   * List in `order` the cells holding fewer than `pass` features, those whose
   * surroundings are emptiest first. Returns how many there are.
   *
   * Each entry packs the sort key above the cell index. Cells whose
   * surroundings are equally empty are taken in a fixed scattered order, so
   * that no side of the image is served first.
   */
  private orderCells(pass: number): number {
    const cols = this.cols;
    const rows = this.rows;
    const count = this.cellCount;
    const order = this.order;
    let n = 0;
    for (let cy = 0; cy < rows; cy++) {
      for (let cx = 0; cx < cols; cx++) {
        const cell = cy * cols + cx;
        if (count[cell] >= pass) continue;
        // Room left in the 3×3 block of cells around this one.
        let room = 0;
        for (let y = cy > 0 ? cy - 1 : 0; y <= cy + 1 && y < rows; y++) {
          for (let x = cx > 0 ? cx - 1 : 0; x <= cx + 1 && x < cols; x++) {
            const c = count[y * cols + x];
            if (c < pass) room += pass - c;
          }
        }
        const scatter = Math.imul(cell + 1, 0x9e3779b1) >>> 12;
        order[n++] = (room * CELL_BITS + scatter) * CELL_BITS + cell;
      }
    }
    // Largest key first.
    const listed = order.subarray(0, n).sort();
    for (let i = 0, j = n - 1; i < j; i++, j--) {
      const t = listed[i];
      listed[i] = listed[j];
      listed[j] = t;
    }
    return n;
  }

  /** The grid cell containing pixel coordinates (u, v), or −1 in the border. */
  private cellOf(u: number, v: number): number {
    const cx = this.colOf[Math.floor(u)];
    const cy = this.rowOf[Math.floor(v)];
    if (cx < 0 || cy < 0) return -1;
    return cy * this.cols + cx;
  }

  /** Run FAST over one cell and remember its strongest corners that are clear of existing features. */
  private scanCell(image: GrayImage, cell: number): void {
    const o = this.options;
    const cx = cell % this.cols;
    const cy = (cell - cx) / this.cols;
    const x0 = this.colStart[cx];
    const x1 = this.colStart[cx + 1];
    const y0 = this.rowStart[cy];
    const y1 = this.rowStart[cy + 1];
    const base = cell * CANDIDATES_PER_CELL;
    const list = this.corners;
    let kept = 0;
    let threshold = o.threshold;
    for (;;) {
      list.clear();
      this.fast.detect(image, threshold, list, x0, y0, x1, y1);
      kept = 0;
      for (let k = 0; k < list.count; k++) {
        const x = list.x[k];
        const y = list.y[k];
        const s = list.score[k];
        if (kept === CANDIDATES_PER_CELL && s <= this.candScore[base + kept - 1]) continue;
        if (!this.isFree(x + 0.5, y + 0.5)) continue;
        // Insert into the short list, strongest first.
        let slot = kept < CANDIDATES_PER_CELL ? kept++ : kept - 1;
        while (slot > 0 && this.candScore[base + slot - 1] < s) {
          this.candX[base + slot] = this.candX[base + slot - 1];
          this.candY[base + slot] = this.candY[base + slot - 1];
          this.candScore[base + slot] = this.candScore[base + slot - 1];
          slot--;
        }
        this.candX[base + slot] = x;
        this.candY[base + slot] = y;
        this.candScore[base + slot] = s;
      }
      if (kept > 0 || !o.adaptive || threshold <= o.minThreshold) break;
      threshold = Math.max(o.minThreshold, threshold >> 1);
    }
    this.candCount[cell] = kept;
    this.candNext[cell] = 0;
    this.cellScanned[cell]++;
  }

  /**
   * Skip the cell's candidates that have become too close to a placed feature;
   * return the score of the first that is still free, or 0 when none is left.
   */
  private nextFreeCandidate(cell: number): number {
    const base = cell * CANDIDATES_PER_CELL;
    while (this.candNext[cell] < this.candCount[cell]) {
      const slot = base + this.candNext[cell];
      if (this.isFree(this.candX[slot] + 0.5, this.candY[slot] + 0.5)) return this.candScore[slot];
      this.candNext[cell]++;
    }
    return 0;
  }

  private addPoint(u: number, v: number): void {
    if (this.pointCount === this.pointNext.length) {
      const n = this.pointCount * 2;
      const next = new Int32Array(n);
      const px = new Float32Array(n);
      const py = new Float32Array(n);
      next.set(this.pointNext);
      px.set(this.pointX);
      py.set(this.pointY);
      this.pointNext = next;
      this.pointX = px;
      this.pointY = py;
    }
    const bx = Math.min(this.bucketCols - 1, Math.floor(u / this.bucketSize));
    const by = Math.min(this.bucketRows - 1, Math.floor(v / this.bucketSize));
    const bucket = by * this.bucketCols + bx;
    const k = this.pointCount++;
    this.pointX[k] = u;
    this.pointY[k] = v;
    this.pointNext[k] = this.bucketHead[bucket];
    this.bucketHead[bucket] = k;
  }

  /** True when no placed feature is closer than the minimum distance to (u, v). */
  private isFree(u: number, v: number): boolean {
    const d2 = this.options.minDistance * this.options.minDistance;
    const bx = Math.min(this.bucketCols - 1, Math.floor(u / this.bucketSize));
    const by = Math.min(this.bucketRows - 1, Math.floor(v / this.bucketSize));
    const bx0 = bx > 0 ? bx - 1 : 0;
    const bx1 = bx < this.bucketCols - 1 ? bx + 1 : bx;
    const by0 = by > 0 ? by - 1 : 0;
    const by1 = by < this.bucketRows - 1 ? by + 1 : by;
    for (let y = by0; y <= by1; y++) {
      for (let x = bx0; x <= bx1; x++) {
        for (let k = this.bucketHead[y * this.bucketCols + x]; k >= 0; k = this.pointNext[k]) {
          const dx = this.pointX[k] - u;
          const dy = this.pointY[k] - v;
          if (dx * dx + dy * dy < d2) return false;
        }
      }
    }
    return true;
  }
}
