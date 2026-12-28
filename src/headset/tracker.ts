/**
 * The interface between head tracking and the rest of the runtime, and a
 * stand-in tracker.
 *
 * The compositor and the app loop ask one question of the tracker: where is
 * the head (or where will it be) at this time? A real tracker answers from
 * camera and inertial data. `GroundTruthTracker` answers by reading the
 * simulator's truth, which no real device can do: it exists so that the
 * display path can be studied on its own, and so that the real tracker has a
 * reference to be compared with. Anything that uses it says so.
 */

import { pose, quat, v3 } from '../math/index.js';
import type { Pose } from '../math/index.js';
import { NS_PER_S } from '../sim/clock.js';
import type { Wearer } from '../sim/wearer.js';

export interface HeadTracker {
  /** Short name for display. */
  readonly name: string;
  /** True if this tracker reads ground truth instead of sensors. */
  readonly standIn: boolean;
  /**
   * The tracker's estimate of the head pose in its `local` frame at time
   * `tNs`. For a time in the future the pose is extrapolated from the latest
   * motion when `extrapolate` is true, and is the latest known pose otherwise.
   */
  poseAt(tNs: number, extrapolate: boolean, out?: Pose): Pose;
  /** Where the tracker's `local` frame sits in the world: used only to place demo content. */
  readonly worldFromLocal: Pose;
  /** The height of the floor in the `local` frame (its y), as far as the tracker knows. */
  readonly floorY: number;
  /**
   * False while the tracker has no pose to give: before it has started, or
   * when it has lost its way. A tracker without this property always has one.
   */
  readonly tracking?: boolean;
  /**
   * Called at every step of the simulation, after the wearer has moved: the
   * moment for a real tracker to read its sensors.
   */
  step?(nowNs: number): void;
}

/** A tracker that reads the true head pose from the simulator. Not a real tracker. */
export class GroundTruthTracker implements HeadTracker {
  readonly name = 'ground truth (stand-in)';
  readonly standIn = true;
  readonly worldFromLocal = pose.identity();
  readonly floorY = 0;
  private readonly scratch = v3.vec3();

  constructor(private readonly wearer: Wearer) {}

  poseAt(tNs: number, extrapolate: boolean, out: Pose = pose.identity()): Pose {
    const k = this.wearer.kinematics;
    if (tNs <= k.tNs) return this.wearer.poseAt(tNs, out);
    if (!extrapolate) return pose.copy(k.worldFromHead, out);
    // Constant acceleration and constant angular velocity from the present. The acceleration
    // matters: the head turns about the neck, so the eyes travel on an arc.
    const dt = (tNs - k.tNs) / NS_PER_S;
    v3.addScaled(k.worldFromHead.p, k.velocity, dt, out.p);
    v3.addScaled(out.p, k.acceleration, 0.5 * dt * dt, out.p);
    const delta = quat.fromRotVec(v3.scale(k.angularVelocity, dt, this.scratch));
    quat.mul(k.worldFromHead.q, delta, out.q);
    quat.normalize(out.q, out.q);
    return out;
  }
}
