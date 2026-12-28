import { describe, expect, it } from 'vitest';
import {
  mixedRealityHeadset,
  seeThroughGlasses,
  virtualRealityHeadset,
} from '../display/profile.js';
import { pose, quat, v3 } from '../math/index.js';
import { NS_PER_MS, NS_PER_S } from '../sim/clock.js';
import { createLivingRoom } from '../sim/room.js';
import { DotImageSource } from '../sim/testing/dot-images.js';
import { TrackingSensors } from '../sim/tracking-sensors.js';
import { Wearer } from '../sim/wearer.js';
import { Headset, type HeadsetOptions } from './headset.js';
import { GroundTruthTracker } from './tracker.js';
import { VioHeadTracker } from './vio-tracker.js';

const world = createLivingRoom();
const make = (options: Partial<HeadsetOptions> = {}) =>
  new Headset({ profile: virtualRealityHeadset, world, tracking: 'vio', ...options });

/** Advance in steps of 0.1 s; return the largest tracking error seen and how far the head went. */
function run(h: Headset, seconds: number) {
  const worst = { positionMm: 0, orientationDeg: 0, travelled: 0 };
  const last = v3.clone(h.wearer.kinematics.worldFromHead.p);
  for (let i = 0; i < Math.round(seconds * 10); i++) {
    h.advance(100 * NS_PER_MS);
    const e = h.trackingError;
    worst.positionMm = Math.max(worst.positionMm, e.positionMm);
    worst.orientationDeg = Math.max(worst.orientationDeg, e.orientationDeg);
    worst.travelled += v3.distance(last, h.wearer.kinematics.worldFromHead.p);
    v3.copy(h.wearer.kinematics.worldFromHead.p, last);
  }
  return worst;
}

const lookAround = [
  { type: 'lookBy', yaw: 1.5, pitch: -0.2, seconds: 1 },
  { type: 'lookBy', yaw: -2.5, pitch: 0.3, seconds: 1.5 },
  { type: 'lookBy', yaw: 1.0, pitch: -0.1, seconds: 1 },
] as const;

