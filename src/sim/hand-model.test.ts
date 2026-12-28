import { describe, expect, it } from 'vitest';
import { pose, quat, v3 } from '../math/index.js';
import type { Pose } from '../math/index.js';
import { HAND_JOINTS } from '../webxr/hand.js';
import {
  HAND_ANGLE_COUNT,
  HAND_JOINT_COUNT,
  HAND_JOINT_NAMES,
  HAND_JOINT_RADII,
  HAND_SHAPES,
  JOINT,
  JOINT_PARENT,
  handJoints,
  palmGrip,
  pinchGap,
  pinchGrip,
  pointingRay,
  shapeAngles,
} from './hand-model.js';

const SIDES = ['left', 'right'] as const;
const forward = (p: Pose) => quat.rotate(p.q, [0, 0, -1]);
const up = (p: Pose) => quat.rotate(p.q, [0, 1, 0]);

/** The distance from each joint to the one before it on the way from the wrist. */
function boneLengths(joints: Pose[]): number[] {
  return joints.map((joint, i) =>
    JOINT_PARENT[i] < 0 ? 0 : v3.distance(joint.p, joints[JOINT_PARENT[i]].p),
  );
}

/** Angles part of the way from one shape to another. */
function between(a: Float64Array, b: Float64Array, u: number): Float64Array {
  return a.map((x, i) => x + (b[i] - x) * u);
}

