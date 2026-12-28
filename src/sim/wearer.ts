/**
 * The person wearing the headset: the true motion of the head.
 *
 * Everything the headset has to cope with starts here. The wearer stands,
 * walks and looks around a room, with the small motions a real head always
 * has: postural sway, the bob of each step, a slight tremor. The head turns
 * about the top of the neck, not about the eyes, so turning it also carries
 * the eyes (and the headset) sideways, as on a person. The model is kinematic
 * and smooth, with accelerations a person can make: the true velocity,
 * acceleration and angular velocity are what the simulated inertial sensor
 * measures, so a jump in any of them would be a blow to the headset.
 *
 * It is driven either live (walk and look commands from a keyboard and mouse)
 * or by a script of actions (walk to a point, fixate on a point, shake the
 * head), which is how tests and agents move it. Time advances in fixed steps
 * of one millisecond.
 *
 * The eyes turn in the head as well: they look straight ahead unless they are
 * sent to a direction or to a point in the room, which they then keep to as
 * the head moves. Where the eyes look changes nothing about the head, and
 * nothing that is drawn for the wearer; it is there for a headset that follows
 * the eyes.
 */

import { clamp, pose, quat, v3, Rng } from '../math/index.js';
import type { Pose, Vec3, Vec3Like } from '../math/index.js';
import { NS_PER_MS, NS_PER_S } from './clock.js';

const STEP_NS = NS_PER_MS;
const STEP_S = STEP_NS / NS_PER_S;
const HISTORY = 512; // one sample per step: about half a second

/**
 * Where the eyes are from the pivot the head turns about (the joint at the top
 * of the neck), in the head's frame: up and forward, metres. Typical values of
 * the neck models used for headsets that track rotation only.
 */
export const NECK_TO_EYES_UP = 0.075;
export const NECK_TO_EYES_FORWARD = 0.08;

/**
 * How far the eyes turn from straight ahead in the head, radians: to either
 * side, up and down. Chosen, as round numbers for what a person does without
 * strain; beyond them a person turns the head.
 */
export const EYE_RANGE = {
  side: (40 * Math.PI) / 180,
  up: (30 * Math.PI) / 180,
  down: (40 * Math.PI) / 180,
};
/** A jump of the eyes takes this long, s, and this much longer for each radian it covers. Chosen. */
const EYE_JUMP_S = 0.03;
const EYE_JUMP_S_PER_RAD = 0.14;

/** Where the eyes look, in the head: the truth, at one instant. */
export interface EyeGaze {
  /** The line of sight from between the eyes: radians to the left of the head's −Z, and up from it. */
  yaw: number;
  pitch: number;
  /** The point in the room the eyes are kept on, or null when they hold a direction in the head. */
  point: Vec3 | null;
  /** True when the eyes were sent further than they turn, and stopped at the edge of their range. */
  limited: boolean;
}

/** The most the gaze can accelerate, rad/s² (about 5700°/s²: a hard shake of the head). */
const MAX_GAZE_ACCELERATION = 100;
/** Walking toward a wall or furniture, the speed of approach is this much per metre of free space, 1/s. */
const APPROACH_RATE = 2;
/** ... and falls to zero this far from touching, m. */
const CLEARANCE = 0.04;

/** The true state of the head at one instant. */
export interface HeadKinematics {
  tNs: number;
  worldFromHead: Pose;
  /** Velocity of the head origin in the world, m/s. */
  velocity: Vec3;
  /** Acceleration of the head origin in the world, m/s² (gravity not included). */
  acceleration: Vec3;
  /** Angular velocity expressed in the head frame, rad/s. */
  angularVelocity: Vec3;
}

/** An axis-aligned rectangle on the floor that the wearer cannot walk through. */
export interface FloorObstacle {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  /** What it is, as one would say it in a sentence: "the sofa". */
  name?: string;
}

export interface WearerConfig {
  /** Height of the eyes above the floor when standing, m. */
  eyeHeight: number;
  /** Starting position on the floor, [x, z]. */
  position: [number, number];
  /** Starting heading and elevation of the gaze, radians. */
  yaw: number;
  pitch: number;
  /** 0 to 1: how much involuntary motion (sway, tremor, step bob) the head has. */
  restlessness: number;
  /** Top walking speed, m/s. */
  walkSpeed: number;
  /** Room limits and furniture, for keeping the wearer out of walls and tables. */
  bounds?: FloorObstacle;
  obstacles?: FloorObstacle[];
  /** Radius of the wearer's body on the floor, m. */
  bodyRadius: number;
  seed: number;
}

