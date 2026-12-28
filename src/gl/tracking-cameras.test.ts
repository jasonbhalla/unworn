import { describe, expect, it } from 'vitest';
import { DEFAULT_SENSOR_NOISE, sensorValue } from './tracking-cameras.js';

// The drawing needs a graphics card and is tested in a browser (cli/tracking-cameras.browser.ts).
// What the sensor does to the light that reaches a pixel is plain arithmetic, tested here.

describe('the tracking cameras’ sensor', () => {
  it('encodes light with its response curve, and clips', () => {
    expect(sensorValue(0, 3, 4, 640, 1, null)).toBe(0);
    expect(sensorValue(1, 3, 4, 640, 1, null)).toBe(255);
    expect(sensorValue(7, 3, 4, 640, 1, null)).toBe(255);
    expect(sensorValue(-1, 3, 4, 640, 1, null)).toBe(0);
    for (const linear of [0.01, 0.1, 0.218, 0.5, 0.9]) {
      expect(sensorValue(linear, 0, 0, 640, 1, null)).toBe(
        Math.round(255 * Math.pow(linear, 1 / 2.2)),
      );
    }
  });

  it('adds shot noise and read noise of the size its full well and read noise give', () => {
    const noise = { fullWell: 4000, readNoise: 5 };
    for (const linear of [0.02, 0.1, 0.4, 0.8]) {
      let sum = 0,
        sumSq = 0,
        n = 0;
      for (let j = 0; j < 300; j++) {
        for (let i = 0; i < 400; i++) {
          // Back to light, so that the curve does not come into it.
          const signal = Math.pow(sensorValue(linear, i, j, 400, 77, noise) / 255, 2.2);
          sum += signal;
          sumSq += signal * signal;
          n++;
        }
      }
      const mean = sum / n;
      const sd = Math.sqrt(sumSq / n - mean * mean);
      // Electrons: the signal's own count (Poisson), and the read noise, added in quadrature.
      const electrons = linear * noise.fullWell;
      const expected = Math.sqrt(electrons + noise.readNoise ** 2) / noise.fullWell;
      // Rounding to 8 bits adds a twelfth of a step's square.
      const step = (2.2 * Math.pow(linear, 1 - 1 / 2.2)) / 255;
      expect(mean).toBeGreaterThan(linear * 0.99);
      expect(mean).toBeLessThan(linear * 1.01);
      expect(sd).toBeGreaterThan(0.95 * expected);
      expect(sd).toBeLessThan(1.05 * Math.hypot(expected, step / Math.sqrt(12)));
    }
  });

  it('by default has about two grey levels of noise over most of the range', () => {
    for (const value of [40, 80, 128, 180, 230]) {
      const linear = Math.pow(value / 255, 2.2);
      let sumSq = 0;
      const n = 20000;
      for (let i = 0; i < n; i++) {
        sumSq +=
          (sensorValue(linear, i % 640, Math.floor(i / 640), 640, 5, DEFAULT_SENSOR_NOISE) -
            value) **
          2;
      }
      const sd = Math.sqrt(sumSq / n);
      expect(sd).toBeGreaterThan(1.5);
      expect(sd).toBeLessThan(3);
    }
  });

  it('gives a pixel the same noise whenever the exposure has the same key, and other noise otherwise', () => {
    const row = (key: number) =>
      Array.from({ length: 200 }, (_, i) => sensorValue(0.3, i, 9, 640, key, DEFAULT_SENSOR_NOISE));
    expect(row(123)).toEqual(row(123));
    const a = row(123),
      b = row(124);
    expect(a.filter((value, i) => value === b[i]).length).toBeLessThan(80);
    // And each pixel its own: the row is not one value.
    expect(new Set(a).size).toBeGreaterThan(5);
  });
});
