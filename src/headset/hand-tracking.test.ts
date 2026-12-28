import { describe, expect, it } from 'vitest';
import {
  mixedRealityHeadset,
  seeThroughGlasses,
  virtualRealityHeadset,
} from '../display/profile.js';
import { pose, quat, v3 } from '../math/index.js';
import type { Pose } from '../math/index.js';
import { PinholeCamera } from '../sim/camera-model.js';
import { NS_PER_MS } from '../sim/clock.js';
import { JOINT, palmGrip, pinchGap, pinchGrip, pointingRay } from '../sim/hand-model.js';
import { createLivingRoom } from '../sim/room.js';
import { TruthEyeTracker } from './eye-tracking.js';
import { PINCH_END, PINCH_START } from './hand-input.js';
import { JOINTS_IN_VIEW_TO_TRACK, RelativeTruthHandTracker } from './hand-tracking.js';
import { Headset } from './headset.js';
import type { HeadTracker } from './tracker.js';

const world = createLivingRoom();
const DEG = Math.PI / 180;

function headset(profile = mixedRealityHeadset, input: 'hands' | 'gaze-pinch' = 'hands') {
  return new Headset({
    profile,
    world,
    input,
    wearer: { restlessness: 0 },
    hands: { restlessness: 0 },
  });
}
const run = (h: Headset, ms: number) => h.advance(ms * NS_PER_MS);

/** How many joints of a hand each tracking camera has in its picture, worked out apart from the tracker. */
function jointsInPictures(h: Headset, hand: 'left' | 'right'): number[] {
  const head = h.wearer.kinematics.worldFromHead;
  const uv = new Float64Array(2);
  return h.profile.tracking.cameras.map((c) => {
    const model = PinholeCamera.fromFov(c.width, c.height, c.fov);
    const worldFromCamera = pose.compose(head, pose.pose(c.position, c.orientation));
    return h.hands.joints(hand).worldFromJoint.filter((joint) => {
      const p = pose.inverseTransformPoint(worldFromCamera, joint.p);
      return (
        model.project(p, uv) && uv[0] >= 0 && uv[0] < c.width && uv[1] >= 0 && uv[1] < c.height
      );
    }).length;
  });
}

