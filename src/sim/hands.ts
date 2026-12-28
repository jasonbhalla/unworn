/**
 * The wearer's hands, and the controllers they hold.
 *
 * This is the truth about the hands, as `Wearer` is the truth about the head:
 * where each controller really is at every millisecond, and what its buttons
 * are doing. The headset does not read it directly; its controller tracking
 * does, with whatever delay and error that tracking has.
 *
 * Each hand is posed in the frame of the torso, so the hands come along when
 * the wearer walks or turns. A hand is at rest by the side, held ready in
 * front, aimed at a point in the world, or reaching to one; it moves between
 * these along minimum-jerk paths, as arms do, with a little tremor on top.
 *
 * Two frames per controller, following WebXR and OpenXR:
 *   - the ray (aim) frame: origin at the front of the controller, −Z along the
 *     direction it points;
 *   - the grip frame: origin in the palm, −Z along the handle toward the thumb,
 *     +X out of the back of the right hand (and into the back of the left).
 * They are rigidly attached: a controller's handle is tilted back from the
 * direction it points.
 *
 * A hand either holds a controller or is empty. An empty hand has the same two
 * frames, placed on the hand itself (`pointingRay` and `palmGrip` in
 * `hand-model.ts`), so everything that moves an arm works for it too; and it
 * takes shapes: open, relaxed, a pinch of thumb and index finger, pointing, a
 * fist. It goes from one shape to the next smoothly, as the arm moves. The
 * joints of both kinds of hand can be read: a hand round a controller is a
 * fist.
 *
 * An empty hand that is held ready, or that points, is held up in front of the
 * face where the headset's cameras see it, as a person does who uses their
 * hands as input; a controller is held lower, where it is comfortable.
 */

import { Rng, pose, quat, v3 } from '../math/index.js';
import type { Pose, Quat, Vec3, Vec3Like } from '../math/index.js';
import {
  HAND_ANGLE_COUNT,
  HAND_JOINT_RADII,
  handJoints,
  jointPoses,
  palmGrip,
  pointingRay,
  shapeAngles,
  type HandShape,
} from './hand-model.js';
import { NECK_TO_EYES_FORWARD, NECK_TO_EYES_UP, gazeAngles, type Wearer } from './wearer.js';

export type Handedness = 'left' | 'right';
/** What a hand has in it. */
export type Holding = 'controller' | 'nothing';

/** The controls on a controller, in the order of WebXR's `xr-standard` gamepad buttons. */
export const CONTROLLER_BUTTONS = [
  'trigger',
  'squeeze',
  'touchpad',
  'thumbstick',
  'a',
  'b',
] as const;
export type ControllerButton = (typeof CONTROLLER_BUTTONS)[number];

export interface ButtonState {
  /** How far the control is pushed, 0 to 1. */
  value: number;
  pressed: boolean;
  touched: boolean;
}

export type HandAction =
  /** Let the hand hang by the side. */
  | { type: 'rest'; seconds?: number }
  /** Hold the controller in front of the body, pointing ahead; an empty hand, up where the headset sees it. */
  | { type: 'ready'; seconds?: number }
  /** Aim the controller's ray (or an empty hand's) at a point in the world, and keep it there. */
  | { type: 'pointAt'; target: Vec3Like; seconds?: number }
  /**
   * Bring the palm to a point in the world, as far as the arm reaches. A controller ends up
   * pointing along the arm; an empty hand keeps pointing the way it did, and only moves.
   */
  | { type: 'reachTo'; target: Vec3Like; seconds?: number }
  /**
   * Lay the controller's ray along a line in the world, and keep it there: the controller is held
   * out on the line, pointing the way the line goes, as when aiming down a sight. With the line of
   * sight of an eye, the ray then meets whatever that eye sees along it, however far away.
   */
  | { type: 'aimAlong'; origin: Vec3Like; direction: Vec3Like; seconds?: number }
  /**
   * Push a control and hold it (`value` 1 if not given). An empty hand has one control, the
   * trigger: it pinches thumb and index finger together and holds them.
   */
  | { type: 'press'; button: ControllerButton; value?: number }
  /** Let go of a control. An empty hand opens its pinch, to the shape it had before. */
  | { type: 'release'; button: ControllerButton }
  /** Push a control, hold it for a moment, and let go. The trigger if not given. */
  | { type: 'click'; button?: ControllerButton; holdSeconds?: number }
  /** Tilt the thumbstick: x right, y back (as gamepads report it), each −1 to 1. */
  | { type: 'stick'; x: number; y: number }
  /** Give an empty hand a shape. Nothing happens to a hand that holds a controller. */
  | { type: 'shape'; shape: HandShape; seconds?: number }
  | { type: 'wait'; seconds: number };

