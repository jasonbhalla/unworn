import { describe, expect, it } from 'vitest';
import { pose, quat, Rng, type Pose, type Quat } from '../../math/index.js';
import type { CameraModel, FeatureFrame, GrayImage, RigCamera } from '../types.js';
import { FeatureTracker, type FeatureTrackerConfig } from './feature-tracker.js';
import { radiansPerPixel, StereoGeometry } from './geometry.js';
import {
  EquidistantCamera,
  PinholeCamera,
  ProceduralTexture,
  blankImage,
  cloneImage,
  mapPixel,
  median,
  noiseImage,
  percentile,
  planePointForPixel,
  projectWorldPoint,
  renderPlane,
  type RenderOptions,
  type TexturedPlane,
} from './testing/index.js';

/** Print the measurements quoted in docs/feature-tracking.md. */
const LOG = false;
const log = (line: string): void => {
  if (LOG) console.log(line);
};

const pinhole = PinholeCamera.fromFov(640, 480, Math.PI / 2);
const BASELINE = 0.1;

function stereoRig(model: CameraModel = pinhole, baseline = BASELINE): RigCamera[] {
  return [
    { model, imuFromCamera: pose.pose([-baseline / 2, 0, 0]) },
    { model, imuFromCamera: pose.pose([baseline / 2, 0, 0]) },
  ];
}

/** A textured wall in the plane z = 0 of the world; cameras look at it from z > 0. */
function wall(seed = 7, tileSize = 6): TexturedPlane {
  return { texture: new ProceduralTexture({ seed }), worldFromPlane: pose.identity(), tileSize };
}

interface Sequence {
  rig: RigCamera[];
  plane: TexturedPlane;
  /** World-from-IMU pose of every frame. */
  imu: Pose[];
  /** World-from-camera pose, per frame and camera. */
  cameras: Pose[][];
  /** Images, per frame and camera. */
  frames: GrayImage[][];
}

function renderSequence(
  rig: RigCamera[],
  plane: TexturedPlane,
  imu: Pose[],
  render: (frame: number) => RenderOptions = () => ({}),
): Sequence {
  const cameras = imu.map((w) => rig.map((c) => pose.compose(w, c.imuFromCamera)));
  const frames = cameras.map((poses, k) =>
    poses.map((p, c) => renderPlane(plane, rig[c].model, p, render(k))),
  );
  return { rig, plane, imu, cameras, frames };
}

/** What the gyroscope would report between frames k − 1 and k. */
function gyroRotation(sequence: Sequence, k: number): Quat | undefined {
  if (k === 0) return undefined;
  return quat.mul(quat.conj(sequence.imu[k - 1].q), sequence.imu[k].q);
}

interface Run {
  tracker: FeatureTracker;
  output: FeatureFrame[];
  /** Camera 0: errors of every sighting after the first, by the age of the track. */
  errorsByAge: Map<number, number[]>;
  /** Camera 0: all of the above. */
  errors: number[];
  /** Camera 1: errors of the features it shares with camera 0. */
  stereoErrors: number[];
  /** Fewest features alive in a camera at the end of any frame. */
  minLive: number;
  /** Stereo pairs, per frame. */
  pairs: number[];
  totals: Record<string, number>;
  /** Mean milliseconds per frame by step, skipping the first ten frames. */
  timings: Record<string, number>;
  /** An id was seen again after it had disappeared from every camera. */
  idReused: boolean;
}

/**
 * Run a tracker over a sequence and measure every sighting against ground
 * truth: the point of the wall that was under the feature when its id was
 * first reported, projected into the camera of the sighting.
 */
function run(
  sequence: Sequence,
  config: Partial<FeatureTrackerConfig> = {},
  options: { gyro?: boolean; tracker?: FeatureTracker } = {},
): Run {
  const { rig, plane } = sequence;
  const tracker =
    options.tracker ??
    new FeatureTracker({
      cameras: rig,
      stereoPairs: rig.length > 1 ? [[0, 1]] : [],
      ...config,
    });
  const born = new Map<number, Float64Array>();
  const gone = new Set<number>();
  let previousIds = new Set<number>();
  const uv = new Float64Array(2);
  const result: Run = {
    tracker,
    output: [],
    errorsByAge: new Map(),
    errors: [],
    stereoErrors: [],
    minLive: Infinity,
    pairs: [],
    totals: {},
    timings: {},
    idReused: false,
  };
  const timingSums: Record<string, number> = {};
  let timed = 0;
  for (let k = 0; k < sequence.frames.length; k++) {
    const rotation = options.gyro === false ? undefined : gyroRotation(sequence, k);
    const frame = tracker.process(k * 33_333_333, sequence.frames[k], rotation);
    result.output.push(frame);
    if (k >= 10) {
      timed++;
      for (const [key, value] of Object.entries(tracker.timings)) {
        timingSums[key] = (timingSums[key] ?? 0) + value;
      }
    }
    const ids = new Set<number>();
    for (let c = 0; c < rig.length; c++) {
      const stats = tracker.stats(c);
      for (const [key, value] of Object.entries(stats)) {
        if (key !== 'live' && key !== 'stereo')
          result.totals[key] = (result.totals[key] ?? 0) + value;
      }
      result.minLive = Math.min(result.minLive, stats.live);
      if (c === 0) result.pairs.push(stats.stereo);
      for (const f of tracker.features(c)) {
        ids.add(f.id);
        if (gone.has(f.id)) result.idReused = true;
        if (!born.has(f.id)) {
          const point = planePointForPixel(plane, rig[c].model, sequence.cameras[k][c], f.u, f.v);
          if (point) born.set(f.id, point);
        }
        const point = born.get(f.id);
        if (!point || !projectWorldPoint(rig[c].model, sequence.cameras[k][c], point, uv)) continue;
        const error = Math.hypot(f.u - uv[0], f.v - uv[1]);
        if (c === 0) {
          if (f.age === 0) continue;
          let list = result.errorsByAge.get(f.age);
          if (!list) result.errorsByAge.set(f.age, (list = []));
          list.push(error);
          result.errors.push(error);
        } else if (f.stereo) {
          result.stereoErrors.push(error);
        }
      }
    }
    for (const id of previousIds) if (!ids.has(id)) gone.add(id);
    previousIds = ids;
  }
  for (const [key, value] of Object.entries(timingSums)) result.timings[key] = value / timed;
  return result;
}

