import { describe, expect, it } from 'vitest';
import type { DepthSensorModel, FovTangents } from '../display/profile.js';
import { pose, quat } from '../math/index.js';
import { DepthCamera, depthNoise, depthReading, hash32 } from './depth-camera.js';
import { WorldRaycaster } from './raycast.js';
import { MeshBuilder } from './world.js';

const fov: FovTangents = { left: 1, right: 1, up: 1, down: 1 };
const model: DepthSensorModel = {
  width: 64,
  height: 64,
  minRange: 0.2,
  maxRange: 8,
  noiseBase: 0.002,
  noiseQuadratic: 0.0025,
};
const exact: DepthSensorModel = { ...model, noiseBase: 0, noiseQuadratic: 0 };

/** A floor at y = 0 and a wall 3 m ahead (at z = −3), facing the origin. */
function scene() {
  const b = new MeshBuilder();
  b.quad([0, 0, 0], [20, 0, 0], [0, 0, -20], { texture: 'planks' });
  b.quad([0, 5, -3], [20, 0, 0], [0, 5, 0], { texture: 'plaster' });
  return new WorldRaycaster(b.build());
}

/** Counts the rays cast, to see how much work a depth image asks for. */
class CountingRaycaster extends WorldRaycaster {
  casts = 0;
  override cast(...args: Parameters<WorldRaycaster['cast']>): boolean {
    this.casts++;
    return super.cast(...args);
  }
}

describe('a whole depth image', () => {
  it('holds the readings that are worked out one at a time, exactly', () => {
    const b = new MeshBuilder();
    b.quad([0, 0, 0], [20, 0, 0], [0, 0, -20], { texture: 'planks' });
    b.quad([0, 5, -3], [20, 0, 0], [0, 5, 0], { texture: 'plaster' });
    b.box([0.4, 0.5, -1.6], [0.8, 1, 0.5], { texture: 'oak' });
    b.box([-0.9, 1.4, -0.9], [0.1, 0.1, 0.1], { texture: 'oak' });
    const camera = new DepthCamera(new WorldRaycaster(b.build()), model);
    const lopsided: FovTangents = { left: 1.2, right: 0.8, up: 0.9, down: 1.1 };
    for (const [yaw, pitch, key] of [
      [0, 0, 1],
      [0.7, -0.4, 2],
      [-2.2, 0.3, 3],
    ]) {
      const worldFromCamera = pose.pose([0.1, 1.5, 0.2], quat.fromYawPitchRoll(yaw, pitch, 0.05));
      const whole = camera.capture(worldFromCamera, lopsided, key).image();
      const one = new Uint16Array(whole.length);
      for (let j = 0; j < model.height; j++)
        for (let i = 0; i < model.width; i++)
          one[i + j * model.width] = camera.read(worldFromCamera, lopsided, i, j, key);
      expect(whole).toEqual(one);
      // Something was measured, and something was out of range.
      expect(whole.filter((mm) => mm > 0).length).toBeGreaterThan(500);
    }
  });
});

describe('depth sensor noise', () => {
  it('is a fixed function of the reading and the exposure', () => {
    expect(hash32(1)).toBe(hash32(1));
    expect(hash32(1)).not.toBe(hash32(2));
    expect(depthNoise(3, 4, 64, 7)).toBe(depthNoise(3, 4, 64, 7));
    expect(depthNoise(3, 4, 64, 7)).not.toBe(depthNoise(3, 4, 64, 8));
    expect(depthNoise(3, 4, 64, 7)).not.toBe(depthNoise(4, 3, 64, 7));
  });

  it('has no bias, unit spread, and nearly a normal shape', () => {
    let sum = 0,
      squares = 0,
      fourth = 0,
      worst = 0;
    const n = 64 * 64 * 8;
    for (let key = 0; key < 8; key++) {
      for (let j = 0; j < 64; j++) {
        for (let i = 0; i < 64; i++) {
          const x = depthNoise(i, j, 64, key);
          sum += x;
          squares += x * x;
          fourth += x ** 4;
          worst = Math.max(worst, Math.abs(x));
        }
      }
    }
    expect(Math.abs(sum / n)).toBeLessThan(0.02);
    expect(squares / n).toBeGreaterThan(0.97);
    expect(squares / n).toBeLessThan(1.03);
    // A normal distribution has a fourth moment of 3; the sum of four uniform numbers, 2.7.
    expect(fourth / n).toBeGreaterThan(2.55);
    expect(fourth / n).toBeLessThan(2.85);
    expect(worst).toBeLessThanOrEqual(2 * Math.sqrt(3));
  });

  it('grows with distance, and gives no reading out of range', () => {
    const spread = (z: number) => {
      let squares = 0;
      for (let i = 0; i < 64; i++) {
        for (let j = 0; j < 64; j++) squares += (depthReading(model, z, i, j, 1) / 1000 - z) ** 2;
      }
      return Math.sqrt(squares / 4096);
    };
    expect(spread(0.5)).toBeGreaterThan(0.002);
    expect(spread(0.5)).toBeLessThan(0.0035);
    expect(spread(2)).toBeGreaterThan(0.011);
    expect(spread(2)).toBeLessThan(0.013);
    expect(spread(4)).toBeGreaterThan(0.039);
    expect(spread(4)).toBeLessThan(0.045);
    expect(depthReading(model, 0.1, 0, 0, 1)).toBe(0);
    expect(depthReading(model, 9, 0, 0, 1)).toBe(0);
    expect(depthReading(model, Infinity, 0, 0, 1)).toBe(0);
    expect(depthReading(exact, 1.2344, 0, 0, 1)).toBe(1234);
  });
});