/** The true state of one controller at the current step. */
export interface ControllerState {
  hand: Handedness;
  tNs: number;
  worldFromRay: Pose;
  worldFromGrip: Pose;
  buttons: Record<ControllerButton, ButtonState>;
  /** Thumbstick tilt: x right, y back, each −1 to 1. */
  stick: [number, number];
  /** What the hand has in it. With nothing, the ray and the grip are the hand's own. */
  holding: Holding;
  /** The shape the hand has, or is on its way to. A hand round a controller is a fist. */
  shape: HandShape;
}

/** The true joints of one hand at the current step. */
export interface HandJoints {
  hand: Handedness;
  tNs: number;
  /** The 25 joints of `HAND_JOINT_NAMES`, each with the frame the WebXR Hand Input Module gives it. */
  worldFromJoint: readonly Pose[];
  /** The radius of the hand at each joint, m. */
  radii: readonly number[];
}

export interface HandsConfig {
  seed: number;
  /** 0 to 1: how much tremor and drift the hands have. */
  restlessness: number;
  /** Shoulder to palm with the arm straight, m. */
  armLength: number;
  /** The grip frame in the ray frame: how the handle sits behind the pointing direction. */
  rayFromGrip: Pose;
  /** What the hands have in them to begin with. */
  holding: Holding;
}

/** A handle tilted 60° back from the pointing direction, the palm 5 cm behind the tip and 3 cm below. */
export const defaultRayFromGrip: Pose = pose.pose(
  [0, -0.03, 0.05],
  quat.fromAxisAngle([1, 0, 0], Math.PI / 3),
);

/** Where a shoulder is in the torso frame (on the floor under the head, −Z ahead), for a given eye height. */
export function shoulderInTorso(hand: Handedness, eyeHeight: number): [number, number, number] {
  return [(hand === 'left' ? -1 : 1) * 0.2, eyeHeight - 0.2, 0.09];
}

const STEP_NS = 1_000_000;
const STEP_S = 1e-3;
const HISTORY = 128;
/** Seconds for a control to travel its whole range. */
const BUTTON_TRAVEL_S = 0.05;
/** Natural frequency of the spring with which a hand follows a target moved while it points, rad/s. */
const FOLLOW_RATE = 25;
/** How far along a line the controller is held when its ray is laid on it, m, if the arm allows. */
const SIGHT_DISTANCE = 0.4;
/**
 * Where an empty right hand is held up, from between the eyes, in the head's
 * frame, m: 0.46 m away, 20° below the middle of the view and 15° to the
 * hand's own side. Chosen so that the whole hand is inside the pictures of the
 * forward-facing tracking cameras of the built-in devices, with room to spare.
 */
const HELD_UP: readonly [number, number, number] = [0.11, -0.15, -0.42];
/** An empty hand is turned about the way it points, thumb side up, by this much, rad. */
const EMPTY_HAND_ROLL = (30 * Math.PI) / 180;
/** A shape takes this long to change, s, and this much longer for each radian its joints turn. */
const SHAPE_S = 0.08;
const SHAPE_S_PER_RAD = 0.15;

/** The frames of an empty hand, which do not depend on its shape. */
function emptyHandFrames(hand: Handedness) {
  const joints = handJoints(hand, shapeAngles('open'));
  const wristFromRay = pointingRay(joints);
  const wristFromGrip = palmGrip(joints, hand);
  return {
    rayFromGrip: pose.compose(pose.inverse(wristFromRay), wristFromGrip),
    gripFromWrist: pose.inverse(wristFromGrip),
    // Thumb side up: the thumb is on the −X side of a right hand that points along −Z.
    roll: quat.fromAxisAngle([0, 0, 1], (hand === 'right' ? -1 : 1) * EMPTY_HAND_ROLL),
  };
}

