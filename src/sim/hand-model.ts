/**
 * The skeleton of a hand: its joints, the lengths of its bones, and the shapes
 * it can take.
 *
 * The joints are the 25 of the WebXR Hand Input Module, in its order
 * (https://www.w3.org/TR/webxr-hand-input-1/#skeleton-joints-section): the
 * wrist, four of the thumb, five of each finger. Each joint has a frame as
 * that module defines it for an `XRJointSpace`
 * (https://www.w3.org/TR/webxr-hand-input-1/#xrjointspace-interface): −Z along
 * the bone that follows the joint, away from the wrist, and −Y out of the palm
 * (so +Y comes out of the back of the hand). A fingertip has the orientation
 * of the joint before it; the wrist's −Z points to the middle of the palm.
 *
 * Everything here is in the frame of the wrist joint, for a right hand: held
 * flat with the palm down and the fingers forward, +Y is up out of the back of
 * the hand, −Z runs along the fingers and the thumb is on the −X side. A left
 * hand is the mirror image.
 *
 * The lengths and radii are chosen for an adult hand about 19 cm from the
 * wrist to the end of the middle finger. They are not taken from a set of
 * measurements. A fingertip joint sits its own radius back from the end of the
 * finger, as the module allows, so that a sphere of that radius ends where the
 * finger does.
 *
 * A shape is a set of joint angles: for each finger how far it is spread and
 * how far each of its three joints is bent, and the same four for the thumb.
 * Bones do not change length between shapes, because a shape only turns
 * joints.
 */

import { pose, quat, v3 } from '../math/index.js';
import type { Pose, Quat, Vec3Like } from '../math/index.js';

/** The joints, in the order of the WebXR Hand Input Module. */
export const HAND_JOINT_NAMES = [
  'wrist',
  'thumb-metacarpal',
  'thumb-phalanx-proximal',
  'thumb-phalanx-distal',
  'thumb-tip',
  'index-finger-metacarpal',
  'index-finger-phalanx-proximal',
  'index-finger-phalanx-intermediate',
  'index-finger-phalanx-distal',
  'index-finger-tip',
  'middle-finger-metacarpal',
  'middle-finger-phalanx-proximal',
  'middle-finger-phalanx-intermediate',
  'middle-finger-phalanx-distal',
  'middle-finger-tip',
  'ring-finger-metacarpal',
  'ring-finger-phalanx-proximal',
  'ring-finger-phalanx-intermediate',
  'ring-finger-phalanx-distal',
  'ring-finger-tip',
  'pinky-finger-metacarpal',
  'pinky-finger-phalanx-proximal',
  'pinky-finger-phalanx-intermediate',
  'pinky-finger-phalanx-distal',
  'pinky-finger-tip',
] as const;
export type HandJointName = (typeof HAND_JOINT_NAMES)[number];
export const HAND_JOINT_COUNT = HAND_JOINT_NAMES.length;

/** Where some joints are in the list. */
export const JOINT = {
  wrist: 0,
  thumbMetacarpal: 1,
  thumbTip: 4,
  indexMetacarpal: 5,
  indexProximal: 6,
  indexTip: 9,
  middleProximal: 11,
} as const;

/**
 * For each joint, the joint before it on the way from the wrist (−1 for the
 * wrist). A joint and the one before it are the two ends of a bone, or, for
 * the first joint of each finger, of the fixed part of the hand between it
 * and the wrist.
 */
export const JOINT_PARENT: readonly number[] = HAND_JOINT_NAMES.map((name, i) =>
  i === 0 ? -1 : name.endsWith('metacarpal') ? 0 : i - 1,
);

/**
 * The radius of the hand at each joint, m: of a sphere at the joint that about
 * touches the skin on both sides. Chosen.
 */
export const HAND_JOINT_RADII: readonly number[] = [
  0.022,
  // Thumb.
  0.016, 0.012, 0.01, 0.009,
  // Index, middle and ring fingers.
  0.012, 0.01, 0.009, 0.008, 0.007, 0.012, 0.01, 0.009, 0.008, 0.007, 0.012, 0.0095, 0.0085, 0.0075,
  0.0065,
  // Little finger.
  0.011, 0.0085, 0.0075, 0.0065, 0.006,
];

export const HAND_SHAPES = ['open', 'relaxed', 'pinch', 'point', 'fist'] as const;
/**
 * `open`: fingers straight and a little spread. `relaxed`: gently curled, as a
 * hand hangs. `pinch`: the tips of the thumb and the index finger together.
 * `point`: the index finger straight, the others curled. `fist`: all curled.
 */
export type HandShape = (typeof HAND_SHAPES)[number];

/** How many angles a shape has: four for the thumb and four for each finger. */
export const HAND_ANGLE_COUNT = 20;

const DEG = Math.PI / 180;

interface Finger {
  /** Where the finger's bone in the palm (the metacarpal) starts, and where its knuckle is. */
  base: [number, number, number];
  knuckle: [number, number, number];
  /** Knuckle to middle joint, middle joint to last joint, last joint to the tip joint, m. */
  lengths: [number, number, number];
}

