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
 * for: the coordinates in which the page is given the head and the
 * controllers. (They are the coordinates of the app's scene too, unless the
 * app moves its camera rig within the scene.) `"local"` and `"local-floor"`
 * are those reference spaces whatever the page uses, and `"world"` is the
 * simulated room. A controller can also be aimed with no coordinates at all,
 * through a pixel of the picture of the wearer's view.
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
  /** The reference space the page draws in, if it is known: where its coordinates live. */
  appSpace?: () => AppSpace | null;
  /**
   * The wearer's line of sight through a pixel of the picture of their view,
   * in the room: the picture as `screenshot` would give it now, with the size
   * and the eye of the last one taken. `pixel` counts from the picture's top
   * left corner. `line` is null for a pixel outside the picture.
   */
  sightLine?: (pixel: readonly [number, number]) => SightLine;
  /**
   * The `select` and `squeeze` events the page has been given since this was
   * last called, oldest first.
   */
  takeInputEvents?: () => { type: string; hand: string }[];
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

/** The reference space a page draws in. */
export interface AppSpace {
  type: 'local' | 'local-floor';
  /**
   * Where the space is in the session's `local` space, once the page has drawn a frame in it.
   * Without it, the plain space of that type is meant.
   */
  localFromSpace?: Pose;
  /** True if the page has given the space an origin offset, as a teleport does. */
  moved?: boolean;
}

/** What `ControlTarget.sightLine` answers. */
export interface SightLine {
  /** The picture the pixel is counted in. */
  picture: { width: number; height: number; eye: 'left' | 'right' };
  /** Where the eye is and the way it looks through the pixel, in the room. */
  line: { origin: ArrayLike<number>; direction: ArrayLike<number> } | null;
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
  'The space the point is given in. "app": the WebXR reference space the page draws in, in which it is given the head and the controllers, also after the page has moved it, as a teleport does (the simulated room if no session is running). These are the coordinates of the app\'s scene too, unless the app moves its camera rig. "local", "local-floor": those reference spaces, whatever the page uses. "world": the simulated room.',
  SPACES,
  'app',
);
const pixelParam = s.numbers(
  'A pixel of the picture of the wearer\'s view: [x, y] from its top left corner, in the picture "screenshot" gives now (960 wide and the left eye, unless the last one taken was asked for otherwise). The controller is held out along the line of sight through that pixel, so its ray meets what is seen there, however far away it is. No coordinates are needed.',
  2,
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

/**
 * What `"app"` is now, by name: the space the page draws in if a session runs, and otherwise
 * the room.
 */
function appSpace(t: ControlTarget): string {
  if (!worldFromLocal(t)) return 'world';
  const app = t.appSpace?.();
  if (!app) return 'local';
  return app.moved ? `${app.type}, moved by the page` : app.type;
}

/** Where the space that `"app"` means is in the room. */
function worldFromApp(t: ControlTarget): Pose {
  const local = worldFromLocal(t);
  if (!local) return pose.identity();
  const app = t.appSpace?.();
  if (app?.localFromSpace) return pose.compose(local, app.localFromSpace);
  return worldFromSpace(t, app?.type ?? 'local');
}

function worldFromSpace(t: ControlTarget, space: Space): Pose {
  if (space === 'app') return worldFromApp(t);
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
  const inSpace = pose.compose(pose.inverse(worldFromApp(t)), head);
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
  const frame = worldFromApp(t);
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
    // What of the room is in the middle of the wearer's view (see-through devices only).
    gaze: gazeState(t),
    hands: { left: handState(t, 'left'), right: handState(t, 'right') },
    tracking: {
      tracker: h.tracker.name,
      standIn: h.tracker.standIn,
      // Where the headset's own tracker gets the points it follows: 'emulated' or 'images'.
      features: h.sensors?.features ?? null,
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
            pose.inverseTransformPoint(worldFromApp(t), h.registrationPoint ?? h.probe),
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
      // False on a device that shows the wearer nothing of the room they stand in (virtual
      // reality): the room then only decides where they can walk, and is not the app's scene.
      seenByWearer: h.profile.seeThrough !== 'none',
      space: appSpace(t),
      // Named places in the room. The "room" command also lists its surfaces.
      anchors: Object.fromEntries(
        Object.entries(h.world.anchors).map(([name, p]) => [
          name,
          point(pose.inverseTransformPoint(worldFromApp(t), p)),
        ]),
      ),
    },
  };
}

