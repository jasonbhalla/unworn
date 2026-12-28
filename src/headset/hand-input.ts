/**
 * What the headset makes of the hands it tracks: for each hand whether it is
 * pinching, the ray it points along, and its grip.
 *
 * This is the part of hands-as-input that belongs to the device and not to the
 * wearer. It works only from what the trackers give (`HandTracker`,
 * `EyeTracker`, `HeadTracker`), never from the simulator's truth, so it stays
 * the same when a stand-in tracker is replaced by a real one.
 *
 * A pinch: the tips of the thumb and the index finger come within
 * `PINCH_START` of each other, and it lasts until they are further apart than
 * `PINCH_END`. The two distances are chosen; they are the ones three.js uses
 * for its own `pinchstart` and `pinchend` (`WebXRController.update`, r188:
 * 15 mm and 25 mm), so a page that watches the joints and a page that listens
 * for `select` agree about when a pinch happens.
 *
 * At the moment a pinch begins, the line of sight of the eyes is noted in the
 * frame of the pinch's grip. That is the ray of a device whose input is the
 * eyes and a pinch: it starts where the wearer looked, and from then on moves
 * with the hand (WebXR: "The pose for this should be static within the
 * gripSpace", https://www.w3.org/TR/webxr/#dom-xrtargetraymode-transient-pointer).
 *
 * The state is brought up to date once every millisecond of simulated time,
 * with the rest of the simulation, so that what the page is sent does not
 * depend on when it is asked for.
 */

import { pose } from '../math/index.js';
import type { Pose } from '../math/index.js';
import { palmGrip, pinchGap, pinchGrip, pointingRay } from '../sim/hand-model.js';
import type { Handedness } from '../sim/hands.js';
import type { EyeTracker } from './eye-tracking.js';
import type { HandTracker } from './hand-tracking.js';
import type { HeadTracker } from './tracker.js';

/** The kinds of input a device can have. */
export const INPUT_KINDS = ['controllers', 'hands', 'gaze-pinch'] as const;
/**
 * `controllers`: a controller in each hand. `hands`: each tracked hand points
 * a ray and selects by pinching. `gaze-pinch`: the eyes aim and a pinch
 * selects.
 */
export type InputKind = (typeof INPUT_KINDS)[number];

/** Tips of thumb and index finger this near begin a pinch, m; this far apart end it. */
export const PINCH_START = 0.015;
export const PINCH_END = 0.025;
/** The tips this far apart count as no pinch at all, for the pinch's value between 0 and 1. */
const PINCH_OPEN = 0.07;

/** What the headset makes of one hand. Poses are in the head tracker's local frame, and live. */
export interface HandInputState {
  hand: Handedness;
  /** False while the headset does not see the hand; the poses are then null. */
  tracked: boolean;
  /** The joints as the hand tracker gives them. */
  localFromJoint: readonly Pose[] | null;
  radii: readonly number[];
  /** The ray the hand points along. */
  localFromRay: Pose | null;
  /** The grip in the palm. */
  localFromGrip: Pose | null;
  /** The grip of a pinch: between the tips of the thumb and the index finger. */
  localFromPinch: Pose | null;
  pinching: boolean;
  /** How closed the pinch is: 0 with the tips well apart, 1 with them together. */
  pinch: number;
  /** How many pinches this hand has begun. */
  pinches: number;
  /**
   * The eyes' line of sight at the moment the pinch under way began, in the
   * frame of the pinch's grip. Null without a pinch, or if the eye tracker had
   * nothing to give.
   */
  pinchFromGaze: Pose | null;
}

class OneHand implements HandInputState {
  tracked = false;
  localFromJoint: readonly Pose[] | null = null;
  /** Filled by the first step, from the tracker. */
  radii: readonly number[] = [];
  localFromRay: Pose | null = null;
  localFromGrip: Pose | null = null;
  localFromPinch: Pose | null = null;
  pinching = false;
  pinch = 0;
  pinches = 0;
  pinchFromGaze: Pose | null = null;
  readonly ray = pose.identity();
  readonly grip = pose.identity();
  readonly pinchPose = pose.identity();
  constructor(readonly hand: Handedness) {}
}

export class HandInput {
  private readonly left = new OneHand('left');
  private readonly right = new OneHand('right');

  constructor(
    private readonly hands: () => HandTracker,
    private readonly eyes: () => EyeTracker,
    private readonly head: () => HeadTracker,
  ) {}

  /** What the headset makes of one hand, as of the last step. */
  state(hand: Handedness): HandInputState {
    return hand === 'left' ? this.left : this.right;
  }

  /** Bring both hands up to date. `nowNs` is the time the trackers' answers are for. */
  step(nowNs: number): void {
    this.update(this.left, nowNs);
    this.update(this.right, nowNs);
  }

  /** Stop looking: on a device that goes by its controllers, no hand is tracked. */
  stop(): void {
    this.lose(this.left);
    this.lose(this.right);
  }

  private lose(h: OneHand): void {
    // A hand that is not seen is not seen pinching.
    h.tracked = false;
    h.localFromJoint = h.localFromRay = h.localFromGrip = h.localFromPinch = null;
    h.pinching = false;
    h.pinch = 0;
    h.pinchFromGaze = null;
  }

  private update(h: OneHand, nowNs: number): void {
    const seen = this.hands().state(h.hand);
    const joints = seen.localFromJoint;
    h.radii = seen.radii;
    if (!joints) return this.lose(h);
    h.localFromJoint = joints;
    h.tracked = true;
    h.localFromRay = pointingRay(joints, h.ray);
    h.localFromGrip = palmGrip(joints, h.hand, h.grip);
    h.localFromPinch = pinchGrip(joints, h.hand, h.pinchPose);

    const gap = pinchGap(joints);
    h.pinch = Math.min(1, Math.max(0, (PINCH_OPEN - gap) / (PINCH_OPEN - PINCH_START)));
    if (!h.pinching && gap <= PINCH_START) {
      h.pinching = true;
      h.pinches++;
      const headFromGaze = this.eyes().headFromGaze();
      // pinch ← local ← head ← gaze, all at this moment.
      h.pinchFromGaze = headFromGaze
        ? pose.compose(
            pose.inverse(h.pinchPose),
            pose.compose(this.head().poseAt(nowNs, false), headFromGaze),
          )
        : null;
    } else if (h.pinching && gap > PINCH_END) {
      h.pinching = false;
      h.pinchFromGaze = null;
    }
  }
}