/** Median error of the sightings whose track age lies in [from, to]. */
function medianForAges(r: Run, from: number, to: number): number {
  const all: number[] = [];
  for (const [age, list] of r.errorsByAge) if (age >= from && age <= to) all.push(...list);
  return median(all);
}

function describeRun(name: string, r: Run): void {
  if (!LOG) return;
  const ages = [1, 2, 5, 10, 20, 30, 40, 50, 59];
  const byAge = ages.map((a) => `${a}:${median(r.errorsByAge.get(a) ?? []).toFixed(3)}`).join(' ');
  const t = r.totals;
  log(
    `${name}: median ${median(r.errors).toFixed(3)} p95 ${percentile(r.errors, 0.95).toFixed(3)} ` +
      `| by age ${byAge} | camera 1 (stereo) ${median(r.stereoErrors).toFixed(3)}`,
  );
  log(
    `    min live ${r.minLive}, pairs/frame ${(r.pairs.reduce((a, b) => a + b, 0) / r.pairs.length).toFixed(0)}, ` +
      `re-anchored ${t.reanchored}, lost ${t.lost} (border ${t.lostOutOfBounds}, texture ${t.lostLowTexture}, ` +
      `not converged ${t.lostNotConverged}, residual ${t.lostResidual}, forward-backward ${t.lostForwardBackward}, ` +
      `motion ${t.lostMotion}, stereo ${t.lostStereo}, duplicate ${t.lostDuplicate})`,
  );
}

// ---------------------------------------------------------------------------
// The reference sequence: 60 frames from a stereo rig that sways, bobs, moves
// in and out and turns about all three axes in front of a wall 2 m away, with
// image noise of 1 grey level. Per frame the head moves up to 5 cm and turns
// up to 1°, so features move up to about 12 px; over the sequence the wall is
// seen from 1.7 to 2.3 m and rolled by ±0.15 rad.
// ---------------------------------------------------------------------------

const FRAMES = 60;

function swayingPose(k: number): Pose {
  const t = k / FRAMES;
  const turn = 2 * Math.PI * t;
  return pose.pose(
    [0.5 * Math.sin(turn), 0.25 * Math.sin(2 * turn + 0.5), 2 + 0.3 * Math.sin(turn + 1)],
    quat.fromYawPitchRoll(
      0.12 * Math.sin(turn),
      0.08 * Math.sin(2 * turn),
      0.15 * Math.sin(turn + 2),
    ),
  );
}

let cachedSequence: Sequence | null = null;
function referenceSequence(): Sequence {
  if (!cachedSequence) {
    const rng = new Rng(11);
    const poses = Array.from({ length: FRAMES }, (_, k) => swayingPose(k));
    cachedSequence = renderSequence(stereoRig(), wall(), poses, () => ({ noiseSigma: 1, rng }));
  }
  return cachedSequence;
}

let cachedRun: Run | null = null;
function referenceRun(): Run {
  if (!cachedRun) {
    cachedRun = run(referenceSequence());
    describeRun('reference sequence', cachedRun);
  }
  return cachedRun;
}