/** The surfaces of the room that have names: flat rectangles (the floor, the walls, table tops). */
function surfaceAt(t: ControlTarget, world: ArrayLike<number>): string | undefined {
  for (const plane of t.headset.world.planes) {
    const d = v3.sub(world, plane.center);
    if (Math.abs(v3.dot(d, plane.normal)) > 0.01) continue;
    const across = v3.dot(d, plane.right) / v3.dot(plane.right, plane.right);
    const along = v3.dot(d, plane.up) / v3.dot(plane.up, plane.up);
    if (Math.abs(across) <= 1 && Math.abs(along) <= 1) return plane.name;
  }
  return undefined;
}

/**
 * What of the room is in the middle of the wearer's view: the nearest point of the room straight
 * ahead of the head, how far it is, and the name of the surface if it has one. The truth, from
 * the room's own geometry. Null on a device that shows its wearer nothing of the room, or when
 * there is nothing ahead.
 */
function gazeState(t: ControlTarget) {
  const h = t.headset;
  if (h.profile.seeThrough === 'none') return null;
  const head = h.wearer.kinematics.worldFromHead;
  const forward = quat.rotate(head.q, [0, 0, -1]);
  const distance = h.roomDistance(head.p, forward);
  if (distance === null) return null;
  const world = v3.addScaled(head.p, forward, distance);
  const surface = surfaceAt(t, world);
  return {
    ...(surface ? { surface } : {}),
    point: point(pose.inverseTransformPoint(worldFromApp(t), world)),
    distance: round(distance),
  };
}

function moved(t: ControlTarget, elapsedMs: number) {
  const gaze = gazeState(t);
  return { elapsedMs, head: headState(t), ...(gaze ? { gaze } : {}) };
}

/** The room the wearer stands in, in the space the page uses. */
function roomState(t: ControlTarget) {
  const h = t.headset;
  const frame = pose.inverse(worldFromApp(t));
  const turned = (v: ArrayLike<number>) => point(quat.rotate(frame.q, v));
  return {
    name: h.world.name,
    // False on a device that shows the wearer nothing of the room they stand in (virtual
    // reality): the room then only decides where they can walk, and is not the app's scene.
    seenByWearer: h.profile.seeThrough !== 'none',
    space: appSpace(t),
    // Named places in the room.
    anchors: Object.fromEntries(
      Object.entries(h.world.anchors).map(([name, p]) => [
        name,
        point(pose.transformPoint(frame, p)),
      ]),
    ),
    // The flat surfaces that have names. Each is the rectangle center ± right ± up, and faces
    // along its normal.
    surfaces: h.world.planes.map((plane) => ({
      name: plane.name,
      center: point(pose.transformPoint(frame, plane.center)),
      normal: turned(plane.normal),
      right: turned(plane.right),
      up: turned(plane.up),
    })),
    height: round(h.world.height),
  };
}

/** How far round from the way the wearer faces a point is, degrees, ignoring height. */
function bearing(t: ControlTarget, world: ArrayLike<number>): number {
  const head = t.headset.wearer.kinematics.worldFromHead;
  const forward = quat.rotate(head.q, [0, 0, -1]);
  const dx = world[0] - head.p[0],
    dz = world[2] - head.p[2];
  const across = Math.hypot(dx, dz) * Math.hypot(forward[0], forward[2]);
  if (across < 1e-6) return 0;
  const cos = (dx * forward[0] + dz * forward[2]) / across;
  return Math.acos(Math.min(1, Math.max(-1, cos))) / DEG;
}

interface Aimed {
  /** What to say with the result about how the controller was aimed. */
  report: Record<string, unknown>;
  /** Run after the motion is over: adds what can only be known then. */
  after(hand: Handedness): void;
}

/**
 * Aim a controller as `point` and `click` are asked to: at a point given in
 * coordinates, or along the wearer's line of sight through a pixel of the
 * picture of their view. Null if neither was given.
 */