type Aim =
  | { kind: 'rest' }
  | { kind: 'ready' }
  | { kind: 'point'; target: Vec3Like; follow: Vec3Like | null; velocity: [number, number, number] }
  | { kind: 'reach'; target: Vec3Like; keep: Quat | null }
  | { kind: 'along'; origin: Vec3Like; direction: Vec3Like };

interface Sine {
  amplitude: number;
  omega: number;
  phase: number;
}

function sines(rng: Rng, count: number, amplitude: number, hzLo: number, hzHi: number): Sine[] {
  return Array.from({ length: count }, () => ({
    amplitude: (amplitude / Math.sqrt(count)) * rng.range(0.6, 1.4),
    omega: 2 * Math.PI * rng.range(hzLo, hzHi),
    phase: rng.range(0, 2 * Math.PI),
  }));
}

function evalSines(list: Sine[], t: number): number {
  let s = 0;
  for (const k of list) s += k.amplitude * Math.sin(k.omega * t + k.phase);
  return s;
}

/** Minimum-jerk profile on [0, 1]. */
function minimumJerk(t: number): number {
  const x = Math.min(1, Math.max(0, t));
  return x * x * x * (10 - 15 * x + 6 * x * x);
}

class Hand {
  readonly buttons: Record<ControllerButton, ButtonState>;
  private readonly buttonTargets: Record<ControllerButton, number>;
  readonly stick: [number, number] = [0, 0];
  private readonly stickTarget: [number, number] = [0, 0];

  private aim: Aim = { kind: 'rest' };
  /** The ray pose in the torso frame, before tremor. */
  private readonly current: Pose = pose.identity();
  private readonly from: Pose = pose.identity();
  private moveElapsed = 0;
  private moveSeconds = 0;

  private queue: HandAction[] = [];
  /** Seconds left before the next queued action may start. */
  private hold = 0;

  readonly worldFromRay: Pose = pose.identity();
  readonly worldFromGrip: Pose = pose.identity();

  holding: Holding;
  /** The shape the hand has or is on its way to, and the one a pinch opens to again. */
  shape: HandShape;
  private beforePinch: HandShape = 'relaxed';
  private readonly angles = new Float64Array(HAND_ANGLE_COUNT);
  private readonly anglesFrom = new Float64Array(HAND_ANGLE_COUNT);
  private readonly anglesTo = new Float64Array(HAND_ANGLE_COUNT);
  private shapeElapsed = 0;
  private shapeSeconds = 0;
  private readonly empty: ReturnType<typeof emptyHandFrames>;
  private readonly wristFromJoint = jointPoses();
  private readonly joints = jointPoses();
  /** False when the joints have to be worked out again before they are read. */
  private jointsFresh = false;

  private readonly historyP = new Float64Array(HISTORY * 3);
  private readonly historyQ = new Float64Array(HISTORY * 4);
  private historyCount = 0;

  private readonly tremorPos: Sine[][];
  private readonly tremorRot: Sine[][];

  constructor(
    readonly name: Handedness,
    private readonly wearer: Wearer,
    private readonly config: HandsConfig,
    rng: Rng,
  ) {
    const state = () => ({ value: 0, pressed: false, touched: false });
    this.buttons = Object.fromEntries(CONTROLLER_BUTTONS.map((b) => [b, state()])) as Record<
      ControllerButton,
      ButtonState
    >;
    this.buttonTargets = Object.fromEntries(CONTROLLER_BUTTONS.map((b) => [b, 0])) as Record<
      ControllerButton,
      number
    >;
    // Drift of a held hand: a millimetre or two below 1.5 Hz. Physiological
    // tremor: a fraction of a millimetre near 8 to 12 Hz.
    const deg = Math.PI / 180;
    this.tremorPos = [0, 1, 2].map(() => [
      ...sines(rng, 3, 0.0015, 0.3, 1.5),
      ...sines(rng, 2, 0.00025, 8, 12),
    ]);
    this.tremorRot = [0, 1, 2].map(() => [
      ...sines(rng, 3, 0.4 * deg, 0.3, 1.5),
      ...sines(rng, 2, 0.04 * deg, 8, 12),
    ]);
    this.empty = emptyHandFrames(name);
    this.holding = config.holding;
    this.shape = config.holding === 'controller' ? 'fist' : 'relaxed';
    shapeAngles(this.shape, this.angles);
    pose.copy(this.goal(), this.current);
    this.compose(0);
    this.push();
  }

