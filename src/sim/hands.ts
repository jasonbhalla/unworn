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
 */

import { Rng, pose, quat, v3 } from '../math/index.js';
import type { Pose, Vec3Like } from '../math/index.js';
import { gazeAngles, type Wearer } from './wearer.js';

export type Handedness = 'left' | 'right';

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
  /** Hold the controller in front of the body, pointing ahead. */
  | { type: 'ready'; seconds?: number }
  /** Aim the controller's ray at a point in the world, and keep it there. */
  | { type: 'pointAt'; target: Vec3Like; seconds?: number }
  /** Bring the palm to a point in the world, as far as the arm reaches. */
  | { type: 'reachTo'; target: Vec3Like; seconds?: number }
  /**
   * Lay the controller's ray along a line in the world, and keep it there: the controller is held
   * out on the line, pointing the way the line goes, as when aiming down a sight. With the line of
   * sight of an eye, the ray then meets whatever that eye sees along it, however far away.
   */
  | { type: 'aimAlong'; origin: Vec3Like; direction: Vec3Like; seconds?: number }
  /** Push a control and hold it (`value` 1 if not given). */
  | { type: 'press'; button: ControllerButton; value?: number }
  | { type: 'release'; button: ControllerButton }
  /** Push a control, hold it for a moment, and let go. The trigger if not given. */
  | { type: 'click'; button?: ControllerButton; holdSeconds?: number }
  /** Tilt the thumbstick: x right, y back (as gamepads report it), each −1 to 1. */
  | { type: 'stick'; x: number; y: number }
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
}

export interface HandsConfig {
  seed: number;
  /** 0 to 1: how much tremor and drift the hands have. */
  restlessness: number;
  /** Shoulder to palm with the arm straight, m. */
  armLength: number;
  /** The grip frame in the ray frame: how the handle sits behind the pointing direction. */
  rayFromGrip: Pose;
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

type Aim =
  | { kind: 'rest' }
  | { kind: 'ready' }
  | { kind: 'point'; target: Vec3Like; follow: Vec3Like | null; velocity: [number, number, number] }
  | { kind: 'reach'; target: Vec3Like }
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
    pose.copy(this.goal(), this.current);
    this.compose(0);
    this.push();
  }

  get side(): number {
    return this.name === 'left' ? -1 : 1;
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
    return this.queue.length > 0 || this.hold > 0 || this.moveElapsed < this.moveSeconds;
  }

  private worldFromTorso(): Pose {
    const s = this.wearer.stance;
    return pose.pose([s.x, 0, s.z], quat.fromYawPitchRoll(s.torsoYaw, 0, 0));
  }

  /** Where the aim wants the ray to be, in the torso frame, given where the body is now. */
  private goal(): Pose {
    const h = this.wearer.stance.eyeHeight;
    const side = this.side;
    const aim = this.aim;
    if (aim.kind === 'rest') {
      return pose.pose([side * 0.25, h - 0.7, -0.05], quat.fromYawPitchRoll(0, -1.0, 0));
    }
    const ready: [number, number, number] = [side * 0.2, h - 0.42, -0.3];
    if (aim.kind === 'ready') return pose.pose(ready, quat.fromYawPitchRoll(0, -0.15, 0));

    if (aim.kind === 'along') {
      const torso = this.worldFromTorso();
      const start = pose.inverseTransformPoint(torso, aim.origin);
      const along = quat.rotateInverse(torso.q, aim.direction);
      const { yaw, pitch } = gazeAngles([0, 0, 0], along);
      const q = quat.fromYawPitchRoll(yaw, pitch, 0);
      // The ray's origin goes to `start + s along`. The palm is behind and below it, and has to
      // stay within the arm's length of the shoulder: that bounds s.
      const grip = quat.rotate(q, this.config.rayFromGrip.p);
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
    const { yaw, pitch } = gazeAngles(shoulder, palm);
    const q = quat.fromYawPitchRoll(yaw, pitch, 0);
    // The ray's origin sits ahead of the palm.
    const origin = v3.sub(palm, quat.rotate(q, this.config.rayFromGrip.p));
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
        return this.startMove({ kind: 'reach', target: v3.clone(action.target) }, action.seconds);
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
        this.buttonTargets[action.button] = Math.min(1, Math.max(0, action.value ?? 1));
        this.hold = BUTTON_TRAVEL_S;
        return;
      case 'release':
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
      case 'stick':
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
    pose.compose(this.worldFromRay, this.config.rayFromGrip, this.worldFromGrip);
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

  /** The grip pose that goes with a ray pose. */
  gripFromRayPose(worldFromRay: Pose, out: Pose = pose.identity()): Pose {
    return pose.compose(worldFromRay, this.config.rayFromGrip, out);
  }
}
