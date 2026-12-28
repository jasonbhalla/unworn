import { describe, expect, it } from 'vitest';
import { pose, quat, Rng, v3, type Pose } from '../../math/index.js';
import { radiansPerPixel } from './geometry.js';
import { DEFAULT_RANSAC_OPTIONS, EpipolarRansac, type RansacOptions } from './ransac.js';
import { PinholeCamera } from './testing/index.js';

const camera = PinholeCamera.fromFov(640, 480, Math.PI / 2);
const PIXEL = radiansPerPixel(camera);
const options: RansacOptions = { ...DEFAULT_RANSAC_OPTIONS, threshold: 1.5 * PIXEL };
const LOG = false;

interface Matches {
  count: number;
  /** Bearings in the first view. */
  first: Float64Array;
  /** Bearings in the second view, in the second camera's own frame. */
  second: Float64Array;
  /** The same, turned into the first camera's frame by the true rotation (or `believedRotation`). */
  secondRotated: Float64Array;
  /** 1 for a match that was made wrong on purpose. */
  wrong: Uint8Array;
}

interface Scene {
  count?: number;
  /** Where the second camera is, as seen from the first: the true motion. */
  firstFromSecond: Pose;
  /** The rotation the gyroscope reports, if it is not exactly the true one. */
  believedRotation?: ArrayLike<number>;
  /** Fraction of matches made wrong. */
  wrongFraction?: number;
  /** A wrong match is this many pixels from the right place, in a random direction. */
  wrongDistance?: [number, number];
  /** Standard deviation of the measurement noise, pixels, in both views. */
  noise?: number;
  /** Depth range of the points, metres. */
  depth?: [number, number];
  /** All points on one plane facing the camera, instead of spread in depth. */
  planar?: boolean;
  seed?: number;
}

/**
 * Matches between two views of random points in front of the first camera,
 * some of them wrong.
 */
function makeMatches(scene: Scene): Matches {
  const rng = new Rng(scene.seed ?? 1);
  const count = scene.count ?? 150;
  const noise = scene.noise ?? 0.3;
  const [near, far] = scene.depth ?? [0.5, 6];
  const [wrongMin, wrongMax] = scene.wrongDistance ?? [5, 50];
  const secondFromFirst = pose.inverse(scene.firstFromSecond);
  const rotation = scene.believedRotation ?? scene.firstFromSecond.q;
  const out: Matches = {
    count,
    first: new Float64Array(3 * count),
    second: new Float64Array(3 * count),
    secondRotated: new Float64Array(3 * count),
    wrong: new Uint8Array(count),
  };
  const uv = new Float64Array(2);
  const point = v3.vec3();
  let made = 0;
  while (made < count) {
    // A point seen somewhere in the first image, at a random depth.
    const u = rng.range(20, 620);
    const v = rng.range(20, 460);
    const depth = scene.planar ? near : rng.range(near, far);
    const ray = camera.unproject(u, v);
    v3.scale(ray, depth / -ray[2], point);
    const inSecond = pose.transformPoint(secondFromFirst, point);
    if (!camera.project(inSecond, uv)) continue;
    if (!(uv[0] > 5 && uv[1] > 5 && uv[0] < 635 && uv[1] < 475)) continue;
    let u2 = uv[0] + noise * rng.normal();
    let v2 = uv[1] + noise * rng.normal();
    if (rng.float() < (scene.wrongFraction ?? 0)) {
      const angle = rng.range(0, 2 * Math.PI);
      const distance = rng.range(wrongMin, wrongMax);
      u2 += distance * Math.cos(angle);
      v2 += distance * Math.sin(angle);
      out.wrong[made] = 1;
    }
    const f1 = camera.unproject(u + noise * rng.normal(), v + noise * rng.normal());
    const f2 = camera.unproject(u2, v2);
    out.first.set(f1, 3 * made);
    out.second.set(f2, 3 * made);
    out.secondRotated.set(quat.rotate(rotation, f2), 3 * made);
    made++;
  }
  return out;
}

interface Score {
  /** Fraction of the wrong matches that were rejected. */
  removed: number;
  /** Fraction of the correct matches that were kept. */
  kept: number;
}

