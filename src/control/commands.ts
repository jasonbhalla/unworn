/**
 * The commands that drive the simulated wearer and headset: turn the head,
 * walk, point a controller or a hand, press a button or pinch, turn the eyes,
 * let time pass, read the state.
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
 * The device has one of three kinds of input: controllers, hands, or the eyes
 * and a pinch. The commands that act (`click`, `press`, `release`) do what
 * that input calls for, so the same script drives all three.
 *
 * A command that moves something returns when the motion is over: it lets
 * simulated time run for as long as that takes, as a person would take a
 * moment to turn their head.
 */

import { INPUT_KINDS, type InputKind } from '../headset/hand-input.js';
import { defaultSwitches, type Headset, type StageSwitches } from '../headset/headset.js';
import type { HeadsetRuntime } from '../headset/xr-runtime.js';
import { pose, quat, v3 } from '../math/index.js';
import type { Pose, Vec3 } from '../math/index.js';
import { HAND_SHAPES, type HandShape } from '../sim/hand-model.js';
import { CONTROLLER_BUTTONS, type ControllerButton, type Handedness } from '../sim/hands.js';
import { EYE_RANGE, type FloorObstacle } from '../sim/wearer.js';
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
   * The other way round: the pixel of that picture at which a point of the
   * room is seen now.
   */
  sightPixel?: (point: ArrayLike<number>) => SightPixel;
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
  /**
   * False where the picture is black because the lens shows the wearer
   * nothing there: past its edge, or past the edge of the panel behind it.
   */
  shown: boolean;
}