  get side(): number {
    return this.name === 'left' ? -1 : 1;
  }

  /** The grip in the ray's frame: of the controller, or of the empty hand. */
  private rayFromGrip(): Pose {
    return this.holding === 'controller' ? this.config.rayFromGrip : this.empty.rayFromGrip;
  }

  /** Take a controller or put it down. The palm stays where it is, and the arm then finds its place. */
  setHolding(holding: Holding): void {
    if (holding === this.holding) return;
    // The ray is measured from another place now: keep the palm, not the ray.
    const torsoFromGrip = pose.compose(this.current, this.rayFromGrip());
    this.holding = holding;
    pose.compose(torsoFromGrip, pose.inverse(this.rayFromGrip()), this.current);
    // What was held on the controller is let go with it.
    for (const name of CONTROLLER_BUTTONS) {
      this.buttonTargets[name] = 0;
      Object.assign(this.buttons[name], { value: 0, pressed: false, touched: false });
    }
    this.stickTarget[0] = this.stickTarget[1] = 0;
    this.stick[0] = this.stick[1] = 0;
    this.setShape(holding === 'controller' ? 'fist' : 'relaxed', undefined);
    this.startMove(this.aim, undefined);
  }

  private setShape(shape: HandShape, seconds: number | undefined): void {
    if (shape === 'pinch' && this.shape !== 'pinch') this.beforePinch = this.shape;
    this.shape = shape;
    this.anglesFrom.set(this.angles);
    shapeAngles(shape, this.anglesTo);
    let far = 0;
    for (let i = 0; i < HAND_ANGLE_COUNT; i++) {
      far = Math.max(far, Math.abs(this.anglesTo[i] - this.anglesFrom[i]));
    }
    this.shapeSeconds = Math.max(0, seconds ?? (far > 0 ? SHAPE_S + SHAPE_S_PER_RAD * far : 0));
    this.shapeElapsed = 0;
    if (this.shapeSeconds === 0) this.angles.set(this.anglesTo);
    this.jointsFresh = false;
    this.hold = Math.max(this.hold, this.shapeSeconds);
  }

  /** The true joints in the world, for the pose and the shape of this step. */
  worldFromJoint(): readonly Pose[] {
    if (!this.jointsFresh) {
      handJoints(this.name, this.angles, this.wristFromJoint);
      const worldFromWrist = pose.compose(this.worldFromGrip, this.empty.gripFromWrist);
      for (let i = 0; i < this.joints.length; i++) {
        pose.compose(worldFromWrist, this.wristFromJoint[i], this.joints[i]);
      }
      this.jointsFresh = true;
    }
    return this.joints;
  }

  enqueue(actions: HandAction[]): void {
    this.queue.push(...actions);
  }

  clear(): void {
    this.queue = [];
    this.hold = 0;
  }

  /** Point at `target` from now on. A hand that already points follows it there smoothly. */
  aimAt(target: Vec3Like): void {
    if (this.aim.kind === 'point') this.aim.follow = v3.clone(target);
    else {
      this.startMove(
        { kind: 'point', target: v3.clone(target), follow: null, velocity: [0, 0, 0] },
        undefined,
      );
    }
  }

  get busy(): boolean {
    return (
      this.queue.length > 0 ||
      this.hold > 0 ||
      this.moveElapsed < this.moveSeconds ||
      this.shapeElapsed < this.shapeSeconds
    );
  }

  private worldFromTorso(): Pose {
    const s = this.wearer.stance;
    return pose.pose([s.x, 0, s.z], quat.fromYawPitchRoll(s.torsoYaw, 0, 0));
  }

  /**
   * Where an empty hand is held up, in the torso frame: in front of the face and below the middle
   * of the view, wherever the head is turned, so that the headset's cameras see it.
   */
  private heldUp(): Vec3 {
    const s = this.wearer.stance;
    // Where the head is turned on purpose: the hand does not follow its sway.
    const head = quat.fromYawPitchRoll(s.yaw, s.pitch, 0);
    const fromNeck = quat.rotate(head, [
      this.side * HELD_UP[0],
      NECK_TO_EYES_UP + HELD_UP[1],
      -NECK_TO_EYES_FORWARD + HELD_UP[2],
    ]);
    const world = [
      s.x + fromNeck[0],
      s.eyeHeight - NECK_TO_EYES_UP + fromNeck[1],
      s.z + fromNeck[2],
    ];
    return pose.inverseTransformPoint(this.worldFromTorso(), world);
  }

