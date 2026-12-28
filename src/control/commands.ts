/**
 * The commands that drive the simulated wearer and headset: turn the head,
 * walk, point a controller, press a button, let time pass, read the state.
 *
 * Every way of driving Unworn from outside goes through this one list: a
 * script in the page (`unworn.command(...)`), the command-line tool and the
 * MCP server. Each command has a name, a description, a schema for its
 * arguments and a result that is plain JSON, so that a person or a coding
 * agent can use it knowing nothing else about the project.
 *
 * Lengths are metres and angles are degrees. A point is given in a `space`.
 * The default, `"app"`, is the WebXR reference space the page itself asked
 * for, so that a point can be copied from the app's own code and a position
 * in a result means what it means there. `"local"` and `"local-floor"` are
 * those reference spaces whatever the page uses, and `"world"` is the
 * simulated room.
 *
 * A command that moves something returns when the motion is over: it lets
 * simulated time run for as long as that takes, as a person would take a
 * moment to turn their head.
 */

import { defaultSwitches, type Headset, type StageSwitches } from '../headset/headset.js';
import type { HeadsetRuntime } from '../headset/xr-runtime.js';
import { pose, quat, v3 } from '../math/index.js';
import type { Pose, Vec3 } from '../math/index.js';
import { CONTROLLER_BUTTONS, type ControllerButton, type Handedness } from '../sim/hands.js';
import { s, validate, type ObjectSchema } from './schema.js';

/** What the commands act on. */
export interface ControlTarget {
  headset: Headset;
  /** The WebXR device the page sees, if there is a page. */
  runtime?: HeadsetRuntime | null;
  /**
   * The kind of reference space the page asked for last, if it is known:
   * where the page's own coordinates live.
   */
  appSpace?: () => 'local' | 'local-floor' | null;
  /**
   * Let `ms` of simulated time pass. In a page this also lets the page's own
   * work run in between; it may therefore take real time.
   *
   * `seen` is false for a stretch whose frames nobody will look at: every
   * command ends with a stretch that is seen, long enough to cover whatever
   * is on the display when it returns. A target may skip the work of keeping
   * each frame's picture while `seen` is false.
   */
  step(ms: number, seen: boolean): Promise<void> | void;
}

export class CommandError extends Error {
  override name = 'CommandError';
}

export interface CommandDefinition {
  name: string;
  /** One line: what the command does. */
  summary: string;
  /** What else there is to know: units, directions, what the result holds. */
  details?: string;
  params: ObjectSchema;
  /** True if the command only reads. */
  readOnly?: boolean;
  run(target: ControlTarget, params: Record<string, unknown>): Promise<unknown> | unknown;
}

type Space = 'app' | 'local' | 'local-floor' | 'world';

const DEG = Math.PI / 180;
const HANDS = ['left', 'right'] as const;
const SPACES = ['app', 'local', 'local-floor', 'world'] as const;
/** How fast a person turns their head when asked to look somewhere, degrees a second. */
const LOOK_SPEED = 120;
/** A command never lets more simulated time than this pass while it waits for a motion, ms. */
const SETTLE_LIMIT_MS = 30_000;

const spaceParam = s.choice(
  'The space the point is given in. "app": the WebXR reference space the page itself uses, so the point means what it means in the app\'s code (the simulated room if no session is running). "local", "local-floor": those reference spaces, whatever the page uses. "world": the simulated room.',
  SPACES,
  'app',
);
const handParam = s.choice('Which hand.', HANDS, 'right');
const buttonParam = s.choice(
  'Which control of the controller. The trigger is what WebXR reports as "select", the squeeze as "squeeze".',
  CONTROLLER_BUTTONS,
  'trigger',
);

function round(x: number, digits = 3): number {
  const k = 10 ** digits;
  const r = Math.round(x * k) / k;
  return r === 0 ? 0 : r;
}

function point(p: ArrayLike<number>): [number, number, number] {
  return [round(p[0]), round(p[1]), round(p[2])];
}

/** The page's `local` reference space in the room, or null without a session whose origin is set. */
function worldFromLocal(t: ControlTarget): Pose | null {
  return t.runtime?.worldFromOrigin ?? null;
}

/** Which space `"app"` is now: the page's own if a session runs, and otherwise the room. */
function appSpace(t: ControlTarget): 'local' | 'local-floor' | 'world' {
  if (!worldFromLocal(t)) return 'world';
  return t.appSpace?.() ?? 'local';
}

