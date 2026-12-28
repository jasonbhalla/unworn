import { describe, expect, it } from 'vitest';
import { virtualRealityHeadset } from '../display/profile.js';
import { Rng, pose, v3, type Pose } from '../math/index.js';
import { isInImage, type FeatureFrame, type GrayImage } from '../tracking/types.js';
import { PinholeCamera } from './camera-model.js';
import { NS_PER_MS } from './clock.js';
import { Hands } from './hands.js';
import { WorldRaycaster } from './raycast.js';
import { createLivingRoom } from './room.js';
import {
  FeatureTruth,
  IMAGE_FEATURE_PIXEL_NOISE,
  TrackingSensors,
  type TrackingExposure,
  type TrackingImageSource,
  type TrackingSensorsOptions,
} from './tracking-sensors.js';
import { Wearer } from './wearer.js';

const room = createLivingRoom();
const profile = virtualRealityHeadset;
const periodNs = 1e9 / profile.tracking.rateHz;
const latencyNs = profile.tracking.latencyMs * NS_PER_MS;

/** Remembers what it was asked for, and writes the exposure's number into every pixel. */
class Recorder implements TrackingImageSource {
  readonly seen: { index: number; tNs: number; key: number; head: Pose; cameras: Pose[] }[] = [];
  wearer: unknown = undefined;

  capture(exposure: TrackingExposure, images: GrayImage[]): void {
    this.seen.push({
      index: exposure.index,
      tNs: exposure.tNs,
      key: exposure.key,
      head: pose.clone(exposure.worldFromHead),
      cameras: exposure.cameras.map((c) => pose.clone(c.worldFromCamera)),
    });
    this.wearer = exposure.wearer;
    images.forEach((image, c) => image.data.fill((exposure.index * 2 + c) & 255));
  }
}

function rig(options: TrackingSensorsOptions = {}, withHands = true) {
  const wearer = new Wearer();
  const hands = withHands ? new Hands(wearer) : null;
  const sensors = new TrackingSensors(wearer, room, profile, options, hands);
  const stepTo = (ms: number, each?: (tNs: number) => void) => {
    for (let t = Math.round(wearer.tNs / NS_PER_MS) + 1; t <= ms; t++) {
      wearer.advanceTo(t * NS_PER_MS);
      hands?.advanceTo(t * NS_PER_MS);
      sensors.step(t * NS_PER_MS);
      each?.(t * NS_PER_MS);
    }
  };
  return { wearer, hands, sensors, stepTo };
}

