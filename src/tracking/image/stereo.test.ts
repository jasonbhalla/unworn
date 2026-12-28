import { describe, expect, it } from 'vitest';
import { pose, quat, Rng, v3, type Pose } from '../../math/index.js';
import type { GrayImage, RigCamera } from '../types.js';
import { GridCornerDetector } from './detector.js';
import { radiansPerPixel, StereoGeometry } from './geometry.js';
import { ImagePyramid } from './pyramid.js';
import { DEFAULT_EPIPOLAR_SEARCH_OPTIONS, EpipolarSearch } from './stereo.js';
import {
  EquidistantCamera,
  PinholeCamera,
  ProceduralTexture,
  blankImage,
  fillRect,
  mapPixel,
  median,
  noiseImage,
  renderPlane,
  withNoise,
} from './testing/index.js';

// Set to true to print the measured figures.
const LOG = false;

const pinhole = PinholeCamera.fromFov(640, 480, Math.PI / 2);
const PIXEL = radiansPerPixel(pinhole);
const BASELINE = 0.1;

/** Two cameras side by side, looking the same way, `BASELINE` apart. */
const left: RigCamera = { model: pinhole, imuFromCamera: pose.pose([-BASELINE / 2, 0, 0]) };
const right: RigCamera = { model: pinhole, imuFromCamera: pose.pose([BASELINE / 2, 0, 0]) };

/** A pair that is not side by side: the second is toed in, rolled, lower, and a fisheye. */
const fisheye = new EquidistantCamera(640, 480, 300);
const skewed: RigCamera = {
  model: fisheye,
  imuFromCamera: pose.pose([0.06, -0.02, 0.01], quat.fromYawPitchRoll(0.15, -0.05, 0.1)),
};

/** The bearings of one point (given in the IMU frame) in the two cameras of a pair. */
function bearingsOf(point: ArrayLike<number>, a: RigCamera, b: RigCamera) {
  return {
    first: v3.normalize(pose.inverseTransformPoint(a.imuFromCamera, point)),
    second: v3.normalize(pose.inverseTransformPoint(b.imuFromCamera, point)),
  };
}

describe('radiansPerPixel', () => {
  it('is the angle of one pixel at the image centre', () => {
    expect(PIXEL).toBeCloseTo(2 * Math.atan(0.5 / pinhole.fx), 9);
    expect(radiansPerPixel(fisheye)).toBeCloseTo(1 / 300, 6);
  });
});