function score(matches: Matches, inliers: Uint8Array): Score {
  let wrong = 0;
  let removed = 0;
  let right = 0;
  let kept = 0;
  for (let i = 0; i < matches.count; i++) {
    if (matches.wrong[i]) {
      wrong++;
      if (!inliers[i]) removed++;
    } else {
      right++;
      if (inliers[i]) kept++;
    }
  }
  return { removed: wrong ? removed / wrong : 1, kept: right ? kept / right : 1 };
}

/** Totals over several random scenes, so that the fractions mean something. */
function overSeeds(
  scene: Scene,
  run: (matches: Matches, inliers: Uint8Array, rng: Rng) => void,
  seeds = 40,
): Score {
  let wrong = 0;
  let removed = 0;
  let right = 0;
  let kept = 0;
  for (let seed = 1; seed <= seeds; seed++) {
    const matches = makeMatches({ ...scene, seed });
    const inliers = new Uint8Array(matches.count);
    run(matches, inliers, new Rng(100 + seed));
    for (let i = 0; i < matches.count; i++) {
      if (matches.wrong[i]) {
        wrong++;
        if (!inliers[i]) removed++;
      } else {
        right++;
        if (inliers[i]) kept++;
      }
    }
  }
  const result = { removed: wrong ? removed / wrong : 1, kept: right ? kept / right : 1 };
  if (LOG) console.log(`removed ${result.removed.toFixed(3)} kept ${result.kept.toFixed(3)}`);
  return result;
}

// One frame of ordinary head motion: 5 cm sideways and forwards, a few degrees of turn.
const walking = pose.pose([0.04, 0.01, -0.03], quat.fromYawPitchRoll(0.05, -0.02, 0.03));

