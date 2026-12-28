/**
 * Procedural surface textures for the simulated room.
 *
 * Every texture is painted here from a seed: there are no image files. That
 * keeps the project free of third-party assets, makes the room identical on
 * every machine, and gives the tracking cameras what they need: surfaces with
 * detail at several scales and plenty of corners.
 *
 * Painting is done in linear light on a square canvas and encoded to sRGB
 * bytes at the end. All layers have the same size so that they can be uploaded
 * as one array texture.
 */

import { Rng, clamp } from '../math/index.js';

export const TEXTURE_SIZE = 512;

export interface TextureSet {
  size: number;
  /** One RGBA8 image (sRGB-encoded) per layer, row-major, top row first. */
  layers: Uint8Array[];
  names: string[];
}

type RGB = [number, number, number];

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function linearToSrgb(c: number): number {
  return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

/** '#rrggbb' (sRGB) to linear RGB. */
export function hex(color: string): RGB {
  const n = parseInt(color.slice(1), 16);
  return [
    srgbToLinear(((n >> 16) & 255) / 255),
    srgbToLinear(((n >> 8) & 255) / 255),
    srgbToLinear((n & 255) / 255),
  ];
}

function mix(a: RGB, b: RGB, t: number): RGB {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

function hash2(ix: number, iy: number, seed: number): number {
  let h = Math.imul(ix, 0x27d4eb2d) ^ Math.imul(iy, 0x165667b1) ^ Math.imul(seed, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Value noise in [0, 1] that tiles with period `period` (in lattice cells). */
function tileNoise(x: number, y: number, period: number, seed: number): number {
  const x0 = Math.floor(x),
    y0 = Math.floor(y);
  const fx = x - x0,
    fy = y - y0;
  const ux = fx * fx * (3 - 2 * fx),
    uy = fy * fy * (3 - 2 * fy);
  const wrap = (i: number) => ((i % period) + period) % period;
  const a = hash2(wrap(x0), wrap(y0), seed),
    b = hash2(wrap(x0 + 1), wrap(y0), seed);
  const c = hash2(wrap(x0), wrap(y0 + 1), seed),
    d = hash2(wrap(x0 + 1), wrap(y0 + 1), seed);
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

/** Fractal noise in roughly [0, 1], tiling over the unit square. */
function fbm(u: number, v: number, cells: number, octaves: number, seed: number): number {
  let sum = 0,
    amp = 0.5,
    norm = 0,
    period = cells;
  for (let o = 0; o < octaves; o++) {
    sum += amp * tileNoise(u * period, v * period, period, seed + o * 101);
    norm += amp;
    amp *= 0.5;
    period *= 2;
  }
  return sum / norm;
}

/** A square canvas in linear RGB. Coordinates are in [0, 1], v down. */
class Painter {
  readonly n: number;
  readonly px: Float32Array;

  constructor(n = TEXTURE_SIZE) {
    this.n = n;
    this.px = new Float32Array(n * n * 3);
  }

  /** Set every pixel from a function of (u, v). */
  paint(fn: (u: number, v: number) => RGB): this {
    const n = this.n;
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const c = fn((x + 0.5) / n, (y + 0.5) / n);
        const i = (y * n + x) * 3;
        this.px[i] = c[0];
        this.px[i + 1] = c[1];
        this.px[i + 2] = c[2];
      }
    }
    return this;
  }

  /** Blend a colour over the pixels where `coverage(u, v)` is positive (0 to 1). */
  layer(color: RGB, coverage: (u: number, v: number) => number): this {
    const n = this.n;
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const a = clamp(coverage((x + 0.5) / n, (y + 0.5) / n), 0, 1);
        if (a <= 0) continue;
        const i = (y * n + x) * 3;
        this.px[i] += (color[0] - this.px[i]) * a;
        this.px[i + 1] += (color[1] - this.px[i + 1]) * a;
        this.px[i + 2] += (color[2] - this.px[i + 2]) * a;
      }
    }
    return this;
  }

  rect(u0: number, v0: number, u1: number, v1: number, color: RGB): this {
    const n = this.n;
    const x0 = clamp(Math.round(u0 * n), 0, n),
      x1 = clamp(Math.round(u1 * n), 0, n);
    const y0 = clamp(Math.round(v0 * n), 0, n),
      y1 = clamp(Math.round(v1 * n), 0, n);
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const i = (y * n + x) * 3;
        this.px[i] = color[0];
        this.px[i + 1] = color[1];
        this.px[i + 2] = color[2];
      }
    }
    return this;
  }

  /** Anti-aliased disc. */
  disc(cu: number, cv: number, radius: number, color: RGB): this {
    const edge = 1.5 / this.n;
    return this.layer(color, (u, v) => (radius - Math.hypot(u - cu, v - cv)) / edge + 0.5);
  }

  /** Anti-aliased ring. */
  ring(cu: number, cv: number, radius: number, width: number, color: RGB): this {
    const edge = 1.5 / this.n;
    return this.layer(
      color,
      (u, v) => (width / 2 - Math.abs(Math.hypot(u - cu, v - cv) - radius)) / edge + 0.5,
    );
  }

  /** Anti-aliased filled triangle. */
  triangle(a: [number, number], b: [number, number], c: [number, number], color: RGB): this {
    const edge = 1.5 / this.n;
    const side = (p: [number, number], q: [number, number], u: number, v: number) => {
      const dx = q[0] - p[0],
        dy = q[1] - p[1];
      return ((u - p[0]) * dy - (v - p[1]) * dx) / Math.hypot(dx, dy);
    };
    const sign = side(a, b, c[0], c[1]) > 0 ? 1 : -1;
    return this.layer(color, (u, v) => {
      // Inside, the point is on the same side of every edge as the opposite corner.
      const d = Math.min(side(a, b, u, v) * sign, side(b, c, u, v) * sign, side(c, a, u, v) * sign);
      return d / edge + 0.5;
    });
  }

  /** Multiply every pixel by a function of (u, v): shading, grain, wear. */
  shade(fn: (u: number, v: number) => number): this {
    const n = this.n;
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const s = fn((x + 0.5) / n, (y + 0.5) / n);
        const i = (y * n + x) * 3;
        this.px[i] *= s;
        this.px[i + 1] *= s;
        this.px[i + 2] *= s;
      }
    }
    return this;
  }

  toBytes(): Uint8Array {
    const n = this.n;
    const out = new Uint8Array(n * n * 4);
    for (let i = 0, j = 0; i < n * n * 3; i += 3, j += 4) {
      out[j] = Math.round(255 * linearToSrgb(clamp(this.px[i], 0, 1)));
      out[j + 1] = Math.round(255 * linearToSrgb(clamp(this.px[i + 1], 0, 1)));
      out[j + 2] = Math.round(255 * linearToSrgb(clamp(this.px[i + 2], 0, 1)));
      out[j + 3] = 255;
    }
    return out;
  }
}