describe('the stand-in hand tracker', () => {
  it('says that it is a stand-in', () => {
    const h = headset();
    expect(h.handTracker.standIn).toBe(true);
    expect(h.handTracker.name).toContain('stand-in');
    expect(h.eyeTracker.standIn).toBe(true);
    expect(h.eyeTracker.name).toContain('stand-in');
  });

  it('does not track a hand that the tracking cameras do not see', () => {
    const h = headset();
    run(h, 50);
    // Hanging by the side: below and behind what forward-facing cameras see.
    for (const hand of ['left', 'right'] as const) {
      expect(jointsInPictures(h, hand)).toEqual([0, 0]);
      const state = h.handTracker.state(hand);
      expect(state.localFromJoint).toBeNull();
      expect(state.radii).toHaveLength(25);
      expect(h.handInput.state(hand).tracked).toBe(false);
    }
    // Held up, all of it is in both pictures, and it is tracked.
    h.hands.enqueue('right', { type: 'ready' });
    run(h, 1500);
    expect(jointsInPictures(h, 'right')).toEqual([25, 25]);
    expect(h.handTracker.state('right').localFromJoint).toHaveLength(25);
    expect(h.handTracker.state('left').localFromJoint).toBeNull();
  });

  it('holds an empty hand up where the cameras of every built-in device see all of it', () => {
    for (const profile of [mixedRealityHeadset, virtualRealityHeadset, seeThroughGlasses]) {
      const h = headset(profile);
      for (const look of [
        [0, 0],
        [60, -35],
        [-30, 30],
      ]) {
        h.wearer.enqueue({
          type: 'lookTo',
          yaw: look[0] * DEG,
          pitch: look[1] * DEG,
          seconds: 0.6,
        });
        h.hands.enqueue('left', { type: 'ready' });
        h.hands.enqueue('right', { type: 'pointAt', target: [1, 1, -2] });
        run(h, 2500);
        for (const hand of ['left', 'right'] as const) {
          expect(Math.max(...jointsInPictures(h, hand)), `${profile.name} ${look}`).toBe(25);
          expect(h.handInput.state(hand).tracked).toBe(true);
        }
      }
    }
  });

  it('tracks a hand exactly while more than half of its joints are in one picture', () => {
    const h = headset();
    const eye = h.wearer.stance.eyeHeight;
    expect(JOINTS_IN_VIEW_TO_TRACK).toBe(13);
    const seen = new Set<number>();
    // Lower the hand through the bottom edge of the pictures, a centimetre at a time.
    for (let drop = 0.1; drop < 0.6; drop += 0.01) {
      h.hands.enqueue('right', {
        type: 'reachTo',
        target: [0.15, eye - drop, world.start.position[1] - 0.38],
        seconds: 0.2,
      });
      run(h, 260);
      const most = Math.max(...jointsInPictures(h, 'right'));
      seen.add(most);
      const tracked = h.handTracker.state('right').localFromJoint !== null;
      expect(tracked, `${most} joints in view`).toBe(most >= 13);
      expect(h.handInput.state('right').tracked).toBe(tracked);
    }
    // The sweep went from a whole hand in view, through part of one, to none.
    expect(seen.has(25)).toBe(true);
    expect(seen.has(0)).toBe(true);
    expect([...seen].some((n) => n > 0 && n < 13)).toBe(true);
    expect([...seen].some((n) => n >= 13 && n < 25)).toBe(true);
  });

  it('loses a hand when the head turns away from it, and finds it again', () => {
    const h = headset();
    const eye = h.wearer.stance.eyeHeight;
    const start = world.start.position;
    // The hand stays at a place in the room; the head turns.
    h.hands.enqueue('right', {
      type: 'reachTo',
      target: [start[0] + 0.1, eye - 0.2, start[1] - 0.4],
    });
    run(h, 1500);
    expect(h.handInput.state('right').tracked).toBe(true);
    h.wearer.enqueue({ type: 'lookBy', yaw: 0, pitch: 60 * DEG, seconds: 0.5 });
    run(h, 1500);
    expect(h.handInput.state('right').tracked).toBe(false);
    expect(h.handInput.state('right').localFromRay).toBeNull();
    h.wearer.enqueue({ type: 'lookBy', yaw: 0, pitch: -60 * DEG, seconds: 0.5 });
    run(h, 1500);
    expect(h.handInput.state('right').tracked).toBe(true);
  });

  it("gives the true joints relative to the head, placed with the head tracker's estimate", () => {
    const h = headset();
    h.hands.enqueue('right', { type: 'ready' }, { type: 'shape', shape: 'point' });
    run(h, 1500);
    const truth = h.hands.joints('right').worldFromJoint;
    const exact = h.handTracker.state('right').localFromJoint!;
    exact.forEach((joint, i) => {
      expect(pose.difference(joint, truth[i]).distance).toBeLessThan(1e-9);
      expect(pose.difference(joint, truth[i]).angle).toBeLessThan(1e-6);
    });

    // A head tracker that is wrong by a known amount carries the hand with it, joint for joint.
    const error = pose.pose([0.05, -0.02, 0.03], quat.fromAxisAngle([0, 1, 0], 4 * DEG));
    const wrong: HeadTracker = {
      name: 'wrong',
      standIn: true,
      worldFromLocal: pose.identity(),
      floorY: 0,
      poseAt: (_t, _e, out = pose.identity()) =>
        pose.compose(h.wearer.kinematics.worldFromHead, error, out),
    };
    const tracker = new RelativeTruthHandTracker(
      h.wearer,
      h.hands,
      () => wrong,
      h.profile.tracking.cameras,
    );
    const head = h.wearer.kinematics.worldFromHead;
    const moved = tracker.state('right').localFromJoint!;
    moved.forEach((joint, i) => {
      // The same joint in the head's frame, whichever head pose is believed.
      const inTrueHead = pose.compose(pose.inverse(head), truth[i]);
      const inBelievedHead = pose.compose(pose.inverse(wrong.poseAt(0, false)), joint);
      expect(pose.difference(inTrueHead, inBelievedHead).distance).toBeLessThan(1e-9);
    });
    expect(v3.distance(moved[0].p, truth[0].p)).toBeGreaterThan(0.01);
  });
});