const FINGERS: readonly Finger[] = [
  { base: [-0.021, 0, -0.03], knuckle: [-0.027, 0.001, -0.097], lengths: [0.04, 0.023, 0.02] },
  {
    base: [-0.004, 0.002, -0.031],
    knuckle: [-0.004, 0.003, -0.096],
    lengths: [0.045, 0.027, 0.021],
  },
  { base: [0.011, 0.001, -0.03], knuckle: [0.015, 0, -0.089], lengths: [0.041, 0.026, 0.021] },
  {
    base: [0.024, -0.002, -0.028],
    knuckle: [0.032, -0.004, -0.08],
    lengths: [0.032, 0.019, 0.019],
  },
];

/** The thumb: where it leaves the wrist, and its three lengths (the last ends at the tip joint). */
const THUMB_BASE: [number, number, number] = [-0.024, -0.01, -0.024];
const THUMB_LENGTHS: [number, number, number] = [0.046, 0.032, 0.027];
/**
 * How the thumb's first bone lies in an open hand: out to the side of the
 * index finger and a little below the palm, turned so that its pad faces the
 * fingers. That turn is why bending the thumb brings it across the palm.
 */
const THUMB_REST: Quat = quat.mul(
  quat.mul(quat.fromAxisAngle([0, 1, 0], 38 * DEG), quat.fromAxisAngle([1, 0, 0], -18 * DEG)),
  quat.fromAxisAngle([0, 0, 1], 62 * DEG),
);

/** A turn that points −Z from `from` toward `to` and keeps +Y as near to up as it can. */
function along(from: Vec3Like, to: Vec3Like): Quat {
  const dx = to[0] - from[0],
    dy = to[1] - from[1],
    dz = to[2] - from[2];
  return quat.fromYawPitchRoll(Math.atan2(-dx, -dz), Math.atan2(dy, Math.hypot(dx, dz)), 0);
}

const METACARPAL: readonly Quat[] = FINGERS.map((f) => along(f.base, f.knuckle));

/**
 * The angles of each shape, degrees: the thumb's (to the side, across the
 * palm, middle joint, last joint), then for each finger from the index (spread
 * toward the thumb, knuckle, middle joint, last joint). Chosen by eye, except
 * the thumb in `pinch`, which was solved for so that its tip meets the index
 * finger's.
 */
const SHAPE_DEGREES: Record<HandShape, readonly number[]> = {
  open: [0, 0, 0, 0, 6, 2, 3, 2, 0, 2, 3, 2, -6, 2, 3, 2, -13, 3, 4, 2],
  relaxed: [-4, 12, 10, 12, 3, 24, 30, 16, 0, 30, 35, 18, -3, 35, 38, 20, -8, 38, 40, 20],
  pinch: [8.9, 11.4, 27.6, 17.1, 0, 58, 45, 25, 0, 40, 45, 22, -3, 46, 48, 24, -8, 50, 50, 25],
  point: [-14, 42, 30, 48, 0, 0, 0, 0, 0, 82, 96, 55, -2, 84, 96, 55, -5, 86, 96, 55],
  fist: [-14, 40, 28, 46, 0, 82, 96, 55, 0, 82, 96, 55, -2, 84, 96, 55, -5, 86, 96, 55],
};

/** The joint angles of a shape, radians. */
export function shapeAngles(
  shape: HandShape,
  out: Float64Array = new Float64Array(HAND_ANGLE_COUNT),
): Float64Array {
  const degrees = SHAPE_DEGREES[shape];
  for (let i = 0; i < HAND_ANGLE_COUNT; i++) out[i] = degrees[i] * DEG;
  return out;
}

const scratchA = quat.identity();
const scratchB = quat.identity();
const scratchV = v3.vec3();

/** `out` = `q` turned by `angle` about its own axis `axis`. */
function turn(q: ArrayLike<number>, axis: Vec3Like, angle: number, out: Quat): Quat {
  return quat.mul(q, quat.fromAxisAngle(axis, angle, scratchA), out);
}

const X: Vec3Like = [1, 0, 0];
const Y: Vec3Like = [0, 1, 0];

/** The joint at the far end of the bone that starts at `from` and is `length` long. */
function next(from: Pose, length: number, bend: number, out: Pose): Pose {
  quat.rotate(from.q, v3.set(scratchV, 0, 0, -length), scratchV);
  v3.add(from.p, scratchV, out.p);
  // Bending is toward the palm: about +X, the other way from pitching up.
  turn(from.q, X, -bend, out.q);
  return out;
}

/** A list of 25 poses to hold a hand's joints. */
export function jointPoses(): Pose[] {
  return Array.from({ length: HAND_JOINT_COUNT }, () => pose.identity());
}

/**
 * Where every joint is for the given angles, in the frame of the wrist joint:
 * `out[i]` is wrist ← joint i.
 */