describe('EpipolarRansac.twoPoint (rotation known)', () => {
  const ransac = new EpipolarRansac();
  const twoPoint = (m: Matches, inliers: Uint8Array, rng: Rng) =>
    ransac.twoPoint(m.count, m.first, m.secondRotated, inliers, rng, options);

  it('removes wrong matches and keeps right ones when the camera translates', () => {
    // 150 matches, 20 % wrong by 5–50 px in a random direction, 0.3 px noise,
    // points 0.5–6 m away, threshold 1.5 px.
    const s = overSeeds({ firstFromSecond: walking, wrongFraction: 0.2 }, twoPoint);
    expect(s.removed).toBeGreaterThanOrEqual(0.9);
    expect(s.kept).toBeGreaterThanOrEqual(0.95);
  });

  it('still does when a third of the matches are wrong', () => {
    // (A translation is believed only if half the matches that moved agree
    // with it, so from about 45 % wrong matches on, right ones are lost.)
    const s = overSeeds({ firstFromSecond: walking, wrongFraction: 0.35 }, twoPoint);
    expect(s.removed).toBeGreaterThanOrEqual(0.9);
    expect(s.kept).toBeGreaterThanOrEqual(0.95);
  });

  it('starts to lose right matches when half of all matches are wrong', () => {
    // The limit of the majority rule, recorded here so that it is known.
    const s = overSeeds({ firstFromSecond: walking, wrongFraction: 0.5 }, twoPoint);
    expect(s.removed).toBeGreaterThanOrEqual(0.9);
    expect(s.kept).toBeGreaterThan(0.7);
    expect(s.kept).toBeLessThan(0.95);
  });

  it('removes fewer of the wrong matches that are only a few pixels off', () => {
    // A match 3–5 px from the right place is within the threshold of its
    // epipolar line a third of the time: no two-view test can see those.
    const s = overSeeds(
      { firstFromSecond: walking, wrongFraction: 0.2, wrongDistance: [3, 5] },
      twoPoint,
    );
    expect(s.removed).toBeGreaterThan(0.5);
    expect(s.removed).toBeLessThan(0.8);
    expect(s.kept).toBeGreaterThanOrEqual(0.95);
  });

  it('finds the direction of travel', () => {
    const matches = makeMatches({ firstFromSecond: walking, wrongFraction: 0.2 });
    const inliers = new Uint8Array(matches.count);
    const result = twoPoint(matches, inliers, new Rng(3));
    expect(result.model).toBe('translation');
    const truth = v3.normalize(walking.p);
    const angle = Math.acos(Math.min(1, v3.dot(result.translation, truth)));
    expect(angle).toBeLessThan((3 * Math.PI) / 180);
    expect(result.inlierCount).toBe(inliers.reduce((a, b) => a + b, 0));
  });

  it('works when the camera only turns: nothing moves once the rotation is removed', () => {
    const turning = pose.pose([0, 0, 0], quat.fromYawPitchRoll(0.08, 0.03, -0.05));
    const s = overSeeds({ firstFromSecond: turning, wrongFraction: 0.2 }, twoPoint);
    // (Not quite all: the threshold is an angle, and near the corners of this
    // wide image a pixel subtends less than half the angle it does at the centre.)
    expect(s.removed).toBeGreaterThanOrEqual(0.95);
    expect(s.kept).toBeGreaterThanOrEqual(0.99);
    const large = overSeeds(
      { firstFromSecond: turning, wrongFraction: 0.2, wrongDistance: [10, 50] },
      twoPoint,
    );
    expect(large).toEqual({ removed: 1, kept: 1 });
    const matches = makeMatches({ firstFromSecond: turning, wrongFraction: 0.2 });
    const result = twoPoint(matches, new Uint8Array(matches.count), new Rng(3));
    expect(result.model).toBe('rotation-only');
  });

  it('works when the translation is too small to see on most points', () => {
    // 2 mm of travel: only points nearer than about a metre show any parallax.
    const creeping = pose.pose([0.002, 0, 0], quat.fromYawPitchRoll(0.02, 0, 0));
    const s = overSeeds({ firstFromSecond: creeping, wrongFraction: 0.2 }, twoPoint);
    expect(s.removed).toBeGreaterThanOrEqual(0.9);
    expect(s.kept).toBeGreaterThanOrEqual(0.95);
  });

  it('works for a flat scene, where a general two-view fit is degenerate', () => {
    const s = overSeeds(
      { firstFromSecond: walking, wrongFraction: 0.2, planar: true, depth: [2, 2] },
      twoPoint,
    );
    expect(s.removed).toBeGreaterThanOrEqual(0.9);
    expect(s.kept).toBeGreaterThanOrEqual(0.95);
  });

  it('tolerates a gyroscope that is a little off', () => {
    // The believed rotation differs from the true one by 1 mrad (0.3 px here).
    const believed = quat.mul(walking.q, quat.fromYawPitchRoll(0.001, 0, 0));
    const s = overSeeds(
      { firstFromSecond: walking, believedRotation: believed, wrongFraction: 0.2 },
      twoPoint,
    );
    expect(s.removed).toBeGreaterThanOrEqual(0.9);
    expect(s.kept).toBeGreaterThanOrEqual(0.95);
  });

  it('rejects a group of matches that moves together but not with the camera', () => {
    // 70 % of the matches are of the static scene; 30 % are of an object that
    // itself moved, so they agree with one another on a different motion.
    const scene = makeMatches({ firstFromSecond: walking, count: 105, seed: 2 });
    const object = makeMatches({
      firstFromSecond: pose.pose([-0.05, 0.06, 0.02], walking.q),
      count: 45,
      depth: [0.6, 1.2],
      seed: 3,
    });
    const count = scene.count + object.count;
    const first = new Float64Array(3 * count);
    const second = new Float64Array(3 * count);
    first.set(scene.first);
    first.set(object.first, 3 * scene.count);
    second.set(scene.secondRotated);
    second.set(object.secondRotated, 3 * scene.count);
    const inliers = new Uint8Array(count);
    ransac.twoPoint(count, first, second, inliers, new Rng(4), options);
    let keptScene = 0;
    let keptObject = 0;
    for (let i = 0; i < count; i++) {
      if (inliers[i]) i < scene.count ? keptScene++ : keptObject++;
    }
    expect(keptScene).toBeGreaterThanOrEqual(0.95 * scene.count);
    expect(keptObject).toBeLessThanOrEqual(0.15 * object.count);
  });

  it('rejects a match that moves the wrong way along its epipolar line', () => {
    const matches = makeMatches({ firstFromSecond: walking, noise: 0, count: 60 });
    // Reflect the motion of the match that moved most: it stays in its
    // epipolar plane but would need a point behind the camera.
    let i = 0;
    let most = 0;
    for (let k = 0; k < matches.count; k++) {
      const d = v3.distance(
        matches.first.subarray(3 * k, 3 * k + 3),
        matches.secondRotated.subarray(3 * k, 3 * k + 3),
      );
      if (d > most) {
        most = d;
        i = k;
      }
    }
    const f1 = matches.first.subarray(3 * i, 3 * i + 3);
    const f2 = matches.secondRotated.subarray(3 * i, 3 * i + 3);
    const moved = v3.sub(f2, f1);
    const reflected = v3.normalize(v3.addScaled(f1, moved, -1));
    expect(v3.length(moved)).toBeGreaterThan(3 * options.threshold);
    matches.secondRotated.set(reflected, 3 * i);
    const inliers = new Uint8Array(matches.count);
    ransac.twoPoint(
      matches.count,
      matches.first,
      matches.secondRotated,
      inliers,
      new Rng(1),
      options,
    );
    expect(inliers[i]).toBe(0);
    expect(inliers.reduce((a, b) => a + b, 0)).toBe(matches.count - 1);
  });

  it('keeps everything when there is too little to test', () => {
    const matches = makeMatches({ firstFromSecond: walking, count: 1 });
    const inliers = new Uint8Array(1);
    const result = ransac.twoPoint(
      1,
      matches.first,
      matches.secondRotated,
      inliers,
      new Rng(1),
      options,
    );
    expect(result.model).toBe('untested');
    expect(inliers[0]).toBe(1);
    expect(ransac.twoPoint(0, [], [], new Uint8Array(0), new Rng(1), options).inlierCount).toBe(0);
  });

  it('does not believe a translation that only a few matches support', () => {
    // Four matches with parallax, all different: no translation is confirmed,
    // and only what barely moved is kept.
    const turning = pose.pose([0, 0, 0], quat.fromYawPitchRoll(0.05, 0, 0));
    const matches = makeMatches({ firstFromSecond: turning, count: 40, noise: 0.1 });
    for (const [i, du, dv] of [
      [3, 30, 4],
      [11, -8, 25],
      [20, 14, -19],
      [31, -22, -6],
    ]) {
      const uv = new Float64Array(2);
      camera.project(matches.second.subarray(3 * i, 3 * i + 3), uv);
      const f2 = camera.unproject(uv[0] + du, uv[1] + dv);
      matches.secondRotated.set(quat.rotate(turning.q, f2), 3 * i);
      matches.wrong[i] = 1;
    }
    const inliers = new Uint8Array(matches.count);
    const result = ransac.twoPoint(
      matches.count,
      matches.first,
      matches.secondRotated,
      inliers,
      new Rng(1),
      options,
    );
    expect(result.model).toBe('rotation-only');
    expect(score(matches, inliers)).toEqual({ removed: 1, kept: 1 });
  });

  it('gives the same answer for the same seed', () => {
    const matches = makeMatches({ firstFromSecond: walking, wrongFraction: 0.3 });
    const a = new Uint8Array(matches.count);
    const b = new Uint8Array(matches.count);
    twoPoint(matches, a, new Rng(9));
    new EpipolarRansac().twoPoint(
      matches.count,
      matches.first,
      matches.secondRotated,
      b,
      new Rng(9),
      options,
    );
    expect(a).toEqual(b);
  });

  it('never returns NaN for degenerate input', () => {
    const count = 20;
    const same = new Float64Array(3 * count);
    for (let i = 0; i < count; i++) same[3 * i + 2] = -1;
    const inliers = new Uint8Array(count);
    const result = ransac.twoPoint(count, same, same, inliers, new Rng(1), options);
    expect(result.model).toBe('rotation-only');
    expect(inliers.every((flag) => flag === 1)).toBe(true);
    // Every match the same displacement: a single direction cannot fix a translation.
    const moved = same.slice();
    for (let i = 0; i < count; i++) {
      moved[3 * i] = 0.1;
      const length = Math.hypot(0.1, 1);
      moved[3 * i] /= length;
      moved[3 * i + 2] /= length;
    }
    const again = ransac.twoPoint(count, same, moved, inliers, new Rng(1), options);
    expect(Number.isFinite(again.inlierCount)).toBe(true);
    expect(again.translation.every(Number.isFinite)).toBe(true);
  });
});