  /** The ray pose at `origin` turned by `q`, brought nearer if the palm would be beyond the arm's reach. */
  private withinReach(origin: Vec3Like, q: Quat): Pose {
    const grip = quat.rotate(q, this.rayFromGrip().p);
    const shoulder = shoulderInTorso(this.name, this.wearer.stance.eyeHeight);
    const arm = v3.sub(v3.add(origin, grip), shoulder);
    const length = v3.length(arm);
    if (length <= this.config.armLength) return pose.pose(origin, q);
    const palm = v3.addScaled(shoulder, arm, this.config.armLength / length);
    return pose.pose(v3.sub(palm, grip), q);
  }

  /** Where the aim wants the ray to be, in the torso frame, given where the body is now. */
  private goal(): Pose {
    const goal = this.aimed();
    // An empty hand is not held flat: its thumb side is turned up a little, whatever it does.
    // (One that reaches keeps the turn it had, which has this in it already.)
    const kept = this.aim.kind === 'reach' && this.aim.keep;
    if (this.holding === 'nothing' && !kept) quat.mul(goal.q, this.empty.roll, goal.q);
    return goal;
  }

  private aimed(): Pose {
    const h = this.wearer.stance.eyeHeight;
    const side = this.side;
    const aim = this.aim;
    const empty = this.holding === 'nothing';
    const rayFromGrip = this.rayFromGrip();
    if (aim.kind === 'rest') {
      return pose.pose([side * 0.25, h - 0.7, -0.05], quat.fromYawPitchRoll(0, -1.0, 0));
    }
    const ready: [number, number, number] = [side * 0.2, h - 0.42, -0.3];
    if (aim.kind === 'ready') {
      if (!empty) return pose.pose(ready, quat.fromYawPitchRoll(0, -0.15, 0));
      // Held up, pointing the way the head faces.
      const s = this.wearer.stance;
      return this.withinReach(this.heldUp(), quat.fromYawPitchRoll(s.yaw - s.torsoYaw, s.pitch, 0));
    }

    if (aim.kind === 'along') {
      const torso = this.worldFromTorso();
      const start = pose.inverseTransformPoint(torso, aim.origin);
      const along = quat.rotateInverse(torso.q, aim.direction);
      const { yaw, pitch } = gazeAngles([0, 0, 0], along);
      const q = quat.fromYawPitchRoll(yaw, pitch, 0);
      // The ray's origin goes to `start + s along`. The palm is behind and below it, and has to
      // stay within the arm's length of the shoulder: that bounds s.
      const grip = quat.rotate(empty ? quat.mul(q, this.empty.roll) : q, rayFromGrip.p);
      const shoulder = shoulderInTorso(this.name, h);
      const fromShoulder = v3.sub(v3.add(start, grip), shoulder);
      const nearest = -v3.dot(fromShoulder, along);
      const miss2 = v3.dot(fromShoulder, fromShoulder) - nearest * nearest;
      const reach = this.config.armLength;
      if (miss2 > reach * reach) {
        // The line passes out of reach: the arm stretches toward it, pointing the way it goes.
        const toLine = v3.addScaled(fromShoulder, along, nearest);
        const palm = v3.addScaled(shoulder, toLine, reach / Math.sqrt(miss2));
        return pose.pose(v3.sub(palm, grip), q);
      }
      const half = Math.sqrt(reach * reach - miss2);
      const s = Math.min(nearest + half, Math.max(nearest - half, SIGHT_DISTANCE));
      return pose.pose(v3.addScaled(start, along, s), q);
    }

    const target = pose.inverseTransformPoint(this.worldFromTorso(), aim.target);
    if (aim.kind === 'point') {
      if (empty) {
        const origin = this.heldUp();
        const { yaw, pitch } = gazeAngles(origin, target);
        const q = quat.fromYawPitchRoll(yaw, pitch, 0);
        const held = this.withinReach(origin, quat.mul(q, this.empty.roll));
        // Brought nearer, it is turned again to what it points at.
        const again = gazeAngles(held.p, target);
        return pose.pose(held.p, quat.fromYawPitchRoll(again.yaw, again.pitch, 0));
      }
      // The hand leans a little toward what it points at.
      const dx = target[0] - ready[0],
        dz = target[2] - ready[2];
      const d = Math.hypot(dx, dz) || 1;
      const origin: [number, number, number] = [
        ready[0] + (0.07 * dx) / d,
        ready[1],
        ready[2] + (0.07 * dz) / d,
      ];
      const { yaw, pitch } = gazeAngles(origin, target);
      return pose.pose(origin, quat.fromYawPitchRoll(yaw, pitch, 0));
    }
    // Reach: the palm goes to the target, as far as the arm allows, pointing along the arm.
    const shoulder = shoulderInTorso(this.name, h);
    const arm = v3.sub(target, shoulder);
    const length = v3.length(arm);
    if (length > this.config.armLength) v3.scale(arm, this.config.armLength / length, arm);
    const palm = v3.add(shoulder, arm);
    if (empty && aim.keep) {
      return pose.pose(v3.sub(palm, quat.rotate(aim.keep, rayFromGrip.p)), aim.keep);
    }
    const { yaw, pitch } = gazeAngles(shoulder, palm);
    const q = quat.fromYawPitchRoll(yaw, pitch, 0);
    // The ray's origin sits ahead of the palm.
    const turned = empty ? quat.mul(q, this.empty.roll) : q;
    const origin = v3.sub(palm, quat.rotate(turned, rayFromGrip.p));
    return pose.pose(origin, q);
  }