export const defaultWearerConfig: WearerConfig = {
  eyeHeight: 1.62,
  position: [0, 0],
  yaw: 0,
  pitch: 0,
  restlessness: 1,
  walkSpeed: 1.1,
  bodyRadius: 0.22,
  seed: 1,
};

/**
 * One scripted movement. Gaze actions and locomotion actions run in two
 * independent queues, so the wearer can keep looking at something while
 * walking around it.
 */
export type WearerAction =
  | { type: 'wait'; seconds: number }
  /** Turn the gaze to a heading and elevation over a duration. */
  | { type: 'lookTo'; yaw: number; pitch: number; seconds: number }
  /** Turn the gaze by an amount relative to where it is. */
  | { type: 'lookBy'; yaw: number; pitch: number; seconds: number }
  /**
   * Keep the eyes on a point in the world for a duration (Infinity: until replaced). The gaze
   * travels to the point over the first `ease` seconds (0.6 if not given) and follows it after
   * that: with `seconds` shorter than `ease`, the gaze does not arrive.
   */
  | { type: 'fixate'; point: [number, number, number]; seconds: number; ease?: number }
  /** Shake the head (yaw) or nod (pitch): `cycles` oscillations of ±amplitude at `hz`. */
  | { type: 'shake'; axis: 'yaw' | 'pitch'; amplitude: number; hz: number; cycles: number }
  /** Walk in a straight line to a point on the floor. */
  | { type: 'walkTo'; x: number; z: number; speed?: number }
  /** Stand at a height (crouch or stand on tiptoe) reached over a duration. */
  | { type: 'heightTo'; eyeHeight: number; seconds: number };

type GazeAction = Extract<
  WearerAction,
  { type: 'wait' | 'lookTo' | 'lookBy' | 'fixate' | 'shake' }
>;
type MoveAction = Extract<WearerAction, { type: 'wait' | 'walkTo' | 'heightTo' }>;

interface Running<T> {
  action: T;
  elapsed: number;
  /** Values captured when the action began. */
  from: number[];
}

const NECK_TO_EYES: readonly [number, number, number] = [0, NECK_TO_EYES_UP, -NECK_TO_EYES_FORWARD];

/** Minimum-jerk profile on [0, 1]: smooth to the second derivative at both ends. */
function minimumJerk(t: number): number {
  const x = clamp(t, 0, 1);
  return x * x * x * (10 - 15 * x + 6 * x * x);
}

function wrapAngle(a: number): number {
  let x = (a + Math.PI) % (2 * Math.PI);
  if (x < 0) x += 2 * Math.PI;
  return x - Math.PI;
}

interface Sine {
  amplitude: number;
  omega: number;
  phase: number;
}

function makeSines(rng: Rng, count: number, amplitude: number, hzLo: number, hzHi: number): Sine[] {
  const sines: Sine[] = [];
  for (let i = 0; i < count; i++) {
    sines.push({
      amplitude: (amplitude / Math.sqrt(count)) * rng.range(0.6, 1.4),
      omega: 2 * Math.PI * rng.range(hzLo, hzHi),
      phase: rng.range(0, 2 * Math.PI),
    });
  }
  return sines;
}

function evalSines(sines: Sine[], t: number): number {
  let s = 0;
  for (const k of sines) s += k.amplitude * Math.sin(k.omega * t + k.phase);
  return s;
}

export class Wearer {
  readonly config: WearerConfig;

  // Body on the floor.
  private x: number;
  private z: number;
  private vx = 0;
  private vz = 0;
  private ax = 0;
  private az = 0;
  private height: number;
  private heightVel = 0;
  private heightTarget: number;

  // Gaze: the voluntary orientation of the head, spring-driven to its target.
  private yaw: number;
  private pitch: number;
  private yawVel = 0;
  private pitchVel = 0;
  private yawTarget: number;
  private pitchTarget: number;

  // The torso turns after the gaze, slowly: a quick shake of the head leaves it nearly still.
  private torsoYaw: number;
  private torsoYawVel = 0;

  // Live walking command, in the frame of the gaze heading.
  private walkForward = 0;
  private walkRight = 0;

  // Gait.
  private stridePhase = 0;
  private gait = 0;
  private walkDirX = 0;
  private walkDirZ = -1;
  private readonly scratch = v3.vec3();
  private readonly scratchQ = quat.identity();

  // Involuntary motion.
  private readonly swayPos: Sine[][];
  private readonly swayRot: Sine[][];

