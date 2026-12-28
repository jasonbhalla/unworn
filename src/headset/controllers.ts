/**
 * The interface between controller tracking and the rest of the runtime, and
 * a stand-in.
 *
 * A real headset finds its controllers with its own cameras (a pattern of
 * lights on each controller) and with an inertial sensor inside each one, so
 * it knows each controller relative to itself, and places it in the room by
 * way of its own head pose. `RelativeTruthControllerTracker` keeps that
 * structure and skips the hard part: it reads the controller's true pose
 * relative to the true head, and places it with the head tracker's estimate.
 * An error in head tracking therefore moves the controllers with it, as on a
 * device, but the controller-to-headset measurement itself is perfect, which
 * no device achieves. Anything that uses it says so.
 */

import { pose } from '../math/index.js';
import type { Pose } from '../math/index.js';
import type { ButtonState, ControllerButton, Handedness, Hands } from '../sim/hands.js';
import type { Wearer } from '../sim/wearer.js';
import type { HeadTracker } from './tracker.js';

/** What the headset knows of one controller. Poses are in the head tracker's local frame. */
export interface TrackedController {
  hand: Handedness;
  /** The pointing ray (along its −Z), or null when the controller is not tracked. */
  localFromRay: Pose | null;
  /** The grip, or null when the controller is not tracked. */
  localFromGrip: Pose | null;
  buttons: Readonly<Record<ControllerButton, Readonly<ButtonState>>>;
  /** Thumbstick tilt: x right, y back, each −1 to 1. */
  stick: readonly [number, number];
}

export interface ControllerTracker {
  /** Short name for display. */
  readonly name: string;
  /** True if this tracker reads ground truth instead of sensors. */
  readonly standIn: boolean;
  /** The controllers the headset has, whether or not it can see them now. */
  readonly controllers: readonly Handedness[];
  /** The latest the tracker knows of one controller. */
  state(hand: Handedness): TrackedController;
}

/** Reads each controller's true pose relative to the true head. Not real tracking. */
export class RelativeTruthControllerTracker implements ControllerTracker {
  readonly name = 'true pose relative to the headset (stand-in)';
  readonly standIn = true;
  readonly controllers: readonly Handedness[] = ['left', 'right'];

  constructor(
    private readonly wearer: Wearer,
    private readonly hands: Hands,
    private readonly head: () => HeadTracker,
  ) {}

  state(hand: Handedness): TrackedController {
    const truth = this.hands.state(hand);
    const now = this.wearer.tNs;
    // head ← controller, from the truth; then local ← head, from the head tracker.
    const headFromWorld = pose.inverse(this.wearer.kinematics.worldFromHead);
    const localFromHead = this.head().poseAt(now, false);
    const place = (worldFromX: Pose) =>
      pose.compose(localFromHead, pose.compose(headFromWorld, worldFromX));
    return {
      hand,
      localFromRay: place(truth.worldFromRay),
      localFromGrip: place(truth.worldFromGrip),
      buttons: truth.buttons,
      stick: truth.stick,
    };
  }
}