  private startMove(aim: Aim, seconds: number | undefined): void {
    this.aim = aim;
    pose.copy(this.current, this.from);
    const goal = this.goal();
    const far = v3.distance(this.from.p, goal.p);
    const turn = quat.angleBetween(this.from.q, goal.q);
    this.moveSeconds = seconds ?? Math.min(1.2, Math.max(0.25, 0.25 + 0.9 * far + 0.2 * turn));
    this.moveElapsed = 0;
    this.hold = this.moveSeconds;
  }

  private begin(action: HandAction): void {
    switch (action.type) {
      case 'rest':
        return this.startMove({ kind: 'rest' }, action.seconds);
      case 'ready':
        return this.startMove({ kind: 'ready' }, action.seconds);
      case 'pointAt':
        return this.startMove(
          { kind: 'point', target: v3.clone(action.target), follow: null, velocity: [0, 0, 0] },
          action.seconds,
        );
      case 'reachTo':
        return this.startMove(
          {
            kind: 'reach',
            target: v3.clone(action.target),
            keep: this.holding === 'nothing' ? quat.clone(this.current.q) : null,
          },
          action.seconds,
        );
      case 'aimAlong':
        return this.startMove(
          {
            kind: 'along',
            origin: v3.clone(action.origin),
            direction: v3.normalize(action.direction),
          },
          action.seconds,
        );
      case 'press':
        if (this.holding === 'nothing') {
          // The one control of an empty hand: thumb and index finger together.
          if (action.button === 'trigger') this.setShape('pinch', undefined);
          return;
        }
        this.buttonTargets[action.button] = Math.min(1, Math.max(0, action.value ?? 1));
        this.hold = BUTTON_TRAVEL_S;
        return;
      case 'release':
        if (this.holding === 'nothing') {
          if (action.button === 'trigger' && this.shape === 'pinch') {
            this.setShape(this.beforePinch, undefined);
          }
          return;
        }
        this.buttonTargets[action.button] = 0;
        this.hold = BUTTON_TRAVEL_S;
        return;
      case 'click': {
        const button = action.button ?? 'trigger';
        // A click is the same as these three, so that it is timed the same way.
        this.queue.unshift(
          { type: 'press', button },
          { type: 'wait', seconds: action.holdSeconds ?? 0.1 },
          { type: 'release', button },
        );
        return;
      }
      case 'shape':
        if (this.holding === 'nothing') this.setShape(action.shape, action.seconds);
        return;
      case 'stick':
        if (this.holding === 'nothing') return;
        this.stickTarget[0] = Math.min(1, Math.max(-1, action.x));
        this.stickTarget[1] = Math.min(1, Math.max(-1, action.y));
        this.hold = BUTTON_TRAVEL_S;
        return;
      case 'wait':
        this.hold = Math.max(0, action.seconds);
        return;
    }
  }

