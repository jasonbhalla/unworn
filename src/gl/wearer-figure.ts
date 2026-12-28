/**
 * The wearer as something to draw: a plain figure placed from where the head,
 * the body and the hands truly are.
 *
 * Two views draw it. The outside view shows the whole figure. The headset's
 * tracking cameras see what a camera on a real headset sees of its wearer: the
 * body below, the arms, and the hands, empty or with their controllers, when
 * they are held up.
 */

import { m4, pose, quat } from '../math/index.js';
import type { Pose } from '../math/index.js';
import { FOREARM, UPPER_ARM, createAvatar, solveElbow } from '../sim/avatar.js';
import { JOINT_PARENT } from '../sim/hand-model.js';
import { shoulderInTorso, type Handedness } from '../sim/hands.js';
import type { GL } from './gl.js';
import { MeshGL, type Prop } from './world-renderer.js';

/** Where the wearer truly is at one instant. */
export interface WearerPose {
  worldFromHead: Pose;
  /** Where the body stands, which way the torso faces, and the height of the eyes. */
  torso: { x: number; z: number; yaw: number; eyeHeight: number };
  /**
   * A hand with `joints` is empty, and is drawn from them (the 25 of the WebXR Hand Input
   * Module) with no controller in it.
   */
  hands: {
    name: Handedness;
    worldFromGrip: Pose;
    worldFromRay: Pose;
    joints?: { worldFromJoint: readonly Pose[]; radii: readonly number[] };
  }[];
}

const Y_AXIS = [0, 1, 0];

export class WearerFigure {
  private readonly head: MeshGL;
  private readonly body: MeshGL;
  private readonly limb: MeshGL;
  private readonly hand: MeshGL;
  private readonly controllerHandle: MeshGL;
  private readonly controllerFront: MeshGL;
  private readonly bone: MeshGL;
  private readonly joint: MeshGL;
  private readonly palm: MeshGL;
  private readonly eyeHeight: number;

  constructor(gl: GL) {
    const avatar = createAvatar();
    this.head = new MeshGL(gl, avatar.head);
    this.body = new MeshGL(gl, avatar.body);
    this.limb = new MeshGL(gl, avatar.limb);
    this.hand = new MeshGL(gl, avatar.hand);
    this.controllerHandle = new MeshGL(gl, avatar.controllerHandle);
    this.controllerFront = new MeshGL(gl, avatar.controllerFront);
    this.bone = new MeshGL(gl, avatar.bone);
    this.joint = new MeshGL(gl, avatar.joint);
    this.palm = new MeshGL(gl, avatar.palm);
    this.eyeHeight = avatar.eyeHeight;
  }

  /**
   * The figure as things for `WorldRenderer` to draw: the head at its true
   * pose, the body upright beneath it facing the way the torso faces, and each
   * arm from its shoulder to where the hand is. Without `withHead` the head
   * and the headset on it are left out, for a camera that is mounted on them.
   */
  props(wearer: WearerPose, withHead = true): Prop[] {
    const torso = wearer.torso;
    const worldFromTorso = pose.pose(
      [torso.x, 0, torso.z],
      quat.fromAxisAngle([0, 1, 0], torso.yaw),
    );
    const bodyModel = m4.fromRotationTranslationScale(worldFromTorso.q, worldFromTorso.p, [
      1,
      Math.max(0.5, torso.eyeHeight / this.eyeHeight),
      1,
    ]);
    const props: Prop[] = [{ mesh: this.body, model: bodyModel }];
    if (withHead) props.unshift({ mesh: this.head, model: pose.toMat4(wearer.worldFromHead) });
    const segment = (
      from: ArrayLike<number>,
      to: ArrayLike<number>,
      radius: number,
      mesh = this.limb,
    ): Prop => {
      const d = [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
      const length = Math.hypot(d[0], d[1], d[2]) || 1e-6;
      return {
        mesh,
        model: m4.fromRotationTranslationScale(
          quat.fromTo(Y_AXIS, [d[0] / length, d[1] / length, d[2] / length]),
          from,
          [radius, length, radius],
        ),
      };
    };
    for (const hand of wearer.hands) {
      const side = hand.name === 'left' ? -1 : 1;
      const shoulder = pose.transformPoint(
        worldFromTorso,
        shoulderInTorso(hand.name, torso.eyeHeight),
      );
      // A relaxed elbow hangs down, a little out and back.
      const pole = quat.rotate(worldFromTorso.q, [side * 0.5, -1, 0.35]);
      // The arm ends in the palm round a controller, and at the wrist of an empty hand.
      const joints = hand.joints?.worldFromJoint;
      const end = joints ? joints[0].p : hand.worldFromGrip.p;
      const reach = [end[0] - shoulder[0], end[1] - shoulder[1], end[2] - shoulder[2]];
      const far = Math.hypot(reach[0], reach[1], reach[2]);
      // A hand further away than the arm is long is drawn where the arm ends.
      const k = Math.min(1, (UPPER_ARM + FOREARM - 1e-3) / (far || 1));
      const palm = [
        shoulder[0] + reach[0] * k,
        shoulder[1] + reach[1] * k,
        shoulder[2] + reach[2] * k,
      ];
      const elbow = solveElbow(shoulder, palm, pole);
      props.push(segment(shoulder, elbow, 0.046), segment(elbow, palm, 0.038));
      if (joints && hand.joints) {
        // An empty hand: the palm, then a bone to each joint from the one before it, and a ball
        // at the joint, as thick as the hand is there. The bones are a little thinner than the
        // balls, so that the two surfaces do not lie in each other.
        const radii = hand.joints.radii;
        props.push({ mesh: this.palm, model: pose.toMat4(joints[0]) });
        for (let i = 1; i < joints.length; i++) {
          const r = radii[i];
          props.push(segment(joints[JOINT_PARENT[i]].p, joints[i].p, 0.88 * r, this.bone), {
            mesh: this.joint,
            model: m4.fromRotationTranslationScale(joints[i].q, joints[i].p, [r, r, r]),
          });
        }
      } else {
        props.push(
          { mesh: this.hand, model: pose.toMat4(hand.worldFromGrip) },
          { mesh: this.controllerHandle, model: pose.toMat4(hand.worldFromGrip) },
          { mesh: this.controllerFront, model: pose.toMat4(hand.worldFromRay) },
        );
      }
    }
    return props;
  }

  dispose(): void {
    for (const mesh of [
      this.head,
      this.body,
      this.limb,
      this.hand,
      this.controllerHandle,
      this.controllerFront,
      this.bone,
      this.joint,
      this.palm,
    ]) {
      mesh.dispose();
    }
  }
}