function worldFromSpace(t: ControlTarget, space: Space): Pose {
  if (space === 'app') space = appSpace(t);
  if (space === 'world') return pose.identity();
  const local = worldFromLocal(t);
  if (!local) {
    throw new CommandError(
      `The "${space}" space exists only while the page has an XR session. Start one first, or give the point with space: "world".`,
    );
  }
  if (space === 'local') return local;
  // The floor-level space has the same axes, with its origin on the floor below.
  const drop = t.runtime?.originHeightAboveFloor() ?? 0;
  return pose.compose(local, pose.pose([0, -drop, 0]));
}

function toWorld(t: ControlTarget, p: unknown, space: unknown): Vec3 {
  const [x, y, z] = p as number[];
  return pose.transformPoint(worldFromSpace(t, (space as Space | undefined) ?? 'app'), [x, y, z]);
}

/**
 * How long before the end of a command its frames must be seen, ms: the last
 * three frames of the app (one may be on the display, one waiting, one being
 * drawn) and two periods of the display.
 */
function tailMs(h: Headset): number {
  const frame = 1000 / h.profile.display.refreshHz;
  return 3 * Math.max(frame, h.appRenderMs) + 2 * frame;
}

/** Let time pass until the wearer and the hands have finished what they were asked to do. */
async function settle(t: ControlTarget): Promise<number> {
  const h = t.headset;
  const start = h.nowNs;
  const frame = 1000 / h.profile.display.refreshHz;
  const elapsed = () => (h.nowNs - start) / 1e6;
  // At least one frame, so that what was just asked for has begun.
  await t.step(frame, false);
  const moving = () => !h.wearer.settled || h.hands.busy;
  while (moving() && elapsed() < SETTLE_LIMIT_MS) await t.step(frame, false);
  if (moving()) {
    throw new CommandError(
      `The motion had not finished after ${SETTLE_LIMIT_MS / 1000} s of simulated time.`,
    );
  }
  // A little longer: the page draws the final state, and that is what is on the display.
  const end = elapsed() + tailMs(h);
  while (elapsed() < end - 1e-6) await t.step(frame, true);
  return round(elapsed(), 1);
}

function describePose(worldFromThing: Pose, frame: Pose) {
  const inFrame = pose.compose(pose.inverse(frame), worldFromThing);
  const forward = quat.rotate(inFrame.q, [0, 0, -1]);
  return { position: point(inFrame.p), forward: point(forward) };
}

/**
 * Where the head truly is, in the space the page uses (the room, without a
 * session). The page itself is given the head tracker's estimate of this.
 */
function headState(t: ControlTarget) {
  const h = t.headset;
  const head = h.wearer.kinematics.worldFromHead;
  const space = appSpace(t);
  const inSpace = pose.compose(pose.inverse(worldFromSpace(t, space)), head);
  const [yaw, pitch, roll] = quat.toYawPitchRoll(inSpace.q);
  return {
    space,
    position: point(inSpace.p),
    // Degrees: yaw to the left of the space's −Z, pitch up, roll to the left.
    yaw: round(yaw / DEG, 1),
    pitch: round(pitch / DEG, 1),
    roll: round(roll / DEG, 1),
  };
}

function handState(t: ControlTarget, hand: Handedness) {
  const state = t.headset.hands.state(hand);
  const space = appSpace(t);
  const frame = worldFromSpace(t, space);
  const pressed = CONTROLLER_BUTTONS.filter((b) => state.buttons[b].pressed);
  return {
    space,
    // The target ray (where it starts and which way it points) and the grip, as WebXR names them.
    ray: describePose(state.worldFromRay, frame),
    grip: describePose(state.worldFromGrip, frame),
    pressed,
    thumbstick: [round(state.stick[0]), round(state.stick[1])],
  };
}

