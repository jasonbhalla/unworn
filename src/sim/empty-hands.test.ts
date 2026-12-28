import { describe, expect, it } from 'vitest';
import { pose, quat, v3 } from '../math/index.js';
import type { Pose } from '../math/index.js';
import { HAND_SHAPES, JOINT, JOINT_PARENT, palmGrip, pinchGap, pointingRay } from './hand-model.js';
import { Hands, type Handedness, type Holding } from './hands.js';
import { EYE_RANGE, Wearer } from './wearer.js';

const MS = 1_000_000;
const DEG = Math.PI / 180;
const SIDES: Handedness[] = ['left', 'right'];

function setup(holding: Holding = 'nothing', restlessness = 0) {
  const wearer = new Wearer({ position: [0, 0], yaw: 0, restlessness, seed: 1 });
  const hands = new Hands(wearer, { seed: 1, holding });
  const run = (ms: number, each?: () => void) => {
    const end = wearer.tNs + ms * MS;
    for (let t = wearer.tNs + MS; t <= end; t += MS) {
      wearer.advanceTo(t);
      hands.advanceTo(t);
      each?.();
    }
  };
  return { wearer, hands, run };
}

/** The point of a ray nearest to `target`, as a distance from it. */
function missDistance(worldFromRay: Pose, target: ArrayLike<number>): number {
  const local = pose.inverseTransformPoint(worldFromRay, target);
  return local[2] < 0 ? Math.hypot(local[0], local[1]) : v3.length(local);
}

const gap = (hands: Hands, side: Handedness) => pinchGap(hands.joints(side).worldFromJoint);