describe('FeatureTracker on a 60-frame stereo sequence', () => {
  it('follows features to a few hundredths of a pixel', { timeout: 60_000 }, () => {
    const r = referenceRun();
    expect(r.errors.length).toBeGreaterThan(6000);
    expect(median(r.errors)).toBeLessThan(0.1);
    expect(percentile(r.errors, 0.95)).toBeLessThan(0.3);
    // No track wanders off: not one sighting in a hundred is a pixel out.
    const bad = r.errors.filter((e) => e > 1).length;
    expect(bad).toBeLessThan(0.01 * r.errors.length);
  });

  it('does not drift: old tracks are as accurate as young ones', () => {
    const r = referenceRun();
    const young = medianForAges(r, 1, 5);
    const middle = medianForAges(r, 6, 25);
    const old = medianForAges(r, 26, 59);
    log(`by age: 1–5 ${young.toFixed(3)}, 6–25 ${middle.toFixed(3)}, 26–59 ${old.toFixed(3)}`);
    expect(young).toBeLessThan(0.1);
    expect(middle).toBeLessThan(0.1);
    expect(old).toBeLessThan(0.15);
    // Tracks do live that long.
    expect((r.errorsByAge.get(59) ?? []).length).toBeGreaterThan(5);
    expect((r.errorsByAge.get(30) ?? []).length).toBeGreaterThan(30);
  });

  it('keeps the feature count at its target', () => {
    const r = referenceRun();
    expect(r.tracker.maxFeatures).toBe(150);
    expect(r.minLive).toBeGreaterThanOrEqual(140);
    for (const frame of r.output) {
      expect(frame.observations.length).toBeLessThanOrEqual(300);
    }
  });

  it('gives a point one id in both cameras, and places it right in the second', () => {
    const r = referenceRun();
    // Most features are seen by both cameras, in every frame.
    expect(Math.min(...r.pairs)).toBeGreaterThanOrEqual(100);
    expect(r.stereoErrors.length).toBeGreaterThan(6000);
    expect(median(r.stereoErrors)).toBeLessThan(0.15);
    expect(percentile(r.stereoErrors, 0.95)).toBeLessThan(0.5);
  });

  it('never reuses an id, and reports each id once per camera', () => {
    const r = referenceRun();
    expect(r.idReused).toBe(false);
    for (const frame of r.output) {
      const seen = new Set<string>();
      for (const o of frame.observations) {
        const key = `${o.camera}:${o.id}`;
        expect(seen.has(key)).toBe(false);
        seen.add(key);
        expect(Number.isInteger(o.id)).toBe(true);
        expect(Number.isFinite(o.u) && Number.isFinite(o.v)).toBe(true);
        // Nothing is reported where a tracking window would not fit.
        expect(o.u >= 9 && o.v >= 9 && o.u <= 631 && o.v <= 471).toBe(true);
      }
    }
    expect(r.output.map((frame) => frame.tNs)).toEqual(
      Array.from({ length: FRAMES }, (_, k) => k * 33_333_333),
    );
  });

  it('works without a gyroscope', () => {
    const r = run(referenceSequence(), {}, { gyro: false });
    describeRun('no gyroscope', r);
    expect(median(r.errors)).toBeLessThan(0.1);
    expect(r.minLive).toBeGreaterThanOrEqual(140);
    expect(median(r.stereoErrors)).toBeLessThan(0.15);
  });

  it('drifts when features are only followed from frame to frame', () => {
    // The same sequence with the anchors switched off: each position is
    // found from the previous image only, and the errors add up.
    const without = run(referenceSequence(), { anchor: { enabled: false } }, { gyro: false });
    const withGyro = run(referenceSequence(), { anchor: { enabled: false } });
    describeRun('frame to frame only, no gyroscope', without);
    describeRun('frame to frame only, gyroscope', withGyro);
    const anchored = referenceRun();
    const oldAnchored = medianForAges(anchored, 26, 59);
    expect(medianForAges(without, 26, 59)).toBeGreaterThan(5 * oldAnchored);
    expect(medianForAges(withGyro, 26, 59)).toBeGreaterThan(2 * oldAnchored);
    // And it grows with the age of the track, which the anchored error does not.
    expect(medianForAges(without, 26, 59)).toBeGreaterThan(3 * medianForAges(without, 1, 5));
  });

  it('checks every result both ways when asked to, at no gain here', () => {
    const r = run(referenceSequence(), { forwardBackward: 'always' });
    describeRun('forward-backward on every feature', r);
    expect(median(r.errors)).toBeLessThan(0.1);
    expect(r.totals.lostForwardBackward).toBeGreaterThan(referenceRun().totals.lostForwardBackward);
  });

  it('is reproducible: same images, same output; reset() starts over', () => {
    const a = referenceRun();
    const b = run(referenceSequence());
    expect(b.output).toEqual(a.output);
    // The same tracker again after a reset, and with a clock, which must not matter.
    b.tracker.reset();
    expect(b.tracker.stats(0).live).toBe(0);
    expect(b.tracker.features(0)).toEqual([]);
    const c = run(referenceSequence(), {}, { tracker: b.tracker });
    expect(c.output).toEqual(a.output);
    let ticks = 0;
    const d = run(referenceSequence(), { clock: () => ticks++ });
    expect(d.output).toEqual(a.output);
    expect(ticks).toBeGreaterThan(0);
  });

  it('counts what happened to its features', () => {
    const tracker = new FeatureTracker({ cameras: stereoRig(), stereoPairs: [[0, 1]] });
    expect(tracker.cameraCount).toBe(2);
    const sequence = referenceSequence();
    const previousLive = [0, 0];
    for (let k = 0; k < 12; k++) {
      tracker.process(k, sequence.frames[k], gyroRotation(sequence, k));
      for (let c = 0; c < 2; c++) {
        const s = tracker.stats(c);
        const features = tracker.features(c);
        expect(s.live).toBe(features.length);
        // Everything alive was followed, detected or matched from the other camera …
        expect(s.live).toBe(s.tracked + s.detected + s.stereoMatched);
        // … and everything that was alive was followed or lost, for a stated reason.
        expect(s.tracked + s.lost).toBe(previousLive[c]);
        expect(s.lost).toBe(
          s.lostOutOfBounds +
            s.lostLowTexture +
            s.lostNotConverged +
            s.lostResidual +
            s.lostForwardBackward +
            s.lostMotion +
            s.lostStereo +
            s.lostDuplicate,
        );
        expect(s.stereo).toBe(features.filter((f) => f.stereo).length);
        if (k === 0) expect(s.tracked).toBe(0);
        previousLive[c] = s.live;
      }
    }
  });

  it('describes each feature for drawing: age, trail and deformation', () => {
    const sequence = referenceSequence();
    const tracker = new FeatureTracker({
      cameras: stereoRig(),
      stereoPairs: [[0, 1]],
      historyLength: 5,
    });
    const last = new Map<number, { u: number; v: number; age: number }>();
    for (let k = 0; k < 10; k++) {
      tracker.process(k, sequence.frames[k], gyroRotation(sequence, k));
      const features = tracker.features(0);
      for (const f of features) {
        expect(f.camera).toBe(0);
        const before = last.get(f.id);
        // Age counts frames; a feature seen for the first time has age 0.
        expect(f.age).toBe(before ? before.age + 1 : 0);
        // The trail ends at the current position and holds at most 5 points.
        const points = f.history.length / 2;
        expect(points).toBe(Math.min(5, f.age + 1));
        expect(f.history[2 * points - 2]).toBeCloseTo(f.u, 3);
        expect(f.history[2 * points - 1]).toBeCloseTo(f.v, 3);
        if (before && points >= 2) {
          expect(f.history[2 * points - 4]).toBeCloseTo(before.u, 3);
          expect(f.history[2 * points - 3]).toBeCloseTo(before.v, 3);
        }
        if (f.deformation) {
          expect(f.deformation.length).toBe(4);
          // Near the identity for a young feature, and never degenerate.
          const det = f.deformation[0] * f.deformation[3] - f.deformation[1] * f.deformation[2];
          expect(det).toBeGreaterThan(0.25);
          if (f.age === 0) expect(Array.from(f.deformation)).toEqual([1, 0, 0, 1]);
        }
      }
      last.clear();
      for (const f of features) last.set(f.id, { u: f.u, v: f.v, age: f.age });
    }
    // The roll of the head shows up in the deformation of the old features.
    const old = tracker.features(0).filter((f) => f.age === 9 && f.deformation);
    expect(old.length).toBeGreaterThan(20);
    const roll = median(old.map((f) => Math.atan2(f.deformation![2], f.deformation![0])));
    const [, , rollNow] = quat.toYawPitchRoll(sequence.imu[9].q);
    const [, , rollThen] = quat.toYawPitchRoll(sequence.imu[0].q);
    // Image v points down, so a head rolling one way turns the image the other.
    expect(Math.abs(roll)).toBeGreaterThan(0.02);
    expect(Math.abs(Math.abs(roll) - Math.abs(rollNow - rollThen))).toBeLessThan(0.02);
    expect(() => tracker.features(2)).toThrow();
    expect(() => tracker.stats(-1)).toThrow();
  });

  it('runs at a few milliseconds per stereo frame', { timeout: 60_000 }, () => {
    const sequence = referenceSequence();
    // Best of three, since other work on the machine only ever adds time.
    let best: Run | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = run(sequence, { clock: () => performance.now() });
      if (!best || r.timings.total < best.timings.total) best = r;
    }
    const t = best!.timings;
    log(
      `speed, stereo 640×480, 150 features per camera: ${t.total.toFixed(2)} ms/frame ` +
        `(pyramids ${t.pyramid.toFixed(2)}, tracking ${t.track.toFixed(2)}, anchors ${t.anchor.toFixed(2)}, ` +
        `motion check ${t.motionCheck.toFixed(2)}, stereo ${t.stereo.toFixed(2)}, detection ${t.detect.toFixed(2)})`,
    );
    // Measured: about 4 ms on a desktop CPU. The limit is loose so that a
    // slow or busy machine does not fail the suite.
    expect(t.total).toBeLessThan(30);
    const parts = t.pyramid + t.track + t.anchor + t.motionCheck + t.stereo + t.detect;
    expect(parts).toBeLessThanOrEqual(t.total + 1e-6);
    expect(parts).toBeGreaterThan(0.8 * t.total);
    // Without a clock nothing is timed.
    expect(referenceRun().tracker.timings.total).toBe(0);
  });
});

