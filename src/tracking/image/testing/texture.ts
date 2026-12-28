/**
 * A procedural greyscale texture for testing image algorithms.
 *
 * The texture has what real surfaces have and what trackers need: structure at
 * several scales (smooth noise summed over octaves), real corners (rotated
 * rectangles with sharp, high-contrast edges) and small blobs. It is generated
 * from a seed, repeats seamlessly in both directions, and is defined at every
 * real-valued coordinate by bilinear interpolation between its texels, so it
 * is an exact function on a plane: anything rendered from it has a known
 * ground truth.
 */

import { Rng } from '../../../math/index.js';

export interface TextureOptions {
  /** Seed of the random content. */
  seed?: number | string;
  /** Texels per side; a power of two. */
  size?: number;
  /** Number of noise octaves; the coarsest has cells of size / 4 texels. */
  octaves?: number;
  /** Number of rectangles. */
  rectangles?: number;
  /** Number of blobs. */
  blobs?: number;
  /** Scales every departure from mid-grey; 1 uses the full 0–255 range. */
  contrast?: number;
}

export class ProceduralTexture {
  /** Texels per side of the finest level. */
  readonly size: number;
  /**
   * The texture and its box-filtered half-resolution copies (a mip chain),
   * grey levels 0–255 as floats. `mips[0]` is `size × size`, row-major.
   */
  readonly mips: readonly Float32Array[];

  constructor(options: TextureOptions = {}) {
    const size = options.size ?? 1024;
    if (!(size >= 16) || (size & (size - 1)) !== 0) {
      throw new Error('ProceduralTexture: size must be a power of two, at least 16');
    }
    this.size = size;
    const rng = new Rng(options.seed ?? 1);
    const base = generate(size, rng, options);
    const mips = [base];
    for (let s = size; s > 1; s >>= 1) mips.push(halve(mips[mips.length - 1], s));
    this.mips = mips;
  }

  /**
   * The texture at coordinates (u, v), where one repeat of the pattern is the
   * unit square: bilinear between texel centres, periodic.
   */
  sample(u: number, v: number): number {
    return sampleLevel(this.mips[0], this.size, u * this.size, v * this.size);
  }

  /**
   * The texture averaged over a footprint of about 2^lod texels (trilinear
   * mip-mapping): what a pixel covering that much of the surface sees.
   */
  sampleLod(u: number, v: number, lod: number): number {
    const maxLevel = this.mips.length - 1;
    const l = lod <= 0 ? 0 : lod >= maxLevel ? maxLevel : lod;
    const l0 = Math.floor(l);
    const f = l - l0;
    const x = u * this.size;
    const y = v * this.size;
    const a = sampleLevel(this.mips[l0], this.size >> l0, x / (1 << l0), y / (1 << l0));
    if (f === 0 || l0 === maxLevel) return a;
    const l1 = l0 + 1;
    const b = sampleLevel(this.mips[l1], this.size >> l1, x / (1 << l1), y / (1 << l1));
    return a + f * (b - a);
  }
}

/**
 * Bilinear sample of a periodic square level at (x, y) in its own texel units,
 * where texel (i, j) covers [i, i+1) × [j, j+1) and has its centre at i + 0.5.
 */
function sampleLevel(data: Float32Array, size: number, x: number, y: number): number {
  const mask = size - 1;
  const fx = x - 0.5;
  const fy = y - 0.5;
  const ix = Math.floor(fx);
  const iy = Math.floor(fy);
  const wx = fx - ix;
  const wy = fy - iy;
  const x0 = ix & mask;
  const x1 = (ix + 1) & mask;
  const r0 = (iy & mask) * size;
  const r1 = ((iy + 1) & mask) * size;
  const top = data[r0 + x0] + wx * (data[r0 + x1] - data[r0 + x0]);
  const bottom = data[r1 + x0] + wx * (data[r1 + x1] - data[r1 + x0]);
  return top + wy * (bottom - top);
}

/** Average 2×2 blocks. */
function halve(src: Float32Array, size: number): Float32Array {
  const half = size >> 1;
  const dst = new Float32Array(half * half);
  for (let y = 0; y < half; y++) {
    for (let x = 0; x < half; x++) {
      const i = 2 * y * size + 2 * x;
      dst[y * half + x] = 0.25 * (src[i] + src[i + 1] + src[i + size] + src[i + size + 1]);
    }
  }
  return dst;
}

/**
 * Add one octave of periodic value noise: random values on a lattice of
 * `cells × cells` points, blended smoothly in between, scaled to ±amplitude.
 */