// ------------------------------------------------------------------ the textures

function planks(seed: number): Painter {
  // Floorboards running along v: 8 boards across, staggered joints, grain along the board.
  const boards = 8;
  const base = hex('#b98b5e');
  const dark = hex('#8a6038');
  return new Painter().paint((u, v) => {
    const b = Math.floor(u * boards);
    const fu = u * boards - b;
    const offset = hash2(b, 0, seed);
    const along = v + offset;
    const piece = Math.floor(along * 2);
    const tint = 0.78 + 0.4 * hash2(b, piece, seed + 7);
    const grain = fbm(u * 6, v * 0.9 + offset, 8, 4, seed + b);
    const rings = 0.5 + 0.5 * Math.sin(40 * grain + along * 9);
    let c = mix(dark, base, 0.55 + 0.45 * rings);
    c = [c[0] * tint, c[1] * tint, c[2] * tint];
    // Gaps between boards and at the joints.
    const gap = Math.min(fu, 1 - fu) * (512 / boards);
    const joint = Math.abs(along * 2 - Math.round(along * 2)) * 256;
    const g = clamp(Math.min(gap, joint) / 1.6, 0.25, 1);
    return [c[0] * g, c[1] * g, c[2] * g];
  });
}

function plaster(seed: number, color: string): Painter {
  const base = hex(color);
  return new Painter().paint((u, v) => {
    const n = fbm(u, v, 6, 5, seed);
    const fine = fbm(u, v, 64, 2, seed + 50);
    // Subtle, as on a real painted wall, yet enough for a camera to find corners in.
    const s = 0.84 + 0.22 * n + 0.09 * (fine - 0.5);
    return [base[0] * s, base[1] * s, base[2] * s];
  });
}