function aim(t: ControlTarget, hand: Handedness, p: Record<string, unknown>): Aimed | null {
  const hands = t.headset.hands;
  if (p.target !== undefined && p.pixel !== undefined) {
    throw new CommandError('Give "target" or "pixel", not both.');
  }
  if (p.pixel !== undefined) {
    if (!t.sightLine) {
      throw new CommandError(
        '"pixel" needs the picture of the wearer\'s view, which only a page in a browser has.',
      );
    }
    const [x, y] = p.pixel as number[];
    const { picture, line } = t.sightLine([x, y]);
    if (!line) {
      throw new CommandError(
        `The pixel ${x},${y} is outside the picture of the wearer's view, which is ${picture.width} by ${picture.height} (as "screenshot" gives it).`,
      );
    }
    const origin = v3.clone(line.origin);
    const direction = v3.normalize(line.direction);
    hands.enqueue(hand, { type: 'aimAlong', origin, direction });
    // The picture the pixel was counted in: to check against the one the pixel was read from.
    const report: Record<string, unknown> = { pixel: [x, y], picture };
    return {
      report,
      after(which) {
        // How far the controller's ray is from the line it was to lie on.
        const ray = hands.state(which).worldFromRay;
        const from = v3.sub(ray.p, origin);
        const off = v3.length(v3.addScaled(from, direction, -v3.dot(from, direction)));
        const cos = v3.dot(quat.rotate(ray.q, [0, 0, -1]), direction);
        const turned = Math.acos(Math.min(1, Math.max(-1, cos))) / DEG;
        if (off > 0.03 || turned > 2) {
          report.note = `The arm could not bring the controller onto this line of sight: its ray starts ${round(off * 1000, 0)} mm from the line and points ${round(turned, 1)}° away from it. Turn the wearer toward what is to be clicked, or use the other hand.`;
        }
      },
    };
  }
  if (p.target !== undefined) {
    const world = toWorld(t, p.target, p.space);
    hands.enqueue(hand, { type: 'pointAt', target: world });
    const report: Record<string, unknown> = {};
    const around = bearing(t, world);
    if (around > 110) {
      report.note = `The target is behind the wearer, ${round(around, 0)}° round from the way they face. If that is not meant: the point was read in the "${appSpace(t)}" space, the coordinates in which the page is given the head and the controllers. An app that moves its camera rig within its scene has other coordinates there. Aim with "pixel" to need none.`;
    }
    return { report, after() {} };
  }
  return null;
}

/** What the page was given for the controls a command pressed and let go. */
function sent(t: ControlTarget, hand: Handedness): Record<string, unknown> {
  const events = t.takeInputEvents?.();
  if (!events) return {};
  if (!t.runtime?.sessionMode) {
    return { events: [], note: 'No XR session is running: the page was sent no events.' };
  }
  return { events: events.filter((e) => e.hand === hand).map((e) => e.type) };
}