describe('empty hands', () => {
  it('start relaxed, with the ray and the grip on the hand itself', () => {
    const { hands, run } = setup();
    run(20);
    for (const side of SIDES) {
      const state = hands.state(side);
      expect(state.holding).toBe('nothing');
      expect(state.shape).toBe('relaxed');
      const joints = hands.joints(side);
      expect(joints.worldFromJoint).toHaveLength(25);
      expect(joints.radii).toHaveLength(25);
      // The ray and the grip are where the joints put them.
      expect(
        pose.difference(pointingRay(joints.worldFromJoint), state.worldFromRay).distance,
      ).toBeLessThan(1e-9);
      expect(
        pose.difference(pointingRay(joints.worldFromJoint), state.worldFromRay).angle,
      ).toBeLessThan(1e-6);
      expect(
        pose.difference(palmGrip(joints.worldFromJoint, side), state.worldFromGrip).distance,
      ).toBeLessThan(1e-9);
      // Hanging by the side: left on the left, below the shoulders, fingers downward.
      const wrist = joints.worldFromJoint[JOINT.wrist];
      expect(Math.sign(wrist.p[0])).toBe(side === 'left' ? -1 : 1);
      expect(wrist.p[1]).toBeLessThan(1.1);
      expect(joints.worldFromJoint[14].p[1]).toBeLessThan(wrist.p[1]);
    }
  });

  it('keep their bones while the arm moves and the shape changes', () => {
    const { hands, run } = setup('nothing', 1);
    const lengths = (side: Handedness) => {
      const joints = hands.joints(side).worldFromJoint;
      return joints.map((joint, i) =>
        JOINT_PARENT[i] < 0 ? 0 : v3.distance(joint.p, joints[JOINT_PARENT[i]].p),
      );
    };
    run(5);
    const before = lengths('right');
    hands.enqueue(
      'right',
      { type: 'pointAt', target: [0.3, 1.4, -2] },
      { type: 'shape', shape: 'fist' },
    );
    run(1500, () => {
      if (hands.tNs % (50 * MS) !== 0) return;
      lengths('right').forEach((length, i) => expect(length).toBeCloseTo(before[i], 9));
    });
    expect(hands.state('right').shape).toBe('fist');
  });

  it('take each shape, moving the fingers smoothly from the one before', () => {
    const { hands, run } = setup();
    run(5);
    for (const shape of HAND_SHAPES) {
      hands.enqueue('right', { type: 'shape', shape });
      let last = hands.joints('right').worldFromJoint[JOINT.indexTip].p.slice();
      let furthest = 0;
      let moved = 0;
      run(600, () => {
        const tip = hands.joints('right').worldFromJoint[JOINT.indexTip].p;
        const step = v3.distance(tip, last);
        furthest = Math.max(furthest, step);
        moved += step;
        last = tip.slice();
      });
      expect(hands.state('right').shape).toBe(shape);
      expect(hands.busy).toBe(false);
      // No jump: a fingertip never travels more than a millimetre and a half in a millisecond.
      expect(furthest, shape).toBeLessThan(0.0015);
      if (shape !== 'open' && shape !== 'relaxed') expect(moved).toBeGreaterThan(0.005);
    }
    // The other hand was not asked to do anything.
    expect(hands.state('left').shape).toBe('relaxed');
  });

  it('pinch for a press of the trigger, and open again to the shape before', () => {
    const { hands, run } = setup();
    hands.enqueue('right', { type: 'shape', shape: 'open' });
    run(600);
    expect(gap(hands, 'right')).toBeGreaterThan(0.07);
    hands.enqueue('right', { type: 'press', button: 'trigger' });
    run(600);
    expect(hands.state('right').shape).toBe('pinch');
    expect(gap(hands, 'right')).toBeLessThan(0.01);
    // There is no trigger to move.
    expect(hands.state('right').buttons.trigger.value).toBe(0);
    hands.enqueue('right', { type: 'release', button: 'trigger' });
    run(600);
    expect(hands.state('right').shape).toBe('open');
    expect(gap(hands, 'right')).toBeGreaterThan(0.07);

    // A click is a pinch that is held for its time: closed for at least that long, and once.
    let closedMs = 0;
    let closings = 0;
    let closed = false;
    hands.enqueue('right', { type: 'click', holdSeconds: 0.2 });
    run(1500, () => {
      const now = gap(hands, 'right') < 0.015;
      if (now) closedMs++;
      if (now && !closed) closings++;
      closed = now;
    });
    expect(closings).toBe(1);
    expect(closedMs).toBeGreaterThanOrEqual(200);
    expect(closedMs).toBeLessThan(400);
    expect(hands.state('right').shape).toBe('open');
    // Other controls do nothing to a hand that holds nothing.
    hands.enqueue('right', { type: 'press', button: 'squeeze' }, { type: 'stick', x: 1, y: 0 });
    run(200);
    expect(hands.state('right').shape).toBe('open');
    expect(hands.state('right').stick).toEqual([0, 0]);
  });

  it('are held up in front of the face when ready, wherever the head is turned', () => {
    const { wearer, hands, run } = setup();
    hands.enqueue('left', { type: 'ready' });
    hands.enqueue('right', { type: 'ready' });
    run(1500);
    const check = () => {
      const head = wearer.kinematics.worldFromHead;
      for (const side of SIDES) {
        const joints = hands.joints(side).worldFromJoint;
        for (const joint of joints) {
          const inHead = pose.inverseTransformPoint(head, joint.p);
          // In front of the face, below the middle of the view and within 35° of it.
          expect(inHead[2]).toBeLessThan(-0.2);
          expect(inHead[1]).toBeLessThan(0);
          expect(Math.atan2(Math.hypot(inHead[0], inHead[1]), -inHead[2])).toBeLessThan(35 * DEG);
        }
        expect(Math.sign(pose.inverseTransformPoint(head, joints[0].p)[0])).toBe(
          side === 'left' ? -1 : 1,
        );
        // Pointing the way the head faces.
        const forward = quat.rotate(hands.state(side).worldFromRay.q, [0, 0, -1]);
        expect(v3.dot(forward, quat.rotate(head.q, [0, 0, -1]))).toBeGreaterThan(0.999);
      }
    };
    check();
    wearer.enqueue({ type: 'lookTo', yaw: 70 * DEG, pitch: -30 * DEG, seconds: 0.8 });
    run(3000);
    check();
    wearer.enqueue({ type: 'lookTo', yaw: -40 * DEG, pitch: 35 * DEG, seconds: 0.8 });
    run(3000);
    check();
  });

  it('point their ray at a target, reach with the palm, and lie along a line of sight', () => {
    const { wearer, hands, run } = setup();
    const target = [0.6, 1.1, -2.5];
    hands.enqueue('right', { type: 'pointAt', target });
    run(1500);
    expect(missDistance(hands.state('right').worldFromRay, target)).toBeLessThan(1e-6);
    // The index finger, held out straight, lies on the same ray.
    hands.enqueue('right', { type: 'shape', shape: 'point' });
    run(600);
    const joints = hands.joints('right').worldFromJoint;
    expect(missDistance(hands.state('right').worldFromRay, joints[JOINT.indexTip].p)).toBeLessThan(
      1e-6,
    );

    hands.enqueue('left', { type: 'reachTo', target: [-0.25, 1.2, -0.4] });
    run(1500);
    expect(v3.distance(hands.state('left').worldFromGrip.p, [-0.25, 1.2, -0.4])).toBeLessThan(1e-6);

    const head = wearer.kinematics.worldFromHead;
    const direction = v3.normalize(quat.rotate(head.q, [0.2, -0.1, -1]));
    hands.enqueue('right', { type: 'aimAlong', origin: v3.clone(head.p), direction });
    run(1500);
    const ray = hands.state('right').worldFromRay;
    const from = v3.sub(ray.p, head.p);
    expect(v3.length(v3.addScaled(from, direction, -v3.dot(from, direction)))).toBeLessThan(1e-6);
    expect(v3.dot(quat.rotate(ray.q, [0, 0, -1]), direction)).toBeGreaterThan(1 - 1e-9);
    // The palm stays within the arm's reach of the shoulder in all of it.
    for (const side of SIDES) {
      const palm = hands.state(side).worldFromGrip.p;
      const shoulder = [side === 'left' ? -0.2 : 0.2, wearer.stance.eyeHeight - 0.2, 0.09];
      expect(v3.distance(palm, shoulder)).toBeLessThanOrEqual(hands.config.armLength + 1e-9);
    }
  });

  it('take a controller and put it down without the palm jumping', () => {
    const { hands, run } = setup('controller');
    run(20);
    expect(hands.state('right').holding).toBe('controller');
    expect(hands.state('right').shape).toBe('fist');
    hands.enqueue('right', { type: 'ready' }, { type: 'press', button: 'trigger' });
    run(1200);
    expect(hands.state('right').buttons.trigger.pressed).toBe(true);
    const palm = v3.clone(hands.state('right').worldFromGrip.p);

    hands.setHolding('right', 'nothing');
    expect(hands.state('right').holding).toBe('nothing');
    // What was pressed went with the controller, and the palm is where it was.
    expect(hands.state('right').buttons.trigger.pressed).toBe(false);
    run(1);
    expect(v3.distance(hands.state('right').worldFromGrip.p, palm)).toBeLessThan(0.002);
    let last = v3.clone(hands.state('right').worldFromGrip.p);
    run(1500, () => {
      const now = hands.state('right').worldFromGrip.p;
      expect(v3.distance(now, last)).toBeLessThan(0.003);
      last = v3.clone(now);
    });
    expect(hands.state('right').shape).toBe('relaxed');
    expect(hands.busy).toBe(false);
    // The left hand still has its controller.
    expect(hands.state('left').holding).toBe('controller');

    hands.setHolding('right', 'controller');
    run(1500);
    expect(hands.state('right').shape).toBe('fist');
    // A shape cannot be given to a hand with a controller in it.
    hands.enqueue('right', { type: 'shape', shape: 'open' });
    run(300);
    expect(hands.state('right').shape).toBe('fist');
  });

  it('give the same run twice', () => {
    const once = () => {
      const { hands, run } = setup('nothing', 1);
      hands.enqueue('right', { type: 'pointAt', target: [0.2, 1.3, -2] }, { type: 'click' });
      run(1200);
      return hands.joints('right').worldFromJoint.map((joint) => [...joint.p, ...joint.q]);
    };
    expect(once()).toEqual(once());
  });
});