describe('EpipolarRansac.eightPoint (rotation unknown)', () => {
  const ransac = new EpipolarRansac();
  const eightPoint = (m: Matches, inliers: Uint8Array, rng: Rng) =>
    ransac.eightPoint(m.count, m.first, m.second, inliers, rng, options);

  it('removes wrong matches and keeps right ones for a scene with depth', () => {
    // Same conditions as the two-point test, but the rotation is not given.
    const s = overSeeds({ firstFromSecond: walking, wrongFraction: 0.2 }, eightPoint);
    expect(s.removed).toBeGreaterThanOrEqual(0.9);
    expect(s.kept).toBeGreaterThanOrEqual(0.95);
  });

  it('finds a matrix that the right matches satisfy', () => {
    const matches = makeMatches({ firstFromSecond: walking, wrongFraction: 0.2 });
    const inliers = new Uint8Array(matches.count);
    const result = eightPoint(matches, inliers, new Rng(2));
    expect(result.tested).toBe(true);
    const e = result.matrix;
    expect(Math.hypot(...e)).toBeCloseTo(1, 9);
    for (let i = 0; i < matches.count; i++) {
      if (matches.wrong[i]) continue;
      const a = matches.first.subarray(3 * i, 3 * i + 3);
      const b = matches.second.subarray(3 * i, 3 * i + 3);
      const line = [
        e[0] * a[0] + e[1] * a[1] + e[2] * a[2],
        e[3] * a[0] + e[4] * a[1] + e[5] * a[2],
        e[6] * a[0] + e[7] * a[1] + e[8] * a[2],
      ];
      const distance = Math.abs(v3.dot(b, line)) / Math.hypot(...line);
      expect(distance).toBeLessThan(3 * options.threshold);
    }
  });

  it('keeps the right matches of a flat scene or a pure rotation, but cannot remove all wrong ones', () => {
    // Both are degenerate for a two-view fit without known rotation: many
    // matrices explain the right matches, and some of them explain wrong ones too.
    const flat = overSeeds(
      { firstFromSecond: walking, wrongFraction: 0.2, planar: true, depth: [2, 2] },
      eightPoint,
    );
    expect(flat.kept).toBeGreaterThanOrEqual(0.95);
    expect(flat.removed).toBeGreaterThanOrEqual(0.5);
    const turning = pose.pose([0, 0, 0], quat.fromYawPitchRoll(0.08, 0.03, -0.05));
    const turned = overSeeds({ firstFromSecond: turning, wrongFraction: 0.2 }, eightPoint);
    expect(turned.kept).toBeGreaterThanOrEqual(0.95);
    expect(turned.removed).toBeGreaterThanOrEqual(0.5);
  });

  it('keeps everything when there are fewer than 12 matches', () => {
    const matches = makeMatches({ firstFromSecond: walking, count: 11, wrongFraction: 0.5 });
    const inliers = new Uint8Array(11);
    const result = eightPoint(matches, inliers, new Rng(1));
    expect(result.tested).toBe(false);
    expect(inliers.every((flag) => flag === 1)).toBe(true);
  });

  it('gives the same answer for the same seed and never NaN', () => {
    const matches = makeMatches({ firstFromSecond: walking, wrongFraction: 0.3 });
    const a = new Uint8Array(matches.count);
    const b = new Uint8Array(matches.count);
    eightPoint(matches, a, new Rng(9));
    new EpipolarRansac().eightPoint(
      matches.count,
      matches.first,
      matches.second,
      b,
      new Rng(9),
      options,
    );
    expect(a).toEqual(b);
    // All bearings identical: every sample is degenerate.
    const count = 30;
    const same = new Float64Array(3 * count);
    for (let i = 0; i < count; i++) same[3 * i + 2] = -1;
    const flags = new Uint8Array(count);
    const result = ransac.eightPoint(count, same, same, flags, new Rng(1), options);
    expect(Number.isFinite(result.inlierCount)).toBe(true);
    expect(result.matrix.every(Number.isFinite)).toBe(true);
  });
});