describe('StereoGeometry', () => {
  it('holds the pose of the first camera in the second', () => {
    const g = new StereoGeometry(left, right);
    expect(g.baseline).toBeCloseTo(BASELINE, 12);
    // The left camera is 10 cm to the left of the right one.
    expect(Array.from(g.translation)).toEqual([-BASELINE, 0, 0]);
    const back = new StereoGeometry(right, left);
    expect(Array.from(back.translation)).toEqual([BASELINE, 0, 0]);
    const s = new StereoGeometry(left, skewed);
    expect(s.baseline).toBeCloseTo(Math.hypot(0.11, 0.02, 0.01), 12);
  });

  it('says zero error for true matches and the right depth, for any pair of cameras', () => {
    const rng = new Rng(1);
    for (const second of [right, skewed]) {
      const g = new StereoGeometry(left, second);
      for (let k = 0; k < 200; k++) {
        const depth = rng.range(0.3, 10);
        const point = [rng.range(-0.5, 0.5) * depth, rng.range(-0.4, 0.4) * depth, -depth];
        const { first, second: b } = bearingsOf(point, left, second);
        expect(g.epipolarError(first, b)).toBeLessThan(1e-12);
        const distance = v3.length(pose.inverseTransformPoint(left.imuFromCamera, point));
        expect(g.depth(first, b)).toBeCloseTo(distance, 7);
        expect(g.isConsistent(first, b, 1.5 * PIXEL, 0.25)).toBe(true);
      }
    }
  });

  it('measures how far a match is from its epipolar line', () => {
    const g = new StereoGeometry(left, right);
    const { first } = bearingsOf([0.02, 0.01, -2], left, right);
    const uv = new Float64Array(2);
    pinhole.project(pose.inverseTransformPoint(right.imuFromCamera, [0.02, 0.01, -2]), uv);
    // For cameras side by side the lines are the image rows.
    for (const dv of [-6, -1.5, 0.5, 3]) {
      const off = pinhole.unproject(uv[0], uv[1] + dv);
      expect(g.epipolarError(first, off) / PIXEL).toBeCloseTo(Math.abs(dv), 1);
    }
    // Along the row the error stays zero: only depth changes.
    expect(g.epipolarError(first, pinhole.unproject(uv[0] - 9, uv[1]))).toBeLessThan(1e-9);
  });

  it('predicts where a point at a given depth appears in the second camera', () => {
    const g = new StereoGeometry(left, skewed);
    const bearing = pinhole.unproject(250, 300);
    const uv = new Float64Array(2);
    const expected = new Float64Array(2);
    for (const distance of [0.3, 1, 4, 50]) {
      const inImu = pose.transformPoint(left.imuFromCamera, v3.scale(bearing, distance));
      fisheye.project(pose.inverseTransformPoint(skewed.imuFromCamera, inImu), expected);
      expect(fisheye.project(g.pointInSecond(bearing, 1 / distance), uv)).toBe(true);
      expect(uv[0]).toBeCloseTo(expected[0], 6);
      expect(uv[1]).toBeCloseTo(expected[1], 6);
    }
    // Inverse depth 0 is the point at infinity: the bearing, rotated.
    const far = v3.normalize(g.pointInSecond(bearing, 0));
    expect(v3.length(far)).toBeCloseTo(1, 12);
    expect(g.epipolarError(bearing, far)).toBeLessThan(1e-12);
    expect(g.depth(bearing, far)).toBe(Infinity);
  });

  it('gives a negative depth to rays that diverge', () => {
    const g = new StereoGeometry(left, right);
    const { first } = bearingsOf([0, 0, -2], left, right);
    const uv = new Float64Array(2);
    pinhole.project(pose.inverseTransformPoint(right.imuFromCamera, [0, 0, -2]), uv);
    // In the right camera a real point is to the left of where infinity would be.
    const impossible = pinhole.unproject(uv[0] + 40, uv[1]);
    expect(g.depth(first, impossible)).toBeLessThan(0);
    expect(g.isConsistent(first, impossible, 1.5 * PIXEL)).toBe(false);
    // Nearer than the nearest depth allowed.
    const { first: f, second: s } = bearingsOf([0, 0, -0.15], left, right);
    expect(g.isConsistent(f, s, 1.5 * PIXEL, 0.25)).toBe(false);
    expect(g.isConsistent(f, s, 1.5 * PIXEL, 0.1)).toBe(true);
  });

  it('has no opinion on a bearing along the line between the cameras', () => {
    const g = new StereoGeometry(left, right);
    expect(g.epipolarError([1, 0, 0], [1, 0, 0])).toBe(0);
    expect(g.epipolarError([1, 0, 0], [0, 0, -1])).toBe(0);
  });

  it('removes injected false matches and keeps true ones', () => {
    // 2000 points 0.3–10 m away, measured with 0.3 px of noise in both
    // images. A fifth of the matches are then moved 5–50 px in a random
    // direction. Threshold 1.5 px, nearest depth allowed 0.25 m.
    for (const second of [right, skewed]) {
      const g = new StereoGeometry(left, second);
      const rng = new Rng(7);
      const uv = new Float64Array(2);
      let wrong = 0;
      let removed = 0;
      let good = 0;
      let kept = 0;
      for (let k = 0; k < 2000; k++) {
        const depth = rng.range(0.3, 10);
        const point = [rng.range(-0.5, 0.5) * depth, rng.range(-0.4, 0.4) * depth, -depth];
        const pa = new Float64Array(2);
        if (!left.model.project(pose.inverseTransformPoint(left.imuFromCamera, point), pa))
          continue;
        if (!second.model.project(pose.inverseTransformPoint(second.imuFromCamera, point), uv))
          continue;
        const first = left.model.unproject(pa[0] + 0.3 * rng.normal(), pa[1] + 0.3 * rng.normal());
        let u = uv[0] + 0.3 * rng.normal();
        let v = uv[1] + 0.3 * rng.normal();
        const isWrong = rng.float() < 0.2;
        if (isWrong) {
          const angle = rng.range(0, 2 * Math.PI);
          const distance = rng.range(5, 50);
          u += distance * Math.cos(angle);
          v += distance * Math.sin(angle);
        }
        const ok = g.isConsistent(first, second.model.unproject(u, v), 1.5 * PIXEL, 0.25);
        if (isWrong) {
          wrong++;
          if (!ok) removed++;
        } else {
          good++;
          if (ok) kept++;
        }
      }
      if (LOG) {
        console.log(
          `epipolar check, ${second === right ? 'side by side' : 'skewed pinhole + fisheye'}: ` +
            `removed ${removed} of ${wrong} false matches, kept ${kept} of ${good} true ones`,
        );
      }
      expect(wrong).toBeGreaterThan(300);
      expect(removed / wrong).toBeGreaterThanOrEqual(0.9);
      expect(kept / good).toBeGreaterThanOrEqual(0.99);
    }
  });
});