// ---------------------------------------------------------------------------

/** The stereo pairs of the last frame: positions in both cameras, by id. */
function sharedFeatures(
  tracker: FeatureTracker,
): { id: number; a: [number, number]; b: [number, number] }[] {
  const inB = new Map(tracker.features(1).map((f) => [f.id, f]));
  const out: { id: number; a: [number, number]; b: [number, number] }[] = [];
  for (const f of tracker.features(0)) {
    const other = inB.get(f.id);
    if (other) out.push({ id: f.id, a: [f.u, f.v], b: [other.u, other.v] });
  }
  return out;
}

describe('FeatureTracker stereo matching', () => {
  it('places a feature in the second camera to a fraction of a pixel, for walls 0.5 to 5 m away', () => {
    const cases: [number, number][] = [
      [0.5, 0],
      [1, 0],
      [2, 0],
      [3.5, 0],
      [5, 0],
      // The wall turned 0.5 rad about the vertical: depth varies across the image.
      [1, 0.5],
      [2, 0.5],
      [5, 0.5],
    ];
    const rig = stereoRig();
    for (const [depth, tilt] of cases) {
      const plane: TexturedPlane = {
        texture: new ProceduralTexture({ seed: 7 }),
        worldFromPlane: pose.pose([0, 0, 0], quat.fromYawPitchRoll(tilt, 0, 0)),
        tileSize: 3 * depth,
      };
      const rng = new Rng(3);
      const sequence = renderSequence(rig, plane, [pose.pose([0, 0, depth])], () => ({
        noiseSigma: 1,
        rng,
      }));
      const tracker = new FeatureTracker({ cameras: rig, stereoPairs: [[0, 1]] });
      tracker.process(0, sequence.frames[0]);
      const [poseA, poseB] = sequence.cameras[0];
      const uv = new Float64Array(2);
      const errors: number[] = [];
      for (const pair of sharedFeatures(tracker)) {
        expect(mapPixel(plane, pinhole, poseA, pair.a[0], pair.a[1], pinhole, poseB, uv)).toBe(
          true,
        );
        errors.push(Math.hypot(pair.b[0] - uv[0], pair.b[1] - uv[1]));
      }
      // Of camera 0's features, those whose point camera 1 can follow too.
      let visible = 0;
      for (const f of tracker.features(0)) {
        if (!mapPixel(plane, pinhole, poseA, f.u, f.v, pinhole, poseB, uv)) continue;
        if (uv[0] >= 12 && uv[1] >= 12 && uv[0] <= 628 && uv[1] <= 468) visible++;
      }
      log(
        `stereo, wall at ${depth} m${tilt ? ' turned 0.5 rad' : ''}: ${errors.length} pairs of ${visible} possible, ` +
          `median ${median(errors).toFixed(3)} px, 95 % ${percentile(errors, 0.95).toFixed(3)}, worst ${Math.max(...errors).toFixed(2)}`,
      );
      expect(errors.length).toBeGreaterThanOrEqual(0.8 * visible);
      expect(median(errors)).toBeLessThan(0.1);
      expect(percentile(errors, 0.95)).toBeLessThan(0.3);
      // No false match survives: the worst is still the right place.
      expect(Math.max(...errors)).toBeLessThan(2);

      // The same without anchors, where the second camera's feature is placed
      // by Lucas–Kanade against the first camera's image, with the patch
      // deformed as for a surface that faces the camera: a few times worse.
      const plain = new FeatureTracker({
        cameras: rig,
        stereoPairs: [[0, 1]],
        anchor: { enabled: false },
      });
      plain.process(0, sequence.frames[0]);
      const plainErrors: number[] = [];
      for (const pair of sharedFeatures(plain)) {
        mapPixel(plane, pinhole, poseA, pair.a[0], pair.a[1], pinhole, poseB, uv);
        plainErrors.push(Math.hypot(pair.b[0] - uv[0], pair.b[1] - uv[1]));
      }
      log(
        `    without anchors: ${plainErrors.length} pairs, median ${median(plainErrors).toFixed(3)} px`,
      );
      expect(median(plainErrors)).toBeLessThan(0.3);
      expect(median(errors)).toBeLessThan(median(plainErrors));
    }
  });

  it('drops pairs that stop obeying the geometry of the rig', () => {
    const rig = stereoRig();
    const plane = wall();
    const geometry = new StereoGeometry(rig[0], rig[1]);
    const pixel = radiansPerPixel(pinhole);
    const offLine = (pair: { a: [number, number]; b: [number, number] }): number =>
      geometry.epipolarError(
        pinhole.unproject(pair.a[0], pair.a[1]),
        pinhole.unproject(pair.b[0], pair.b[1]),
      ) / pixel;
    const still = renderSequence(rig, plane, [pose.pose([0, 0, 2]), pose.pose([0, 0, 2])]);

    // Control: nothing moves, nothing is dropped.
    const control = new FeatureTracker({ cameras: rig, stereoPairs: [[0, 1]] });
    control.process(0, still.frames[0]);
    const before = sharedFeatures(control).length;
    expect(before).toBeGreaterThanOrEqual(100);
    control.process(1, still.frames[1]);
    expect(control.stats(1).lostStereo).toBe(0);
    expect(sharedFeatures(control).length).toBeGreaterThanOrEqual(before);

    // Injected: in the second frame, camera 1's image is one taken 3.75 cm
    // higher, so everything in it sits 6 px off its epipolar line while still
    // looking exactly like the feature. Every pair is now a false match.
    const tracker = new FeatureTracker({ cameras: rig, stereoPairs: [[0, 1]] });
    tracker.process(0, still.frames[0]);
    const raised = renderPlane(plane, pinhole, pose.pose([BASELINE / 2, 0.0375, 2]));
    tracker.process(1, [still.frames[1][0], raised]);
    const stats = tracker.stats(1);
    const after = sharedFeatures(tracker);
    log(
      `injected false stereo matches: ${before} pairs, ${stats.lostStereo} dropped by the epipolar check, ` +
        `${after.length} pairs afterwards`,
    );
    expect(stats.lostStereo).toBeGreaterThanOrEqual(0.9 * before);
    expect(after.length).toBeLessThanOrEqual(0.05 * before);
    // Camera 1 goes on following features of its own; they just are not paired.
    expect(stats.live).toBeGreaterThanOrEqual(100);
    for (const pair of after) expect(offLine(pair)).toBeLessThanOrEqual(1.5);
    // Whatever is reported as a pair always obeys the geometry.
    for (const pair of sharedFeatures(control)) expect(offLine(pair)).toBeLessThanOrEqual(1.5);
  });

  it('matches between cameras of different lenses and resolutions', () => {
    // A pinhole next to a fisheye of half the resolution, toed in and rolled.
    const small = new EquidistantCamera(320, 240, 150);
    const rig: RigCamera[] = [
      { model: pinhole, imuFromCamera: pose.pose([-0.05, 0, 0]) },
      {
        model: small,
        imuFromCamera: pose.pose([0.05, -0.01, 0], quat.fromYawPitchRoll(-0.08, 0.03, 0.1)),
      },
    ];
    const plane = wall();
    const sequence = renderSequence(rig, plane, [pose.pose([0, 0, 2])]);
    expect(sequence.frames[0][1].width).toBe(320);
    const tracker = new FeatureTracker({ cameras: rig, stereoPairs: [[0, 1]] });
    const frame = tracker.process(0, sequence.frames[0]);
    const [poseA, poseB] = sequence.cameras[0];
    const uv = new Float64Array(2);
    const errors: number[] = [];
    for (const pair of sharedFeatures(tracker)) {
      expect(mapPixel(plane, pinhole, poseA, pair.a[0], pair.a[1], small, poseB, uv)).toBe(true);
      errors.push(Math.hypot(pair.b[0] - uv[0], pair.b[1] - uv[1]));
    }
    log(
      `stereo, pinhole 640×480 with fisheye 320×240: ${errors.length} pairs, median ${median(errors).toFixed(3)} px ` +
        `(of the small image), 95 % ${percentile(errors, 0.95).toFixed(3)}`,
    );
    expect(errors.length).toBeGreaterThanOrEqual(40);
    expect(median(errors)).toBeLessThan(0.3);
    for (const o of frame.observations) {
      const model = rig[o.camera].model;
      expect(o.u >= 9 && o.v >= 9 && o.u <= model.width - 9 && o.v <= model.height - 9).toBe(true);
    }
  });
});