describe('TrackingSensors with pictures', () => {
  it('delivers pictures when given something that takes them, and emulated features otherwise', () => {
    const source = new Recorder();
    const { sensors } = rig({ images: source });
    expect(sensors.features).toBe('images');
    expect(sensors.frontEnd).toBeNull();
    expect(sensors.calibration.pixelNoise).toBe(IMAGE_FEATURE_PIXEL_NOISE);
    expect(rig({ images: source, imagePixelNoise: 1.5 }).sensors.calibration.pixelNoise).toBe(1.5);

    const emulated = rig();
    expect(emulated.sensors.features).toBe('emulated');
    expect(emulated.sensors.frontEnd).not.toBeNull();
    expect(emulated.sensors.calibration.pixelNoise).toBe(0.7);
    emulated.stepTo(100);
    expect(emulated.sensors.lastImages).toBeNull();
    expect(emulated.sensors.arrivedImages).toEqual([]);
    expect(emulated.sensors.lastExposure).not.toBeNull();
    expect(emulated.sensors.trueCameraPoses(emulated.sensors.lastExposure!.tNs)).toBeNull();
  });

  it("takes a picture at every exposure, at the cameras' rate, and delivers it after the latency", () => {
    const source = new Recorder();
    const { sensors, stepTo } = rig({ images: source });
    const arrivals: { tNs: number; at: number; marks: number[] }[] = [];
    stepTo(1010, (now) => {
      // With pictures there are no emulated features.
      expect(sensors.arrived).toEqual([]);
      for (const a of sensors.arrivedImages) {
        arrivals.push({ tNs: a.tNs, at: now, marks: a.images.map((image) => image.data[0]) });
      }
    });
    // One exposure at the first step, then one at the first step at or after each multiple of the period.
    expect(source.seen.length).toBe(31);
    let next = 0;
    for (const [k, exposure] of source.seen.entries()) {
      expect(exposure.index).toBe(k);
      expect(exposure.tNs).toBe(Math.max(1, Math.ceil(next / NS_PER_MS)) * NS_PER_MS);
      next += periodNs;
    }
    // Each one arrives exactly the latency later, in order, with its own pictures in it. (The
    // last has not arrived yet.)
    expect(arrivals.length).toBe(30);
    for (const [k, a] of arrivals.entries()) {
      expect(a.tNs).toBe(source.seen[k].tNs);
      expect(a.at - a.tNs).toBe(latencyNs);
      expect(a.marks).toEqual([(2 * k) & 255, (2 * k + 1) & 255]);
    }
    // The latest pictures are there for drawing.
    expect(sensors.lastImages!.tNs).toBe(source.seen[30].tNs);
    expect(sensors.lastImages!.images.map((image) => [image.width, image.height])).toEqual(
      profile.tracking.cameras.map((c) => [c.width, c.height]),
    );
  });

  it('keeps pictures whole until the next ones have arrived', () => {
    const source = new Recorder();
    const { sensors, stepTo } = rig({ images: source });
    let held: { marks: number[]; images: GrayImage[] } | null = null;
    stepTo(1000, () => {
      for (const a of sensors.arrivedImages) {
        // What arrived last time has not been written over in the meantime.
        if (held) expect(held.images.map((image) => image.data[0])).toEqual(held.marks);
        held = { marks: a.images.map((image) => image.data[0]), images: a.images };
      }
    });
    expect(held).not.toBeNull();
  });

  it('draws each picture from where the cameras truly are at that moment', () => {
    const source = new Recorder();
    const { sensors, wearer, stepTo } = rig({ images: source });
    wearer.enqueue({ type: 'lookBy', yaw: 1.2, pitch: -0.3, seconds: 0.5 });
    const heads = new Map<number, Pose>();
    stepTo(510, (now) => heads.set(now, pose.clone(wearer.kinematics.worldFromHead)));
    expect(source.seen.length).toBe(16);
    const cameras = sensors.calibration.cameras;
    for (const exposure of source.seen) {
      const head = heads.get(exposure.tNs)!;
      expect(Array.from(exposure.head.p)).toEqual(Array.from(head.p));
      expect(Array.from(exposure.head.q)).toEqual(Array.from(head.q));
      exposure.cameras.forEach((worldFromCamera, c) => {
        const expected = pose.compose(head, cameras[c].headFromCamera);
        expect(v3.distance(worldFromCamera.p, expected.p)).toBeLessThan(1e-12);
        expect(Array.from(worldFromCamera.q)).toEqual(Array.from(expected.q));
      });
    }
    // The head really turned between the first exposure and the last.
    const first = source.seen[0].head,
      last = source.seen[15].head;
    expect(Math.abs(first.q[1] - last.q[1])).toBeGreaterThan(0.3);
    // The simulator remembers where the cameras were, for the latest exposures only.
    expect(sensors.trueCameraPoses(source.seen[15].tNs)).not.toBeNull();
    expect(sensors.trueCameraPoses(source.seen[15].tNs + 1)).toBeNull();
    stepTo(1200);
    expect(sensors.trueCameraPoses(source.seen[15].tNs)).toBeNull();
  });

  it('tells the picture where the body and hands of the wearer are, if they are simulated', () => {
    const source = new Recorder();
    rig({ images: source }).stepTo(5);
    const wearer = source.wearer as NonNullable<TrackingExposure['wearer']>;
    expect(wearer.hands.map((h) => h.name)).toEqual(['left', 'right']);
    expect(wearer.torso.eyeHeight).toBeGreaterThan(1);
    const alone = new Recorder();
    rig({ images: alone }, false).stepTo(5);
    expect(alone.wearer).toBeNull();
  });

  it('gives every exposure a noise key of its own, the same when the run is repeated', () => {
    const keys = (seed: number) => {
      const source = new Recorder();
      rig({ images: source, seed }).stepTo(2010);
      return source.seen.map((e) => e.key);
    };
    const a = keys(3),
      b = keys(3),
      c = keys(4);
    expect(a.length).toBe(61);
    expect(a).toEqual(b);
    expect(new Set(a).size).toBe(a.length);
    for (const key of a) {
      expect(Number.isInteger(key)).toBe(true);
      expect(key).toBeGreaterThanOrEqual(0);
      expect(key).toBeLessThan(2 ** 31);
    }
    // Another seed, other noise: no key in common.
    expect(c.filter((key) => a.includes(key))).toEqual([]);
  });
});