const texture = new ProceduralTexture({ seed: 7 });

function stereoPair(depth: number, b: RigCamera, tilt = 0) {
  // A wall `depth` metres in front of the rig, optionally turned about the vertical.
  const plane = {
    texture,
    worldFromPlane: pose.pose([0, 0, -depth], quat.fromYawPitchRoll(tilt, 0, 0)),
    tileSize: 3 * Math.max(1, depth),
  };
  const worldFromA: Pose = left.imuFromCamera;
  const worldFromB: Pose = b.imuFromCamera;
  const imageA = renderPlane(plane, left.model, worldFromA);
  const imageB = renderPlane(plane, b.model, worldFromB);
  const truth = (u: number, v: number, out: Float64Array): boolean =>
    mapPixel(plane, left.model, worldFromA, u, v, b.model, worldFromB, out);
  return { imageA, imageB, truth };
}

function pyramidOf(image: GrayImage, levels = 4): ImagePyramid {
  const pyramid = new ImagePyramid(image.width, image.height, levels);
  pyramid.build(image);
  return pyramid;
}

function cornersOf(image: GrayImage, count = 120): Float64Array {
  const detector = new GridCornerDetector(image.width, image.height, { border: 16 });
  const out = new Float64Array(2 * count);
  const n = detector.detect(image, out, 0, count, out);
  return out.slice(0, 2 * n);
}