describe('FeatureTracker and the motion of the camera', () => {
  /** Frames from one camera moving 3 cm to the right per frame, 2 m from the wall. */
  function sidewaysFrames(count: number): { frames: GrayImage[]; poses: Pose[] } {
    const poses = Array.from({ length: count }, (_, k) => pose.pose([0.03 * k, 0, 2]));
    return { frames: poses.map((p) => renderPlane(wall(), pinhole, p)), poses };
  }

  it('rejects features on something that moves by itself', () => {
    // A 200 px square of other texture slides down the image 7 px per frame
    // while the wall behind it moves sideways with the camera. What is on the
    // square tracks perfectly; only the geometry says it is not part of the scene.
    const { frames, poses } = sidewaysFrames(2);
    const busy: TexturedPlane = {
      texture: new ProceduralTexture({ seed: 99, rectangles: 2500, blobs: 2000 }),
      worldFromPlane: pose.identity(),
      tileSize: 6,
    };
    const other = renderPlane(busy, pinhole, poses[0]);
    const SIZE = 200;
    const paste = (image: GrayImage, x: number, y: number): GrayImage => {
      const out = cloneImage(image);
      for (let r = 0; r < SIZE; r++) {
        for (let c = 0; c < SIZE; c++) {
          out.data[(y + r) * 640 + x + c] = other.data[(140 + r) * 640 + 220 + c];
        }
      }
      return out;
    };
    const first = paste(frames[0], 220, 120);
    const second = paste(frames[1], 220, 127);
    const identity = quat.identity();
    const outcome = (config: Partial<FeatureTrackerConfig>, rotation: Quat | undefined) => {
      const tracker = new FeatureTracker({
        cameras: [{ model: pinhole, imuFromCamera: pose.identity() }],
        ...config,
      });
      tracker.process(0, [first]);
      const onSquare = new Set<number>();
      const onWall = new Set<number>();
      for (const f of tracker.features(0)) {
        const inside = f.u > 232 && f.u < 408 && f.v > 132 && f.v < 308;
        const clear = f.u < 200 || f.u > 440 || f.v < 100 || f.v > 347;
        if (inside) onSquare.add(f.id);
        // Wall features that stay in view and are not about to be covered.
        else if (clear && f.u > 30) onWall.add(f.id);
      }
      tracker.process(1, [second], rotation);
      const alive = new Set(tracker.features(0).map((f) => f.id));
      const count = (ids: Set<number>): number => [...ids].filter((id) => alive.has(id)).length;
      return {
        square: onSquare.size,
        squareKept: count(onSquare),
        wall: onWall.size,
        wallKept: count(onWall),
        lostMotion: tracker.stats(0).lostMotion,
      };
    };
    const checked = outcome({}, identity);
    const unchecked = outcome({ motionCheck: { enabled: false } }, identity);
    const noGyro = outcome({}, undefined);
    log(
      `moving object: ${checked.square} features on it; kept with the motion check ${checked.squareKept}, ` +
        `without it ${unchecked.squareKept}, with the check but no gyroscope ${noGyro.squareKept}; ` +
        `wall features kept ${checked.wallKept} of ${checked.wall}`,
    );
    expect(checked.square).toBeGreaterThanOrEqual(8);
    // Without the check they are followed happily …
    expect(unchecked.squareKept).toBeGreaterThanOrEqual(0.8 * unchecked.square);
    // … with it, at least nine in ten are rejected, and the wall is untouched.
    expect(checked.squareKept).toBeLessThanOrEqual(0.1 * checked.square);
    expect(checked.lostMotion).toBeGreaterThanOrEqual(0.8 * checked.square);
    expect(checked.wallKept).toBeGreaterThanOrEqual(0.95 * checked.wall);
    // Without the gyroscope this flat scene cannot expose the square (see
    // the eight-point test in ransac.test.ts); at least the wall is kept.
    expect(noGyro.wallKept).toBeGreaterThanOrEqual(0.95 * noGyro.wall);
  });

  it('follows a fast head turn when told the rotation, and loses the features cleanly when not', () => {
    const plane = wall();
    const rig: RigCamera[] = [{ model: pinhole, imuFromCamera: pose.identity() }];
    const cases: [string, Pose][] = [
      // 0.25 rad of yaw between two frames: 80 px.
      ['yaw 0.25 rad', pose.pose([0.02, 0, 2], quat.fromYawPitchRoll(0.25, 0, 0))],
      // 0.35 rad of roll: up to 130 px at the corners, and every patch turned by 20°.
      ['roll 0.35 rad', pose.pose([0.02, 0, 2], quat.fromYawPitchRoll(0, 0, 0.35))],
    ];
    for (const [name, second] of cases) {
      const sequence = renderSequence(rig, plane, [pose.pose([0, 0, 2]), second]);
      const uv = new Float64Array(2);
      const outcome = (rotation: Quat | undefined) => {
        const tracker = new FeatureTracker({ cameras: rig });
        tracker.process(0, [sequence.frames[0][0]]);
        const start = new Map(tracker.features(0).map((f) => [f.id, f]));
        tracker.process(1, [sequence.frames[1][0]], rotation);
        const errors: number[] = [];
        for (const f of tracker.features(0)) {
          const from = start.get(f.id);
          if (!from) continue;
          mapPixel(
            plane,
            pinhole,
            sequence.cameras[0][0],
            from.u,
            from.v,
            pinhole,
            sequence.cameras[1][0],
            uv,
          );
          errors.push(Math.hypot(f.u - uv[0], f.v - uv[1]));
        }
        let inView = 0;
        for (const f of start.values()) {
          if (
            !mapPixel(
              plane,
              pinhole,
              sequence.cameras[0][0],
              f.u,
              f.v,
              pinhole,
              sequence.cameras[1][0],
              uv,
            )
          )
            continue;
          if (uv[0] >= 12 && uv[1] >= 12 && uv[0] <= 628 && uv[1] <= 468) inView++;
        }
        return { errors, inView };
      };
      const told = outcome(gyroRotation(sequence, 1));
      const untold = outcome(undefined);
      log(
        `${name}: with the rotation ${told.errors.length} of ${told.inView} followed, median ${median(told.errors).toFixed(3)} px; ` +
          `without it ${untold.errors.length} followed, ${untold.errors.filter((e) => e > 2).length} of them wrongly`,
      );
      expect(told.errors.length).toBeGreaterThanOrEqual(0.85 * told.inView);
      expect(median(told.errors)).toBeLessThan(0.3);
      expect(told.errors.filter((e) => e > 2).length).toBe(0);
      // Not told, almost nothing can be followed, and the handful of
      // survivors cannot be tested against anything: nothing is reported.
      expect(untold.errors.length).toBe(0);
    }
  });

  it('ignores a rotation that is not a rotation', () => {
    const { frames } = sidewaysFrames(3);
    const tracker = new FeatureTracker({
      cameras: [{ model: pinhole, imuFromCamera: pose.identity() }],
    });
    tracker.process(0, [frames[0]]);
    const a = tracker.process(1, [frames[1]], [0, 0, 0, 0]);
    const b = tracker.process(2, [frames[2]], [NaN, 0, 0, 1]);
    expect(tracker.stats(0).tracked).toBeGreaterThan(100);
    for (const o of [...a.observations, ...b.observations]) {
      expect(Number.isFinite(o.u) && Number.isFinite(o.v)).toBe(true);
    }
  });

  it('holds up with lens blur, more noise and twice the motion', () => {
    // Every second pose of the reference path, images blurred as by a real
    // lens (σ = 0.7 px) and with noise of 2 grey levels.
    const poses = Array.from({ length: 30 }, (_, k) => swayingPose(2 * k));
    const rng = new Rng(5);
    const sequence = renderSequence(stereoRig(), wall(), poses, () => ({
      blurSigma: 0.7,
      noiseSigma: 2,
      rng,
    }));
    const r = run(sequence);
    describeRun('blurred, noise 2, 30 frames at twice the motion', r);
    expect(median(r.errors)).toBeLessThan(0.15);
    expect(median(r.stereoErrors)).toBeLessThan(0.15);
    expect(r.minLive).toBeGreaterThanOrEqual(130);
  });

  it('is not misled by lens blur', () => {
    // The reference path with images blurred as by a real lens (σ = 0.7 px).
    // A patch seen larger or smaller than in its anchor then differs from it
    // in sharpness, which the alignment must not mistake for a change of size.
    const poses = Array.from({ length: FRAMES }, (_, k) => swayingPose(k));
    const rng = new Rng(11);
    const sequence = renderSequence(stereoRig(), wall(), poses, () => ({
      blurSigma: 0.7,
      noiseSigma: 1,
      rng,
    }));
    const r = run(sequence);
    const plain = run(sequence, { anchor: { ignoreBlur: false } });
    describeRun('lens blur 0.7', r);
    describeRun('lens blur 0.7, sharpness not ignored', plain);
    log(
      `    tracks older than 25 frames: ${medianForAges(r, 26, 59).toFixed(3)} px, ` +
        `sharpness not ignored ${medianForAges(plain, 26, 59).toFixed(3)} px`,
    );
    expect(median(r.errors)).toBeLessThan(0.1);
    expect(medianForAges(r, 26, 59)).toBeLessThan(0.12);
    expect(medianForAges(r, 26, 59)).toBeLessThan(medianForAges(plain, 26, 59));
  });

  it('works for a fisheye rig', () => {
    const fisheye = new EquidistantCamera(640, 480, 300);
    const rig = stereoRig(fisheye);
    const poses = Array.from({ length: 12 }, (_, k) => swayingPose(2 * k));
    const rng = new Rng(4);
    const sequence = renderSequence(rig, wall(), poses, () => ({ noiseSigma: 1, rng }));
    const r = run(sequence);
    describeRun('fisheye rig, 12 frames, twice the motion per frame', r);
    expect(median(r.errors)).toBeLessThan(0.1);
    expect(median(r.stereoErrors)).toBeLessThan(0.1);
    expect(r.minLive).toBeGreaterThanOrEqual(120);
    expect(Math.min(...r.pairs)).toBeGreaterThanOrEqual(60);
  });
});