/** Everything a script might want to know, as plain JSON. */
export function status(t: ControlTarget) {
  const h = t.headset;
  const runtime = t.runtime ?? null;
  const mode = runtime?.sessionMode ?? null;
  const registration = h.registration;
  const timing = h.timing;
  const error = h.trackingError;
  return {
    timeMs: round(h.nowNs / 1e6, 1),
    device: {
      name: h.profile.name,
      seeThrough: h.profile.seeThrough,
      refreshHz: h.profile.display.refreshHz,
    },
    session: mode
      ? {
          mode,
          // The reference space the page uses: positions here are given in it.
          referenceSpace: appSpace(t),
          framesBegun: runtime?.framesBegun ?? 0,
          framesSubmitted: runtime?.framesSubmitted ?? 0,
          appFramesPerSecond: timing.appFps,
          repeatedFrames: round(timing.repeatedFraction),
        }
      : null,
    head: { ...headState(t), eyeHeight: round(h.wearer.stance.eyeHeight) },
    hands: { left: handState(t, 'left'), right: handState(t, 'right') },
    tracking: {
      tracker: h.tracker.name,
      standIn: h.tracker.standIn,
      tracking: error.tracking,
      positionErrorMm: round(error.positionMm, 2),
      orientationErrorDeg: round(error.orientationDeg, 3),
    },
    // How far a virtual point pinned to the room is shown from its place, as an angle at
    // the eye, over the last second. Measured at a point on the table while the wearer can
    // see it, and otherwise at the point of the room in the middle of their view
    // (`measuredAt` is where it was measured last). Null if nothing could be measured.
    registration: registration.samples
      ? {
          meanArcmin: round(registration.meanArcmin, 2),
          peakArcmin: round(registration.peakArcmin, 2),
          roomLagArcmin: round(registration.worldLagArcmin, 2),
          measuredAt: point(
            pose.inverseTransformPoint(
              worldFromSpace(t, appSpace(t)),
              h.registrationPoint ?? h.probe,
            ),
          ),
        }
      : null,
    timing: {
      appFrameAgeMs: round(timing.appFrameAgeMs, 2),
      cameraVideoAgeMs: round(timing.videoAgeMs, 2),
      appFrameTimeMs: h.appRenderMs,
    },
    stages: { ...h.switches },
    room: {
      name: h.world.name,
      // Named places in the room, in the same space as the head and the hands above.
      anchors: Object.fromEntries(
        Object.entries(h.world.anchors).map(([name, p]) => [
          name,
          point(pose.inverseTransformPoint(worldFromSpace(t, appSpace(t)), p)),
        ]),
      ),
    },
  };
}

function moved(t: ControlTarget, elapsedMs: number) {
  return { elapsedMs, head: headState(t) };
}

const stageProperties = Object.fromEntries(
  (Object.keys(defaultSwitches) as (keyof StageSwitches)[]).map((key) => [
    key,
    s.boolean(`Switch the "${key}" stage on or off.`),
  ]),
);