describe('EpipolarSearch', () => {
  it('finds features along their epipolar lines for walls 0.5 to 5 m away', () => {
    const LEVEL = 3; // one pixel of the search is 8 pixels of the image
    for (const depth of [0.5, 1, 2, 5]) {
      const { imageA, imageB, truth } = stereoPair(depth, right);
      const pa = pyramidOf(imageA);
      const pb = pyramidOf(imageB);
      const search = new EpipolarSearch(new StereoGeometry(left, right), pinhole, pinhole);
      const corners = cornersOf(imageA);
      const uv = new Float64Array(2);
      let visible = 0;
      let found = 0;
      const errors: number[] = [];
      for (let k = 0; k < corners.length / 2; k++) {
        const u = corners[2 * k];
        const v = corners[2 * k + 1];
        if (!truth(u, v, uv) || uv[0] < 24 || uv[0] > 616) continue;
        visible++;
        const count = search.search(pa, pb, u, v, LEVEL);
        expect(count).toBe(search.count);
        if (count === 0) continue;
        // The right place is among the (at most two) candidates, to within a search pixel.
        let best = Infinity;
        for (let c = 0; c < count; c++) {
          best = Math.min(
            best,
            Math.hypot(search.position[2 * c] - uv[0], search.position[2 * c + 1] - uv[1]),
          );
          expect(search.correlation[c]).toBeGreaterThanOrEqual(0.7);
          // On the epipolar line (the same image row), at the distance it says
          // (measured along the ray, so the disparity follows from its depth along the axis).
          expect(search.position[2 * c + 1]).toBeCloseTo(v, 6);
          const disparity = u - search.position[2 * c];
          const alongAxis = -pinhole.unproject(u, v)[2] / search.inverseDepth[c];
          expect(disparity).toBeCloseTo((pinhole.fx * BASELINE) / alongAxis, 4);
        }
        if (best <= 8) found++;
        errors.push(best);
      }
      if (LOG) {
        console.log(
          `epipolar search, wall at ${depth} m: ${found} of ${visible} found, ` +
            `median ${median(errors).toFixed(2)} px from the truth before refinement`,
        );
      }
      expect(visible).toBeGreaterThan(40);
      expect(found).toBeGreaterThanOrEqual(0.9 * visible);
      expect(median(errors)).toBeLessThan(4);
    }
  });

  it('follows the curved epipolar line of a fisheye, with the predicted warp', () => {
    const { imageA, imageB, truth } = stereoPair(1.5, skewed);
    const pa = pyramidOf(imageA);
    const pb = pyramidOf(imageB);
    const search = new EpipolarSearch(new StereoGeometry(left, skewed), pinhole, fisheye);
    const corners = cornersOf(imageA);
    const uv = new Float64Array(2);
    const jacobian = new Float64Array(4);
    let visible = 0;
    let found = 0;
    for (let k = 0; k < corners.length / 2; k++) {
      const u = corners[2 * k];
      const v = corners[2 * k + 1];
      if (!truth(u, v, uv)) continue;
      if (uv[0] < 24 || uv[0] > 616 || uv[1] < 24 || uv[1] > 456) continue;
      visible++;
      // How the patch is turned and scaled between the two images.
      const a = new Float64Array(2);
      const b = new Float64Array(2);
      if (!truth(u + 1, v, a) || !truth(u - 1, v, b)) continue;
      jacobian[0] = (a[0] - b[0]) / 2;
      jacobian[2] = (a[1] - b[1]) / 2;
      if (!truth(u, v + 1, a) || !truth(u, v - 1, b)) continue;
      jacobian[1] = (a[0] - b[0]) / 2;
      jacobian[3] = (a[1] - b[1]) / 2;
      const count = search.search(pa, pb, u, v, 3, jacobian);
      let best = Infinity;
      for (let c = 0; c < count; c++) {
        best = Math.min(
          best,
          Math.hypot(search.position[2 * c] - uv[0], search.position[2 * c + 1] - uv[1]),
        );
      }
      if (best <= 8) found++;
    }
    expect(visible).toBeGreaterThan(40);
    expect(found).toBeGreaterThanOrEqual(0.8 * visible);
  });

  it('reports both places when a pattern repeats along the line', () => {
    // A row of identical marks 64 px apart, on a slightly noisy background
    // so that correlation is defined everywhere.
    const make = (shift: number): GrayImage => {
      const image = withNoise(blankImage(640, 480, 100), 2, new Rng(3));
      for (let x = 40; x < 600; x += 64) {
        fillRect(image, x - shift, 200, x - shift + 24, 232, 220);
        fillRect(image, x - shift + 8, 208, x - shift + 16, 224, 30);
      }
      return image;
    };
    // The second image is the first shifted 32 px left: a wall 1 m away.
    const pa = pyramidOf(make(0));
    const pb = pyramidOf(make(32));
    const search = new EpipolarSearch(new StereoGeometry(left, right), pinhole, pinhole);
    const count = search.search(pa, pb, 308.5, 216.5, 3);
    expect(count).toBe(2);
    const xs = [search.position[0], search.position[2]].sort((a, b) => a - b);
    // Two of the places the mark could be: 64 px apart, and one of them right.
    expect(Math.abs(xs[1] - xs[0] - 64)).toBeLessThan(8);
    expect(xs.some((x) => Math.abs(x - 276.5) < 8)).toBe(true);
    expect(search.correlation[0]).toBeGreaterThanOrEqual(search.correlation[1]);
  });

  it('finds nothing where there is nothing to find', () => {
    const search = new EpipolarSearch(new StereoGeometry(left, right), pinhole, pinhole);
    const flat = pyramidOf(blankImage(640, 480, 128));
    const { imageA, imageB } = stereoPair(2, right);
    const pa = pyramidOf(imageA);
    const pb = pyramidOf(imageB);
    // No contrast in the first image, or none in the second.
    expect(search.search(flat, pb, 320, 240, 3)).toBe(0);
    expect(search.search(pa, flat, 320, 240, 3)).toBe(0);
    // Something else entirely in the second image.
    const other = pyramidOf(noiseImage(640, 480, new Rng(5)));
    const corners = cornersOf(imageA, 60);
    let hits = 0;
    for (let k = 0; k < corners.length / 2; k++) {
      hits += search.search(pa, other, corners[2 * k], corners[2 * k + 1], 3) > 0 ? 1 : 0;
    }
    expect(hits).toBeLessThanOrEqual(0.1 * (corners.length / 2));
    // A feature whose line lies wholly outside the border of the second image.
    expect(search.search(pa, pb, 320, 4, 3)).toBe(0);
    expect(search.search(pa, pb, 5, 240, 3)).toBe(0);
    // A warp that cannot be inverted.
    expect(search.search(pa, pb, 320, 240, 3, [1, 2, 2, 4])).toBe(0);
    expect(search.count).toBe(0);
    expect(Number.isNaN(search.position[0])).toBe(false);
  });

  it('checks its options', () => {
    const geometry = new StereoGeometry(left, right);
    expect(() => new EpipolarSearch(geometry, pinhole, pinhole, { minDepth: 0 })).toThrow();
    const search = new EpipolarSearch(geometry, pinhole, pinhole, { minDepth: 0.5 });
    expect(search.options).toEqual({ ...DEFAULT_EPIPOLAR_SEARCH_OPTIONS, minDepth: 0.5 });
  });
});