describe('FeatureTracker with three cameras', () => {
  it('gives a point one id in every camera that sees it', () => {
    // The stereo pair plus a small fisheye above it, tilted and rolled, paired with camera 1.
    const rig: RigCamera[] = [
      ...stereoRig(),
      {
        model: new EquidistantCamera(320, 240, 150),
        imuFromCamera: pose.pose([0, 0.04, 0], quat.fromYawPitchRoll(0.05, 0.03, -0.1)),
      },
    ];
    const poses = Array.from({ length: 10 }, (_, k) => swayingPose(k));
    const rng = new Rng(6);
    const sequence = renderSequence(rig, wall(), poses, () => ({ noiseSigma: 1, rng }));
    const r = run(sequence, {
      stereoPairs: [
        [0, 1],
        [1, 2],
      ],
    });
    describeRun('three cameras, 10 frames', r);
    expect(median(r.errors)).toBeLessThan(0.1);
    // Cameras 1 and 2, the features they share with another camera.
    expect(median(r.stereoErrors)).toBeLessThan(0.1);
    const last = r.output[r.output.length - 1];
    const camerasOf = new Map<number, Set<number>>();
    for (const o of last.observations) {
      let set = camerasOf.get(o.id);
      if (!set) camerasOf.set(o.id, (set = new Set()));
      // An id appears at most once per camera.
      expect(set.has(o.camera)).toBe(false);
      set.add(o.camera);
    }
    const inAllThree = [...camerasOf.values()].filter((set) => set.size === 3).length;
    log(`    features seen by all three cameras in the last frame: ${inAllThree}`);
    expect(inAllThree).toBeGreaterThanOrEqual(20);
    for (let c = 0; c < 3; c++) expect(r.tracker.stats(c).live).toBeGreaterThanOrEqual(120);
  });
});

