/**
 * `XRSpace`, `XRReferenceSpace` and `XRBoundedReferenceSpace`, and the pose arithmetic between
 * spaces ("populate the pose" in the WebXR Device API).
 *
 * Every space is described by a native origin (something the device tracks: the head, the tracking
 * origin, the floor under it, a controller's ray, ...) and an origin offset, the page's own shift
 * of that origin. The device reports everything in its one tracking origin, so the pose of any
 * space in any other is two lookups and a composition.
 */

import { pose, quat } from '../math/index.js';
import type { Pose, PoseLike } from '../math/index.js';
import { XRReferenceSpaceEvent } from './events.js';
import { XRRigidTransform, poseOfTransform, rigidTransformFromPose } from './geometry.js';
import {
  CONSTRUCT,
  STATE,
  defineEventHandlers,
  defineInterface,
  domError,
  guardConstructor,
  makePoint,
  requireArguments,
} from './internal.js';
import type { ConstructKey } from './internal.js';
import type { FrameData, FrameState, SessionState } from './state.js';

/** The reference spaces a page can ask for (WebXR Device API, "XRReferenceSpaceType"). */
export type XRReferenceSpaceType =
  'viewer' | 'local' | 'local-floor' | 'bounded-floor' | 'unbounded';

/** Every value of `XRReferenceSpaceType`. */
export const REFERENCE_SPACE_TYPES: readonly XRReferenceSpaceType[] = [
  'viewer',
  'local',
  'local-floor',
  'bounded-floor',
  'unbounded',
];

/** What a space is attached to. */
export type NativeOrigin =
  | { kind: 'viewer' }
  /** The device's tracking origin. */
  | { kind: 'origin' }
  /** The point on the floor below the tracking origin. */
  | { kind: 'floor' }
  | { kind: 'target-ray'; inputId: string }
  | { kind: 'grip'; inputId: string }
  | { kind: 'joint'; inputId: string; index: number }
  /** A pose fixed in the tracking origin, such as a hit test result. */
  | { kind: 'fixed'; originFromSpace: Pose };

/** The internal state of an `XRSpace`. */
export interface SpaceState {
  session: SessionState;
  origin: NativeOrigin;
  /** The origin offset: the pose of the space the page sees in its native origin. */
  offset: Pose;
}

interface ReferenceSpaceState extends SpaceState {
  type: XRReferenceSpaceType;
  /** The bounds last handed out, and the polygon they were made from. */
  boundsKey: string | null;
  bounds: readonly DOMPointReadOnly[];
}

/** A coordinate system the device can locate. Pages get these from sessions and input sources. */
export class XRSpace extends EventTarget {
  /** @internal */
  readonly [STATE]: SpaceState;

  /** @internal Not constructible by pages. */
  constructor(key: ConstructKey, session: SessionState, origin: NativeOrigin, offset?: PoseLike) {
    guardConstructor(key);
    super();
    this[STATE] = {
      session,
      origin,
      offset: offset ? pose.clone(offset) : pose.identity(),
    };
  }
}
defineInterface(XRSpace, 'XRSpace');

function nativeOriginOf(type: XRReferenceSpaceType): NativeOrigin {
  switch (type) {
    case 'viewer':
      return { kind: 'viewer' };
    case 'local':
    case 'unbounded':
      return { kind: 'origin' };
    case 'local-floor':
    case 'bounded-floor':
      return { kind: 'floor' };
  }
}

/**
 * A space fixed in the room (or, for `'viewer'`, on the head) that a page draws its world in.
 * `'local'` and `'unbounded'` are the device's tracking origin; `'local-floor'` and
 * `'bounded-floor'` are the point on the floor beneath it.
 */
export class XRReferenceSpace extends XRSpace {
  /** @internal */
  declare readonly [STATE]: ReferenceSpaceState;

  /** Called when the origin of this space jumps. */
  declare onreset: ((this: XRReferenceSpace, event: XRReferenceSpaceEvent) => unknown) | null;

  /** @internal Not constructible by pages. */
  constructor(
    key: ConstructKey,
    session: SessionState,
    type: XRReferenceSpaceType,
    offset?: PoseLike,
  ) {
    super(key, session, nativeOriginOf(type), offset);
    const state = this[STATE];
    state.type = type;
    state.boundsKey = null;
    state.bounds = Object.freeze([]);
    if (type !== 'viewer') {
      const spaces = session.referenceSpaces;
      spaces.add(new WeakRef(this));
      if (spaces.size % 128 === 0) {
        for (const ref of spaces) if (ref.deref() === undefined) spaces.delete(ref);
      }
    }
  }