  /** Advance one millisecond, ending at time `t` seconds. */
  step(t: number): void {
    // Start the next action when the one before has had its time.
    while (this.hold <= 0 && this.queue.length > 0) this.begin(this.queue.shift()!);
    this.hold = Math.max(0, this.hold - STEP_S);

    // A target moved by hand (the pointer of someone driving the wearer) is followed through a
    // critically damped spring, so the hand turns toward it without a jump in speed.
    if (this.aim.kind === 'point' && this.aim.follow) {
      const { follow, velocity } = this.aim;
      const target = this.aim.target as number[];
      const w = FOLLOW_RATE;
      for (let i = 0; i < 3; i++) {
        velocity[i] += (w * w * (follow[i] - target[i]) - 2 * w * velocity[i]) * STEP_S;
        target[i] += velocity[i] * STEP_S;
      }
    }
    const goal = this.goal();
    if (this.moveElapsed < this.moveSeconds) {
      this.moveElapsed = Math.min(this.moveSeconds, this.moveElapsed + STEP_S);
      pose.interpolate(
        this.from,
        goal,
        minimumJerk(this.moveElapsed / this.moveSeconds),
        this.current,
      );
    } else {
      pose.copy(goal, this.current);
    }

    if (this.shapeElapsed < this.shapeSeconds) {
      this.shapeElapsed = Math.min(this.shapeSeconds, this.shapeElapsed + STEP_S);
      const u = minimumJerk(this.shapeElapsed / this.shapeSeconds);
      for (let i = 0; i < HAND_ANGLE_COUNT; i++) {
        this.angles[i] = this.anglesFrom[i] + (this.anglesTo[i] - this.anglesFrom[i]) * u;
      }
    }

    const travel = STEP_S / BUTTON_TRAVEL_S;
    for (const name of CONTROLLER_BUTTONS) {
      const b = this.buttons[name];
      const target = this.buttonTargets[name];
      b.value += Math.min(travel, Math.max(-travel, target - b.value));
      // Pressed past the middle of the travel, with a little hysteresis; touched whenever a finger is on it.
      if (b.value > 0.55) b.pressed = true;
      else if (b.value < 0.45) b.pressed = false;
      b.touched = b.value > 0.001 || target > 0;
    }
    for (let i = 0; i < 2; i++) {
      this.stick[i] += Math.min(travel, Math.max(-travel, this.stickTarget[i] - this.stick[i]));
    }

    this.compose(t);
    this.push();
  }

  /** The world poses for the current torso-frame pose at time t, with tremor. */
  private compose(t: number): void {
    const r = this.config.restlessness;
    const jitter = pose.pose(
      [
        r * evalSines(this.tremorPos[0], t),
        r * evalSines(this.tremorPos[1], t),
        r * evalSines(this.tremorPos[2], t),
      ],
      quat.fromRotVec([
        r * evalSines(this.tremorRot[0], t),
        r * evalSines(this.tremorRot[1], t),
        r * evalSines(this.tremorRot[2], t),
      ]),
    );
    const torsoFromRay = pose.pose(
      v3.add(this.current.p, jitter.p),
      quat.mul(this.current.q, jitter.q),
    );
    pose.compose(this.worldFromTorso(), torsoFromRay, this.worldFromRay);
    pose.compose(this.worldFromRay, this.rayFromGrip(), this.worldFromGrip);
    this.jointsFresh = false;
  }

  private push(): void {
    const i = this.historyCount % HISTORY;
    this.historyP.set(this.worldFromRay.p, i * 3);
    this.historyQ.set(this.worldFromRay.q, i * 4);
    this.historyCount++;
  }

  /** The ray pose `stepsBack` whole steps ago, interpolated toward the next by `u`. */
  rayPoseBack(stepsBack: number, u: number, out: Pose): Pose {
    const n = this.historyCount;
    const back = Math.min(Math.max(0, stepsBack), Math.min(n, HISTORY) - 1);
    const i0 = (n - 1 - back + HISTORY * 2) % HISTORY;
    const i1 = back > 0 ? (i0 + 1) % HISTORY : i0;
    for (let k = 0; k < 3; k++) {
      out.p[k] = this.historyP[i0 * 3 + k] * (1 - u) + this.historyP[i1 * 3 + k] * u;
    }
    quat.slerp(
      this.historyQ.subarray(i0 * 4, i0 * 4 + 4),
      this.historyQ.subarray(i1 * 4, i1 * 4 + 4),
      u,
      out.q,
    );
    return out;
  }
}