  private gazeQueue: GazeAction[] = [];
  private moveQueue: MoveAction[] = [];
  private gazeRunning: Running<GazeAction> | null = null;
  private moveRunning: Running<MoveAction> | null = null;

  // Three consecutive poses: derivatives are centred on the middle one.
  private readonly posePrev: Pose = pose.identity();
  private readonly poseCur: Pose = pose.identity();
  private readonly poseNext: Pose = pose.identity();
  private stepIndex = 0; // index of poseCur; its time is stepIndex * STEP_NS

  private readonly historyT = new Float64Array(HISTORY);
  private readonly historyP = new Float64Array(HISTORY * 3);
  private readonly historyQ = new Float64Array(HISTORY * 4);
  private historyCount = 0;

  /** The scale of involuntary motion in effect, which follows `config.restlessness` smoothly. */
  private restless = 1;
  private restlessRate = 0;

  // The eyes, in the head. They are sent to a direction in the head or to a point in the room.
  private readonly eyes: EyeGaze = { yaw: 0, pitch: 0, point: null, limited: false };
  private eyeYawSent = 0;
  private eyePitchSent = 0;
  private eyeFromYaw = 0;
  private eyeFromPitch = 0;
  private eyeElapsed = 0;
  private eyeSeconds = 0;

  private readonly kin: HeadKinematics = {
    tNs: 0,
    worldFromHead: pose.identity(),
    velocity: v3.vec3(),
    acceleration: v3.vec3(),
    angularVelocity: v3.vec3(),
  };

  constructor(config: Partial<WearerConfig> = {}) {
    this.config = { ...defaultWearerConfig, ...config };
    const c = this.config;
    this.x = c.position[0];
    this.z = c.position[1];
    this.height = c.eyeHeight;
    this.heightTarget = c.eyeHeight;
    this.yaw = c.yaw;
    this.pitch = c.pitch;
    this.yawTarget = c.yaw;
    this.pitchTarget = c.pitch;
    this.torsoYaw = c.yaw;

    this.restless = c.restlessness;

    const rng = new Rng(c.seed).fork('wearer');
    // Postural sway: millimetres at fractions of a hertz. Tremor: hundredths of
    // a degree near 8 Hz. The magnitudes are of the order reported for quiet
    // standing; they are scaled by `restlessness`.
    this.swayPos = [
      makeSines(rng, 3, 0.004, 0.15, 0.7),
      makeSines(rng, 3, 0.0015, 0.2, 0.9),
      makeSines(rng, 3, 0.004, 0.15, 0.7),
    ];
    const deg = Math.PI / 180;
    this.swayRot = [
      [...makeSines(rng, 3, 0.25 * deg, 0.2, 1.2), ...makeSines(rng, 2, 0.02 * deg, 7, 9)],
      [...makeSines(rng, 3, 0.25 * deg, 0.2, 1.2), ...makeSines(rng, 2, 0.02 * deg, 7, 9)],
      [...makeSines(rng, 3, 0.15 * deg, 0.2, 1.0), ...makeSines(rng, 2, 0.015 * deg, 7, 9)],
    ];

    // Prime the three poses so that the first kinematics are those of a head at rest.
    this.composePose(-STEP_S, this.posePrev);
    this.composePose(0, this.poseCur);
    this.integrate(STEP_S);
    this.composePose(STEP_S, this.poseNext);
    this.updateKinematics();
    this.pushHistory();
  }

  // ---------------------------------------------------------------- live control

  /** Walk at a fraction (−1 to 1) of top speed, relative to where the wearer is looking. */
  setWalk(forward: number, right: number): void {
    this.walkForward = clamp(forward, -1, 1);
    this.walkRight = clamp(right, -1, 1);
  }

  /** Turn the gaze by an amount (radians): what a mouse drag does. */
  lookBy(dYaw: number, dPitch: number): void {
    this.yawTarget += dYaw;
    this.pitchTarget = clamp(this.pitchTarget + dPitch, -1.4, 1.4);
  }

  setEyeHeight(eyeHeight: number): void {
    this.heightTarget = clamp(eyeHeight, 0.4, 2.2);
  }

  /** Scale of involuntary motion, 0 (a statue) to 1. A change is eased in over about a second. */
  setRestlessness(amount: number): void {
    this.config.restlessness = clamp(amount, 0, 1);
  }

  // --------------------------------------------------------------------- the eyes