export const commands: readonly CommandDefinition[] = [
  {
    name: 'status',
    summary: 'Read the state of the headset, the wearer and the session.',
    details:
      'Returns the simulated time, the device, the XR session (mode and frame counts), where the head and the controllers are (in the room, and in the page\'s "local" space when there is a session), the head tracker\'s error, how far virtual content is from its mark, the timing of the display path, the stage switches and the room.',
    params: s.object({}),
    readOnly: true,
    run: (t) => status(t),
  },
  {
    name: 'wait',
    summary: 'Let simulated time pass.',
    details:
      'The page is woken for every frame that falls in that time, exactly as on the device. Time does not pass between commands, so this is how an animation or a timer in the app gets to run.',
    params: s.object(
      {
        ms: s.number('How long, in milliseconds of simulated time.', {
          minimum: 0,
          maximum: 600_000,
        }),
      },
      ['ms'],
    ),
    async run(t, p) {
      const h = t.headset;
      const start = h.nowNs;
      const end = start + Math.round((p.ms as number) * 1e6);
      const frameNs = Math.round(1e9 / h.profile.display.refreshHz);
      const tailNs = tailMs(h) * 1e6;
      // A frame at a time, so that the page's own work can run in between.
      while (h.nowNs < end) {
        const left = end - h.nowNs;
        await t.step(Math.min(frameNs, left) / 1e6, left <= tailNs);
      }
      return { elapsedMs: round((h.nowNs - start) / 1e6, 1) };
    },
  },
  {
    name: 'look',
    summary: 'Turn the head by an angle.',
    details:
      'Relative to where the wearer looks now. Positive yaw turns to the left, positive pitch looks up; the gaze cannot go beyond 80 degrees up or down.',
    params: s.object({
      yaw: s.number('Degrees to turn: positive to the left, negative to the right.', {
        minimum: -720,
        maximum: 720,
        default: 0,
      }),
      pitch: s.number('Degrees to tilt: positive up, negative down.', {
        minimum: -160,
        maximum: 160,
        default: 0,
      }),
      seconds: s.number('How long the turn takes. Left out, the head turns at a natural speed.', {
        minimum: 0.05,
        maximum: 20,
      }),
    }),
    async run(t, p) {
      const yaw = ((p.yaw as number | undefined) ?? 0) * DEG;
      const pitch = ((p.pitch as number | undefined) ?? 0) * DEG;
      const angle = Math.hypot(yaw, pitch) / DEG;
      const seconds = (p.seconds as number | undefined) ?? Math.max(0.25, angle / LOOK_SPEED);
      t.headset.wearer.enqueue({ type: 'lookBy', yaw, pitch, seconds });
      return moved(t, await settle(t));
    },
  },
  {
    name: 'look_at',
    summary: 'Turn the head to look at a point.',
    params: s.object(
      { target: s.numbers('The point to look at: [x, y, z] in metres.', 3), space: spaceParam },
      ['target'],
    ),
    async run(t, p) {
      const target = toWorld(t, p.target, p.space);
      const head = t.headset.wearer.kinematics.worldFromHead;
      const to = v3.normalize(v3.sub(target, head.p));
      const now = quat.rotate(head.q, [0, 0, -1]);
      const angle = Math.acos(Math.max(-1, Math.min(1, v3.dot(to, now)))) / DEG;
      const seconds = Math.max(0.4, angle / LOOK_SPEED + 0.25);
      t.headset.wearer.enqueue({
        type: 'fixate',
        point: [target[0], target[1], target[2]],
        seconds,
      });
      return moved(t, await settle(t));
    },
  },
  {
    name: 'walk',
    summary: 'Walk across the floor.',
    details:
      'Either by a distance relative to where the wearer faces (forward and right, in metres; negative for back and left), or to a point on the floor (to: [x, z]). The wearer stops short of walls and furniture: the result says where they ended up, and "blocked" is true if that is not where they were sent.',
    params: s.object({
      forward: s.number('Metres to walk the way the wearer faces. Negative walks backwards.', {
        minimum: -20,
        maximum: 20,
      }),
      right: s.number('Metres to step to the right. Negative steps to the left.', {
        minimum: -20,
        maximum: 20,
      }),
      to: s.numbers('A point on the floor to walk to: [x, z] in metres.', 2),
      space: spaceParam,
      speed: s.number('Walking speed in metres a second.', { minimum: 0.1, maximum: 3 }),
    }),
    async run(t, p) {
      const wearer = t.headset.wearer;
      const stance = wearer.stance;
      let x: number, z: number;
      if (p.to !== undefined) {
        if (p.forward !== undefined || p.right !== undefined) {
          throw new CommandError('Give either "to" or "forward" and "right", not both.');
        }
        const [tx, tz] = p.to as number[];
        const target = toWorld(t, [tx, 0, tz], p.space);
        x = target[0];
        z = target[2];
      } else {
        const forward = (p.forward as number | undefined) ?? 0;
        const right = (p.right as number | undefined) ?? 0;
        if (forward === 0 && right === 0) {
          throw new CommandError('Say how far to walk: "forward", "right", or a point "to".');
        }
        // Facing −Z at yaw 0, turning left as yaw grows.
        const sin = Math.sin(stance.yaw),
          cos = Math.cos(stance.yaw);
        x = stance.x - sin * forward + cos * right;
        z = stance.z - cos * forward - sin * right;
      }
      const speed = p.speed as number | undefined;
      wearer.enqueue(
        speed === undefined ? { type: 'walkTo', x, z } : { type: 'walkTo', x, z, speed },
      );
      const elapsedMs = await settle(t);
      const end = wearer.stance;
      const short = Math.hypot(end.x - x, end.z - z);
      return { ...moved(t, elapsedMs), blocked: short > 0.05, shortByMetres: round(short) };
    },
  },
  {
    name: 'set_height',
    summary: 'Crouch or stand: change the height of the eyes above the floor.',
    params: s.object(
      {
        eyeHeight: s.number('Height of the eyes above the floor, metres. Standing is about 1.6.', {
          minimum: 0.4,
          maximum: 2.2,
        }),
        seconds: s.number('How long the change takes.', {
          minimum: 0.1,
          maximum: 10,
          default: 0.8,
        }),
      },
      ['eyeHeight'],
    ),
    async run(t, p) {
      t.headset.wearer.enqueue({
        type: 'heightTo',
        eyeHeight: p.eyeHeight as number,
        seconds: (p.seconds as number | undefined) ?? 0.8,
      });
      return moved(t, await settle(t));
    },
  },
  {
    name: 'shake_head',
    summary: 'Shake or nod the head quickly, to see whether content stays in place.',
    details:
      'The default is a shake of ±20 degrees at 1.5 Hz, which reaches about 190 degrees a second. Read "registration" in the status afterwards.',
    params: s.object({
      axis: s.choice('"yaw" shakes the head (no), "pitch" nods it (yes).', ['yaw', 'pitch'], 'yaw'),
      degrees: s.number('How far to each side.', { minimum: 1, maximum: 60, default: 20 }),
      hz: s.number('Shakes a second.', { minimum: 0.1, maximum: 5, default: 1.5 }),
      cycles: s.number('How many shakes.', { minimum: 1, maximum: 60, default: 3 }),
    }),
    async run(t, p) {
      t.headset.wearer.enqueue({
        type: 'shake',
        axis: ((p.axis as string | undefined) ?? 'yaw') as 'yaw' | 'pitch',
        amplitude: ((p.degrees as number | undefined) ?? 20) * DEG,
        hz: (p.hz as number | undefined) ?? 1.5,
        cycles: (p.cycles as number | undefined) ?? 3,
      });
      // Measured while the head is still moving: the last second is what the status reports.
      const elapsedMs = await settle(t);
      const r = t.headset.registration;
      return {
        ...moved(t, elapsedMs),
        // Null if there was nothing to measure at (see "status").
        registration: r.samples
          ? { meanArcmin: round(r.meanArcmin, 2), peakArcmin: round(r.peakArcmin, 2) }
          : null,
      };
    },
  },
  {
    name: 'point',
    summary: 'Point a controller at a point, and keep it there.',
    details:
      "The controller's ray (the WebXR target ray) is aimed at the point; the hand moves as an arm would.",
    params: s.object(
      {
        hand: handParam,
        target: s.numbers('The point to aim at: [x, y, z] in metres.', 3),
        space: spaceParam,
      },
      ['target'],
    ),
    async run(t, p) {
      const hand = ((p.hand as string | undefined) ?? 'right') as Handedness;
      t.headset.hands.enqueue(hand, { type: 'pointAt', target: toWorld(t, p.target, p.space) });
      return { elapsedMs: await settle(t), hand: handState(t, hand) };
    },
  },
  {
    name: 'reach',
    summary: 'Move a hand to a point, as far as the arm reaches.',
    params: s.object(
      {
        hand: handParam,
        target: s.numbers('The point to bring the palm to: [x, y, z] in metres.', 3),
        space: spaceParam,
      },
      ['target'],
    ),
    async run(t, p) {
      const hand = ((p.hand as string | undefined) ?? 'right') as Handedness;
      t.headset.hands.enqueue(hand, { type: 'reachTo', target: toWorld(t, p.target, p.space) });
      return { elapsedMs: await settle(t), hand: handState(t, hand) };
    },
  },
  {
    name: 'rest_hand',
    summary: 'Lower a hand to the side, or hold it ready in front of the body.',
    params: s.object({
      hand: handParam,
      ready: s.boolean('True holds the controller in front of the body, pointing ahead.', {
        default: false,
      }),
    }),
    async run(t, p) {
      const hand = ((p.hand as string | undefined) ?? 'right') as Handedness;
      t.headset.hands.enqueue(hand, { type: p.ready ? 'ready' : 'rest' });
      return { elapsedMs: await settle(t), hand: handState(t, hand) };
    },
  },
  {
    name: 'click',
    summary: 'Press a control of a controller and let go.',
    details:
      'With the trigger this is a WebXR "select": the page gets selectstart, select and selectend. With a target, the controller is pointed at it first.',
    params: s.object({
      hand: handParam,
      button: buttonParam,
      target: s.numbers('A point to aim at before pressing: [x, y, z] in metres.', 3),
      space: spaceParam,
      holdMs: s.number('How long the control is held.', {
        minimum: 20,
        maximum: 10_000,
        default: 120,
      }),
    }),
    async run(t, p) {
      const hand = ((p.hand as string | undefined) ?? 'right') as Handedness;
      const hands = t.headset.hands;
      if (p.target !== undefined) {
        hands.enqueue(hand, { type: 'pointAt', target: toWorld(t, p.target, p.space) });
      }
      hands.enqueue(hand, {
        type: 'click',
        button: ((p.button as string | undefined) ?? 'trigger') as ControllerButton,
        holdSeconds: ((p.holdMs as number | undefined) ?? 120) / 1000,
      });
      return { elapsedMs: await settle(t), hand: handState(t, hand) };
    },
  },
  {
    name: 'press',
    summary: 'Press a control of a controller and hold it.',
    details:
      'It stays pressed until "release". Use it to drag: press, point somewhere else, release.',
    params: s.object({
      hand: handParam,
      button: buttonParam,
      value: s.number('How far it is pushed, 0 to 1.', { minimum: 0, maximum: 1, default: 1 }),
    }),
    async run(t, p) {
      const hand = ((p.hand as string | undefined) ?? 'right') as Handedness;
      t.headset.hands.enqueue(hand, {
        type: 'press',
        button: ((p.button as string | undefined) ?? 'trigger') as ControllerButton,
        value: (p.value as number | undefined) ?? 1,
      });
      return { elapsedMs: await settle(t), hand: handState(t, hand) };
    },
  },
  {
    name: 'release',
    summary: 'Let go of a control that is held.',
    params: s.object({ hand: handParam, button: buttonParam }),
    async run(t, p) {
      const hand = ((p.hand as string | undefined) ?? 'right') as Handedness;
      t.headset.hands.enqueue(hand, {
        type: 'release',
        button: ((p.button as string | undefined) ?? 'trigger') as ControllerButton,
      });
      return { elapsedMs: await settle(t), hand: handState(t, hand) };
    },
  },
  {
    name: 'thumbstick',
    summary: 'Tilt a thumbstick and hold it there.',
    details: 'x is to the right and y is back, as gamepads report them. [0, 0] lets it go.',
    params: s.object(
      {
        hand: handParam,
        x: s.number('−1 (left) to 1 (right).', { minimum: -1, maximum: 1 }),
        y: s.number('−1 (forward) to 1 (back).', { minimum: -1, maximum: 1 }),
      },
      ['x', 'y'],
    ),
    async run(t, p) {
      const hand = ((p.hand as string | undefined) ?? 'right') as Handedness;
      t.headset.hands.enqueue(hand, { type: 'stick', x: p.x as number, y: p.y as number });
      return { elapsedMs: await settle(t), hand: handState(t, hand) };
    },
  },
  {
    name: 'set_stages',
    summary: "Switch stages of the headset's display path on or off.",
    details:
      'For seeing what an app looks like on a device that lacks a stage, or what each stage is for. Stages left out keep their setting; the result lists all of them. It takes effect from the next frame: let a little time pass ("wait") before looking.',
    params: s.object(stageProperties),
    run(t, p) {
      const switches = t.headset.switches as unknown as Record<string, boolean>;
      for (const [key, value] of Object.entries(p)) {
        if (typeof value === 'boolean') switches[key] = value;
      }
      return { stages: { ...t.headset.switches } };
    },
  },
  {
    name: 'set_app_frame_time',
    summary: 'Set how long the app is taken to need for each frame.',
    details:
      "Simulated time does not depend on how fast this computer is: every frame the page draws is taken to have lasted this long. 5 ms keeps up with the display; 30 ms is an app running at a third of the display's rate, which shows what reprojection hides and what it cannot.",
    params: s.object(
      { ms: s.number('Milliseconds for each frame.', { minimum: 0, maximum: 1000 }) },
      ['ms'],
    ),
    run(t, p) {
      t.headset.appRenderMs = p.ms as number;
      return { appFrameTimeMs: t.headset.appRenderMs };
    },
  },
];

const byName = new Map(commands.map((c) => [c.name, c]));

/** The command of that name, or undefined. */
export function findCommand(name: string): CommandDefinition | undefined {
  return byName.get(name);
}

/**
 * Run one command. Throws a `CommandError`, with a message that says what to
 * change, if the command is unknown, its arguments do not fit, or it cannot be
 * carried out.
 */
export async function runCommand(
  target: ControlTarget,
  name: string,
  params: unknown = {},
): Promise<unknown> {
  const command = byName.get(name);
  if (!command) {
    throw new CommandError(
      `There is no command "${name}". The commands are: ${commands.map((c) => c.name).join(', ')}.`,
    );
  }
  const problems = validate(command.params, params ?? {});
  if (problems.length) throw new CommandError(`${name}: ${problems.join('; ')}.`);
  return command.run(target, (params ?? {}) as Record<string, unknown>);
}