/** Both hands of a wearer. Advance it together with the wearer. */
export class Hands {
  readonly config: HandsConfig;
  private readonly left: Hand;
  private readonly right: Hand;
  private stepIndex = 0;

  constructor(
    private readonly wearer: Wearer,
    config: Partial<HandsConfig> = {},
  ) {
    this.config = {
      seed: 1,
      restlessness: wearer.config.restlessness,
      armLength: 0.62,
      rayFromGrip: defaultRayFromGrip,
      holding: 'controller',
      ...config,
    };
    const rng = new Rng(this.config.seed).fork('hands');
    this.left = new Hand('left', wearer, this.config, rng.fork('left'));
    this.right = new Hand('right', wearer, this.config, rng.fork('right'));
  }

  private hand(name: Handedness): Hand {
    return name === 'left' ? this.left : this.right;
  }

  /** Queue actions for one hand. Each hand runs its own queue, one action after another. */
  enqueue(hand: Handedness, ...actions: HandAction[]): void {
    this.hand(hand).enqueue(actions);
  }

  /**
   * Point a controller at a point in the world, starting now, without waiting
   * for queued actions. Call it as often as the point moves (for example with
   * every movement of a mouse): a hand that is already pointing follows smoothly.
   */
  aimAt(hand: Handedness, target: Vec3Like): void {
    this.hand(hand).aimAt(target);
  }

  /**
   * Give a hand a controller, or take it away. With nothing in it, the hand's ray and grip are
   * its own, it takes shapes, and its one control is a pinch.
   */
  setHolding(hand: Handedness, holding: Holding): void {
    this.hand(hand).setHolding(holding);
  }

  /** The true joints of one hand now. The poses are live objects: copy them to keep them. */
  joints(hand: Handedness): HandJoints {
    return {
      hand,
      tNs: this.tNs,
      worldFromJoint: this.hand(hand).worldFromJoint(),
      radii: HAND_JOINT_RADII,
    };
  }

  /** Drop queued actions (of one hand, or both). Motion under way finishes; held controls stay held. */
  clearActions(hand?: Handedness): void {
    if (!hand || hand === 'left') this.left.clear();
    if (!hand || hand === 'right') this.right.clear();
  }

  /** True while either hand has something left to do. */
  get busy(): boolean {
    return this.left.busy || this.right.busy;
  }

  get tNs(): number {
    return this.stepIndex * STEP_NS;
  }

  /** Advance to `tNs` (rounded down to a whole millisecond). Call after the wearer has advanced. */
  advanceTo(tNs: number): void {
    const target = Math.floor(tNs / STEP_NS);
    while (this.stepIndex < target) {
      this.stepIndex++;
      const t = this.stepIndex * STEP_S;
      this.left.step(t);
      this.right.step(t);
    }
  }

  /** The true state of one controller now. The poses are live objects: copy them to keep them. */
  state(hand: Handedness): ControllerState {
    const h = this.hand(hand);
    return {
      hand,
      tNs: this.tNs,
      worldFromRay: h.worldFromRay,
      worldFromGrip: h.worldFromGrip,
      buttons: h.buttons,
      stick: h.stick,
      holding: h.holding,
      shape: h.shape,
    };
  }

  /**
   * The true pose of a controller's ray at a time within the last tenth of a
   * second, interpolated between steps. Later times give the newest pose.
   */
  rayPoseAt(hand: Handedness, tNs: number, out: Pose = pose.identity()): Pose {
    const behind = Math.max(0, this.tNs - tNs) / STEP_NS;
    const back = Math.ceil(behind);
    return this.hand(hand).rayPoseBack(back, back - behind, out);
  }

  /** The grip pose that goes with a ray pose, for a hand that holds a controller. */
  gripFromRayPose(worldFromRay: Pose, out: Pose = pose.identity()): Pose {
    return pose.compose(worldFromRay, this.config.rayFromGrip, out);
  }
}