function rug(seed: number): Painter {
  const field = hex('#1f4e5f');
  const cream = hex('#efe6d2');
  const coral = hex('#e4694a');
  const gold = hex('#e0a730');
  const p = new Painter().paint(() => field);
  // Border bands.
  p.layer(cream, (u, v) => {
    const d = Math.min(u, v, 1 - u, 1 - v);
    return d > 0.03 && d < 0.05 ? 1 : 0;
  });
  p.layer(coral, (u, v) => {
    const d = Math.min(u, v, 1 - u, 1 - v);
    return d > 0.065 && d < 0.075 ? 1 : 0;
  });
  // A lattice of diamonds, each with its own motif: plenty of distinct corners.
  const cells = 6;
  p.layer(cream, (u, v) => {
    if (Math.min(u, v, 1 - u, 1 - v) < 0.1) return 0;
    const cu = (u - 0.1) / 0.8,
      cv = (v - 0.1) / 0.8;
    const fx = cu * cells - Math.floor(cu * cells) - 0.5;
    const fy = cv * cells - Math.floor(cv * cells) - 0.5;
    const d = Math.abs(fx) + Math.abs(fy);
    return d > 0.3 && d < 0.38 ? 1 : 0;
  });
  p.layer(gold, (u, v) => {
    if (Math.min(u, v, 1 - u, 1 - v) < 0.1) return 0;
    const cu = (u - 0.1) / 0.8,
      cv = (v - 0.1) / 0.8;
    const ix = Math.floor(cu * cells),
      iy = Math.floor(cv * cells);
    const fx = cu * cells - ix - 0.5,
      fy = cv * cells - iy - 0.5;
    const kind = Math.floor(hash2(ix, iy, seed) * 4);
    if (kind === 0) return Math.max(Math.abs(fx), Math.abs(fy)) < 0.1 ? 1 : 0;
    if (kind === 1) return Math.hypot(fx, fy) < 0.12 ? 1 : 0;
    if (kind === 2)
      return Math.abs(fx) < 0.04 || Math.abs(fy) < 0.04
        ? Math.abs(fx) + Math.abs(fy) < 0.2
          ? 1
          : 0
        : 0;
    return Math.abs(fx) + Math.abs(fy) < 0.13 ? 1 : 0;
  });
  // Pile: fine weave.
  return p.shade((u, v) => 0.85 + 0.3 * fbm(u, v, 128, 2, seed + 3));
}

function fabric(seed: number, color: string): Painter {
  const base = hex(color);
  return new Painter().paint((u, v) => {
    const weave =
      0.5 + 0.25 * Math.sin(u * 2 * Math.PI * 96) + 0.25 * Math.sin(v * 2 * Math.PI * 96);
    const n = fbm(u, v, 12, 4, seed);
    const s = 0.72 + 0.22 * weave + 0.3 * (n - 0.5);
    return [base[0] * s, base[1] * s, base[2] * s];
  });
}

function wood(seed: number, color: string): Painter {
  const base = hex(color);
  return new Painter().paint((u, v) => {
    const grain = fbm(u * 1.0, v * 8, 4, 5, seed);
    const rings = 0.5 + 0.5 * Math.sin(60 * grain + u * 14);
    const s = 0.7 + 0.45 * rings * (0.7 + 0.6 * fbm(u, v, 24, 2, seed + 9));
    return [base[0] * s, base[1] * s, base[2] * s];
  });
}

function books(seed: number): Painter {
  // A row of spines seen from the front, repeating along u.
  const rng = new Rng(seed);
  const palette = [
    '#c8553d',
    '#28536b',
    '#f2d0a4',
    '#588157',
    '#3d405b',
    '#e07a5f',
    '#f4f1de',
    '#81b29a',
    '#b5838d',
    '#22223b',
  ].map(hex);
  const p = new Painter().paint(() => hex('#201a16'));
  let u = 0;
  while (u < 1) {
    const w = rng.range(0.035, 0.085);
    const top = rng.range(0.02, 0.2);
    const color = palette[rng.int(palette.length)];
    const u1 = Math.min(1, u + w);
    p.rect(u + 0.004, top, u1 - 0.002, 1, color);
    // Title block and bands on the spine.
    const ink = color[0] + color[1] + color[2] > 0.9 ? hex('#1b1b1b') : hex('#f3ead7');
    const mid = (u + u1) / 2;
    const tw = (u1 - u) * 0.3;
    p.rect(mid - tw, top + 0.12, mid + tw, top + 0.12 + rng.range(0.1, 0.3), ink);
    p.rect(u + 0.004, 0.88, u1 - 0.002, 0.9, ink);
    if (rng.float() < 0.5) p.rect(u + 0.004, top + 0.04, u1 - 0.002, top + 0.055, ink);
    u = u1;
  }
  return p.shade((uu, v) => 0.85 + 0.25 * fbm(uu, v, 48, 2, seed + 1));
}