describe('FeatureTruth', () => {
  const model = PinholeCamera.fromFov(640, 480, (100 * Math.PI) / 180);
  const models = [model, model];
  const raycaster = new WorldRaycaster(room.mesh);
  /** A stereo pair 10 cm apart at eye height, moving sideways 2 cm a frame, looking at the far wall. */
  const camerasAt = (frame: number): Pose[] =>
    [-0.05, 0.05].map((x) => pose.pose([x - 0.2 + 0.02 * frame, 1.6, 1.2]));
  const frameTime = (frame: number) => (frame + 1) * 33 * NS_PER_MS;
  const poses = (tNs: number) => {
    const frame = tNs / (33 * NS_PER_MS) - 1;
    return Number.isInteger(frame) && frame >= 0 && frame < 40 ? camerasAt(frame) : null;
  };
  /** Points of the room: where the left camera of frame 0 sees the room through a grid of pixels. */
  const points = (() => {
    const out: number[][] = [];
    const hit = { distance: 0, triangle: 0 };
    const camera = camerasAt(0)[0];
    for (let v = 100; v <= 380; v += 70) {
      for (let u = 140; u <= 500; u += 60) {
        const d = pose.transformDirection(camera, model.unproject(u, v));
        if (!raycaster.cast(camera.p, d, 50, hit)) continue;
        out.push([0, 1, 2].map((k) => camera.p[k] + d[k] * hit.distance));
      }
    }
    return out;
  })();

  /** What a tracker would report of the points in one frame, each coordinate off by `sigma` pixels. */
  function frameOf(
    frame: number,
    sigma: number,
    rng: Rng,
    moved?: { id: number; by: number[] },
  ): FeatureFrame {
    const observations: FeatureFrame['observations'] = [];
    const uv = new Float64Array(2);
    camerasAt(frame).forEach((worldFromCamera, camera) => {
      points.forEach((point, id) => {
        const at = moved?.id === id ? point.map((x, k) => x + moved.by[k] * frame) : point;
        if (!model.project(pose.inverseTransformPoint(worldFromCamera, at), uv)) return;
        if (!isInImage(model, uv[0], uv[1])) return;
        observations.push({
          id,
          camera,
          u: uv[0] + rng.normal(0, sigma),
          v: uv[1] + rng.normal(0, sigma),
        });
      });
    });
    return { tNs: frameTime(frame), observations };
  }

  it('finds the point of the room behind each feature', () => {
    expect(points.length).toBeGreaterThan(25);
    const truth = new FeatureTruth(raycaster, models, poses);
    expect(truth.observe(frameOf(0, 0, new Rng(1)))).toBe(true);
    expect(truth.points.size).toBe(points.length);
    points.forEach((point, id) => {
      expect(v3.distance(truth.points.get(id)!, point)).toBeLessThan(1e-6);
    });
    expect(truth.positions().length).toBe(points.length * 3);
    // The same frame again, an older one, and one of an exposure nobody remembers: not taken in.
    expect(truth.observe(frameOf(0, 0, new Rng(1)))).toBe(false);
    expect(truth.observe(null)).toBe(false);
    expect(truth.observe({ tNs: 5, observations: [] })).toBe(false);
    expect(truth.observe({ tNs: frameTime(60), observations: [] })).toBe(false);
    // A feature that is no longer reported is forgotten.
    const later = frameOf(1, 0, new Rng(1));
    later.observations = later.observations.filter((o) => o.id !== 3);
    expect(truth.observe(later)).toBe(true);
    expect(truth.points.has(3)).toBe(false);
    expect(truth.points.size).toBe(points.length - 1);
  });

  it('measures the pixel error of tracks that stay on their points', () => {
    for (const sigma of [0.1, 0.5]) {
      const truth = new FeatureTruth(raycaster, models, poses);
      truth.record = true;
      const rng = new Rng(7);
      for (let frame = 0; frame < 20; frame++) truth.observe(frameOf(frame, sigma, rng));
      const s = truth.summary();
      expect(s.frames).toBe(20);
      expect(s.tracks).toBe(points.length);
      expect(s.measuredTracks).toBe(points.length);
      expect(s.longestTrackFrames).toBe(20);
      expect(s.featuresPerImage).toBeGreaterThan(points.length * 0.8);
      // Three numbers are fitted to each track's 80, so a little less than what was put in is left.
      expect(s.rmsPixels).toBeGreaterThan(0.9 * sigma);
      expect(s.rmsPixels).toBeLessThan(1.05 * sigma);
      expect(s.coreRmsPixels).toBeCloseTo(s.rmsPixels, 6);
      expect(s.outlierFraction).toBe(0);
      expect(s.outlierTrackFraction).toBe(0);
      // The length of an error in two dimensions: median 1.18 σ, 95th percentile 2.45 σ.
      expect(s.medianPixels).toBeGreaterThan(1.0 * sigma);
      expect(s.medianPixels).toBeLessThan(1.3 * sigma);
      expect(s.p95Pixels).toBeGreaterThan(2.1 * sigma);
      expect(s.p95Pixels).toBeLessThan(2.8 * sigma);
      truth.clearRecord();
      expect(truth.summary().frames).toBe(0);
    }
  });

  it('shows a feature that does not stay on one point of the room', () => {
    const truth = new FeatureTruth(raycaster, models, poses);
    truth.record = true;
    const rng = new Rng(7);
    // One feature slides 3 cm a frame along the wall and up it; the others are exact.
    for (let frame = 0; frame < 20; frame++) {
      truth.observe(frameOf(frame, 0.05, rng, { id: 5, by: [0.03, 0.02, 0] }));
    }
    const s = truth.summary();
    expect(s.outlierTrackFraction).toBeCloseTo(1 / points.length, 6);
    expect(s.outlierFraction).toBeGreaterThan(0.5 / points.length);
    expect(s.outlierFraction).toBeLessThan(1.01 / points.length);
    // The rest of the distribution is untouched by it.
    expect(s.coreRmsPixels).toBeLessThan(0.08);
    expect(s.rmsPixels).toBeGreaterThan(0.5);
    // Tracks shorter than asked for are counted but not measured.
    expect(truth.summary({ minFrames: 21 }).measuredTracks).toBe(0);
  });
});