/** What `ControlTarget.sightPixel` answers. */
export interface SightPixel {
  /** The picture the pixel is counted in. */
  picture: { width: number; height: number; eye: 'left' | 'right' };
  /**
   * The pixel the point is seen at, counted from the picture's top left
   * corner. It can lie outside the picture. Null for a point that is not in
   * front of the eye.
   */
  pixel: [number, number] | null;
  /** How far the point is from the eye, metres. */
  distance: number;
  /** Whether the pixel is in the picture, where the lens shows the wearer something. */
  shown: boolean;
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
/**
 * How far away the thing seen through a pixel is taken to be when the eyes are turned to it and
 * nothing says how far it is, m. The eyes' line of sight starts between the eyes, the picture is
 * one eye's, so the two lines cross at one distance only.
 */
const ASSUMED_SIGHT_DISTANCE = 2;

const spaceParam = s.choice(
  'The space the point is given in. "app": the WebXR reference space the page draws in, in which it is given the head and the controllers, also after the page has moved it, as a teleport does (the simulated room if no session is running). These are the coordinates of the app\'s scene too, unless the app moves its camera rig. "local", "local-floor": those reference spaces, whatever the page uses. "world": the simulated room.',
  SPACES,
  'app',
);
const pixelParam = s.numbers(
  'A pixel of the picture of the wearer\'s view: [x, y] from its top left corner, in the picture "screenshot" gives now (960 wide and the left eye, unless the last one taken was asked for otherwise). The controller, or the empty hand, is held out along the line of sight through that pixel, so its ray meets what is seen there, however far away it is. No coordinates are needed. (With the eyes and a pinch as input, the eyes turn to what is seen there.)',
  2,
);
const handParam = s.choice('Which hand.', HANDS, 'right');
const buttonParam = s.choice(
  'Which control of the controller. The trigger is what WebXR reports as "select", the squeeze as "squeeze". Hands have one control, the pinch, which stands for the trigger.',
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
  const h = t.headset;
  const state = h.hands.state(hand);
  const space = appSpace(t);
  const frame = worldFromApp(t);
  const pressed = CONTROLLER_BUTTONS.filter((b) => state.buttons[b].pressed);
  const seen = h.input === 'controllers' ? null : h.handInput.state(hand);
  return {
    space,
    // The target ray (where it starts and which way it points) and the grip, as WebXR names them.
    // Of an empty hand: the ray it points along and the middle of its palm.
    ray: describePose(state.worldFromRay, frame),
    grip: describePose(state.worldFromGrip, frame),
    pressed,
    thumbstick: [round(state.stick[0]), round(state.stick[1])],
    // What the hand has in it: "controller" or "nothing". An empty hand has a shape.
    holds: state.holding,
    ...(state.holding === 'nothing' ? { shape: state.shape } : {}),
    // Whether the headset knows where it is: an empty hand only while its cameras see it.
    tracked: seen ? seen.tracked : h.controllerTracker.state(hand).localFromRay !== null,
    // Whether the headset sees thumb and index finger pinched together.
    ...(seen ? { pinching: seen.pinching } : {}),
  };
}

/** The nearest point of the room along a line, how far it is, and the surface's name if it has one. */
function roomAlong(t: ControlTarget, origin: ArrayLike<number>, direction: ArrayLike<number>) {
  const distance = t.headset.roomDistance(origin, direction);
  if (distance === null) return null;
  const world = v3.addScaled(origin, direction, distance);
  const surface = surfaceAt(t, world);
  return {
    ...(surface ? { surface } : {}),
    point: point(pose.inverseTransformPoint(worldFromApp(t), world)),
    distance: round(distance),
  };
}

/**
 * Where the eyes truly look: their line of sight from between the eyes, in the space the page
 * uses, and its angles in the head. The page is told none of this, except through the ray of a
 * pinch on a device whose input is the eyes and a pinch.
 */
function eyesState(t: ControlTarget) {
  const h = t.headset;
  const gaze = h.wearer.eyeGaze;
  const worldFromGaze = pose.compose(h.wearer.kinematics.worldFromHead, h.wearer.headFromEyeGaze());
  const line = describePose(worldFromGaze, worldFromApp(t));
  const room =
    h.profile.seeThrough === 'none'
      ? null
      : roomAlong(t, worldFromGaze.p, quat.rotate(worldFromGaze.q, [0, 0, -1]));
  return {
    space: appSpace(t),
    // Degrees in the head: to the left of straight ahead, and up from it.
    yaw: round(gaze.yaw / DEG, 1),
    pitch: round(gaze.pitch / DEG, 1),
    origin: line.position,
    direction: line.forward,
    // The point the eyes are kept on as the head moves, if they were sent to one.
    ...(gaze.point
      ? { keptOn: point(pose.inverseTransformPoint(worldFromApp(t), gaze.point)) }
      : {}),
    // What of the room the eyes look at (see-through devices only).
    ...(room ? { room } : {}),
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
    // The kind of input the device has: "controllers", "hands" or "gaze-pinch".
    input: h.input,
    session: mode
      ? {
          mode,
          // The reference space the page uses: positions here are given in it.
          referenceSpace: appSpace(t),
          framesBegun: runtime?.framesBegun ?? 0,
          framesSubmitted: runtime?.framesSubmitted ?? 0,
          // The frames of the last second: null until the session has run for one.
          appFramesPerSecond:
            runtime && h.nowNs - runtime.sessionStartNs >= 1e9 ? timing.appFps : null,
          repeatedFrames: round(timing.repeatedFraction),
        }
      : null,
    head: { ...headState(t), eyeHeight: round(h.wearer.stance.eyeHeight) },
    // What of the room is in the middle of the wearer's view (see-through devices only).
    gaze: gazeState(t),
    // Where the eyes look, which need not be the middle of the view.
    eyes: eyesState(t),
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
  return roomAlong(t, head.p, quat.rotate(head.q, [0, 0, -1]));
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
    // Where the wearer can walk: the floor inside the walls, less what stands on it. Each is
    // four corners [x, z], as "walk --to" takes a point.
    floor: footprint(frame, h.world.bounds),
    furniture: h.world.obstacles.map((o) => ({
      name: o.name ?? 'a piece of furniture',
      corners: footprint(frame, o),
    })),
    height: round(h.world.height),
  };
}

/** The corners of a rectangle on the floor of the room, [x, z] each, in the page's coordinates. */
function footprint(appFromWorld: Pose, o: FloorObstacle): [number, number][] {
  const corners: [number, number][] = [
    [o.minX, o.minZ],
    [o.maxX, o.minZ],
    [o.maxX, o.maxZ],
    [o.minX, o.maxZ],
  ];
  return corners.map(([x, z]) => {
    const p = pose.transformPoint(appFromWorld, [x, 0, z]);
    return [round(p[0]), round(p[2])];
  });
}

/**
 * What stopped a walk that ended short of the point (x, z) of the room it was sent to: the
 * furniture or the wall the body has come to rest against on that side, or null if nothing is
 * that near.
 */
function inTheWay(t: ControlTarget, x: number, z: number): string | null {
  const h = t.headset;
  const { x: bx, z: bz } = h.wearer.stance;
  // The body comes to rest a little short of touching.
  const reach = h.wearer.config.bodyRadius + 0.2;
  const dx = x - bx,
    dz = z - bz;
  const far = Math.hypot(dx, dz);
  if (far < 1e-6) return null;
  let best: { name: string; gap: number } | null = null;
  // (px, pz) is the point of the thing that is nearest to the body.
  const consider = (name: string, px: number, pz: number) => {
    const gx = px - bx,
      gz = pz - bz;
    const gap = Math.hypot(gx, gz);
    // Only what is on the side the wearer was going.
    if (gap > reach || gx * dx + gz * dz <= 0) return;
    if (!best || gap < best.gap) best = { name, gap };
  };
  const within = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
  for (const o of h.world.obstacles) {
    consider(
      o.name ?? 'a piece of furniture',
      within(bx, o.minX, o.maxX),
      within(bz, o.minZ, o.maxZ),
    );
  }
  const b = h.world.bounds;
  consider('a wall', b.minX, bz);
  consider('a wall', b.maxX, bz);
  consider('a wall', bx, b.minZ);
  consider('a wall', bx, b.maxZ);
  return (best as { name: string } | null)?.name ?? null;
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

/** A sentence for a pixel of the picture at which the wearer sees nothing. */
function notShown(x: number, y: number, aimed: 'controller' | 'hand' | 'eyes'): string {
  const done = aimed === 'eyes' ? 'eyes were turned' : `${aimed} was aimed`;
  return `The wearer sees nothing at the pixel ${x},${y}: it is in the black part of the picture, outside what the lens shows. The ${done} along that line all the same.`;
}

/**
 * Where a point of the room is in the picture of the wearer's view, for a result: the pixel, the
 * picture it is counted in, and whether the wearer can see anything there. Null where there is no
 * picture (no browser).
 */
function inPicture(t: ControlTarget, world: ArrayLike<number>) {
  if (!t.sightPixel) return null;
  const { picture, pixel, shown } = t.sightPixel(world);
  return { pixel, picture, shown };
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
  const held = hands.state(hand).holding === 'controller' ? 'controller' : 'hand';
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
    const { picture, line, shown } = t.sightLine([x, y]);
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
    if (!shown) report.note = notShown(x, y, held);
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
          report.note = `${shown ? '' : `${notShown(x, y, held)} `}The arm could not bring the ${held} onto this line of sight: its ray starts ${round(off * 1000, 0)} mm from the line and points ${round(turned, 1)}° away from it. Turn the wearer toward what is to be clicked, or use the other hand.`;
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

/**
 * Turn the eyes as `click` and `look_eyes` are asked to: to a point given in coordinates, or to
 * what is seen through a pixel of the picture of the wearer's view. Null if neither was given.
 */
function aimEyes(t: ControlTarget, p: Record<string, unknown>): Aimed | null {
  const h = t.headset;
  if (p.target !== undefined && p.pixel !== undefined) {
    throw new CommandError('Give "target" or "pixel", not both.');
  }
  const report: Record<string, unknown> = {};
  let world: Vec3;
  if (p.pixel !== undefined) {
    if (!t.sightLine) {
      throw new CommandError(
        '"pixel" needs the picture of the wearer\'s view, which only a page in a browser has.',
      );
    }
    const [x, y] = p.pixel as number[];
    const { picture, line, shown } = t.sightLine([x, y]);
    if (!line) {
      throw new CommandError(
        `The pixel ${x},${y} is outside the picture of the wearer's view, which is ${picture.width} by ${picture.height} (as "screenshot" gives it).`,
      );
    }
    if (!shown) report.note = notShown(x, y, 'eyes');
    const direction = v3.normalize(line.direction);
    // The picture is one eye's and the eyes' line of sight starts between the two, so it takes a
    // distance to know where to look: that of the room behind the pixel if the wearer sees the
    // room, and an assumed one otherwise.
    const seesRoom =
      h.profile.seeThrough === 'optical' ||
      (h.profile.seeThrough === 'passthrough' && h.showPassthrough);
    const room = seesRoom ? h.roomDistance(line.origin, direction) : null;
    const distance = room ?? ASSUMED_SIGHT_DISTANCE;
    world = v3.addScaled(line.origin, direction, distance);
    report.pixel = [x, y];
    report.picture = picture;
    // How far away the thing at the pixel was taken to be, and why. The eyes' line passes beside
    // a thing at another distance d: by half the distance between the eyes, times |1 − d / this|.
    report.sight = { distance: round(distance), from: room === null ? 'assumed' : 'room' };
  } else if (p.target !== undefined) {
    world = toWorld(t, p.target, p.space);
  } else {
    return null;
  }
  h.wearer.lookWithEyesAt(world);
  return {
    report,
    after() {
      report.eyes = eyesState(t);
      if (h.wearer.eyeGaze.limited) {
        const head = h.wearer.kinematics.worldFromHead;
        const to = v3.normalize(v3.sub(world, head.p));
        const now = quat.rotate(pose.compose(head, h.wearer.headFromEyeGaze()).q, [0, 0, -1]);
        const off = Math.acos(Math.min(1, Math.max(-1, v3.dot(to, now)))) / DEG;
        report.note = `The eyes do not turn that far in the head (${round(EYE_RANGE.side / DEG, 0)}° to a side, ${round(EYE_RANGE.up / DEG, 0)}° up, ${round(EYE_RANGE.down / DEG, 0)}° down): they stopped ${round(off, 1)}° short of the point. Turn the head toward it first, with "look_at".`;
      }
    },
  };
}

/** A sentence for a command that needs a controller, on a device that has none in the hands. */
function noControllers(t: ControlTarget, what: string): CommandError {
  return new CommandError(
    `The device's input is "${t.headset.input}": the hands hold no controllers, so there is no ${what}. A pinch stands for the trigger ("click", "press" and "release" with no "button"). For controllers: set_input {"input": "controllers"}.`,
  );
}

/** On a device without controllers the one control is the pinch, which stands for the trigger. */
function onlyTrigger(t: ControlTarget, p: Record<string, unknown>): ControllerButton {
  const button = ((p.button as string | undefined) ?? 'trigger') as ControllerButton;
  if (t.headset.input !== 'controllers' && button !== 'trigger') {
    throw noControllers(t, `"${button}" to press`);
  }
  return button;
}

/** Hold an empty hand up where the headset's cameras see it, if they do not see it now. */
function holdUpIfUnseen(t: ControlTarget, hand: Handedness): void {
  const h = t.headset;
  if (h.input === 'controllers' || h.handInput.state(hand).tracked) return;
  h.hands.enqueue(hand, { type: 'ready' });
}

/** What to say when the headset does not see an empty hand that was to act. */
function unseen(t: ControlTarget, hand: Handedness): Record<string, unknown> {
  const h = t.headset;
  if (h.input === 'controllers' || h.handInput.state(hand).tracked) return {};
  return {
    note: `The headset does not see the ${hand} hand: it tracks a hand only while more than half of it is in the picture of one of its tracking cameras, which look the way the head faces. So it saw no pinch, and the page has no pose for this hand. Turn the head toward the hand ("look_at"), or hold the hand up in front of the wearer (rest_hand {"ready": true}).`,
  };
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

/**
 * Moving an empty hand can end a pinch that is held, when the hand leaves what the headset's
 * cameras see. `moving` is called before such a move and `ended` after it: what the page was
 * sent, if it was sent anything. (Moving a controller sends the page no event.)
 */
function moving(t: ControlTarget): void {
  if (t.headset.input !== 'controllers') t.takeInputEvents?.();
}
function ended(t: ControlTarget, hand: Handedness): Record<string, unknown> {
  if (t.headset.input === 'controllers') return {};
  const events = sent(t, hand).events as string[] | undefined;
  return events?.length ? { events } : {};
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
      'Returns the simulated time, the device and the kind of input it has ("input": controllers, hands or gaze-pinch), the XR session (mode, frame counts and "appFramesPerSecond", the frames the page finished in the last second of simulated time, which is null until the session has run for a second), where the head and the hands are (in the page\'s WebXR coordinates when there is a session), for each hand what it holds, its shape if it is empty, whether the headset tracks it and whether it sees a pinch, what of the room is in the middle of the wearer\'s view ("gaze"), where the eyes look ("eyes"), the head tracker\'s error, how far virtual content is from its mark, the timing of the display path, the stage switches and the room.',
    params: s.object({}),
    readOnly: true,
    run: (t) => status(t),
  },
  {
    name: 'room',
    summary: 'Describe the room the wearer stands in: its surfaces and named places.',
    details:
      'The simulated room is what a see-through device shows behind the page\'s content, and what its hit tests, planes and depth come from. Returns the named places ("anchors") and the flat surfaces that have names (the floor, the ceiling, the walls, table tops), each as a rectangle: center ± right ± up, facing along its normal. Everything is in the page\'s coordinates ("space" names them), so a surface\'s height can be compared with where the page put something. "floor" and "furniture" say where the wearer can walk: the floor inside the walls, and the footprint of each thing that stands on it, as four corners [x, z]. On a virtual-reality device the wearer sees nothing of this room: it only decides where they can walk.',
    params: s.object({}),
    readOnly: true,
    run: (t) => roomState(t),
  },
  {
    name: 'locate',
    summary: "Say where a point is in the picture of the wearer's view.",
    details:
      'Turns a point in coordinates into the pixel of the picture "screenshot" gives now (960 wide and the left eye, unless the last one taken was asked for otherwise): to read the colour the page drew there, or to give to "click" and "point" as "pixel". Nothing moves. "pixel" is null for a point behind the wearer, and can lie outside the picture for a point that is out of view; "inView" says whether the wearer can see that place of the picture (it is false in the black part, outside what the lens shows). On a device that shows the room, "room" is what of the room lies on the line of sight to the point, if anything is nearer than the point: a thing the page draws there is then behind a real surface. The result is true for this instant: the pixel changes as soon as the head moves.',
    params: s.object(
      { target: s.numbers('The point: [x, y, z] in metres.', 3), space: spaceParam },
      ['target'],
    ),
    readOnly: true,
    run(t, p) {
      if (!t.sightPixel) {
        throw new CommandError(
          '"locate" needs the picture of the wearer\'s view, which only a page in a browser has.',
        );
      }
      const h = t.headset;
      const world = toWorld(t, p.target, p.space);
      const { picture, pixel, shown, distance } = t.sightPixel(world);
      const head = h.wearer.kinematics.worldFromHead;
      const result: Record<string, unknown> = {
        pixel,
        inView: shown,
        // From the eye whose picture it is; from the head for a point behind it.
        distance: round(pixel ? distance : v3.distance(world, head.p)),
        picture,
      };
      if (!pixel) {
        result.note = `The point is behind the wearer, ${round(bearing(t, world), 0)}° round from the way they face: "look_at" turns the head to it.`;
        return result;
      }
      // What of the room is in the way, on a device whose wearer sees the room.
      const seesRoom =
        h.profile.seeThrough === 'optical' ||
        (h.profile.seeThrough === 'passthrough' && h.showPassthrough);
      const line = t.sightLine?.(pixel).line;
      if (seesRoom && line) {
        const origin = line.origin;
        const direction = v3.normalize(v3.sub(world, origin));
        const room = roomAlong(t, origin, direction);
        if (room && room.distance < distance - 0.01) result.room = room;
      }
      return result;
    },
  },
  {
    name: 'wait',
    summary: 'Let simulated time pass.',
    details:
      'The page is woken for every frame that falls in that time, exactly as on the device. Time does not pass between commands, so this is how an animation or a timer in the app gets to run: while a session runs, setTimeout, setInterval and the date of the page follow simulated time, like performance.now(), and a timer fires at its instant between two frames. (Opened with page time "real", they follow the real clock.)',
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
      'The point ends in the middle of the wearer\'s view, to within the small movements of a head that is held still. That is not the middle of the picture "screenshot" gives: the picture is one eye\'s, and an eye sits to one side of the head and sees further outward than toward the nose. "target.pixel" in the result is where the point is in that picture now, for "click" with "pixel" or for reading its colour. The result also says how far off the middle of the view it ended ("target.offCentre", degrees) and, on a see-through device, what of the room is in the middle of the view ("gaze").',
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
      const seen = inPicture(t, target);
      return {
        ...moved(t, elapsedMs),
        target: {
          distance: round(v3.distance(target, head.p)),
          // How far from the middle of the view the target ended, degrees.
          offCentre: round(offTarget, 1),
          // Where it is in the picture of the wearer's view: not the picture's middle.
          ...(seen ? { pixel: seen.pixel } : {}),
        },
        ...(seen ? { picture: seen.picture } : {}),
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
      'Either by a distance relative to where the wearer faces (forward and right, in metres; negative for back and left), or to a point on the floor (to: [x, z]). The wearer walks in a straight line and stops short of walls and furniture: the result says where they ended up, "blocked" is true if that is not where they were sent, and "blockedBy" names what was in the way ("the table", "a wall"). The room is solid on every device, also on one whose wearer sees nothing of it; "room" gives the footprint of what stands on the floor.',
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
      const blocked = short > 0.05;
      if (!blocked) return { ...moved(t, elapsedMs), blocked, shortByMetres: round(short) };
      const by = inTheWay(t, x, z);
      const unseen =
        t.headset.profile.seeThrough === 'none'
          ? ' This device shows the wearer nothing of the room they stand in, but its walls and furniture are there all the same.'
          : '';
      return {
        ...moved(t, elapsedMs),
        blocked,
        shortByMetres: round(short),
        ...(by ? { blockedBy: by } : {}),
        note:
          `The wearer stopped ${round(short, 2)} m short of where they were sent` +
          (by ? `: ${by} is in the way.` : '.') +
          ` A walk goes in a straight line and does not find its way round things: "room" gives the floor and the footprint of everything that stands on it ("furniture").${unseen}`,
      };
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
    summary: 'Point a controller, or an empty hand, at a point, and keep it there.',
    details:
      'The controller\'s ray (the WebXR target ray) is aimed at "target", a point in coordinates, or through "pixel", a pixel of the picture of the wearer\'s view; the hand moves as an arm would. A "screenshot" afterwards shows where the ray goes, before a "click". An empty hand points its own ray the same way, held up where the headset\'s cameras see it. With the eyes and a pinch as input the page has no ray from a hand: aim with "look_eyes"; while a pinch is held, moving the hand moves the pinch\'s ray.',
    params: s.object({
      hand: handParam,
      target: s.numbers('The point to aim at: [x, y, z] in metres.', 3),
      space: spaceParam,
      pixel: pixelParam,
    }),
    async run(t, p) {
      const hand = ((p.hand as string | undefined) ?? 'right') as Handedness;
      moving(t);
      const aimed = aim(t, hand, p);
      if (!aimed) {
        throw new CommandError('Give "target", a point, or "pixel", a pixel of the view.');
      }
      const elapsedMs = await settle(t);
      aimed.after(hand);
      return merge(
        { elapsedMs, hand: handState(t, hand) },
        ended(t, hand),
        aimed.report,
        unseen(t, hand),
      );
    },
  },
  {
    name: 'reach',
    summary: 'Move a hand to a point, as far as the arm reaches.',
    details:
      'A controller ends up pointing along the arm. An empty hand keeps pointing the way it did and only moves, so a pinch that is held is carried along: this is how to drag with hands. The headset tracks an empty hand only while its cameras see it: "tracked" in the result says whether they do, and if the move took a pinching hand out of their view, "events" lists what that sent the page.',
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
      moving(t);
      t.headset.hands.enqueue(hand, { type: 'reachTo', target: toWorld(t, p.target, p.space) });
      return { elapsedMs: await settle(t), hand: handState(t, hand), ...ended(t, hand) };
    },
  },
  {
    name: 'rest_hand',
    summary: 'Lower a hand to the side, or hold it ready in front of the body.',
    params: s.object({
      hand: handParam,
      ready: s.boolean(
        "True holds the controller in front of the body, pointing ahead; an empty hand is held up in front of the face, where the headset's cameras see it.",
        { default: false },
      ),
    }),
    async run(t, p) {
      const hand = ((p.hand as string | undefined) ?? 'right') as Handedness;
      moving(t);
      t.headset.hands.enqueue(hand, { type: p.ready ? 'ready' : 'rest' });
      return { elapsedMs: await settle(t), hand: handState(t, hand), ...ended(t, hand) };
    },
  },
  {
    name: 'click',
    summary: 'Press a control of a controller and let go; with hands as input, pinch and let go.',
    details:
      'With the trigger this is a WebXR "select": the page gets selectstart, select and selectend, and "events" in the result lists what it was given. With "target" or "pixel", the controller is aimed first, as "point" does. The same on every kind of input. Controllers: the trigger. Hands: the hand\'s ray is aimed and thumb and index finger pinch. The eyes and a pinch ("gaze-pinch"): the eyes turn to "target" or to what is seen at "pixel", and the hand pinches. An empty hand that the headset\'s cameras do not see is held up in front of the wearer first.',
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
      const button = onlyTrigger(t, p);
      const eyes = t.headset.input === 'gaze-pinch';
      const aimed = eyes ? aimEyes(t, p) : aim(t, hand, p);
      // An aimed hand is already brought where it is seen.
      if (eyes || !aimed) holdUpIfUnseen(t, hand);
      // The eyes are on their target before the pinch begins: the ray is where they look then.
      let elapsedMs = eyes ? await settle(t) : 0;
      t.takeInputEvents?.();
      t.headset.hands.enqueue(hand, {
        type: 'click',
        button,
        holdSeconds: ((p.holdMs as number | undefined) ?? 120) / 1000,
      });
      elapsedMs = round(elapsedMs + (await settle(t)), 1);
      aimed?.after(hand);
      return merge(
        { elapsedMs, hand: handState(t, hand) },
        sent(t, hand),
        aimed?.report ?? {},
        unseen(t, hand),
      );
    },
  },
  {
    name: 'press',
    summary: 'Press a control of a controller and hold it; with hands as input, pinch and hold.',
    details:
      'It stays pressed until "release". Use it to drag: press, point somewhere else, release. With hands as input the hand pinches thumb and index finger and keeps them together (the page gets selectstart), and "release" opens them again. With the eyes and a pinch, the ray of the pinch starts where the eyes look ("look_eyes" first) and then moves with the hand: move the hand with "reach".',
    params: s.object({
      hand: handParam,
      button: buttonParam,
      value: s.number('How far it is pushed, 0 to 1.', { minimum: 0, maximum: 1, default: 1 }),
    }),
    async run(t, p) {
      const hand = ((p.hand as string | undefined) ?? 'right') as Handedness;
      const button = onlyTrigger(t, p);
      holdUpIfUnseen(t, hand);
      t.takeInputEvents?.();
      t.headset.hands.enqueue(hand, {
        type: 'press',
        button,
        value: (p.value as number | undefined) ?? 1,
      });
      return merge(
        { elapsedMs: await settle(t), hand: handState(t, hand) },
        sent(t, hand),
        unseen(t, hand),
      );
    },
  },
  {
    name: 'release',
    summary: 'Let go of a control that is held; with hands as input, open a pinch.',
    params: s.object({ hand: handParam, button: buttonParam }),
    async run(t, p) {
      const hand = ((p.hand as string | undefined) ?? 'right') as Handedness;
      const button = onlyTrigger(t, p);
      t.takeInputEvents?.();
      t.headset.hands.enqueue(hand, { type: 'release', button });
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
      if (t.headset.input !== 'controllers') throw noControllers(t, 'thumbstick');
      t.headset.hands.enqueue(hand, { type: 'stick', x: p.x as number, y: p.y as number });
      return { elapsedMs: await settle(t), hand: handState(t, hand) };
    },
  },
  {
    name: 'hand_shape',
    summary: 'Give an empty hand a shape: open, relaxed, pinch, point or fist.',
    details:
      'For a device whose input is hands. The fingers move to the shape over a moment and stay in it. "pinch" brings the tips of thumb and index finger together, which the headset takes as the primary action: the page gets selectstart, and select and selectend when another shape opens it ("events" lists them). The other shapes send the page nothing but the joints, if it asked for them.',
    params: s.object(
      {
        hand: handParam,
        shape: s.choice(
          '"open": fingers straight and a little spread. "relaxed": gently curled. "pinch": thumb and index fingertips together. "point": index finger straight, the others curled. "fist": all curled.',
          HAND_SHAPES,
        ),
      },
      ['shape'],
    ),
    async run(t, p) {
      const hand = ((p.hand as string | undefined) ?? 'right') as Handedness;
      if (t.headset.hands.state(hand).holding === 'controller') {
        throw new CommandError(
          `The ${hand} hand holds a controller, so it cannot change its shape. Empty the hands first: set_input {"input": "hands"} (or "gaze-pinch").`,
        );
      }
      t.takeInputEvents?.();
      t.headset.hands.enqueue(hand, { type: 'shape', shape: p.shape as HandShape });
      return merge(
        { elapsedMs: await settle(t), hand: handState(t, hand) },
        sent(t, hand),
        unseen(t, hand),
      );
    },
  },
  {
    name: 'look_eyes',
    summary: 'Turn the eyes, without turning the head.',
    details:
      'The eyes look at "target" (a point), at what is seen through "pixel" (a pixel of the picture of the wearer\'s view), or along "yaw" and "pitch" in the head (0 and 0 is straight ahead, where they look to begin with). Sent to a point they stay on it while the head moves. They turn 40 degrees to a side, 30 up and 40 down, no further: the result says where they look ("eyes") and has a "note" if they stopped short. On a device whose input is the eyes and a pinch ("gaze-pinch"), a pinch sends its ray where the eyes look at that moment. Nothing drawn for the wearer changes with the eyes.',
    params: s.object({
      target: s.numbers('The point to look at: [x, y, z] in metres.', 3),
      space: spaceParam,
      pixel: s.numbers(
        'A pixel of the picture of the wearer\'s view: [x, y] from its top left corner, in the picture "screenshot" gives now. The eyes turn to what is seen there: to the room behind the pixel where the wearer sees the room, and otherwise to a point 2 metres along the line of sight ("sight" in the result says which).',
        2,
      ),
      yaw: s.number('Degrees to the left of straight ahead in the head (negative: to the right).', {
        minimum: -90,
        maximum: 90,
      }),
      pitch: s.number('Degrees up from straight ahead in the head (negative: down).', {
        minimum: -90,
        maximum: 90,
      }),
    }),
    async run(t, p) {
      const wearer = t.headset.wearer;
      const angles = p.yaw !== undefined || p.pitch !== undefined;
      if (angles && (p.target !== undefined || p.pixel !== undefined)) {
        throw new CommandError(
          'Give "target", "pixel", or "yaw" and "pitch": one way to say where.',
        );
      }
      const aimed = angles ? null : aimEyes(t, p);
      if (!angles && !aimed) {
        throw new CommandError(
          'Say where the eyes are to look: "target" (a point), "pixel" (a pixel of the view), or "yaw" and "pitch" (degrees in the head; 0 and 0 is straight ahead).',
        );
      }
      if (angles) {
        wearer.lookWithEyes(
          ((p.yaw as number | undefined) ?? 0) * DEG,
          ((p.pitch as number | undefined) ?? 0) * DEG,
        );
      }
      const elapsedMs = await settle(t);
      aimed?.after('right');
      const limited =
        angles && wearer.eyeGaze.limited
          ? {
              note: `The eyes do not turn that far in the head: ${round(EYE_RANGE.side / DEG, 0)}° to a side, ${round(EYE_RANGE.up / DEG, 0)}° up, ${round(EYE_RANGE.down / DEG, 0)}° down. They stopped at the edge. Turn the head as well, with "look".`,
            }
          : {};
      return merge({ elapsedMs, eyes: eyesState(t) }, aimed?.report ?? {}, limited);
    },
  },
  {
    name: 'set_input',
    summary:
      'Change the kind of input the device has: controllers, hands, or the eyes and a pinch.',
    details:
      '"controllers": a controller in each hand, with a trigger, a squeeze and a thumbstick. "hands": the hands are empty and the headset tracks them; the page gets each as a WebXR input source that points a ray and selects by pinching, with its 25 joints if the session was granted "hand-tracking". "gaze-pinch": the hands are empty; the page gets no input source until a pinch, and then one that lasts as long as the pinch ("transient-pointer"), whose ray starts where the eyes look. The page sees the old input sources go and the new ones come ("inputsourceschange"). A session is granted "hand-tracking" only if the device had hands or gaze-pinch when it began, so choose that before "enter_xr" for a page that draws hands (open --input hands). "status" says which input the device has.',
    params: s.object({ input: s.choice('The kind of input.', INPUT_KINDS) }, ['input']),
    async run(t, p) {
      const kind = p.input as InputKind;
      t.headset.setInput(kind);
      const elapsedMs = await settle(t);
      // A runtime that cannot say is taken to have granted the joints.
      const joints = t.runtime?.sessionMode ? (t.runtime.handJointsGranted ?? true) : true;
      return {
        elapsedMs,
        input: t.headset.input,
        hands: { left: handState(t, 'left'), right: handState(t, 'right') },
        ...(kind !== 'controllers' && !joints
          ? {
              note: 'The session under way was not granted "hand-tracking" (the page did not ask for it, or the device had controllers when the session began), so the page gets the hands without their joints: XRInputSource.hand is null. Start the session with this input for joints.',
            }
          : {}),
      };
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