export function handJoints(
  hand: 'left' | 'right',
  angles: ArrayLike<number>,
  out: Pose[] = jointPoses(),
): Pose[] {
  pose.copy(pose.identity(), out[0]);

  // The thumb: its first bone turns two ways where it leaves the wrist, the next two joints bend.
  const metacarpal = out[1];
  v3.copy(THUMB_BASE, metacarpal.p);
  turn(THUMB_REST, Y, angles[0], scratchB);
  turn(scratchB, X, -angles[1], metacarpal.q);
  next(metacarpal, THUMB_LENGTHS[0], angles[2], out[2]);
  next(out[2], THUMB_LENGTHS[1], angles[3], out[3]);
  next(out[3], THUMB_LENGTHS[2], 0, out[4]);

  for (let f = 0; f < 4; f++) {
    const finger = FINGERS[f];
    const a = 4 + f * 4;
    const j = 5 + f * 5;
    // The bone in the palm does not move. The knuckle spreads and bends; the other two only bend.
    v3.copy(finger.base, out[j].p);
    quat.copy(METACARPAL[f], out[j].q);
    const knuckle = out[j + 1];
    v3.copy(finger.knuckle, knuckle.p);
    turn(METACARPAL[f], Y, angles[a], scratchB);
    turn(scratchB, X, -angles[a + 1], knuckle.q);
    next(knuckle, finger.lengths[0], angles[a + 2], out[j + 2]);
    next(out[j + 2], finger.lengths[1], angles[a + 3], out[j + 3]);
    next(out[j + 3], finger.lengths[2], 0, out[j + 4]);
  }

  if (hand === 'left') {
    // The mirror image in the plane x = 0: positions flip in x, turns keep their part about X.
    for (const joint of out) {
      joint.p[0] = -joint.p[0];
      joint.q[1] = -joint.q[1];
      joint.q[2] = -joint.q[2];
    }
  }
  return out;
}

/** The distance between the tip joints of the thumb and the index finger, m. */
export function pinchGap(joints: readonly Pose[]): number {
  return v3.distance(joints[JOINT.thumbTip].p, joints[JOINT.indexTip].p);
}

/**
 * The ray a hand points along, from its joints: it starts at the index
 * finger's knuckle and runs the way the index finger's bone in the palm runs,
 * which is the way that finger points when it is held out straight. Bending a
 * finger, as a pinch does, does not move it.
 *
 * This follows WebXR's guidance for a tracked pointer that has no guidance of
 * its platform, "the target ray SHOULD point in the same direction as the
 * user's index finger if it was outstretched"
 * (https://www.w3.org/TR/webxr/#dom-xrtargetraymode-tracked-pointer). Where on
 * the hand the ray starts is chosen here.
 *
 * The joints may be in any frame; the result is in the same one.
 */
export function pointingRay(joints: readonly Pose[], out: Pose = pose.identity()): Pose {
  v3.copy(joints[JOINT.indexProximal].p, out.p);
  quat.copy(joints[JOINT.indexMetacarpal].q, out.q);
  return out;
}

/** The turn from a wrist joint's frame to a grip frame, for each hand. */
const GRIP_IN_WRIST: Record<'left' | 'right', Quat> = {
  right: quat.quat(0.5, 0.5, 0.5, 0.5),
  left: quat.quat(0.5, -0.5, -0.5, 0.5),
};
/** How far the middle of the palm is from the back of the hand, m. */
const PALM_DEPTH = 0.015;

function gripOrientation(joints: readonly Pose[], hand: 'left' | 'right', out: Quat): Quat {
  return quat.mul(joints[JOINT.wrist].q, GRIP_IN_WRIST[hand], out);
}

/**
 * The grip of an empty hand, from its joints: in the middle of the palm, with
 * the axes WebXR gives a grip space
 * (https://www.w3.org/TR/webxr/#dom-xrinputsource-gripspace): −Z along a rod
 * the hand would hold, toward the thumb, and +X out of the back of a right
 * hand (into the back of a left one).
 */
export function palmGrip(
  joints: readonly Pose[],
  hand: 'left' | 'right',
  out: Pose = pose.identity(),
): Pose {
  const wrist = joints[JOINT.wrist];
  const knuckle = joints[JOINT.middleProximal];
  quat.rotate(wrist.q, v3.set(scratchV, 0, -PALM_DEPTH, 0), scratchV);
  for (let i = 0; i < 3; i++) out.p[i] = (wrist.p[i] + knuckle.p[i]) / 2 + scratchV[i];
  gripOrientation(joints, hand, out.q);
  return out;
}

/** The grip of a pinch: midway between the tips of the thumb and the index finger, turned as the palm's. */
export function pinchGrip(
  joints: readonly Pose[],
  hand: 'left' | 'right',
  out: Pose = pose.identity(),
): Pose {
  const a = joints[JOINT.thumbTip].p;
  const b = joints[JOINT.indexTip].p;
  for (let i = 0; i < 3; i++) out.p[i] = (a[i] + b[i]) / 2;
  gripOrientation(joints, hand, out.q);
  return out;
}