describe('VioHeadTracker', () => {
  it('is the head tracker when asked for; the stand-in stays the default', () => {
    const h = make();
    expect(h.tracker).toBeInstanceOf(VioHeadTracker);
    expect(h.tracker.standIn).toBe(false);
    expect(h.sensors).not.toBeNull();
    const plain = new Headset({ profile: virtualRealityHeadset, world });
    expect(plain.tracker).toBeInstanceOf(GroundTruthTracker);
    expect(plain.tracker.standIn).toBe(true);
    expect(plain.sensors).toBeNull();
  });

  it('needs a moment of stillness to start, and shows no app frame until it has', () => {
    const h = make();
    const tracker = h.tracker as VioHeadTracker;
    expect(tracker.tracking).toBe(false);
    h.advance(300 * NS_PER_MS);
    expect(tracker.tracking).toBe(false);
    expect(h.trackingError.tracking).toBe(false);
    expect(h.frontPanel).not.toBeNull();
    expect(h.frontPanel!.app).toBeNull();
    // With no pose, it says so by giving the identity.
    expect(tracker.poseAt(h.nowNs, true)).toEqual(pose.identity());

    h.advance(1200 * NS_PER_MS);
    expect(tracker.tracking).toBe(true);
    expect(h.frontPanel!.app).not.toBeNull();
    expect(h.frontPanel!.app!.tracked).toBe(true);
    const e = h.trackingError;
    expect(e.positionMm).toBeLessThan(25);
    expect(e.orientationDeg).toBeLessThan(1.5);
  });

  it('does not start while the head is moving', () => {
    const h = make();
    h.wearer.enqueue({ type: 'shake', axis: 'yaw', amplitude: 0.3, hz: 1.5, cycles: 4 });
    h.advance(2500 * NS_PER_MS);
    expect(h.tracker.tracking).toBe(false);
    h.advance(2000 * NS_PER_MS);
    expect(h.tracker.tracking).toBe(true);
    expect(h.trackingError.positionMm).toBeLessThan(25);
  });

  it('works in a frame of its own, which is lined up with the room once', () => {
    // The wearer starts facing a quarter turn to the left.
    const h = make({ wearer: { yaw: Math.PI / 2 } });
    const tracker = h.tracker as VioHeadTracker;
    h.advance(1500 * NS_PER_MS);
    // The tracker cannot know which way the room faces: in its own frame it started near the
    // origin, level, with no heading to speak of.
    const local = tracker.poseAt(h.nowNs, false);
    const [yaw] = quat.toYawPitchRoll(local.q);
    expect(Math.abs(yaw)).toBeLessThan(0.1);
    expect(v3.length(local.p)).toBeLessThan(0.15);
    // The quarter turn is in the alignment, which the simulator supplies.
    const [frameYaw] = quat.toYawPitchRoll(tracker.worldFromLocal.q);
    expect(frameYaw).toBeCloseTo(Math.PI / 2, 1);
    // The floor is the wearer's eye height below where it started.
    expect(tracker.floorY).toBeLessThan(-1.2);
    expect(tracker.floorY).toBeGreaterThan(-1.9);
  });

  it('is given sensor output only, and stays in its own frame unless it is placed', () => {
    // The tracker built by hand on the simulated sensors, with nobody to place it in the room.
    const wearer = new Wearer({ position: [0.15, 1.35], yaw: 1, seed: 2 });
    const sensors = new TrackingSensors(wearer, world, virtualRealityHeadset);
    const tracker = new VioHeadTracker(sensors);
    for (let ms = 1; ms <= 2000; ms++) {
      wearer.advanceTo(ms * NS_PER_MS);
      sensors.step(ms * NS_PER_MS);
      tracker.step(ms * NS_PER_MS);
    }
    expect(tracker.tracking).toBe(true);
    expect(tracker.placed).toBe(false);
    expect(tracker.worldFromLocal).toEqual(pose.identity());
    // Its pose is far from the wearer's pose in the room: it starts at its own origin.
    const local = tracker.poseAt(2000 * NS_PER_MS, false);
    expect(v3.distance(local.p, wearer.kinematics.worldFromHead.p)).toBeGreaterThan(1);
    expect(v3.length(local.p)).toBeLessThan(0.15);
    // Placed, it agrees with the room: exactly at the inertial sensor, and at the head but for
    // the small error in tilt acting over the few centimetres between them.
    tracker.placeInWorld(sensors.trueImuPose(2000 * NS_PER_MS));
    const placed = pose.compose(tracker.worldFromLocal, local);
    expect(v3.distance(placed.p, wearer.kinematics.worldFromHead.p)).toBeLessThan(1e-3);
    expect(quat.angleBetween(placed.q, wearer.kinematics.worldFromHead.q)).toBeLessThan(0.03);
  });

  it('follows the head through turns, a shake and a walk round the room', () => {
    const h = make();
    h.advance(1500 * NS_PER_MS);
    h.wearer.enqueue(...lookAround);
    run(h, 4);
    // Looking around tells the tilt of the head from the accelerometer's bias.
    expect(h.trackingError.orientationDeg).toBeLessThan(0.5);

    h.wearer.enqueue(
      { type: 'shake', axis: 'yaw', amplitude: 0.35, hz: 1.5, cycles: 5 },
      { type: 'walkTo', x: 1.4, z: 1.0 },
      { type: 'walkTo', x: -1.2, z: 1.3 },
      { type: 'shake', axis: 'pitch', amplitude: 0.25, hz: 1.2, cycles: 3 },
      { type: 'walkTo', x: 0.15, z: 1.35 },
    );
    const worst = run(h, 16);
    const tracker = h.tracker as VioHeadTracker;
    // The wearer really went somewhere.
    expect(worst.travelled).toBeGreaterThan(4);
    expect(worst.positionMm).toBeLessThan(60);
    expect(worst.orientationDeg).toBeLessThan(1);
    // The cameras kept it supplied: every frame taken in, each with plenty of features.
    expect(h.sensors!.lastExposure!.observations.length).toBeGreaterThan(150);
    expect(tracker.vio.diagnostics().totals.framesProcessed).toBeGreaterThan(500);
    expect(tracker.features).toBe('emulated');
  });

  it('puts its own error into the picture', () => {
    // The same wearer, the same motion: once with the true pose, once with the tracker.
    const shake = { type: 'shake', axis: 'yaw', amplitude: 0.35, hz: 1.5, cycles: 6 } as const;
    const measure = (tracking: 'stand-in' | 'vio') => {
      const h = make({ tracking });
      h.advance(1500 * NS_PER_MS);
      h.wearer.enqueue(...lookAround);
      h.advance(4 * NS_PER_S);
      h.wearer.enqueue(shake);
      h.advance(3500 * NS_PER_MS);
      return h.registration;
    };
    const ideal = measure('stand-in'),
      real = measure('vio');
    expect(ideal.meanArcmin).toBeLessThan(1);
    expect(real.meanArcmin).toBeGreaterThan(2 * ideal.meanArcmin);
    expect(real.meanArcmin).toBeLessThan(25);
    expect(real.peakArcmin).toBeLessThan(45);
  });

  it('gives the same run for the same seed', () => {
    const at = (seed: number) => {
      const h = make({ seed });
      h.wearer.enqueue({ type: 'wait', seconds: 1 }, ...lookAround);
      h.advance(3 * NS_PER_S);
      return h.tracker.poseAt(h.nowNs, false);
    };
    const a = at(5),
      b = at(5),
      c = at(6);
    expect(Array.from(a.p)).toEqual(Array.from(b.p));
    expect(Array.from(a.q)).toEqual(Array.from(b.q));
    expect(Array.from(a.p)).not.toEqual(Array.from(c.p));
  });

  it.each([
    ['mixed-reality headset', mixedRealityHeadset],
    ['glasses', seeThroughGlasses],
  ])('tracks with the sensors of the %s', (_name, profile) => {
    const h = make({ profile });
    h.advance(1500 * NS_PER_MS);
    expect(h.tracker.tracking).toBe(true);
    h.wearer.enqueue(...lookAround);
    const worst = run(h, 6);
    expect(worst.positionMm).toBeLessThan(40);
    expect(h.trackingError.orientationDeg).toBeLessThan(0.5);
  });
});