describe('the hand', () => {
  it('has the 25 joints of the WebXR Hand Input Module, in its order', () => {
    expect(HAND_JOINT_COUNT).toBe(25);
    expect([...HAND_JOINT_NAMES]).toEqual([...HAND_JOINTS]);
    expect(HAND_JOINT_RADII).toHaveLength(25);
    for (const radius of HAND_JOINT_RADII) {
      // Every joint has some thickness, the tips included, and none is thicker than a wrist.
      expect(radius).toBeGreaterThan(0.004);
      expect(radius).toBeLessThan(0.03);
    }
    expect(JOINT_PARENT[JOINT.wrist]).toBe(-1);
    expect(HAND_JOINT_NAMES[JOINT.thumbTip]).toBe('thumb-tip');
    expect(HAND_JOINT_NAMES[JOINT.indexMetacarpal]).toBe('index-finger-metacarpal');
    expect(HAND_JOINT_NAMES[JOINT.indexProximal]).toBe('index-finger-phalanx-proximal');
    expect(HAND_JOINT_NAMES[JOINT.indexTip]).toBe('index-finger-tip');
    expect(HAND_JOINT_NAMES[JOINT.middleProximal]).toBe('middle-finger-phalanx-proximal');
  });

  it('keeps every bone its length in every shape, and on the way between shapes', () => {
    for (const side of SIDES) {
      const open = boneLengths(handJoints(side, shapeAngles('open')));
      // An adult's: the longest finger ends 17 to 21 cm from the wrist, and no bone is longer than 10 cm.
      const reach = v3.length(handJoints(side, shapeAngles('open'))[14].p);
      expect(reach).toBeGreaterThan(0.17);
      expect(reach).toBeLessThan(0.21);
      for (const length of open.slice(1)) {
        expect(length).toBeGreaterThan(0.015);
        expect(length).toBeLessThan(0.1);
      }
      for (const shape of HAND_SHAPES) {
        const lengths = boneLengths(handJoints(side, shapeAngles(shape)));
        lengths.forEach((length, i) => expect(length).toBeCloseTo(open[i], 12));
        for (const other of HAND_SHAPES) {
          const mixed = between(shapeAngles(shape), shapeAngles(other), 0.37);
          boneLengths(handJoints(side, mixed)).forEach((length, i) =>
            expect(length).toBeCloseTo(open[i], 12),
          );
        }
      }
    }
  });

  it('points −Z of each joint along the bone that follows it, and −Z of a tip as the joint before', () => {
    for (const side of SIDES) {
      for (const shape of HAND_SHAPES) {
        const joints = handJoints(side, shapeAngles(shape));
        for (let i = 1; i < HAND_JOINT_COUNT; i++) {
          const name = HAND_JOINT_NAMES[i];
          expect(Math.hypot(...joints[i].q)).toBeCloseTo(1, 12);
          if (name.endsWith('tip')) {
            expect(v3.dot(forward(joints[i]), forward(joints[i - 1]))).toBeCloseTo(1, 12);
            continue;
          }
          // The bone that follows a joint ends at the next joint in the list.
          const bone = v3.normalize(v3.sub(joints[i + 1].p, joints[i].p));
          expect(v3.dot(forward(joints[i]), bone), `${side} ${shape} ${name}`).toBeCloseTo(1, 9);
        }
        // The wrist's −Z points to the middle of the palm.
        const palm = v3.normalize(joints[JOINT.middleProximal].p);
        expect(v3.dot(forward(joints[JOINT.wrist]), palm)).toBeGreaterThan(0.99);
      }
    }
  });

  it('turns −Y of each joint out of the palm', () => {
    for (const side of SIDES) {
      // A flat hand: the back of every finger faces the way the back of the hand does (+Y).
      const open = handJoints(side, shapeAngles('open'));
      for (let i = 5; i < HAND_JOINT_COUNT; i++) {
        expect(up(open[i])[1], HAND_JOINT_NAMES[i]).toBeGreaterThan(0.97);
      }
      // The thumb is on its own side, and its pad faces the palm and the fingers.
      const thumbSide = side === 'right' ? -1 : 1;
      expect(Math.sign(open[JOINT.thumbTip].p[0])).toBe(thumbSide);
      const pad = v3.negate(up(open[JOINT.thumbTip]));
      expect(pad[1]).toBeLessThan(-0.2);
      expect(pad[0] * -thumbSide).toBeGreaterThan(0.3);

      // Bending is toward the palm: in a fist every fingertip is under the palm, near it, and its
      // pad has turned to face back toward the wrist's side of the hand.
      const fist = handJoints(side, shapeAngles('fist'));
      for (const tip of [9, 14, 19, 24]) {
        expect(fist[tip].p[1], HAND_JOINT_NAMES[tip]).toBeLessThan(-0.01);
        expect(v3.distance(fist[tip].p, fist[tip - 3].p)).toBeLessThan(0.05);
        expect(v3.negate(up(fist[tip]))[1]).toBeGreaterThan(0);
      }
    }
  });

  it('is a left hand that mirrors the right', () => {
    for (const shape of HAND_SHAPES) {
      const right = handJoints('right', shapeAngles(shape));
      const left = handJoints('left', shapeAngles(shape));
      for (let i = 0; i < HAND_JOINT_COUNT; i++) {
        expect(left[i].p[0]).toBeCloseTo(-right[i].p[0], 12);
        expect(left[i].p[1]).toBeCloseTo(right[i].p[1], 12);
        expect(left[i].p[2]).toBeCloseTo(right[i].p[2], 12);
        // Along the bone and out of the back of the hand mirror with the hand.
        const fr = forward(right[i]),
          fl = forward(left[i]);
        expect(fl[0]).toBeCloseTo(-fr[0], 12);
        expect(fl[1]).toBeCloseTo(fr[1], 12);
        const ur = up(right[i]),
          ul = up(left[i]);
        expect(ul[0]).toBeCloseTo(-ur[0], 12);
        expect(ul[2]).toBeCloseTo(ur[2], 12);
      }
    }
  });

  it('brings the tips of thumb and index finger together in a pinch, and apart otherwise', () => {
    for (const side of SIDES) {
      const gap = (shape: (typeof HAND_SHAPES)[number]) =>
        pinchGap(handJoints(side, shapeAngles(shape)));
      // Together: nearer than the two tips are thick.
      expect(gap('pinch')).toBeLessThan(0.01);
      expect(gap('pinch')).toBeLessThan(HAND_JOINT_RADII[4] + HAND_JOINT_RADII[9]);
      expect(gap('open')).toBeGreaterThan(0.07);
      expect(gap('relaxed')).toBeGreaterThan(0.03);
      expect(gap('point')).toBeGreaterThan(0.07);
      expect(gap('fist')).toBeGreaterThan(0.03);
      // The pad of the thumb faces the index finger's tip.
      const pinch = handJoints(side, shapeAngles('pinch'));
      const toIndex = v3.normalize(v3.sub(pinch[JOINT.indexTip].p, pinch[JOINT.thumbTip].p));
      expect(v3.dot(v3.negate(up(pinch[JOINT.thumbTip])), toIndex)).toBeGreaterThan(0.8);
    }
  });

  it('holds the index finger straight to point, and curls the others', () => {
    for (const side of SIDES) {
      const joints = handJoints(side, shapeAngles('point'));
      const ray = pointingRay(joints);
      // The index finger lies along the pointing ray, to the tip.
      const tip = pose.inverseTransformPoint(ray, joints[JOINT.indexTip].p);
      expect(Math.hypot(tip[0], tip[1])).toBeLessThan(1e-9);
      expect(tip[2]).toBeLessThan(-0.07);
      for (const other of [14, 19, 24]) {
        expect(v3.length(joints[other].p)).toBeLessThan(0.09);
      }
    }
  });

  it('has a pointing ray and a grip that no shape moves', () => {
    for (const side of SIDES) {
      const open = handJoints(side, shapeAngles('open'));
      const ray = pointingRay(open);
      const grip = palmGrip(open, side);
      for (const shape of HAND_SHAPES) {
        const joints = handJoints(side, shapeAngles(shape));
        expect(pose.difference(pointingRay(joints), ray).distance).toBe(0);
        expect(pose.difference(palmGrip(joints, side), grip).distance).toBe(0);
        expect(pose.difference(palmGrip(joints, side), grip).angle).toBeCloseTo(0, 9);
      }
      // The ray leaves the index finger's knuckle along the hand, level with its back.
      expect(v3.distance(ray.p, open[JOINT.indexProximal].p)).toBe(0);
      expect(forward(ray)[2]).toBeLessThan(-0.98);
      // The grip, as WebXR has it: −Z toward the thumb, and the back of a right hand toward +X
      // (of a left hand toward −X). In the palm: below the back of the hand.
      const thumbSide = side === 'right' ? -1 : 1;
      expect(quat.rotate(grip.q, [0, 0, -1])[0]).toBeCloseTo(thumbSide, 9);
      expect(quat.rotate(grip.q, [1, 0, 0])[1]).toBeCloseTo(side === 'right' ? 1 : -1, 9);
      expect(grip.p[1]).toBeLessThan(-0.005);
      expect(grip.p[2]).toBeLessThan(-0.03);
      // The grip of a pinch is between the two tips.
      const pinch = handJoints(side, shapeAngles('pinch'));
      const at = pinchGrip(pinch, side).p;
      expect(v3.distance(at, pinch[JOINT.thumbTip].p)).toBeCloseTo(pinchGap(pinch) / 2, 12);
      expect(v3.distance(at, pinch[JOINT.indexTip].p)).toBeCloseTo(pinchGap(pinch) / 2, 12);
    }
  });

  it('has twenty angles to a shape', () => {
    for (const shape of HAND_SHAPES) expect(shapeAngles(shape)).toHaveLength(HAND_ANGLE_COUNT);
  });
});
