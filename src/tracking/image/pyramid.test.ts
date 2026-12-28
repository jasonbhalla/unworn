import { describe, expect, it } from 'vitest';
import { Rng } from '../../math/index.js';
import type { GrayImage } from '../types.js';
import { sampleBilinear, samplePatch, samplePatchWarped } from './patch.js';
import { ImagePyramid, imageGradients, levelSize, maxPyramidLevels } from './pyramid.js';
import { blankImage, noiseImage } from './testing/index.js';

/** The textbook definition: [1 4 6 4 1]² / 256 around pixel (2x, 2y), edges repeated. */
function referenceDownsample(image: GrayImage): GrayImage {
  const w = (image.width + 1) >> 1;
  const h = (image.height + 1) >> 1;
  const out = blankImage(w, h);
  const taps = [1, 4, 6, 4, 1];
  const at = (x: number, y: number): number => {
    const cx = Math.min(image.width - 1, Math.max(0, x));
    const cy = Math.min(image.height - 1, Math.max(0, y));
    return image.data[cy * image.width + cx];
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let j = -2; j <= 2; j++) {
        for (let i = -2; i <= 2; i++) sum += taps[i + 2] * taps[j + 2] * at(2 * x + i, 2 * y + j);
      }
      out.data[y * w + x] = (sum + 128) >> 8;
    }
  }
  return out;
}

function levelPixels(pyramid: ImagePyramid, level: number): Uint8Array {
  const l = pyramid.levels[level];
  const out = new Uint8Array(l.width * l.height);
  for (let y = 0; y < l.height; y++) {
    for (let x = 0; x < l.width; x++) out[y * l.width + x] = l.data[l.origin + y * l.stride + x];
  }
  return out;
}

describe('ImagePyramid', () => {
  it('reports level sizes', () => {
    expect(levelSize(640, 0)).toBe(640);
    expect(levelSize(640, 3)).toBe(80);
    expect(levelSize(37, 1)).toBe(19);
    expect(levelSize(37, 2)).toBe(10);
    expect(maxPyramidLevels(640, 480)).toBe(5); // 480, 240, 120, 60, 30
    expect(maxPyramidLevels(640, 480, 100)).toBe(3);
    expect(maxPyramidLevels(20, 20)).toBe(1);
  });

  it('matches the definition of the binomial pyramid exactly, for odd and even sizes', () => {
    for (const [w, h] of [
      [64, 48],
      [37, 23],
      [5, 9],
    ]) {
      const image = noiseImage(w, h, new Rng(w * 100 + h));
      const pyramid = new ImagePyramid(w, h, 3);
      pyramid.build(image);
      expect(levelPixels(pyramid, 0)).toEqual(image.data);
      let reference = image;
      for (let level = 1; level < 3; level++) {
        reference = referenceDownsample(reference);
        expect(pyramid.levels[level].width).toBe(reference.width);
        expect(pyramid.levels[level].height).toBe(reference.height);
        expect(levelPixels(pyramid, level)).toEqual(reference.data);
      }
    }
  });

  it('keeps a constant image constant and a ramp a ramp', () => {
    const flat = blankImage(40, 30, 137);
    const pyramid = new ImagePyramid(40, 30, 3);
    pyramid.build(flat);
    for (const level of pyramid.levels) expect(new Set(level.data)).toEqual(new Set([137]));

    // I(x, y) = 2x + 3y. Away from the edges, pixel i of the next level sits on pixel 2i.
    const ramp = blankImage(40, 30);
    for (let y = 0; y < 30; y++) for (let x = 0; x < 40; x++) ramp.data[y * 40 + x] = 2 * x + 3 * y;
    pyramid.build(ramp);
    const l1 = pyramid.levels[1];
    for (let y = 1; y < l1.height - 1; y++) {
      for (let x = 1; x < l1.width - 1; x++) {
        expect(l1.data[l1.origin + y * l1.stride + x]).toBe(2 * (2 * x) + 3 * (2 * y));
      }
    }
  });

  it('puts a blob at half its position on the next level', () => {
    const w = 96;
    const h = 80;
    const image = blankImage(w, h);
    const cx = 41.3;
    const cy = 33.8; // index coordinates
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const d2 = (x - cx) ** 2 + (y - cy) ** 2;
        image.data[y * w + x] = Math.round(240 * Math.exp(-d2 / (2 * 5 * 5)));
      }
    }
    const pyramid = new ImagePyramid(w, h, 3);
    pyramid.build(image);
    pyramid.levels.forEach((level, index) => {
      let sum = 0;
      let sx = 0;
      let sy = 0;
      for (let y = 0; y < level.height; y++) {
        for (let x = 0; x < level.width; x++) {
          const v = level.data[level.origin + y * level.stride + x];
          sum += v;
          sx += v * x;
          sy += v * y;
        }
      }
      expect(sx / sum).toBeCloseTo(cx / 2 ** index, 1);
      expect(sy / sum).toBeCloseTo(cy / 2 ** index, 1);
    });
  });

  it('surrounds the higher levels with copies of their edge pixels', () => {
    const image = noiseImage(50, 34, new Rng(3));
    const pyramid = new ImagePyramid(50, 34, 3, 6);
    pyramid.build(image);
    expect(pyramid.levels[0].padding).toBe(0);
    for (const level of pyramid.levels.slice(1)) {
      expect(level.padding).toBe(6);
      for (let y = -6; y < level.height + 6; y++) {
        for (let x = -6; x < level.width + 6; x++) {
          const ex = Math.min(level.width - 1, Math.max(0, x));
          const ey = Math.min(level.height - 1, Math.max(0, y));
          expect(level.data[level.origin + y * level.stride + x]).toBe(
            level.data[level.origin + ey * level.stride + ex],
          );
        }
      }
    }
  });

  it('reuses its buffers: a rebuild leaves no trace of the image before', () => {
    const a = noiseImage(64, 48, new Rng(1));
    const b = noiseImage(64, 48, new Rng(2));
    const reused = new ImagePyramid(64, 48, 4);
    reused.build(a);
    const buffers = reused.levels.map((level) => level.data);
    reused.build(b);
    const fresh = new ImagePyramid(64, 48, 4);
    fresh.build(b);
    reused.levels.forEach((level, index) => {
      expect(level.data).toBe(buffers[index]);
      expect(level.data).toEqual(fresh.levels[index].data);
    });
    // The input is copied: changing it afterwards changes nothing.
    b.data.fill(0);
    expect(levelPixels(reused, 0)).toEqual(levelPixels(fresh, 0));
  });

  it('rejects an image of the wrong size and impossible settings', () => {
    const pyramid = new ImagePyramid(32, 32, 2);
    expect(() => pyramid.build(blankImage(33, 32))).toThrow();
    expect(() => new ImagePyramid(0, 10, 1)).toThrow();
    expect(() => new ImagePyramid(10, 10, 0)).toThrow();
  });

  it('handles a one-pixel image', () => {
    const pyramid = new ImagePyramid(1, 1, 3);
    pyramid.build(blankImage(1, 1, 99));
    for (const level of pyramid.levels) {
      expect(level.width).toBe(1);
      expect(level.data[level.origin]).toBe(99);
    }
  });
});