describe('what the headset makes of a tracked hand', () => {
  const closing = (h: Headset, action: () => void, ms: number) => {
    const log: { gap: number; pinching: boolean }[] = [];
    action();
    for (let i = 0; i < ms; i++) {
      run(h, 1);
      const state = h.handInput.state('right');
      log.push({ gap: pinchGap(h.hands.joints('right').worldFromJoint), pinching: state.pinching });
    }
    return log;
  };

  it('sees a pinch begin when the tips come within 15 mm and end when they are 25 mm apart', () => {
    const h = headset();
    h.hands.enqueue('right', { type: 'ready' }, { type: 'shape', shape: 'open' });
    run(h, 1500);
    const state = h.handInput.state('right');
    expect(state.pinching).toBe(false);
    expect(state.pinch).toBe(0);
    expect(state.pinches).toBe(0);

    const shut = closing(
      h,
      () => h.hands.enqueue('right', { type: 'press', button: 'trigger' }),
      600,
    );
    const began = shut.findIndex((s) => s.pinching);
    expect(shut[began].gap).toBeLessThanOrEqual(PINCH_START);
    expect(shut[began - 1].gap).toBeGreaterThan(PINCH_START);
    expect(shut.slice(began).every((s) => s.pinching)).toBe(true);
    expect(state.pinch).toBe(1);
    expect(state.pinches).toBe(1);

    const open = closing(
      h,
      () => h.hands.enqueue('right', { type: 'release', button: 'trigger' }),
      600,
    );
    const ended = open.findIndex((s) => !s.pinching);
    expect(open[ended].gap).toBeGreaterThan(PINCH_END);
    expect(open[ended - 1].gap).toBeLessThanOrEqual(PINCH_END);
    // Between the two distances the pinch holds: it began below the first and ends above the second.
    expect(open.some((s) => s.pinching && s.gap > PINCH_START)).toBe(true);
    expect(state.pinches).toBe(1);
    // The left hand did nothing.
    expect(h.handInput.state('left').pinches).toBe(0);
  });

  it('sees no pinch of a hand it does not see', () => {
    const h = headset();
    // Pinched by the side, out of the cameras' view.
    h.hands.enqueue('right', { type: 'press', button: 'trigger' });
    run(h, 800);
    expect(pinchGap(h.hands.joints('right').worldFromJoint)).toBeLessThan(0.01);
    expect(h.handInput.state('right').tracked).toBe(false);
    expect(h.handInput.state('right').pinching).toBe(false);
    expect(h.handInput.state('right').pinches).toBe(0);
    // Brought into view still pinched, the pinch is seen to begin there.
    h.hands.enqueue('right', { type: 'ready' });
    run(h, 1500);
    expect(h.handInput.state('right').pinching).toBe(true);
    expect(h.handInput.state('right').pinches).toBe(1);
  });

  it('takes the ray, the grip and the grip of a pinch from the joints', () => {
    const h = headset();
    h.hands.enqueue('left', { type: 'pointAt', target: [-0.5, 1.2, -3] });
    run(h, 1500);
    const state = h.handInput.state('left');
    const joints = state.localFromJoint!;
    const same = (a: Pose | null, b: Pose) => {
      expect(pose.difference(a!, b).distance).toBeLessThan(1e-9);
      expect(pose.difference(a!, b).angle).toBeLessThan(1e-6);
    };
    same(state.localFromRay, pointingRay(joints));
    same(state.localFromGrip, palmGrip(joints, 'left'));
    same(state.localFromPinch, pinchGrip(joints, 'left'));
    // The ray starts at the index finger's knuckle and passes through what the hand points at.
    expect(v3.distance(state.localFromRay!.p, joints[JOINT.indexProximal].p)).toBe(0);
    const target = pose.inverseTransformPoint(state.localFromRay!, [-0.5, 1.2, -3]);
    expect(Math.hypot(target[0], target[1])).toBeLessThan(1e-6);
    expect(target[2]).toBeLessThan(0);
  });

  it('notes where the eyes look when a pinch begins, and carries that ray with the hand', () => {
    const h = headset(mixedRealityHeadset, 'gaze-pinch');
    const target = [0.7, 1.0, -2.2];
    h.wearer.lookWithEyesAt(target);
    h.hands.enqueue('right', { type: 'ready' });
    run(h, 1500);
    const state = h.handInput.state('right');
    expect(state.pinchFromGaze).toBeNull();
    h.hands.enqueue('right', { type: 'press', button: 'trigger' });
    const ray = () => pose.compose(state.localFromPinch!, state.pinchFromGaze!);
    const head = h.wearer.kinematics.worldFromHead;
    for (let i = 0; i < 600 && !state.pinching; i++) run(h, 1);
    expect(state.pinching).toBe(true);
    // At the moment the pinch begins, the ray starts between the eyes and passes through what
    // the eyes look at.
    expect(v3.distance(ray().p, head.p)).toBeLessThan(1e-9);
    const first = pose.inverseTransformPoint(ray(), target);
    expect(Math.hypot(first[0], first[1])).toBeLessThan(1e-6);
    expect(first[2]).toBeLessThan(0);
    // The fingers close the rest of the way, and take the ray a few millimetres with them.
    run(h, 600);
    expect(v3.distance(ray().p, head.p)).toBeLessThan(0.015);
    const at = pose.inverseTransformPoint(ray(), target);
    expect(Math.hypot(at[0], at[1])).toBeLessThan(0.015);

    // The eyes go elsewhere: the ray does not follow them.
    h.wearer.lookWithEyes(-20 * DEG, 10 * DEG);
    run(h, 300);
    const still = pose.inverseTransformPoint(ray(), target);
    expect(Math.hypot(still[0], still[1])).toBeLessThan(0.015);
    // The hand moves 10 cm to the left: the ray moves 10 cm to the left with it.
    const before = pose.clone(ray());
    const palm = v3.clone(h.hands.state('right').worldFromGrip.p);
    h.hands.enqueue('right', { type: 'reachTo', target: [palm[0] - 0.1, palm[1], palm[2]] });
    run(h, 1500);
    expect(state.pinching).toBe(true);
    const fromGrip = pose.compose(pose.inverse(state.localFromPinch!), ray());
    expect(pose.difference(fromGrip, state.pinchFromGaze!).distance).toBeLessThan(1e-9);
    expect(v3.distance(ray().p, [before.p[0] - 0.1, before.p[1], before.p[2]])).toBeLessThan(1e-6);
    expect(pose.difference(ray(), before).angle).toBeLessThan(1e-6);
    // Let go: nothing is kept.
    h.hands.enqueue('right', { type: 'release', button: 'trigger' });
    run(h, 600);
    expect(state.pinching).toBe(false);
    expect(state.pinchFromGaze).toBeNull();
  });

  it('reads the eyes from the stand-in eye tracker', () => {
    const h = headset(mixedRealityHeadset, 'gaze-pinch');
    h.wearer.lookWithEyes(15 * DEG, -5 * DEG);
    run(h, 300);
    const gaze = new TruthEyeTracker(h.wearer).headFromGaze();
    expect([...gaze.p]).toEqual([0, 0, 0]);
    const [yaw, pitch, roll] = quat.toYawPitchRoll(gaze.q);
    expect(yaw).toBeCloseTo(15 * DEG, 9);
    expect(pitch).toBeCloseTo(-5 * DEG, 9);
    expect(roll).toBeCloseTo(0, 9);
  });

  it('does not look for hands on a device with controllers', () => {
    const h = new Headset({ profile: mixedRealityHeadset, world });
    expect(h.input).toBe('controllers');
    h.hands.enqueue('right', { type: 'ready' });
    run(h, 1500);
    expect(h.handInput.state('right').tracked).toBe(false);
    expect(h.hands.state('right').holding).toBe('controller');
    // Putting the controllers down starts it.
    h.setInput('hands');
    expect(h.input).toBe('hands');
    expect(h.hands.state('right').holding).toBe('nothing');
    run(h, 1500);
    expect(h.handInput.state('right').tracked).toBe(true);
    h.setInput('controllers');
    expect(h.hands.state('left').holding).toBe('controller');
  });
});