  /**
   * Turn the eyes to a direction in the head (radians to the left of straight
   * ahead, and up), and keep them there as the head moves. `(0, 0)` is
   * straight ahead. The eyes jump there in a few hundredths of a second, or in
   * `seconds`.
   */
  lookWithEyes(yaw: number, pitch: number, seconds?: number): void {
    this.eyes.point = null;
    this.eyeYawSent = yaw;
    this.eyePitchSent = pitch;
    this.startEyeJump(seconds);
  }

  /** Turn the eyes to a point in the room, and keep them on it as the head moves. */
  lookWithEyesAt(point: Vec3Like, seconds?: number): void {
    this.eyes.point = v3.clone(point);
    this.startEyeJump(seconds);
  }

  /** Where the eyes look now. A live object: copy what is to be kept. */
  get eyeGaze(): Readonly<EyeGaze> {
    return this.eyes;
  }

  /** The eyes' line of sight in the head: from between the eyes, along −Z. */
  headFromEyeGaze(out: Pose = pose.identity()): Pose {
    v3.set(out.p, 0, 0, 0);
    quat.fromYawPitchRoll(this.eyes.yaw, this.eyes.pitch, 0, out.q);
    return out;
  }

  /** Where the eyes are sent, within what they can turn: [yaw, pitch], and whether that was cut short. */
  private eyeGoal(): [number, number, boolean] {
    let yaw = this.eyeYawSent;
    let pitch = this.eyePitchSent;
    if (this.eyes.point) {
      const inHead = pose.inverseTransformPoint(this.poseCur, this.eyes.point, this.scratch);
      const angles = gazeAngles([0, 0, 0], inHead);
      yaw = angles.yaw;
      pitch = angles.pitch;
    }
    const y = clamp(yaw, -EYE_RANGE.side, EYE_RANGE.side);
    const p = clamp(pitch, -EYE_RANGE.down, EYE_RANGE.up);
    return [y, p, y !== yaw || p !== pitch];
  }

  private startEyeJump(seconds: number | undefined): void {
    const [yaw, pitch] = this.eyeGoal();
    this.eyeFromYaw = this.eyes.yaw;
    this.eyeFromPitch = this.eyes.pitch;
    const far = Math.hypot(yaw - this.eyes.yaw, pitch - this.eyes.pitch);
    this.eyeSeconds = seconds ?? EYE_JUMP_S + EYE_JUMP_S_PER_RAD * far;
    this.eyeElapsed = 0;
  }

  private stepEyes(): void {
    const [yaw, pitch, limited] = this.eyeGoal();
    let u = 1;
    if (this.eyeElapsed < this.eyeSeconds) {
      this.eyeElapsed = Math.min(this.eyeSeconds, this.eyeElapsed + STEP_S);
      u = minimumJerk(this.eyeElapsed / this.eyeSeconds);
    }
    this.eyes.yaw = this.eyeFromYaw + (yaw - this.eyeFromYaw) * u;
    this.eyes.pitch = this.eyeFromPitch + (pitch - this.eyeFromPitch) * u;
    this.eyes.limited = limited;
  }

  // ------------------------------------------------------------------- scripting

  /** Queue an action. Gaze and locomotion actions queue separately and run in parallel. */
  enqueue(...actions: WearerAction[]): void {
    for (const a of actions) {
      if (a.type === 'walkTo' || a.type === 'heightTo') this.moveQueue.push(a);
      else if (a.type === 'wait') {
        // A wait holds whichever queue is busier; with both idle it holds both.
        this.gazeQueue.push(a);
        this.moveQueue.push(a);
      } else this.gazeQueue.push(a);
    }
  }

  /** Drop all queued and running actions and stop walking. */
  clearActions(): void {
    this.gazeQueue = [];
    this.moveQueue = [];
    this.gazeRunning = null;
    this.moveRunning = null;
    this.yawTarget = this.yaw;
    this.pitchTarget = this.pitch;
  }

  /** True while any scripted action is running or queued. */
  get busy(): boolean {
    return (
      this.gazeRunning !== null ||
      this.moveRunning !== null ||
      this.gazeQueue.length > 0 ||
      this.moveQueue.length > 0
    );
  }

  /**
   * True when no scripted action is running or queued and the body has come to
   * rest where it was sent: the head follows its orders with a little lag, so
   * this is later than the end of `busy`. The eyes have arrived where they
   * were sent, too. Involuntary sway does not count.
   */
  get settled(): boolean {
    if (this.busy || this.eyeElapsed < this.eyeSeconds) return false;
    const angle = 0.05 * (Math.PI / 180);
    const rate = 0.5 * (Math.PI / 180);
    return (
      Math.abs(this.yaw - this.yawTarget) < angle &&
      Math.abs(this.pitch - this.pitchTarget) < angle &&
      Math.abs(this.yawVel) < rate &&
      Math.abs(this.pitchVel) < rate &&
      Math.abs(this.height - this.heightTarget) < 5e-4 &&
      Math.abs(this.heightVel) < 2e-3 &&
      // Standing, unless walking by a live command (a person holding a key).
      (this.walkForward !== 0 || this.walkRight !== 0 || Math.hypot(this.vx, this.vz) < 5e-3)
    );
  }