function posterShapes(seed: number): Painter {
  // Bold geometric print.
  const rng = new Rng(seed);
  const paper = hex('#f3ead7');
  const palette = ['#e4572e', '#17bebb', '#ffc914', '#2e282a', '#76b041', '#3a5a9b'].map(hex);
  const p = new Painter().paint(() => paper);
  for (let i = 0; i < 14; i++) {
    const color = palette[rng.int(palette.length)];
    const cu = rng.range(0.12, 0.88),
      cv = rng.range(0.12, 0.88),
      s = rng.range(0.06, 0.2);
    const kind = rng.int(4);
    if (kind === 0) p.disc(cu, cv, s, color);
    else if (kind === 1) p.rect(cu - s, cv - s * 0.6, cu + s, cv + s * 0.6, color);
    else if (kind === 2) p.triangle([cu, cv - s], [cu + s, cv + s], [cu - s, cv + s], color);
    else p.ring(cu, cv, s, s * 0.35, color);
  }
  // White margin and a thin dark frame line.
  p.layer(paper, (u, v) => (Math.min(u, v, 1 - u, 1 - v) < 0.06 ? 1 : 0));
  p.layer(hex('#2e282a'), (u, v) => {
    const d = Math.min(u, v, 1 - u, 1 - v);
    return d > 0.06 && d < 0.068 ? 1 : 0;
  });
  return p.shade((u, v) => 0.94 + 0.1 * fbm(u, v, 32, 2, seed + 5));
}

function posterMap(seed: number): Painter {
  // An invented map: land, sea, contour lines and a grid.
  const sea = hex('#bcd9e6');
  const land = hex('#e9dcb5');
  const high = hex('#b9a26a');
  const ink = hex('#33415c');
  const p = new Painter().paint((u, v) => {
    const h = fbm(u, v, 3, 6, seed);
    if (h < 0.5) return mix(sea, hex('#8fbfd4'), clamp((0.5 - h) * 6, 0, 1));
    const t = clamp((h - 0.5) * 5, 0, 1);
    const c = mix(land, high, t);
    const contour = Math.abs(((h * 40) % 1) - 0.5) < 0.06 ? 0.7 : 1;
    return [c[0] * contour, c[1] * contour, c[2] * contour];
  });
  p.layer(ink, (u, v) => {
    const h = fbm(u, v, 3, 6, seed);
    return Math.abs(h - 0.5) < 0.004 ? 1 : 0;
  });
  p.layer(ink, (u, v) => {
    const gu = Math.abs(((u * 8) % 1) - 0.5),
      gv = Math.abs(((v * 8) % 1) - 0.5);
    return gu > 0.492 || gv > 0.492 ? 0.5 : 0;
  });
  p.layer(hex('#f6f1e4'), (u, v) => (Math.min(u, v, 1 - u, 1 - v) < 0.05 ? 1 : 0));
  return p;
}

function checkerboard(): Painter {
  // A camera calibration target: 9 × 9 squares with a white margin.
  const white = hex('#f4f4f0');
  const black = hex('#161616');
  return new Painter().paint((u, v) => {
    const m = 0.08;
    if (u < m || v < m || u > 1 - m || v > 1 - m) return white;
    const ix = Math.floor(((u - m) / (1 - 2 * m)) * 9);
    const iy = Math.floor(((v - m) / (1 - 2 * m)) * 9);
    return (ix + iy) % 2 === 0 ? black : white;
  });
}

function windowView(seed: number): Painter {
  // What is outside the window: sky, haze and a far skyline. Emissive.
  const top = hex('#5b9bd5');
  const horizon = hex('#f6e7cf');
  const p = new Painter().paint((u, v) => {
    const t = clamp(v / 0.72, 0, 1);
    let c = mix(top, horizon, Math.pow(t, 1.6));
    const cloud = fbm(u * 1.5, v * 3, 4, 5, seed);
    const k = clamp((cloud - 0.55) * 4, 0, 1) * (1 - t * 0.6);
    c = mix(c, [1, 1, 1], k * 0.8);
    return c;
  });
  const rng = new Rng(seed);
  const far = hex('#8fa3b5');
  const near = hex('#5c6f80');
  let u = 0;
  while (u < 1) {
    const w = rng.range(0.03, 0.09);
    const h = rng.range(0.04, 0.2);
    p.rect(u, 0.74 - h, Math.min(1, u + w), 1, rng.float() < 0.5 ? far : near);
    u += w;
  }
  p.rect(0, 0.8, 1, 1, hex('#4b6a4f'));
  return p;
}

