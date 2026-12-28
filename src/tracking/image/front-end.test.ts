import { describe, expect, it } from 'vitest';
import { pose, quat, type Pose } from '../../math/index.js';
import type { GrayImage, RigCamera } from '../types.js';
import { GyroIntegrator, ImageFrontEnd, overlappingPairs } from './front-end.js';
import {
  PinholeCamera,
  ProceduralTexture,
  mapPixel,
  median,
  renderPlane,
  type TexturedPlane,
} from './testing/index.js';

const MS = 1e6;

describe('GyroIntegrator', () => {
  it('adds a steady turn up exactly, over any part of the samples', () => {
    const rate = [0.3, -1.2, 0.5];
    const gyro = new GyroIntegrator();
    for (let k = 0; k <= 100; k++) gyro.add(k * MS, rate);
    // From 20 ms to 53.5 ms: neither end on a sample.
    const q = gyro.rotationBetween(20 * MS, 53.5 * MS)!;
    const expected = quat.fromRotVec(rate.map((w) => w * 0.0335));
    expect(quat.angleBetween(q, expected)).toBeLessThan(1e-12);
    // Inside one pair of samples.
    const short = gyro.rotationBetween(40.2 * MS, 40.7 * MS)!;
    expect(quat.angleBetween(short, quat.fromRotVec(rate.map((w) => w * 0.0005)))).toBeLessThan(
      1e-12,
    );
  });

  it('gives the rotation that takes directions at the end back to the frame at the start', () => {
    // A turn to the left (about +Y, the way the head yaws) of 0.1 rad.
    const gyro = new GyroIntegrator();
    for (let k = 0; k <= 100; k++) gyro.add(k * MS, [0, 1, 0]);
    const q = gyro.rotationBetween(0, 100 * MS)!;
    // What is straight ahead (−Z) at the end was 0.1 rad to the left of straight ahead at the start.
    const ahead = quat.rotate(q, [0, 0, -1]);
    expect(ahead[0]).toBeCloseTo(-Math.sin(0.1), 12);
    expect(ahead[1]).toBeCloseTo(0, 12);
    expect(ahead[2]).toBeCloseTo(-Math.cos(0.1), 12);
  });

  it('follows a rate that changes, and takes a bias out', () => {
    // About one axis rotations add: the angle is the integral of the rate.
    const hz = 3,
      peak = 2;
    const rate = (t: number) => peak * Math.sin(2 * Math.PI * hz * t);
    const angle = (t: number) => (peak / (2 * Math.PI * hz)) * (1 - Math.cos(2 * Math.PI * hz * t));
    const bias = [0.02, -0.015, 0.01];
    const gyro = new GyroIntegrator();
    for (let k = 0; k <= 400; k++) {
      gyro.add(k * MS, [bias[0], rate(k * 1e-3) + bias[1], bias[2]]);
    }
    const from = 33.4,
      to = 66.8;
    const q = gyro.rotationBetween(from * MS, to * MS, bias)!;
    const expected = quat.fromAxisAngle([0, 1, 0], angle(to * 1e-3) - angle(from * 1e-3));
    // Head rates sampled at 1000 Hz: far less than a camera can see (a pixel is about 3 mrad).
    expect(quat.angleBetween(q, expected)).toBeLessThan(2e-6);
    // Left in, the bias turns the result by its size times the interval.
    const biased = gyro.rotationBetween(from * MS, to * MS)!;
    expect(quat.angleBetween(biased, expected)).toBeGreaterThan(5e-4);
  });

  it('says so when its samples do not cover the interval', () => {
    const gyro = new GyroIntegrator(16);
    expect(gyro.rotationBetween(0, MS)).toBeNull();
    gyro.add(10 * MS, [0, 1, 0]);
    expect(gyro.rotationBetween(10 * MS, 11 * MS)).toBeNull();
    for (let k = 11; k <= 100; k++) gyro.add(k * MS, [0, 1, 0]);
    // Only the last 16 samples are kept: 85 ms to 100 ms.
    expect(gyro.rotationBetween(80 * MS, 90 * MS)).toBeNull();
    expect(gyro.rotationBetween(95 * MS, 101 * MS)).toBeNull();
    expect(gyro.rotationBetween(95 * MS, 95 * MS)).toBeNull();
    expect(gyro.rotationBetween(96 * MS, 95 * MS)).toBeNull();
    const q = gyro.rotationBetween(85 * MS, 100 * MS)!;
    expect(quat.angleBetween(q, quat.fromAxisAngle([0, 1, 0], 0.015))).toBeLessThan(1e-12);
  });

  it('ignores samples that are out of order or not numbers', () => {
    const gyro = new GyroIntegrator();
    for (let k = 0; k <= 20; k++) gyro.add(k * MS, [0, 1, 0]);
    gyro.add(5 * MS, [0, 100, 0]);
    gyro.add(20 * MS, [0, 100, 0]);
    gyro.add(21 * MS, [0, Number.NaN, 0]);
    const q = gyro.rotationBetween(0, 20 * MS)!;
    expect(quat.angleBetween(q, quat.fromAxisAngle([0, 1, 0], 0.02))).toBeLessThan(1e-12);
    expect(gyro.rotationBetween(0, 21 * MS)).toBeNull();
  });
});