describe('imageGradients', () => {
  it('gives twice the slope inside the image and the one-sided difference at its edges', () => {
    const w = 12;
    const h = 9;
    const ramp = blankImage(w, h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) ramp.data[y * w + x] = 5 * x + 7 * y;
    const pyramid = new ImagePyramid(w, h, 1);
    pyramid.build(ramp);
    const gx = new Int16Array(w * h);
    const gy = new Int16Array(w * h);
    imageGradients(pyramid.levels[0], gx, gy);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        expect(gx[y * w + x]).toBe(x === 0 || x === w - 1 ? 5 : 10);
        expect(gy[y * w + x]).toBe(y === 0 || y === h - 1 ? 7 : 14);
      }
    }
    expect(() => imageGradients(pyramid.levels[0], new Int16Array(3), gy)).toThrow();
  });
});

describe('patch sampling', () => {
  const image = noiseImage(40, 32, new Rng(9));
  const pyramid = new ImagePyramid(40, 32, 2, 8);
  pyramid.build(image);

  it('samplePatch agrees with one bilinear sample per element', () => {
    const n = 7;
    const out = new Float32Array(n * n);
    for (const level of pyramid.levels) {
      const cx = level.width / 2 + 0.37;
      const cy = level.height / 2 - 0.81;
      samplePatch(level, cx, cy, n, out);
      for (let j = 0; j < n; j++) {
        for (let i = 0; i < n; i++) {
          expect(out[j * n + i]).toBeCloseTo(sampleBilinear(level, cx + i - 3, cy + j - 3), 3);
        }
      }
    }
  });

  it('samplePatch at whole coordinates returns the pixels themselves', () => {
    const n = 5;
    const out = new Float32Array(n * n);
    const level = pyramid.levels[0];
    samplePatch(level, 10, 12, n, out);
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        expect(out[j * n + i]).toBe(image.data[(12 + j - 2) * 40 + 10 + i - 2]);
      }
    }
  });

  it('samplePatchWarped follows its matrix, and equals samplePatch for the identity', () => {
    const n = 7;
    const level = pyramid.levels[0];
    const plain = new Float32Array(n * n);
    const warped = new Float32Array(n * n);
    samplePatch(level, 20.25, 15.5, n, plain);
    samplePatchWarped(level, 20.25, 15.5, n, 1, 0, 0, 1, warped);
    for (let k = 0; k < n * n; k++) expect(warped[k]).toBeCloseTo(plain[k], 3);

    const c = Math.cos(0.4);
    const s = Math.sin(0.4);
    samplePatchWarped(level, 20.25, 15.5, n, 1.2 * c, -1.2 * s, 1.2 * s, 1.2 * c, warped);
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const x = 20.25 + 1.2 * (c * (i - 3) - s * (j - 3));
        const y = 15.5 + 1.2 * (s * (i - 3) + c * (j - 3));
        expect(warped[j * n + i]).toBeCloseTo(sampleBilinear(level, x, y), 3);
      }
    }
  });

  it('samplePatchWarped and sampleBilinear repeat the edge outside the image', () => {
    const level = pyramid.levels[0];
    expect(sampleBilinear(level, -5, -5)).toBe(image.data[0]);
    expect(sampleBilinear(level, 100, 100)).toBe(image.data[31 * 40 + 39]);
    const out = new Float32Array(9);
    samplePatchWarped(level, 0, 0, 3, 1, 0, 0, 1, out);
    expect(out[0]).toBe(image.data[0]);
    expect(Array.from(out).every(Number.isFinite)).toBe(true);
  });
});