  /**
   * A new reference space whose origin sits at `originOffset` in this one (WebXR Device API,
   * "getOffsetReferenceSpace"): the new origin offset is this space's multiplied by the argument.
   */
  getOffsetReferenceSpace(originOffset: XRRigidTransform): XRReferenceSpace {
    requireArguments(arguments.length, 1, 'XRReferenceSpace.getOffsetReferenceSpace');
    if (!(originOffset instanceof XRRigidTransform)) {
      throw new TypeError('getOffsetReferenceSpace: originOffset must be an XRRigidTransform.');
    }
    const state = this[STATE];
    const offset = pose.compose(state.offset, poseOfTransform(originOffset));
    const Class =
      this instanceof XRBoundedReferenceSpace ? XRBoundedReferenceSpace : XRReferenceSpace;
    return new Class(CONSTRUCT, state.session, state.type, offset);
  }
}
defineInterface(XRReferenceSpace, 'XRReferenceSpace');
defineEventHandlers(XRReferenceSpace, ['reset']);

/** A floor-level reference space that also knows the edge of the area that is safe to move in. */
export class XRBoundedReferenceSpace extends XRReferenceSpace {
  /**
   * The edge of the play area as points on the floor, clockwise seen from above, in this space's
   * coordinates (WebXR Device API, "boundsGeometry"). Empty when the device has no bounds now. The
   * same array is returned until the bounds change.
   */
  get boundsGeometry(): readonly DOMPointReadOnly[] {
    const state = this[STATE];
    const polygon = state.session.runtime.bounds();
    if (polygon === null || polygon.length === 0) {
      if (state.boundsKey !== '') {
        state.boundsKey = '';
        state.bounds = Object.freeze([]);
      }
      return state.bounds;
    }
    const key = polygon.map((point) => `${point.x},${point.z}`).join(';');
    if (key !== state.boundsKey) {
      // Seen from above with −Z away from the viewer, a clockwise polygon has a positive
      // shoelace sum in (x, z).
      let twiceArea = 0;
      for (let i = 0; i < polygon.length; i++) {
        const a = polygon[i];
        const b = polygon[(i + 1) % polygon.length];
        twiceArea += a.x * b.z - b.x * a.z;
      }
      const ordered = twiceArea < 0 ? [...polygon].reverse() : polygon;
      // The points are given in the native origin; the page sees them in the offset space.
      const effectiveFromNative = pose.inverse(state.offset);
      state.bounds = Object.freeze(
        ordered.map((point) => {
          const p = pose.transformPoint(effectiveFromNative, [point.x, 0, point.z]);
          return makePoint(p[0], p[1], p[2], 1);
        }),
      );
      state.boundsKey = key;
    }
    return state.bounds;
  }
}
defineInterface(XRBoundedReferenceSpace, 'XRBoundedReferenceSpace');

/** Where a space is in the tracking origin, and whether that position is a guess. */
interface Located {
  originFromSpace: Pose;
  emulated: boolean;
}

const IDENTITY: PoseLike = { p: [0, 0, 0], q: [0, 0, 0, 1] };

/** Number of joints in a hand (WebXR Hand Input Module). */
const JOINT_COUNT = 25;

function locateNative(
  origin: NativeOrigin,
  data: FrameData,
): { pose: PoseLike; emulated: boolean } | null {
  switch (origin.kind) {
    case 'viewer':
      return data.originFromViewer
        ? { pose: data.originFromViewer, emulated: data.viewerEmulated }
        : null;
    case 'origin':
      return { pose: IDENTITY, emulated: false };
    case 'floor':
      return { pose: { p: [0, -data.floorHeight, 0], q: IDENTITY.q }, emulated: false };
    case 'fixed':
      return { pose: origin.originFromSpace, emulated: false };
    case 'target-ray':
    case 'grip':
    case 'joint': {
      const input = data.inputs.get(origin.inputId);
      if (!input) return null;
      let found: PoseLike | null;
      if (origin.kind === 'target-ray') {
        found = input.originFromTargetRay;
      } else if (origin.kind === 'grip') {
        found = input.originFromGrip;
      } else {
        // WebXR Hand Input Module: a hand's joints are reported all together or not at all.
        const joints = input.hand?.originFromJoint;
        let whole = joints !== undefined && joints.length >= JOINT_COUNT;
        for (let i = 0; whole && i < JOINT_COUNT; i++) whole = joints![i] != null;
        found = whole ? joints![origin.index] : null;
      }
      return found ? { pose: found, emulated: input.emulatedPosition === true } : null;
    }
  }
}

/** The pose of a space in the tracking origin for one frame's data, or null if it is not tracked. */
export function locateSpace(space: XRSpace, data: FrameData): Located | null {
  const state = space[STATE];
  const native = locateNative(state.origin, data);
  if (native === null) return null;
  return { originFromSpace: pose.compose(native.pose, state.offset), emulated: native.emulated };
}