function metal(seed: number, color: string): Painter {
  const base = hex(color);
  return new Painter().paint((u, v) => {
    // Brushed along u: fine streaks across v, with slow variation in tone along the piece.
    const brushed = fbm(u * 0.5, v * 40, 8, 3, seed);
    const tone = fbm(u, v, 3, 2, seed + 11);
    const s = 0.8 + 0.5 * (brushed - 0.5) + 0.25 * (tone - 0.5);
    return [base[0] * s, base[1] * s, base[2] * s];
  });
}

function leaves(seed: number): Painter {
  const a = hex('#2f6b3a');
  const b = hex('#6aa84f');
  return new Painter().paint((u, v) => {
    const n = fbm(u, v, 10, 4, seed);
    const veins = Math.abs(Math.sin(u * 60 + n * 8)) < 0.12 ? 0.7 : 1;
    const c = mix(a, b, n);
    return [c[0] * veins, c[1] * veins, c[2] * veins];
  });
}

function screen(seed: number): Painter {
  // A laptop screen showing a code editor. Emissive.
  const rng = new Rng(seed);
  const bg = hex('#1e2430');
  const p = new Painter().paint(() => bg);
  p.rect(0, 0, 1, 0.06, hex('#2b3342'));
  p.rect(0, 0.06, 0.2, 1, hex('#232a37'));
  const inks = ['#8fbcbb', '#d08770', '#a3be8c', '#ebcb8b', '#b48ead', '#d8dee9'].map(hex);
  for (let row = 0; row < 26; row++) {
    const v0 = 0.09 + row * 0.034;
    let u = 0.23 + 0.03 * rng.int(4);
    const words = 1 + rng.int(6);
    for (let k = 0; k < words && u < 0.95; k++) {
      const w = rng.range(0.03, 0.14);
      p.rect(u, v0, Math.min(0.97, u + w), v0 + 0.016, inks[rng.int(inks.length)]);
      u += w + 0.015;
    }
    if (rng.float() < 0.5)
      p.rect(0.03, v0, 0.03 + rng.range(0.05, 0.14), v0 + 0.014, hex('#5e6a80'));
  }
  return p;
}

function flat(color: string, seed: number): Painter {
  const base = hex(color);
  return new Painter().paint((u, v) => {
    const s = 0.94 + 0.12 * fbm(u, v, 16, 3, seed);
    return [base[0] * s, base[1] * s, base[2] * s];
  });
}

/** Names of the texture layers, in order. Materials refer to layers by these names. */
export const TEXTURE_NAMES = [
  'planks',
  'plaster',
  'ceiling',
  'rug',
  'fabric',
  'walnut',
  'oak',
  'books',
  'posterShapes',
  'posterMap',
  'checkerboard',
  'windowView',
  'metal',
  'leaves',
  'screen',
  'ceramic',
] as const;

export type TextureName = (typeof TEXTURE_NAMES)[number];

/** Paint one texture layer: an RGBA8 image, sRGB-encoded, row-major, top row first. */
export function paintTexture(name: TextureName, seed = 1): Uint8Array {
  const s = (label: string) => new Rng(seed).fork(label).uint32();
  switch (name) {
    case 'planks':
      return planks(s('planks')).toBytes();
    case 'plaster':
      return plaster(s('plaster'), '#e8e2d6').toBytes();
    case 'ceiling':
      return plaster(s('ceiling'), '#ece9e3').toBytes();
    case 'rug':
      return rug(s('rug')).toBytes();
    case 'fabric':
      return fabric(s('fabric'), '#b8873a').toBytes();
    case 'walnut':
      return wood(s('walnut'), '#6b4a34').toBytes();
    case 'oak':
      return wood(s('oak'), '#c79f6f').toBytes();
    case 'books':
      return books(s('books')).toBytes();
    case 'posterShapes':
      return posterShapes(s('posterShapes')).toBytes();
    case 'posterMap':
      return posterMap(s('posterMap')).toBytes();
    case 'checkerboard':
      return checkerboard().toBytes();
    case 'windowView':
      return windowView(s('windowView')).toBytes();
    case 'metal':
      return metal(s('metal'), '#3a3d42').toBytes();
    case 'leaves':
      return leaves(s('leaves')).toBytes();
    case 'screen':
      return screen(s('screen')).toBytes();
    case 'ceramic':
      return flat('#e9e6df', s('ceramic')).toBytes();
  }
}

/** Paint every texture layer. Takes most of a second, so do it only when the images are needed. */
export function generateTextures(seed = 1): TextureSet {
  return {
    size: TEXTURE_SIZE,
    names: [...TEXTURE_NAMES],
    layers: TEXTURE_NAMES.map((name) => paintTexture(name, seed)),
  };
}

export function textureLayer(name: TextureName): number {
  return TEXTURE_NAMES.indexOf(name);
}