  // ---------------------------------------------------------------------- output

  /** The true state of the head at the current step. */
  get kinematics(): HeadKinematics {
    return this.kin;
  }

  get tNs(): number {
    return this.kin.tNs;
  }

  /**
   * The true pose of the head at a time within the last half second or so,
   * interpolated between steps. Times ahead of the current step are clamped to
   * the newest pose known (one step ahead).
   */
  poseAt(tNs: number, out: Pose = pose.identity()): Pose {
    const n = this.historyCount;
    const newest = (n - 1) % HISTORY;
    const tNewest = this.historyT[newest];
    if (tNs >= tNewest) {
      // Between the current step and the one already computed ahead of it.
      const u = clamp((tNs - tNewest) / STEP_NS, 0, 1);
      return pose.interpolate(this.poseCur, this.poseNext, u, out);
    }
    const back = Math.min(n - 1, HISTORY - 1, Math.ceil((tNewest - tNs) / STEP_NS));
    const i1 = (((n - 1 - back + 1) % HISTORY) + HISTORY) % HISTORY;
    const i0 = (((n - 1 - back) % HISTORY) + HISTORY) % HISTORY;
    const t0 = this.historyT[i0];
    const u = clamp((tNs - t0) / STEP_NS, 0, 1);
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

  /** Where the body stands on the floor, the voluntary gaze angles, and which way the torso faces. */
  get stance(): {
    x: number;
    z: number;
    yaw: number;
    pitch: number;
    eyeHeight: number;
    torsoYaw: number;
  } {
    return {
      x: this.x,
      z: this.z,
      yaw: this.yaw,
      pitch: this.pitch,
      eyeHeight: this.height,
      torsoYaw: this.torsoYaw,
    };
  }

  // ------------------------------------------------------------------ simulation

  /** Advance the wearer to `tNs` (rounded down to a whole millisecond step). */
  advanceTo(tNs: number): void {
    const target = Math.floor(tNs / STEP_NS);
    while (this.stepIndex < target) this.step();
  }

  private step(): void {
    pose.copy(this.poseCur, this.posePrev);
    pose.copy(this.poseNext, this.poseCur);
    this.stepIndex++;
    this.integrate(STEP_S);
    this.composePose((this.stepIndex + 1) * STEP_S, this.poseNext);
    this.updateKinematics();
    this.pushHistory();
    this.stepEyes();
  }

  private pushHistory(): void {
    const i = this.historyCount % HISTORY;
    this.historyT[i] = this.kin.tNs;
    this.historyP.set(this.poseCur.p, i * 3);
    this.historyQ.set(this.poseCur.q, i * 4);
    this.historyCount++;
  }

  /** Centred finite differences over the three poses held. */
  private updateKinematics(): void {
    const k = this.kin;
    k.tNs = this.stepIndex * STEP_NS;
    pose.copy(this.poseCur, k.worldFromHead);
    for (let i = 0; i < 3; i++) {
      k.velocity[i] = (this.poseNext.p[i] - this.posePrev.p[i]) / (2 * STEP_S);
      k.acceleration[i] =
        (this.poseNext.p[i] - 2 * this.poseCur.p[i] + this.posePrev.p[i]) / (STEP_S * STEP_S);
    }
    // Rotation from the previous pose to the next, as a rotation vector in the
    // previous head frame, brought into the current head frame.
    const prevFromNext = quat.mul(quat.conj(this.posePrev.q), this.poseNext.q);
    const rotVec = quat.toRotVec(prevFromNext);
    const curFromPrev = quat.mul(quat.conj(this.poseCur.q), this.posePrev.q);
    quat.rotate(curFromPrev, rotVec, k.angularVelocity);
    v3.scale(k.angularVelocity, 1 / (2 * STEP_S), k.angularVelocity);
  }

  /** The head pose implied by the current state, at time t (seconds). */
  private composePose(t: number, out: Pose): void {
    const r = this.restless;
    const g = this.gait * r;
    const bobUp = 0.02 * g * Math.cos(2 * this.stridePhase);
    const bobSide = 0.015 * g * Math.sin(this.stridePhase);
    // Sideways is perpendicular to the direction of travel, in the floor plane.
    const sideX = -this.walkDirZ;
    const sideZ = this.walkDirX;
    // The pivot at the top of the neck is carried by the body; the eyes are carried round it.
    const pivotX = this.x + r * evalSines(this.swayPos[0], t) + bobSide * sideX;
    const pivotY = this.height - NECK_TO_EYES_UP + r * evalSines(this.swayPos[1], t) + bobUp;
    const pivotZ = this.z + r * evalSines(this.swayPos[2], t) + bobSide * sideZ;
    const deg = Math.PI / 180;
    const yaw = this.yaw + r * evalSines(this.swayRot[0], t);
    const pitch =
      this.pitch +
      r * evalSines(this.swayRot[1], t) +
      0.4 * deg * g * Math.sin(2 * this.stridePhase + 0.5);
    const roll = r * evalSines(this.swayRot[2], t) + 0.5 * deg * g * Math.sin(this.stridePhase);
    quat.fromYawPitchRoll(yaw, pitch, roll, out.q);
    const eyes = quat.rotate(out.q, NECK_TO_EYES, this.scratch);
    out.p[0] = pivotX + eyes[0];
    out.p[1] = pivotY + eyes[1];
    out.p[2] = pivotZ + eyes[2];
  }

  /**
   * Slow the wanted velocity as the body nears a wall or furniture, so that it
   * comes to rest just short of touching instead of being stopped dead.
   */
  private steerClear(desired: [number, number]): void {
    const r = this.config.bodyRadius;
    // (nx, nz) points away from the thing in the way; `gap` is the free distance to it.
    const limit = (nx: number, nz: number, gap: number) => {
      const inward = -(desired[0] * nx + desired[1] * nz);
      if (inward <= 0) return;
      const allowed = APPROACH_RATE * Math.max(0, gap - CLEARANCE);
      if (inward > allowed) {
        desired[0] += (inward - allowed) * nx;
        desired[1] += (inward - allowed) * nz;
      }
    };
    const b = this.config.bounds;
    if (b) {
      limit(1, 0, this.x - (b.minX + r));
      limit(-1, 0, b.maxX - r - this.x);
      limit(0, 1, this.z - (b.minZ + r));
      limit(0, -1, b.maxZ - r - this.z);
    }
    for (const o of this.config.obstacles ?? []) {
      const dx = this.x - clamp(this.x, o.minX, o.maxX);
      const dz = this.z - clamp(this.z, o.minZ, o.maxZ);
      const d = Math.hypot(dx, dz);
      if (d < 1e-9 || d - r > 1) continue;
      limit(dx / d, dz / d, d - r);
    }
  }

  private integrate(dt: number): void {
    // Involuntary motion fades in and out; switching it abruptly would jerk the head.
    this.restlessRate +=
      ((this.config.restlessness - this.restless) * 40 - this.restlessRate * 12) * dt;
    this.restless += this.restlessRate * dt;
    this.runGaze(dt);
    const desired = this.runMove(dt);
    this.steerClear(desired);

    // Locomotion: velocity follows the desired velocity through a second-order
    // lag, so acceleration is continuous.
    const tauV = 0.18;
    const tauA = 0.06;
    const axTarget = (desired[0] - this.vx) / tauV;
    const azTarget = (desired[1] - this.vz) / tauV;
    this.ax += ((axTarget - this.ax) * dt) / tauA;
    this.az += ((azTarget - this.az) * dt) / tauA;
    this.vx += this.ax * dt;
    this.vz += this.az * dt;
    this.x += this.vx * dt;
    this.z += this.vz * dt;
    this.resolveCollisions();

    const speed = Math.hypot(this.vx, this.vz);
    if (speed > 0.05) {
      // The side-to-side sway of the gait turns with the direction of travel, not all at once.
      this.walkDirX += ((this.vx / speed - this.walkDirX) * dt) / 0.2;
      this.walkDirZ += ((this.vz / speed - this.walkDirZ) * dt) / 0.2;
    }
    const gaitTarget = clamp(speed / 0.8, 0, 1);
    this.gait += ((gaitTarget - this.gait) * dt) / 0.3;
    // Steps begin and end gradually as the body starts and stops.
    const stepping = clamp(speed / 0.08, 0, 1);
    this.stridePhase +=
      2 * Math.PI * (0.8 + 0.25 * speed) * dt * stepping * stepping * (3 - 2 * stepping);

    // Eye height: critically damped spring.
    const wh = 9;
    this.heightVel += (wh * wh * (this.heightTarget - this.height) - 2 * wh * this.heightVel) * dt;
    this.height += this.heightVel * dt;

    // Gaze: critically damped springs, with ceilings on angular acceleration and speed.
    const wn = 16;
    const maxRate = 8; // rad/s, about 460°/s
    const top = MAX_GAZE_ACCELERATION;
    this.yawVel +=
      clamp(wn * wn * (this.yawTarget - this.yaw) - 2 * wn * this.yawVel, -top, top) * dt;
    this.pitchVel +=
      clamp(wn * wn * (this.pitchTarget - this.pitch) - 2 * wn * this.pitchVel, -top, top) * dt;
    this.yawVel = clamp(this.yawVel, -maxRate, maxRate);
    this.pitchVel = clamp(this.pitchVel, -maxRate, maxRate);
    this.yaw += this.yawVel * dt;
    this.pitch += this.pitchVel * dt;

    // Torso: a slow critically damped spring toward the gaze heading.
    const wt = 3;
    this.torsoYawVel += (wt * wt * (this.yaw - this.torsoYaw) - 2 * wt * this.torsoYawVel) * dt;
    this.torsoYaw += this.torsoYawVel * dt;
  }

  private runGaze(dt: number): void {
    if (!this.gazeRunning) {
      const next = this.gazeQueue.shift();
      if (!next) return;
      this.gazeRunning = { action: next, elapsed: 0, from: [this.yawTarget, this.pitchTarget] };
    }
    const run = this.gazeRunning;
    const a = run.action;
    run.elapsed += dt;
    let done = false;
    switch (a.type) {
      case 'wait':
        done = run.elapsed >= a.seconds;
        break;
      case 'lookTo':
      case 'lookBy': {
        const s = minimumJerk(run.elapsed / Math.max(a.seconds, 1e-3));
        const dYaw = a.type === 'lookTo' ? wrapAngle(a.yaw - run.from[0]) : a.yaw;
        const pitchEnd = a.type === 'lookTo' ? a.pitch : run.from[1] + a.pitch;
        this.yawTarget = run.from[0] + dYaw * s;
        this.pitchTarget = clamp(run.from[1] + (pitchEnd - run.from[1]) * s, -1.4, 1.4);
        done = run.elapsed >= a.seconds;
        break;
      }
      case 'fixate': {
        // Aim from where the eyes are now, which is in front of the neck.
        const eyes = quat.rotate(
          quat.fromYawPitchRoll(this.yaw, this.pitch, 0, this.scratchQ),
          NECK_TO_EYES,
          this.scratch,
        );
        const dx = a.point[0] - (this.x + eyes[0]);
        const dy = a.point[1] - (this.height - NECK_TO_EYES_UP + eyes[1]);
        const dz = a.point[2] - (this.z + eyes[2]);
        const yaw = Math.atan2(-dx, -dz);
        const pitch = Math.atan2(dy, Math.hypot(dx, dz));
        // Ease in, so that the eyes do not snap to the point.
        const ease = minimumJerk(run.elapsed / Math.max(a.ease ?? 0.6, 1e-3));
        const yawNow = run.from[0] + wrapAngle(yaw - run.from[0]) * ease;
        this.yawTarget = yawNow;
        this.pitchTarget = clamp(run.from[1] + (pitch - run.from[1]) * ease, -1.4, 1.4);
        if (ease >= 1) {
          // Follow the point from here on; keep the unwrapped heading continuous.
          run.from[0] = yawNow;
          run.from[1] = this.pitchTarget;
        }
        done = run.elapsed >= a.seconds;
        break;
      }
      case 'shake': {
        const total = a.cycles / a.hz;
        // Full amplitude, eased in and out over one cycle so the motion starts and stops smoothly.
        const ramp = Math.min(1 / a.hz, total / 2);
        const envelope =
          minimumJerk(run.elapsed / ramp) * minimumJerk((total - run.elapsed) / ramp);
        const offset = a.amplitude * envelope * Math.sin(2 * Math.PI * a.hz * run.elapsed);
        if (a.axis === 'yaw') this.yawTarget = run.from[0] + offset;
        else this.pitchTarget = clamp(run.from[1] + offset, -1.4, 1.4);
        done = run.elapsed >= total;
        if (done) {
          this.yawTarget = run.from[0];
          this.pitchTarget = run.from[1];
        }
        break;
      }
    }
    if (done) this.gazeRunning = null;
  }

  /** Runs the locomotion queue; returns the desired floor velocity [vx, vz]. */
  private runMove(dt: number): [number, number] {
    const top = this.config.walkSpeed;
    // A live command wins over the script.
    if (this.walkForward !== 0 || this.walkRight !== 0) {
      const sin = Math.sin(this.yaw);
      const cos = Math.cos(this.yaw);
      // Forward is −Z rotated by yaw: (−sin, −cos). Right is +X rotated: (cos, −sin).
      let vx = (-sin * this.walkForward + cos * this.walkRight) * top;
      let vz = (-cos * this.walkForward - sin * this.walkRight) * top;
      const n = Math.hypot(vx, vz);
      if (n > top) {
        vx *= top / n;
        vz *= top / n;
      }
      return [vx, vz];
    }
    if (!this.moveRunning) {
      const next = this.moveQueue.shift();
      if (!next) return [0, 0];
      this.moveRunning = { action: next, elapsed: 0, from: [this.heightTarget] };
    }
    const run = this.moveRunning;
    const a = run.action;
    run.elapsed += dt;
    switch (a.type) {
      case 'wait':
        if (run.elapsed >= a.seconds) this.moveRunning = null;
        return [0, 0];
      case 'heightTo': {
        const s = minimumJerk(run.elapsed / Math.max(a.seconds, 1e-3));
        this.heightTarget = run.from[0] + (a.eyeHeight - run.from[0]) * s;
        if (run.elapsed >= a.seconds) this.moveRunning = null;
        return [0, 0];
      }
      case 'walkTo': {
        const dx = a.x - this.x;
        const dz = a.z - this.z;
        const dist = Math.hypot(dx, dz);
        // Give up on a target that cannot be reached (blocked by furniture):
        // no progress towards it for a second and a half.
        if (run.from.length < 3) run.from.push(dist, 0);
        if (dist < run.from[1] - 0.03) {
          run.from[1] = dist;
          run.from[2] = run.elapsed;
        }
        if (dist < 0.04 || run.elapsed - run.from[2] > 1.5) {
          this.moveRunning = null;
          return [0, 0];
        }
        // Slow down on arrival: speed proportional to distance inside half a metre.
        const speed = Math.min(a.speed ?? top, top) * clamp(dist / 0.5, 0.08, 1);
        return [(dx / dist) * speed, (dz / dist) * speed];
      }
    }
  }

  private resolveCollisions(): void {
    const r = this.config.bodyRadius;
    const b = this.config.bounds;
    if (b) {
      if (this.x < b.minX + r) {
        this.x = b.minX + r;
        this.vx = Math.max(0, this.vx);
      }
      if (this.x > b.maxX - r) {
        this.x = b.maxX - r;
        this.vx = Math.min(0, this.vx);
      }
      if (this.z < b.minZ + r) {
        this.z = b.minZ + r;
        this.vz = Math.max(0, this.vz);
      }
      if (this.z > b.maxZ - r) {
        this.z = b.maxZ - r;
        this.vz = Math.min(0, this.vz);
      }
    }
    for (const o of this.config.obstacles ?? []) {
      // Nearest point of the rectangle to the body centre.
      const nx = clamp(this.x, o.minX, o.maxX);
      const nz = clamp(this.z, o.minZ, o.maxZ);
      let dx = this.x - nx;
      let dz = this.z - nz;
      const d = Math.hypot(dx, dz);
      if (d >= r) continue;
      if (d < 1e-9) {
        // Centre is inside: push out through the nearest side.
        const left = this.x - o.minX,
          right = o.maxX - this.x,
          near = this.z - o.minZ,
          far = o.maxZ - this.z;
        const m = Math.min(left, right, near, far);
        if (m === left) this.x = o.minX - r;
        else if (m === right) this.x = o.maxX + r;
        else if (m === near) this.z = o.minZ - r;
        else this.z = o.maxZ + r;
        continue;
      }
      dx /= d;
      dz /= d;
      this.x = nx + dx * r;
      this.z = nz + dz * r;
      // Remove the velocity component pointing into the obstacle.
      const vn = this.vx * dx + this.vz * dz;
      if (vn < 0) {
        this.vx -= vn * dx;
        this.vz -= vn * dz;
      }
    }
  }
}

/** Yaw and pitch that point the −Z axis from `from` toward `to`. */
export function gazeAngles(from: Vec3Like, to: Vec3Like): { yaw: number; pitch: number } {
  const dx = to[0] - from[0],
    dy = to[1] - from[1],
    dz = to[2] - from[2];
  return { yaw: Math.atan2(-dx, -dz), pitch: Math.atan2(dy, Math.hypot(dx, dz)) };
}
