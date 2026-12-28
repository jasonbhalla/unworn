import { describe, expect, it } from 'vitest';
import { BLUE, GREEN, RED, lensDistort, lensDistortDerivative, lensUndistort } from './lens.js';
import { deviceProfiles, lensFov, mixedRealityHeadset, panelExtent, renderFov } from './profile.js';

describe('lens model', () => {
  const lens = mixedRealityHeadset.display.lens;

  it('inverts across the whole panel, for every colour', () => {
    for (const c of [RED, GREEN, BLUE]) {
      for (let rho = 0; rho <= 1.2; rho += 0.01) {
        const t = lensDistort(lens, c, rho);
        expect(lensUndistort(lens, c, t)).toBeCloseTo(rho, 10);
      }
    }
  });

  it('has the derivative it claims', () => {
    const h = 1e-6;
    for (const c of [RED, GREEN, BLUE]) {
      for (const rho of [0, 0.2, 0.6, 1.0]) {
        const numeric = (lensDistort(lens, c, rho + h) - lensDistort(lens, c, rho - h)) / (2 * h);
        expect(lensDistortDerivative(lens, c, rho)).toBeCloseTo(numeric, 7);
      }
    }
  });

  it('is a pincushion: magnification grows away from the axis, more for blue than red', () => {
    expect(lensDistort(lens, GREEN, 0.9) / 0.9).toBeGreaterThan(
      lensDistort(lens, GREEN, 0.3) / 0.3,
    );
    expect(lensDistort(lens, BLUE, 0.9)).toBeGreaterThan(lensDistort(lens, GREEN, 0.9));
    expect(lensDistort(lens, RED, 0.9)).toBeLessThan(lensDistort(lens, GREEN, 0.9));
    // An undistorted lens is the identity.
    const ideal = deviceProfiles.glasses.display.lens;
    expect(lensDistort(ideal, BLUE, 0.4)).toBe(0.4);
  });
});

describe('device profiles', () => {
  it('mirror the two eyes', () => {
    const l = lensFov(mixedRealityHeadset, 'left'),
      r = lensFov(mixedRealityHeadset, 'right');
    expect(l.left).toBeCloseTo(r.right, 12);
    expect(l.right).toBeCloseTo(r.left, 12);
    expect(l.up).toBe(r.up);
    expect(panelExtent(mixedRealityHeadset, 'right').left).toBe(
      panelExtent(mixedRealityHeadset, 'left').right,
    );
    // Wider toward the temple than toward the nose.
    expect(l.left).toBeGreaterThan(l.right);
  });

  it('render a margin beyond what the lens shows', () => {
    for (const profile of Object.values(deviceProfiles)) {
      const lens = lensFov(profile, 'left'),
        render = renderFov(profile, 'left');
      expect(render.left).toBeGreaterThan(lens.left);
      expect(render.up).toBeGreaterThan(lens.up);
      const degrees = (Math.atan(lens.left) + Math.atan(lens.right)) * (180 / Math.PI);
      expect(degrees).toBeGreaterThan(20);
      expect(degrees).toBeLessThan(130);
    }
  });
});