/** The runtime id of the input source a space belongs to, or null for any other space. */
export function inputOfSpace(space: XRSpace): string | null {
  const origin = space[STATE].origin;
  return origin.kind === 'target-ray' || origin.kind === 'grip' || origin.kind === 'joint'
    ? origin.inputId
    : null;
}

/** The session a space belongs to. */
export function sessionOfSpace(space: XRSpace): SessionState {
  return space[STATE].session;
}

/** What is rigidly attached to what: two spaces on the same thing have an exact relative pose. */
function rootOf(origin: NativeOrigin): string {
  switch (origin.kind) {
    case 'viewer':
      return 'viewer';
    case 'target-ray':
    case 'grip':
      return `input:${origin.inputId}`;
    case 'joint':
      return `joint:${origin.inputId}:${origin.index}`;
    default:
      return 'room';
  }
}

/** The result of "populate the pose": where `space` is in `baseSpace`. */
export interface PoseResult {
  baseFromSpace: Pose;
  emulatedPosition: boolean;
  /** Velocities in the base space's axes, when the device reports them for this space. */
  linearVelocity: [number, number, number] | null;
  angularVelocity: [number, number, number] | null;
}

/**
 * WebXR Device API, "populate the pose": the pose of `space` in `baseSpace` at the time of
 * `frame`, or null when either cannot be located. Throws `InvalidStateError` for an inactive frame
 * or a space of another session, and `SecurityError` when the session is hidden.
 */
export function populatePose(
  frame: FrameState,
  space: XRSpace,
  baseSpace: XRSpace,
): PoseResult | null {
  if (!frame.active) {
    throw domError(
      'InvalidStateError',
      'This XRFrame is not active: poses can only be read inside the callback it was passed to.',
    );
  }
  const session = frame.session;
  const spaceState = space[STATE];
  const baseState = baseSpace[STATE];
  if (spaceState.session !== session || baseState.session !== session) {
    throw domError(
      'InvalidStateError',
      'The space belongs to a different XRSession than the frame.',
    );
  }
  // "Poses may be reported" only while the session is not hidden.
  if (session.visibilityState === 'hidden') {
    throw domError('SecurityError', 'Poses cannot be reported while the session is hidden.');
  }
  const spaceInput = inputOfSpace(space);
  const baseInput = inputOfSpace(baseSpace);
  // While another surface has input focus, input sources have no poses.
  if (
    session.visibilityState === 'visible-blurred' &&
    (spaceInput !== null || baseInput !== null)
  ) {
    return null;
  }
  const a = locateSpace(space, frame.data);
  const b = locateSpace(baseSpace, frame.data);
  if (a === null || b === null) return null;
  const sameRoot = rootOf(spaceState.origin) === rootOf(baseState.origin);
  const result: PoseResult = {
    baseFromSpace: pose.compose(pose.inverse(b.originFromSpace), a.originFromSpace),
    emulatedPosition: sameRoot ? false : a.emulated || b.emulated,
    linearVelocity: null,
    angularVelocity: null,
  };
  if (spaceInput !== null && !sameRoot) {
    const input = frame.data.inputs.get(spaceInput);
    if (input?.linearVelocity) {
      const v = quat.rotateInverse(b.originFromSpace.q, input.linearVelocity);
      result.linearVelocity = [v[0], v[1], v[2]];
    }
    if (input?.angularVelocity) {
      const w = quat.rotateInverse(b.originFromSpace.q, input.angularVelocity);
      result.angularVelocity = [w[0], w[1], w[2]];
    }
  }
  return result;
}

/**
 * Fire `reset` on every reference space of a session that the page still holds, because the
 * tracking origin jumped. When the jump is known the event's `transform` is the pose of the
 * space's new origin in its old coordinates.
 */
export function fireReset(
  session: SessionState,
  oldOriginFromNewOrigin: PoseLike | undefined,
): void {
  const oldFloor = session.data.floorHeight;
  const newFloor = session.runtime.originHeightAboveFloor();
  for (const ref of [...session.referenceSpaces]) {
    const space = ref.deref();
    if (space === undefined) {
      session.referenceSpaces.delete(ref);
      continue;
    }
    let transform: XRRigidTransform | null = null;
    if (oldOriginFromNewOrigin) {
      const state = space[STATE];
      const drop = (height: number): PoseLike =>
        state.origin.kind === 'floor' ? { p: [0, -height, 0], q: IDENTITY.q } : IDENTITY;
      const oldOriginFromSpace = pose.compose(drop(oldFloor), state.offset);
      const newOriginFromSpace = pose.compose(drop(newFloor), state.offset);
      transform = rigidTransformFromPose(
        pose.compose(
          pose.inverse(oldOriginFromSpace),
          pose.compose(oldOriginFromNewOrigin, newOriginFromSpace),
        ),
      );
    }
    space.dispatchEvent(new XRReferenceSpaceEvent('reset', { referenceSpace: space, transform }));
  }
}
