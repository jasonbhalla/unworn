/**
 * The interface between eye tracking and the rest of the runtime, and a
 * stand-in.
 *
 * A headset that follows the eyes looks at them with cameras of its own inside
 * the visor, and so knows which way they look relative to itself.
 * `TruthEyeTracker` skips all of that: it reads the true line of sight in the
 * true head's frame. That is what such a device measures, with none of its
 * error, delay, blinks or calibration. Anything that uses it says so.
 */

import { pose } from '../math/index.js';
import type { Pose } from '../math/index.js';
import type { Wearer } from '../sim/wearer.js';

export interface EyeTracker {
  /** Short name for display. */
  readonly name: string;
  /** True if this tracker reads ground truth instead of pictures of the eyes. */
  readonly standIn: boolean;
  /**
   * The eyes' line of sight in the head's frame: from midway between the
   * eyes, along −Z. Null while the tracker cannot say.
   */
  headFromGaze(out?: Pose): Pose | null;
}

/** Reads the true line of sight of the eyes. Not real tracking. */
export class TruthEyeTracker implements EyeTracker {
  readonly name = 'true line of sight (stand-in)';
  readonly standIn = true;

  constructor(private readonly wearer: Wearer) {}

  headFromGaze(out: Pose = pose.identity()): Pose {
    return this.wearer.headFromEyeGaze(out);
  }
}
