/**
 * The interface between hand tracking and the rest of the runtime, and a
 * stand-in.
 *
 * A real headset finds the wearer's hands in the pictures of its tracking
 * cameras and fits a skeleton to them, so it knows each joint relative to
 * itself, and places it in the room by way of its own head pose. It knows
 * nothing of a hand its cameras do not see.
 *
 * `RelativeTruthHandTracker` keeps that structure and skips the hard part, as
 * `RelativeTruthControllerTracker` does for controllers: it reads the true
 * joints relative to the true head, and places them with the head tracker's
 * estimate. An error in head tracking therefore moves the hands with it, as on
 * a device, but the measurement of the joints is perfect and instant, which no
 * device achieves. Anything that uses it says so.
 *
 * What it does model is which hands can be tracked at all. The rule: a hand is
 * tracked while more than half of its 25 joints are inside the picture of one
 * of the device's tracking cameras, taken on their own (the same cameras, with
 * the same lenses, that head tracking works from). Nothing hides a hand from a
 * camera here: not the other hand, not the body, not the room.
 */

import { pose } from '../math/index.js';
import type { Pose } from '../math/index.js';
import { FisheyeCamera, PinholeCamera } from '../sim/camera-model.js';
import { HAND_JOINT_COUNT, jointPoses } from '../sim/hand-model.js';
import type { Handedness, Hands } from '../sim/hands.js';
import type { Wearer } from '../sim/wearer.js';
import type { TrackingCamera } from '../display/profile.js';
import type { CameraModel } from '../tracking/types.js';
import type { HeadTracker } from './tracker.js';

/** A hand is tracked while at least this many of its joints are in one camera's picture. */
export const JOINTS_IN_VIEW_TO_TRACK = Math.floor(HAND_JOINT_COUNT / 2) + 1;

/** What the headset knows of one hand. Poses are in the head tracker's local frame. */
export interface TrackedHand {
  hand: Handedness;
  /**
   * The 25 joints of the WebXR Hand Input Module, in its order, or null while
   * the hand is not tracked. Live objects: copy what is to be kept.
   */
  localFromJoint: readonly Pose[] | null;
  /** The radius of the hand at each joint, m. */
  radii: readonly number[];
}

export interface HandTracker {
  /** Short name for display. */
  readonly name: string;
  /** True if this tracker reads ground truth instead of camera pictures. */
  readonly standIn: boolean;
  /** The latest the tracker knows of one hand. */
  state(hand: Handedness): TrackedHand;
}

/** Reads each hand's true joints relative to the true head, while a camera has the hand in view. Not real tracking. */
export class RelativeTruthHandTracker implements HandTracker {
  readonly name =
    'true joints relative to the headset, while a tracking camera sees the hand (stand-in)';
  readonly standIn = true;
  private readonly cameras: { model: CameraModel; cameraFromHead: Pose }[];
  private readonly joints: Record<Handedness, Pose[]> = { left: jointPoses(), right: jointPoses() };
  private readonly inHead = new Float64Array(HAND_JOINT_COUNT * 3);
  private readonly uv = new Float64Array(2);

  constructor(
    private readonly wearer: Wearer,
    private readonly hands: Hands,
    private readonly head: () => HeadTracker,
    cameras: readonly TrackingCamera[],
  ) {
    this.cameras = cameras.map((c) => ({
      model:
        c.lens === 'fisheye'
          ? FisheyeCamera.fromFov(c.width, c.height, c.fov)
          : PinholeCamera.fromFov(c.width, c.height, c.fov),
      cameraFromHead: pose.inverse(pose.pose(c.position, c.orientation)),
    }));
  }

  /** The most joints of a hand that any one camera has in its picture. `inHead` holds the joints in the head's frame. */
  private jointsInView(): number {
    let most = 0;
    const point = [0, 0, 0];
    for (const { model, cameraFromHead } of this.cameras) {
      let count = 0;
      for (let i = 0; i < HAND_JOINT_COUNT; i++) {
        const inCamera = pose.transformPoint(
          cameraFromHead,
          this.inHead.subarray(i * 3, i * 3 + 3),
        );
        point[0] = inCamera[0];
        point[1] = inCamera[1];
        point[2] = inCamera[2];
        if (!model.project(point, this.uv)) continue;
        const [u, v] = this.uv;
        if (u >= 0 && u < model.width && v >= 0 && v < model.height) count++;
      }
      most = Math.max(most, count);
    }
    return most;
  }

  state(hand: Handedness): TrackedHand {
    const truth = this.hands.joints(hand);
    const headFromWorld = pose.inverse(this.wearer.kinematics.worldFromHead);
    for (let i = 0; i < HAND_JOINT_COUNT; i++) {
      pose.transformPoint(
        headFromWorld,
        truth.worldFromJoint[i].p,
        this.inHead.subarray(i * 3, i * 3 + 3),
      );
    }
    if (this.jointsInView() < JOINTS_IN_VIEW_TO_TRACK) {
      return { hand, localFromJoint: null, radii: truth.radii };
    }
    // head ← joint, from the truth; then local ← head, from the head tracker.
    const localFromWorld = pose.compose(this.head().poseAt(this.wearer.tNs, false), headFromWorld);
    const out = this.joints[hand];
    for (let i = 0; i < HAND_JOINT_COUNT; i++) {
      pose.compose(localFromWorld, truth.worldFromJoint[i], out[i]);
    }
    return { hand, localFromJoint: out, radii: truth.radii };
  }
}