describe('DepthCamera', () => {
  // 1.5 m above the floor, looking at the wall.
  const level = pose.pose([0, 1.5, 0]);

  it('reads the distance along the optical axis, not along the line of sight', () => {
    const frame = new DepthCamera(scene(), exact).capture(level, fov, 0);
    // Every line of sight that meets the wall reads 3 m, however oblique.
    expect(frame.texel(32, 40)).toBe(3000);
    expect(frame.texel(2, 60)).toBe(3000);
    expect(frame.texel(62, 33)).toBe(3000);
    // Looking down at the floor 1.5 m below: at a slope of 0.75 it is 2 m ahead.
    expect(frame.sample(0, -0.75, 100)).toBeCloseTo(2, 2);
    expect(frame.sample(0.3, -0.9, 100)).toBeCloseTo(1.5 / 0.9, 2);
    // The outermost readings stand for the edge of the image too.
    expect(frame.sample(0, -1, 100)).toBeCloseTo(1.5 / (1 - 1 / 64), 2);
  });

  it('follows a flat surface exactly between readings', () => {
    // Looking steeply down at the floor, whose distance changes fast across the image.
    const down = pose.pose([0, 1.5, 0], quat.fromYawPitchRoll(0.3, -0.9, 0.1));
    const frame = new DepthCamera(scene(), exact).capture(down, fov, 0);
    const rays = scene();
    const hit = { distance: 0, triangle: 0 };
    let worst = 0;
    for (const [tx, ty] of [
      [0.013, 0.021],
      [-0.4, 0.13],
      [0.71, -0.52],
      [-0.9, -0.9],
      [0.5, 0.0],
    ]) {
      rays.cast(down.p, quat.rotate(down.q, [tx, ty, -1]), 100, hit);
      worst = Math.max(worst, Math.abs(frame.sample(tx, ty, 100) - hit.distance));
    }
    // Readings are whole millimetres.
    expect(worst).toBeLessThan(0.001);
  });

  it('gives a place with no reading the distance it is told to', () => {
    const b = new MeshBuilder();
    b.quad([0, 0, -30], [50, 0, 0], [0, 50, 0], { texture: 'plaster' });
    const frame = new DepthCamera(new WorldRaycaster(b.build()), model).capture(
      pose.identity(),
      fov,
      0,
    );
    expect(frame.texel(10, 10)).toBe(0);
    expect(frame.sample(0.1, 0.1, 1000)).toBe(1000);
    expect(frame.sample(5, 0, 1000)).toBe(1000);
  });

  it('works out only the readings it is asked for', () => {
    const rays = new CountingRaycaster(
      new MeshBuilder().quad([0, 0, -3], [20, 0, 0], [0, 20, 0], { texture: 'plaster' }).build(),
    );
    const frame = new DepthCamera(rays, model).capture(pose.identity(), fov, 5);
    expect(rays.casts).toBe(0);
    frame.sample(0.2, 0.2, 1000);
    expect(rays.casts).toBeLessThanOrEqual(4);
    const before = rays.casts;
    frame.sample(0.2, 0.2, 1000);
    expect(rays.casts).toBe(before);
    const whole = frame.image();
    expect(whole.length).toBe(64 * 64);
    // The whole image is made in one go, not a ray at a time.
    expect(rays.casts).toBe(before);
    expect(whole[10 + 64 * 20]).toBe(frame.texel(10, 20));
    // The same exposure read again is the same; another exposure has other noise.
    const again = new DepthCamera(rays, model).capture(pose.identity(), fov, 5);
    const other = new DepthCamera(rays, model).capture(pose.identity(), fov, 6);
    expect(again.texel(10, 20)).toBe(frame.texel(10, 20));
    let differ = 0;
    for (let i = 0; i < 64; i++) if (other.texel(i, 20) !== frame.texel(i, 20)) differ++;
    expect(differ).toBeGreaterThan(40);
  });
});