function addValueNoise(
  out: Float32Array,
  size: number,
  cells: number,
  amplitude: number,
  rng: Rng,
): void {
  const lattice = new Float32Array(cells * cells);
  for (let i = 0; i < lattice.length; i++) lattice[i] = rng.range(-1, 1);
  const period = size / cells;
  const i0 = new Int32Array(size);
  const i1 = new Int32Array(size);
  const w = new Float32Array(size);
  for (let x = 0; x < size; x++) {
    const p = (x + 0.5) / period;
    const c = Math.floor(p);
    const t = p - c;
    i0[x] = c % cells;
    i1[x] = (c + 1) % cells;
    w[x] = t * t * (3 - 2 * t);
  }
  for (let y = 0; y < size; y++) {
    const r0 = i0[y] * cells;
    const r1 = i1[y] * cells;
    const wy = w[y];
    const row = y * size;
    for (let x = 0; x < size; x++) {
      const a = lattice[r0 + i0[x]];
      const b = lattice[r0 + i1[x]];
      const c = lattice[r1 + i0[x]];
      const d = lattice[r1 + i1[x]];
      const top = a + w[x] * (b - a);
      const bottom = c + w[x] * (d - c);
      out[row + x] += amplitude * (top + wy * (bottom - top));
    }
  }
}

function generate(size: number, rng: Rng, options: TextureOptions): Float32Array {
  const octaves = options.octaves ?? 6;
  const rectangles = options.rectangles ?? Math.round(300 * (size / 1024) ** 2);
  const blobs = options.blobs ?? Math.round(200 * (size / 1024) ** 2);
  const contrast = options.contrast ?? 1;
  const mask = size - 1;

  // Smooth structure: octaves of value noise, each half the scale of the last.
  const value = new Float32Array(size * size);
  // The finest octaves on their own, to give the flat rectangles some grain.
  const grain = new Float32Array(size * size);
  const noiseRng = rng.fork('noise');
  let amplitude = 30;
  for (let o = 0; o < octaves; o++) {
    const cells = Math.min(size / 2, 4 << o);
    addValueNoise(value, size, cells, amplitude, noiseRng);
    if (o >= octaves - 3) addValueNoise(grain, size, cells, 0.6 * amplitude, noiseRng);
    amplitude *= 0.82;
  }
  for (let i = 0; i < value.length; i++) value[i] += 128;

  // Corners: rotated rectangles of random size and brightness, edges one texel soft.
  const rectRng = rng.fork('rectangles');
  for (let r = 0; r < rectangles; r++) {
    const cx = rectRng.range(0, size);
    const cy = rectRng.range(0, size);
    const halfA = 3 * Math.pow(27, rectRng.float()); // 3 … 81 texels, log-uniform
    const halfB = halfA * rectRng.range(0.3, 1);
    const angle = rectRng.range(0, Math.PI);
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const level = rectRng.range(15, 240);
    const reach = Math.ceil(Math.hypot(halfA, halfB)) + 1;
    const xBegin = Math.floor(cx) - reach;
    const yBegin = Math.floor(cy) - reach;
    for (let y = yBegin; y <= yBegin + 2 * reach; y++) {
      const dy = y + 0.5 - cy;
      const row = (y & mask) * size;
      for (let x = xBegin; x <= xBegin + 2 * reach; x++) {
        const dx = x + 0.5 - cx;
        const a = Math.abs(cos * dx + sin * dy) - halfA;
        const b = Math.abs(-sin * dx + cos * dy) - halfB;
        const distance = a > b ? a : b; // signed distance to the edge (inside < 0)
        if (distance >= 0.5) continue;
        const cover = distance <= -0.5 ? 1 : 0.5 - distance;
        const i = row + (x & mask);
        value[i] += cover * (level + grain[i] - value[i]);
      }
    }
  }

  // Blobs: small soft discs, brighter or darker than what is underneath.
  const blobRng = rng.fork('blobs');
  for (let b = 0; b < blobs; b++) {
    const cx = blobRng.range(0, size);
    const cy = blobRng.range(0, size);
    const radius = blobRng.range(2.5, 12);
    const strength = (blobRng.float() < 0.5 ? -1 : 1) * blobRng.range(40, 110);
    const reach = Math.ceil(radius) + 1;
    const xBegin = Math.floor(cx) - reach;
    const yBegin = Math.floor(cy) - reach;
    for (let y = yBegin; y <= yBegin + 2 * reach; y++) {
      const dy = y + 0.5 - cy;
      const row = (y & mask) * size;
      for (let x = xBegin; x <= xBegin + 2 * reach; x++) {
        const dx = x + 0.5 - cx;
        const t = Math.hypot(dx, dy) / radius;
        if (t >= 1) continue;
        // Flat top, edge falling off over the outer 30% of the radius.
        const edge = t < 0.7 ? 1 : 1 - ((t - 0.7) / 0.3) ** 2 * (3 - 2 * ((t - 0.7) / 0.3));
        value[row + (x & mask)] += strength * edge;
      }
    }
  }

  for (let i = 0; i < value.length; i++) {
    const v = 128 + contrast * (value[i] - 128);
    value[i] = v < 0 ? 0 : v > 255 ? 255 : v;
  }
  return value;
}