/** One result out of several parts: their notes become one. */
function merge(...parts: Record<string, unknown>[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const notes: string[] = [];
  for (const part of parts) {
    for (const [key, value] of Object.entries(part)) {
      if (key === 'note') notes.push(value as string);
      else out[key] = value;
    }
  }
  if (notes.length) out.note = notes.join(' ');
  return out;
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
      "Returns the simulated time, the device, the XR session (mode and frame counts), where the head and the controllers are (in the page's WebXR coordinates when there is a session), what of the room is in the middle of the wearer's view (\"gaze\"), the head tracker's error, how far virtual content is from its mark, the timing of the display path, the stage switches and the room.",
    params: s.object({}),
    readOnly: true,
    run: (t) => status(t),
  },
  {
    name: 'room',
    summary: 'Describe the room the wearer stands in: its surfaces and named places.',
    details:
      'The simulated room is what a see-through device shows behind the page\'s content, and what its hit tests, planes and depth come from. Returns the named places ("anchors") and the flat surfaces that have names (the floor, the ceiling, the walls, table tops), each as a rectangle: center ± right ± up, facing along its normal. Everything is in the page\'s coordinates ("space" names them), so a surface\'s height can be compared with where the page put something. On a virtual-reality device the wearer sees nothing of this room: it only decides where they can walk.',
    params: s.object({}),
    readOnly: true,
    run: (t) => roomState(t),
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
    details:
      'The point ends in the middle of the wearer\'s view, to within the small movements of a head that is held still. The result says how far off the middle it ended ("target.offCentre", degrees) and, on a see-through device, what of the room is in the middle of the view ("gaze").',
    params: s.object(
      { target: s.numbers('The point to look at: [x, y, z] in metres.', 3), space: spaceParam },
      ['target'],
    ),
    async run(t, p) {
      const target = toWorld(t, p.target, p.space);
      const head = t.headset.wearer.kinematics.worldFromHead;
      // The angle between the middle of the view and the target, degrees.
      const off = () => {
        const to = v3.normalize(v3.sub(target, head.p));
        const now = quat.rotate(head.q, [0, 0, -1]);
        return Math.acos(Math.max(-1, Math.min(1, v3.dot(to, now)))) / DEG;
      };
      // The gaze travels there, then stays on the point while the head comes to rest: the eyes
      // sit in front of the pivot of the neck, so they move as the head turns.
      const ease = Math.max(0.25, off() / LOOK_SPEED);
      t.headset.wearer.enqueue({
        type: 'fixate',
        point: [target[0], target[1], target[2]],
        ease,
        seconds: ease + 0.4,
      });
      const elapsedMs = await settle(t);
      const offTarget = off();
      return {
        ...moved(t, elapsedMs),
        target: {
          distance: round(v3.distance(target, head.p)),
          // How far from the middle of the view the target ended, degrees.
          offCentre: round(offTarget, 1),
        },
        ...(offTarget > 2
          ? {
              note: `The head does not tip that far: the target is ${Math.round(offTarget)} degrees from the middle of the view.`,
            }
          : {}),
      };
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
      'The controller\'s ray (the WebXR target ray) is aimed at "target", a point in coordinates, or through "pixel", a pixel of the picture of the wearer\'s view; the hand moves as an arm would. A "screenshot" afterwards shows where the ray goes, before a "click".',
    params: s.object({
      hand: handParam,
      target: s.numbers('The point to aim at: [x, y, z] in metres.', 3),
      space: spaceParam,
      pixel: pixelParam,
    }),
    async run(t, p) {
      const hand = ((p.hand as string | undefined) ?? 'right') as Handedness;
      const aimed = aim(t, hand, p);
      if (!aimed) {
        throw new CommandError('Give "target", a point, or "pixel", a pixel of the view.');
      }
      const elapsedMs = await settle(t);
      aimed.after(hand);
      return merge({ elapsedMs, hand: handState(t, hand) }, aimed.report);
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
      'With the trigger this is a WebXR "select": the page gets selectstart, select and selectend, and "events" in the result lists what it was given. With "target" or "pixel", the controller is aimed first, as "point" does.',
    params: s.object({
      hand: handParam,
      button: buttonParam,
      target: s.numbers('A point to aim at before pressing: [x, y, z] in metres.', 3),
      space: spaceParam,
      pixel: pixelParam,
      holdMs: s.number('How long the control is held.', {
        minimum: 20,
        maximum: 10_000,
        default: 120,
      }),
    }),
    async run(t, p) {
      const hand = ((p.hand as string | undefined) ?? 'right') as Handedness;
      const aimed = aim(t, hand, p);
      t.takeInputEvents?.();
      t.headset.hands.enqueue(hand, {
        type: 'click',
        button: ((p.button as string | undefined) ?? 'trigger') as ControllerButton,
        holdSeconds: ((p.holdMs as number | undefined) ?? 120) / 1000,
      });
      const elapsedMs = await settle(t);
      aimed?.after(hand);
      return merge({ elapsedMs, hand: handState(t, hand) }, sent(t, hand), aimed?.report ?? {});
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
      t.takeInputEvents?.();
      t.headset.hands.enqueue(hand, {
        type: 'press',
        button: ((p.button as string | undefined) ?? 'trigger') as ControllerButton,
        value: (p.value as number | undefined) ?? 1,
      });
      return merge({ elapsedMs: await settle(t), hand: handState(t, hand) }, sent(t, hand));
    },
  },
  {
    name: 'release',
    summary: 'Let go of a control that is held.',
    params: s.object({ hand: handParam, button: buttonParam }),
    async run(t, p) {
      const hand = ((p.hand as string | undefined) ?? 'right') as Handedness;
      t.takeInputEvents?.();
      t.headset.hands.enqueue(hand, {
        type: 'release',
        button: ((p.button as string | undefined) ?? 'trigger') as ControllerButton,
      });
      return merge({ elapsedMs: await settle(t), hand: handState(t, hand) }, sent(t, hand));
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