describe('VioHeadTracker on pictures from the tracking cameras', () => {
  // No graphics card here: the pictures show dots where points of the room are, which is
  // enough for the feature tracker to have something to find and follow.
  const pictures = () => DotImageSource.inRoom(world, 900);

  it('finds its features in the pictures, and tracks the head from them', () => {
    const source = pictures();
    const h = make({ sensors: { images: source } });
    const tracker = h.tracker as VioHeadTracker;
    expect(tracker.features).toBe('images');
    expect(tracker.frontEnd).not.toBeNull();
    expect(h.sensors!.features).toBe('images');
    expect(h.sensors!.frontEnd).toBeNull();

    // Which point of the room each feature is, from the simulator; and that no id is used twice.
    const truth = h.sensors!.featureTruth;
    truth.record = true;
    const retired = new Set<number>();
    let live = new Set<number>();
    let reused = 0;
    let frames = 0;
    let features = 0;
    const watch = () => {
      const frame = tracker.lastFeatures;
      if (!truth.observe(frame) || !frame) return;
      const now = new Set(frame.observations.map((o) => o.id));
      for (const id of now) if (retired.has(id)) reused++;
      for (const id of live) if (!now.has(id)) retired.add(id);
      live = now;
      frames++;
      features += frame.observations.length;
    };
    const advance = (ms: number) => {
      const worst = { positionMm: 0, orientationDeg: 0 };
      for (let t = 0; t < ms; t += 10) {
        h.advance(10 * NS_PER_MS);
        watch();
        const e = h.trackingError;
        worst.positionMm = Math.max(worst.positionMm, e.positionMm);
        worst.orientationDeg = Math.max(worst.orientationDeg, e.orientationDeg);
      }
      return worst;
    };

    advance(1500);
    expect(tracker.tracking).toBe(true);
    h.wearer.enqueue(...lookAround);
    advance(4000);
    expect(h.trackingError.orientationDeg).toBeLessThan(0.5);
    h.wearer.enqueue(
      { type: 'shake', axis: 'yaw', amplitude: 0.35, hz: 1.5, cycles: 3 },
      { type: 'walkTo', x: 1.2, z: 1.0 },
    );
    const worst = advance(5000);
    expect(worst.positionMm).toBeLessThan(40);
    expect(worst.orientationDeg).toBeLessThan(1);

    // A picture was taken at every exposure, 30 a second, and every one reached the filter.
    expect(source.exposures.length).toBeGreaterThanOrEqual(315);
    expect(source.exposures.length).toBeLessThanOrEqual(316);
    expect(frames).toBeGreaterThan(300);
    expect(tracker.vio.diagnostics().totals.framesProcessed).toBeGreaterThan(280);
    expect(features / frames).toBeGreaterThan(100);
    expect(reused).toBe(0);
    expect(retired.size).toBeGreaterThan(100);
    // The dots are where the lens model puts them, and the tracker finds them there.
    const measured = truth.summary();
    expect(measured.measuredTracks).toBeGreaterThan(200);
    expect(measured.coreRmsPixels).toBeLessThan(0.15);
    expect(measured.outlierFraction).toBeLessThan(0.03);
  });

  it('gives the same run for the same seed', () => {
    const at = (seed: number) => {
      const h = make({ seed, sensors: { images: pictures() } });
      h.wearer.enqueue({ type: 'wait', seconds: 1 }, ...lookAround);
      // One long step: every exposure inside it still gets its picture.
      h.advance(3 * NS_PER_S);
      const tracker = h.tracker as VioHeadTracker;
      return {
        p: Array.from(tracker.poseAt(h.nowNs, false).p),
        features: tracker.lastFeatures!.observations.map((o) => [o.id, o.u, o.v]),
      };
    };
    const a = at(5),
      b = at(5),
      c = at(6);
    expect(a.features.length).toBeGreaterThan(100);
    expect(a).toEqual(b);
    expect(a.p).not.toEqual(c.p);
  });
});