describe('the eyes', () => {
  it('look straight ahead until they are sent somewhere, and move nothing else', () => {
    const still = new Wearer({ restlessness: 1, seed: 3 });
    const looking = new Wearer({ restlessness: 1, seed: 3 });
    expect(still.eyeGaze.yaw).toBe(0);
    expect(still.eyeGaze.pitch).toBe(0);
    looking.lookWithEyes(20 * DEG, -10 * DEG);
    for (let t = MS; t <= 400 * MS; t += MS) {
      still.advanceTo(t);
      looking.advanceTo(t);
    }
    expect(looking.eyeGaze.yaw).toBeCloseTo(20 * DEG, 9);
    expect(looking.eyeGaze.pitch).toBeCloseTo(-10 * DEG, 9);
    expect(still.eyeGaze.yaw).toBe(0);
    // The head went exactly the same way.
    expect([...looking.kinematics.worldFromHead.p]).toEqual([...still.kinematics.worldFromHead.p]);
    expect([...looking.kinematics.worldFromHead.q]).toEqual([...still.kinematics.worldFromHead.q]);
    // Positive yaw is to the left and positive pitch is up, as for the head.
    const forward = quat.rotate(looking.headFromEyeGaze().q, [0, 0, -1]);
    expect(forward[0]).toBeLessThan(0);
    expect(forward[1]).toBeLessThan(0);
  });

  it('jump to a direction in a few hundredths of a second, without a jolt', () => {
    const wearer = new Wearer({ restlessness: 0 });
    wearer.advanceTo(10 * MS);
    wearer.lookWithEyes(30 * DEG, 0);
    expect(wearer.settled).toBe(false);
    let last = wearer.eyeGaze.yaw;
    let fastest = 0;
    let arrived = 0;
    for (let t = 11 * MS; t <= 400 * MS; t += MS) {
      wearer.advanceTo(t);
      fastest = Math.max(fastest, wearer.eyeGaze.yaw - last);
      last = wearer.eyeGaze.yaw;
      if (!arrived && wearer.settled) arrived = t / MS - 10;
    }
    expect(arrived).toBeGreaterThan(40);
    expect(arrived).toBeLessThan(160);
    // Under 1000° a second at its fastest.
    expect(fastest / DEG).toBeLessThan(1);
    expect(wearer.eyeGaze.yaw).toBeCloseTo(30 * DEG, 9);
  });

  it('stay on a point in the room while the head turns', () => {
    const wearer = new Wearer({ restlessness: 1, seed: 2 });
    const point = [0.4, 1.3, -2];
    wearer.lookWithEyesAt(point);
    const off = () => {
      const head = wearer.kinematics.worldFromHead;
      const line = pose.compose(head, wearer.headFromEyeGaze());
      const to = v3.normalize(v3.sub(point, head.p));
      return Math.acos(Math.min(1, v3.dot(quat.rotate(line.q, [0, 0, -1]), to)));
    };
    for (let t = MS; t <= 300 * MS; t += MS) wearer.advanceTo(t);
    expect(off()).toBeLessThan(1e-6);
    wearer.enqueue({ type: 'lookBy', yaw: 20 * DEG, pitch: -8 * DEG, seconds: 0.5 });
    for (let t = 301 * MS; t <= 2000 * MS; t += MS) {
      wearer.advanceTo(t);
      expect(off()).toBeLessThan(1e-6);
    }
    expect(wearer.eyeGaze.limited).toBe(false);
    expect([...wearer.eyeGaze.point!]).toEqual(point);
  });

  it('turn only as far as eyes do', () => {
    const wearer = new Wearer({ restlessness: 0 });
    wearer.lookWithEyes(80 * DEG, 80 * DEG);
    for (let t = MS; t <= 500 * MS; t += MS) wearer.advanceTo(t);
    expect(wearer.eyeGaze.limited).toBe(true);
    expect(wearer.eyeGaze.yaw).toBeCloseTo(EYE_RANGE.side, 9);
    expect(wearer.eyeGaze.pitch).toBeCloseTo(EYE_RANGE.up, 9);
    // A point at the wearer's feet.
    wearer.lookWithEyesAt([0, 0, -0.3]);
    for (let t = 501 * MS; t <= 1000 * MS; t += MS) wearer.advanceTo(t);
    expect(wearer.eyeGaze.limited).toBe(true);
    expect(wearer.eyeGaze.pitch).toBeCloseTo(-EYE_RANGE.down, 9);
    wearer.lookWithEyes(0, 0);
    for (let t = 1001 * MS; t <= 1500 * MS; t += MS) wearer.advanceTo(t);
    expect(wearer.eyeGaze.limited).toBe(false);
    expect(wearer.eyeGaze.yaw).toBeCloseTo(0, 9);
  });
});