const pinhole = PinholeCamera.fromFov(640, 480, (90 * Math.PI) / 180);
const BASELINE = 0.1;
const stereoRig = (): RigCamera[] => [
  { model: pinhole, imuFromCamera: pose.pose([-BASELINE / 2, 0, 0]) },
  { model: pinhole, imuFromCamera: pose.pose([BASELINE / 2, 0, 0]) },
];

describe('overlappingPairs', () => {
  it('pairs cameras that look the same way, and no others', () => {
    expect(overlappingPairs(stereoRig())).toEqual([[0, 1]]);
    const turned = (yaw: number, x: number): RigCamera => ({
      model: pinhole,
      imuFromCamera: pose.pose([x, 0, 0], quat.fromAxisAngle([0, 1, 0], yaw)),
    });
    // A forward pair converging by 10° each, and two cameras looking out to the sides.
    const rig = [turned(-0.17, -0.05), turned(0.17, 0.05), turned(1.2, -0.07), turned(-1.2, 0.07)];
    expect(overlappingPairs(rig)).toEqual([[0, 1]]);
    expect(overlappingPairs([turned(0, 0)])).toEqual([]);
  });
});

describe('ImageFrontEnd', () => {
  // A textured wall 2 m ahead of where the rig starts.
  const wall: TexturedPlane = {
    texture: new ProceduralTexture({ seed: 5 }),
    worldFromPlane: pose.identity(),
    tileSize: 4,
  };
  const PERIOD = 33 * MS;
  /** The rig turns left and right by 0.25 rad at 1.2 Hz while it drifts sideways. */
  const yawAt = (tNs: number) => 0.25 * Math.sin(2 * Math.PI * 1.2 * tNs * 1e-9);
  const yawRateAt = (tNs: number) =>
    0.25 * 2 * Math.PI * 1.2 * Math.cos(2 * Math.PI * 1.2 * tNs * 1e-9);
  const imuAt = (tNs: number): Pose =>
    pose.pose([0.05 * tNs * 1e-9, 0, 2], quat.fromAxisAngle([0, 1, 0], yawAt(tNs)));
  const picturesAt = (rig: RigCamera[], tNs: number): GrayImage[] =>
    rig.map((c) => renderPlane(wall, c.model, pose.compose(imuAt(tNs), c.imuFromCamera)));

  /** Run `frames` exposures, feeding the gyroscope at 1000 Hz with a constant bias. */
  function run(frames: number, options: { gyro?: boolean; bias?: number[]; tellBias?: boolean }) {
    const rig = stereoRig();
    const frontEnd = new ImageFrontEnd({ cameras: rig });
    const bias = options.bias ?? [0, 0, 0];
    const errors: number[] = [];
    const expected = new Float64Array(2);
    const ids: number[][] = [];
    let previous: { tNs: number; at: Map<number, [number, number]> } | null = null;
    let t = 0;
    for (let k = 0; k < frames; k++) {
      const tNs = (k + 1) * PERIOD;
      if (options.gyro !== false) {
        for (; t <= tNs; t += MS) {
          frontEnd.addImu({
            tNs: t,
            gyro: Float64Array.of(bias[0], yawRateAt(t) + bias[1], bias[2]),
            accel: Float64Array.of(0, 9.81, 0),
          });
        }
      }
      const frame = frontEnd.process(
        { tNs, images: picturesAt(rig, tNs) },
        options.tellBias ? bias : undefined,
      );
      expect(frame.tNs).toBe(tNs);
      expect(frontEnd.lastFrame).toBe(frame);
      expect(frontEnd.lastImages!.tNs).toBe(tNs);
      // How far each feature of the left camera is from where the wall says it went.
      const at = new Map<number, [number, number]>();
      for (const o of frame.observations) if (o.camera === 0) at.set(o.id, [o.u, o.v]);
      if (previous) {
        const from = pose.compose(imuAt(previous.tNs), rig[0].imuFromCamera);
        const to = pose.compose(imuAt(tNs), rig[0].imuFromCamera);
        for (const [id, [u, v]] of at) {
          const before = previous.at.get(id);
          if (!before) continue;
          if (!mapPixel(wall, pinhole, from, before[0], before[1], pinhole, to, expected)) continue;
          errors.push(Math.hypot(u - expected[0], v - expected[1]));
        }
      }
      previous = { tNs, at };
      ids.push(frame.observations.map((o) => o.id));
    }
    return { frontEnd, errors, ids };
  }

  it('follows features through a turn, with the gyroscope telling it where to look', () => {
    const { frontEnd, errors, ids } = run(12, {});
    expect(frontEnd.hadRotation).toBe(true);
    expect(frontEnd.tracker.stats(0).live).toBeGreaterThan(120);
    // Matched between the two cameras without being told which pairs to match.
    expect(frontEnd.tracker.stats(0).stereo).toBeGreaterThan(80);
    expect(errors.length).toBeGreaterThan(1000);
    expect(median(errors)).toBeLessThan(0.15);
    // Most of what is seen at the end was already there near the start: tracks, not new detections.
    const early = new Set(ids[2]);
    expect(ids[11].filter((id) => early.has(id)).length).toBeGreaterThan(0.5 * ids[11].length);
  });

  it('has no rotation for the first exposure, or when the gyroscope has not covered the interval', () => {
    const rig = stereoRig();
    const frontEnd = new ImageFrontEnd({ cameras: rig });
    frontEnd.process({ tNs: PERIOD, images: picturesAt(rig, PERIOD) });
    expect(frontEnd.hadRotation).toBe(false);
    // No samples at all between the two exposures.
    frontEnd.process({ tNs: 2 * PERIOD, images: picturesAt(rig, 2 * PERIOD) });
    expect(frontEnd.hadRotation).toBe(false);
    for (let t = 2 * PERIOD; t <= 3 * PERIOD; t += MS) {
      frontEnd.addImu({
        tNs: t,
        gyro: Float64Array.of(0, yawRateAt(t), 0),
        accel: Float64Array.of(0, 9.81, 0),
      });
    }
    frontEnd.process({ tNs: 3 * PERIOD, images: picturesAt(rig, 3 * PERIOD) });
    expect(frontEnd.hadRotation).toBe(true);
    // It still tracks without one: the turn between two exposures is small here.
    expect(run(6, { gyro: false }).frontEnd.tracker.stats(0).tracked).toBeGreaterThan(100);
  });

  it('gives the same features with a biased gyroscope once it is told the bias', () => {
    const bias = [0.3, -0.25, 0.2];
    const clean = run(8, {});
    const corrected = run(8, { bias, tellBias: true });
    expect(corrected.ids).toEqual(clean.ids);
    expect(median(corrected.errors)).toBeCloseTo(median(clean.errors), 4);
  });

  it('never gives the id of one point to another, even after losing everything', () => {
    const rig = stereoRig();
    const frontEnd = new ImageFrontEnd({ cameras: rig });
    const blank = (): GrayImage[] =>
      rig.map((c) => ({
        width: c.model.width,
        height: c.model.height,
        data: new Uint8Array(c.model.width * c.model.height).fill(90),
      }));
    const retired = new Set<number>();
    let live = new Set<number>();
    let largest = -1;
    const take = (k: number, images: GrayImage[]) => {
      const frame = frontEnd.process({ tNs: (k + 1) * PERIOD, images });
      const now = new Set(frame.observations.map((o) => o.id));
      for (const id of now) {
        // An id that went away does not come back, and new ids are larger than any before.
        expect(retired.has(id)).toBe(false);
        if (!live.has(id)) expect(id).toBeGreaterThan(largest);
      }
      for (const id of live) if (!now.has(id)) retired.add(id);
      for (const id of now) largest = Math.max(largest, id);
      live = now;
      return now.size;
    };
    expect(take(0, picturesAt(rig, PERIOD))).toBeGreaterThan(100);
    take(1, picturesAt(rig, 2 * PERIOD));
    // The lights go out for two exposures: every feature is lost.
    expect(take(2, blank())).toBe(0);
    expect(take(3, blank())).toBe(0);
    const before = retired.size;
    expect(before).toBeGreaterThan(100);
    // The same wall again: the same corners, under new ids.
    expect(take(4, picturesAt(rig, 2 * PERIOD))).toBeGreaterThan(100);
    take(5, picturesAt(rig, 3 * PERIOD));
    expect(retired.size).toBeGreaterThanOrEqual(before);
  });
});
