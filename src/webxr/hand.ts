/**
 * Hand tracking (WebXR Hand Input Module): `XRHand`, the map from joint names to `XRJointSpace`s
 * that an input source has when it is a tracked hand, and `XRJointPose`.
 */

import { STATE, defineInterface, guardConstructor } from './internal.js';
import type { ConstructKey } from './internal.js';
import { XRPose } from './pose.js';
import { XRSpace } from './space.js';
import type { PoseResult, SpaceState } from './space.js';
import type { SessionState } from './state.js';

/** The names of a hand's joints (WebXR Hand Input Module, "XRHandJoint"). */
export type XRHandJoint =
  | 'wrist'
  | 'thumb-metacarpal'
  | 'thumb-phalanx-proximal'
  | 'thumb-phalanx-distal'
  | 'thumb-tip'
  | 'index-finger-metacarpal'
  | 'index-finger-phalanx-proximal'
  | 'index-finger-phalanx-intermediate'
  | 'index-finger-phalanx-distal'
  | 'index-finger-tip'
  | 'middle-finger-metacarpal'
  | 'middle-finger-phalanx-proximal'
  | 'middle-finger-phalanx-intermediate'
  | 'middle-finger-phalanx-distal'
  | 'middle-finger-tip'
  | 'ring-finger-metacarpal'
  | 'ring-finger-phalanx-proximal'
  | 'ring-finger-phalanx-intermediate'
  | 'ring-finger-phalanx-distal'
  | 'ring-finger-tip'
  | 'pinky-finger-metacarpal'
  | 'pinky-finger-phalanx-proximal'
  | 'pinky-finger-phalanx-intermediate'
  | 'pinky-finger-phalanx-distal'
  | 'pinky-finger-tip';

/** The 25 joints in the specification's order, which is also the order of `RuntimeHand`. */
export const HAND_JOINTS: readonly XRHandJoint[] = Object.freeze([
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
] as const);

/** The space of one joint of a hand: −Z along the bone away from the wrist. */
export class XRJointSpace extends XRSpace {
  /** @internal */
  declare readonly [STATE]: SpaceState & {
    jointName: XRHandJoint;
    jointIndex: number;
    inputId: string;
  };

  /** @internal Not constructible by pages. */
  constructor(key: ConstructKey, session: SessionState, inputId: string, jointIndex: number) {
    super(key, session, { kind: 'joint', inputId, index: jointIndex });
    const state = this[STATE];
    state.jointName = HAND_JOINTS[jointIndex];
    state.jointIndex = jointIndex;
    state.inputId = inputId;
  }

  /** Which joint this is. */
  get jointName(): XRHandJoint {
    return this[STATE].jointName;
  }
}
defineInterface(XRJointSpace, 'XRJointSpace');

/** Where a joint space's joint is in its hand's `RuntimeHand` arrays, and whose hand it is. */
export function jointOfSpace(space: XRJointSpace): { inputId: string; index: number } {
  const state = space[STATE];
  return { inputId: state.inputId, index: state.jointIndex };
}

/** The pose of a hand joint, with the joint's radius. */
export class XRJointPose extends XRPose {
  /** @internal */
  declare readonly [STATE]: XRPose[typeof STATE] & { radius: number };

  /** @internal Not constructible by pages. */
  constructor(key: ConstructKey, result: PoseResult, radius: number) {
    super(key, result);
    this[STATE].radius = radius;
  }

  /** Radius in metres of a sphere at the joint that roughly touches the skin on both sides. */
  get radius(): number {
    return this[STATE].radius;
  }
}
defineInterface(XRJointPose, 'XRJointPose');

/**
 * A tracked hand: a read-only map from each of the 25 joint names to its `XRJointSpace`, iterated
 * in the specification's joint order.
 */
export class XRHand {
  /** @internal */
  readonly [STATE]: { joints: ReadonlyMap<XRHandJoint, XRJointSpace> };

  /** @internal Not constructible by pages. */
  constructor(key: ConstructKey, session: SessionState, inputId: string) {
    guardConstructor(key);
    const joints = new Map<XRHandJoint, XRJointSpace>();
    HAND_JOINTS.forEach((name, index) => {
      joints.set(name, new XRJointSpace(key, session, inputId, index));
    });
    this[STATE] = { joints };
  }

  /** The number of joints: always 25. */
  get size(): number {
    return this[STATE].joints.size;
  }

  /** The space of the named joint, or `undefined` for a name that is not a joint. */
  get(key: XRHandJoint): XRJointSpace | undefined {
    return this[STATE].joints.get(key);
  }

  /** Pairs of joint name and joint space, in joint order. */
  entries(): IterableIterator<[XRHandJoint, XRJointSpace]> {
    return this[STATE].joints.entries();
  }

  /** The joint names, in joint order. */
  keys(): IterableIterator<XRHandJoint> {
    return this[STATE].joints.keys();
  }

  /** The joint spaces, in joint order. */
  values(): IterableIterator<XRJointSpace> {
    return this[STATE].joints.values();
  }

  /** Call `callback(space, name, hand)` for every joint, in joint order. */
  forEach(
    callback: (value: XRJointSpace, key: XRHandJoint, hand: XRHand) => void,
    thisArg?: unknown,
  ): void {
    if (typeof callback !== 'function') {
      throw new TypeError("Failed to execute 'forEach' on 'XRHand': callback is not a function.");
    }
    for (const [name, space] of this[STATE].joints) callback.call(thisArg, space, name, this);
  }

  /** Same as `entries()`. */
  [Symbol.iterator](): IterableIterator<[XRHandJoint, XRJointSpace]> {
    return this.entries();
  }
}
defineInterface(XRHand, 'XRHand');