describe('FeatureTracker robustness', () => {
  const mono: RigCamera[] = [{ model: pinhole, imuFromCamera: pose.identity() }];
  const finite = (frame: FeatureFrame): boolean =>
    frame.observations.every(
      (o) => Number.isFinite(o.u) && Number.isFinite(o.v) && Number.isInteger(o.id),
    );
  const textured = (k: number): GrayImage =>
    renderPlane(wall(), pinhole, pose.pose([0.02 * k, 0, 2]));

  it('finds nothing in black or constant images, and says so', () => {
    const tracker = new FeatureTracker({ cameras: stereoRig(), stereoPairs: [[0, 1]] });
    for (const value of [0, 0, 128, 255]) {
      const frame = tracker.process(value, [
        blankImage(640, 480, value),
        blankImage(640, 480, value),
      ]);
      expect(frame.observations).toEqual([]);
      expect(tracker.stats(0).live).toBe(0);
      expect(tracker.features(1)).toEqual([]);
    }
  });

  it('starts when texture appears, loses everything when it goes, and starts again', () => {
    const tracker = new FeatureTracker({ cameras: mono });
    expect(tracker.process(0, [blankImage(640, 480, 90)]).observations.length).toBe(0);
    const a = tracker.process(1, [textured(0)]);
    expect(a.observations.length).toBeGreaterThan(100);
    const b = tracker.process(2, [textured(1)]);
    expect(tracker.stats(0).tracked).toBeGreaterThan(100);
    const dark = tracker.process(3, [blankImage(640, 480, 0)]);
    expect(dark.observations.length).toBe(0);
    expect(tracker.stats(0).lost).toBe(b.observations.length);
    const c = tracker.process(4, [textured(2)]);
    expect(c.observations.length).toBeGreaterThan(100);
    // New features, new ids.
    const old = new Set(b.observations.map((o) => o.id));
    expect(c.observations.some((o) => old.has(o.id))).toBe(false);
    expect([a, b, dark, c].every(finite)).toBe(true);
  });

  it('survives pure noise', () => {
    const rng = new Rng(8);
    const tracker = new FeatureTracker({ cameras: stereoRig(), stereoPairs: [[0, 1]] });
    let reported = 0;
    for (let k = 0; k < 5; k++) {
      const frame = tracker.process(
        k,
        [noiseImage(640, 480, rng), noiseImage(640, 480, rng)],
        quat.identity(),
      );
      expect(finite(frame)).toBe(true);
      reported += tracker.stats(0).tracked + tracker.stats(0).stereo;
    }
    // Corners are found in noise, but none is followed into unrelated noise
    // and none is matched in the other camera.
    expect(tracker.stats(0).detected).toBeGreaterThan(50);
    expect(reported).toBeLessThanOrEqual(5);
  });

  it('carries on with one camera when the other sees nothing', () => {
    const rig = stereoRig();
    const plane = wall();
    const tracker = new FeatureTracker({ cameras: rig, stereoPairs: [[0, 1]] });
    const dark = blankImage(640, 480, 0);
    for (let k = 0; k < 4; k++) {
      const image = renderPlane(plane, pinhole, pose.pose([0.02 * k - 0.05, 0, 2]));
      const frame = tracker.process(k, [image, dark]);
      expect(finite(frame)).toBe(true);
      expect(frame.observations.every((o) => o.camera === 0)).toBe(true);
      expect(tracker.stats(0).stereo).toBe(0);
      if (k > 0) expect(tracker.stats(0).tracked).toBeGreaterThan(100);
    }
    // The second camera wakes up and finds corners of its own. A feature
    // that found no partner is tried again every fifth frame; it then takes
    // the place of the younger feature the other camera has at that point.
    let pairs = 0;
    let merged = 0;
    const idsBefore = new Set(tracker.features(0).map((f) => f.id));
    for (let k = 4; k < 10; k++) {
      const both = renderSequence(rig, plane, [pose.pose([0.02 * k - 0.05, 0, 2])]);
      const frame = tracker.process(k, both.frames[0]);
      expect(finite(frame)).toBe(true);
      pairs = tracker.stats(0).stereo;
      merged += tracker.stats(1).lostDuplicate;
    }
    expect(pairs).toBeGreaterThan(100);
    expect(merged).toBeGreaterThan(50);
    // The first camera's tracks were not disturbed by any of this.
    const kept = tracker.features(0).filter((f) => idsBefore.has(f.id)).length;
    expect(kept).toBeGreaterThan(0.8 * idsBefore.size);
  });

  it('lets features leave through the border without reporting any outside it', () => {
    const tracker = new FeatureTracker({ cameras: mono });
    let left = 0;
    for (let k = 0; k < 12; k++) {
      // 6 cm per frame: the image moves 10 px per frame.
      const image = renderPlane(wall(), pinhole, pose.pose([0.06 * k, 0, 2]));
      const frame = tracker.process(k, [image], quat.identity());
      for (const o of frame.observations) {
        expect(o.u >= 9 && o.v >= 9 && o.u <= 631 && o.v <= 471).toBe(true);
      }
      left += tracker.stats(0).lostOutOfBounds;
      if (k > 0) expect(tracker.stats(0).live).toBeGreaterThanOrEqual(130);
    }
    expect(left).toBeGreaterThan(15);
  });

  it('works on tiny and on odd-sized images', () => {
    for (const [width, height] of [
      [16, 16],
      [33, 21],
      [97, 61],
      [161, 120],
    ]) {
      const model = PinholeCamera.fromFov(width, height, Math.PI / 2);
      const tracker = new FeatureTracker({ cameras: [{ model, imuFromCamera: pose.identity() }] });
      let frame: FeatureFrame | null = null;
      for (let k = 0; k < 3; k++) {
        frame = tracker.process(k, [renderPlane(wall(), model, pose.pose([0.005 * k, 0, 0.5]))]);
        expect(finite(frame)).toBe(true);
        expect(frame.observations.length).toBeLessThanOrEqual(tracker.maxFeatures);
      }
      // Where a tracking window fits at all, features are found and followed.
      if (width >= 97) expect(tracker.stats(0).tracked).toBeGreaterThan(0);
    }
  });

  it('copes with a jump to somewhere else entirely', () => {
    const tracker = new FeatureTracker({ cameras: mono });
    tracker.process(0, [textured(0)]);
    const before = new Set(tracker.features(0).map((f) => f.id));
    // The next image is of a different wall: nothing can be followed.
    const frame = tracker.process(1, [renderPlane(wall(31), pinhole, pose.pose([0, 0, 2]))]);
    expect(finite(frame)).toBe(true);
    const followed = frame.observations.filter((o) => before.has(o.id)).length;
    expect(followed).toBeLessThanOrEqual(0.05 * before.size);
    expect(frame.observations.length).toBeGreaterThan(100);
  });

  it('respects the feature budget and its other settings', () => {
    const tracker = new FeatureTracker({
      cameras: stereoRig(),
      stereoPairs: [[0, 1]],
      maxFeatures: 40,
    });
    expect(tracker.maxFeatures).toBe(40);
    const sequence = referenceSequence();
    for (let k = 0; k < 6; k++) {
      tracker.process(k, sequence.frames[k]);
      for (let c = 0; c < 2; c++) {
        expect(tracker.stats(c).live).toBeLessThanOrEqual(40);
        expect(tracker.stats(c).live).toBeGreaterThanOrEqual(34);
      }
    }
    // Stereo matching, drift correction and the motion check can each be switched off.
    const plain = new FeatureTracker({
      cameras: stereoRig(),
      anchor: { enabled: false },
      motionCheck: { enabled: false },
      maxForwardBackwardError: 0,
      pyramidLevels: 3,
      tracker: { halfWindow: 5 },
    });
    expect(plain.trackerOptions.halfWindow).toBe(5);
    for (let k = 0; k < 4; k++) plain.process(k, sequence.frames[k]);
    expect(plain.stats(0).tracked).toBeGreaterThan(120);
    expect(plain.stats(0).stereo).toBe(0);
    expect(plain.features(0).every((f) => f.deformation === null)).toBe(true);
  });

  it('refuses input that cannot be right, and stays usable', () => {
    expect(() => new FeatureTracker({ cameras: [] })).toThrow();
    expect(() => new FeatureTracker({ cameras: mono, stereoPairs: [[0, 1]] })).toThrow();
    expect(() => new FeatureTracker({ cameras: stereoRig(), stereoPairs: [[1, 1]] })).toThrow();
    const tracker = new FeatureTracker({ cameras: mono });
    tracker.process(0, [textured(0)]);
    expect(() => tracker.process(1, [])).toThrow();
    expect(() => tracker.process(1, [textured(0), textured(0)])).toThrow();
    expect(() => tracker.process(1, [blankImage(320, 240, 0)])).toThrow();
    expect(() =>
      tracker.process(1, [{ width: 640, height: 480, data: new Uint8Array(100) }]),
    ).toThrow();
    // The rejected calls changed nothing.
    tracker.process(1, [textured(1)]);
    expect(tracker.stats(0).tracked).toBeGreaterThan(100);
  });
});
