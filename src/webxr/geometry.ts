/**
 * `XRRigidTransform` (WebXR Device API) and `XRRay` (WebXR Hit Test Module): the two geometric
 * value types a page can construct itself.
 */

import { m4, pose, quat } from '../math/index.js';
import type { Pose, PoseLike } from '../math/index.js';
import { CONSTRUCT, STATE, defineInterface, makePoint, toDictionary } from './internal.js';

/** The `DOMPointInit` dictionary: any of x, y, z, w; x, y, z default to 0 and w to 1. */
export interface XRPointInit {
  x?: number;
  y?: number;
  z?: number;
  w?: number;
}

/** The `XRRayDirectionInit` dictionary: defaults to (0, 0, −1) with w = 0. */
export interface XRRayDirectionInit {
  x?: number;
  y?: number;
  z?: number;
  w?: number;
}

function member(dictionary: Record<string, unknown>, key: string, fallback: number): number {
  const value = dictionary[key];
  return value === undefined ? fallback : Number(value);
}

interface RigidTransformState {
  /** The transform as a pose: maps points of the space it describes into the base space. */
  pose: Pose;
  position: DOMPointReadOnly | null;
  orientation: DOMPointReadOnly | null;
  matrix: Float32Array | null;
  inverse: XRRigidTransform | null;
}

/**
 * A position and an orientation: where one space sits in another. A transform maps a point from
 * the space it describes to the space it is expressed in by rotating, then translating.
 */
export class XRRigidTransform {
  /** @internal */
  readonly [STATE]: RigidTransformState;

  /**
   * WebXR Device API, "XRRigidTransform constructor": the position's w must be 1, every component
   * must be finite, and the orientation is normalised (a zero-length one is an error).
   */
  constructor(position?: XRPointInit, orientation?: XRPointInit) {
    if ((position as unknown) === CONSTRUCT) {
      // Our own code building a transform from a pose it already trusts.
      this[STATE] = {
        pose: orientation as unknown as Pose,
        position: null,
        orientation: null,
        matrix: null,
        inverse: null,
      };
      return;
    }
    const p = toDictionary(position, 'XRRigidTransform position');
    const o = toDictionary(orientation, 'XRRigidTransform orientation');
    const px = member(p, 'x', 0);
    const py = member(p, 'y', 0);
    const pz = member(p, 'z', 0);
    const pw = member(p, 'w', 1);
    const ox = member(o, 'x', 0);
    const oy = member(o, 'y', 0);
    const oz = member(o, 'z', 0);
    const ow = member(o, 'w', 1);
    for (const value of [px, py, pz, pw, ox, oy, oz, ow]) {
      if (!Number.isFinite(value)) {
        throw new TypeError('XRRigidTransform: position and orientation must be finite.');
      }
    }
    if (pw !== 1) throw new TypeError('XRRigidTransform: the w of position must be 1.');
    const length = Math.hypot(ox, oy, oz, ow);
    if (length === 0) {
      throw new DOMException(
        'XRRigidTransform: orientation has zero length and cannot be normalised.',
        'InvalidStateError',
      );
    }
    this[STATE] = {
      pose: pose.pose([px, py, pz], [ox / length, oy / length, oz / length, ow / length]),
      position: null,
      orientation: null,
      matrix: null,
      inverse: null,
    };
  }

  /** The translation, as a point with w = 1. */
  get position(): DOMPointReadOnly {
    const state = this[STATE];
    state.position ??= makePoint(state.pose.p[0], state.pose.p[1], state.pose.p[2], 1);
    return state.position;
  }

  /** The rotation, as a unit quaternion (x, y, z, w). */
  get orientation(): DOMPointReadOnly {
    const state = this[STATE];
    const q = state.pose.q;
    state.orientation ??= makePoint(q[0], q[1], q[2], q[3]);
    return state.orientation;
  }

  /**
   * The transform as a 4×4 matrix, column-major: the rotation followed by the translation. The
   * same array is returned every time unless the page detached its buffer.
   */
  get matrix(): Float32Array {
    const state = this[STATE];
    if (state.matrix === null || state.matrix.length !== 16) {
      state.matrix = new Float32Array(pose.toMat4(state.pose));
    }
    return state.matrix;
  }

  /** The transform that undoes this one. Its own `inverse` is this object. */
  get inverse(): XRRigidTransform {
    const state = this[STATE];
    if (state.inverse === null) {
      state.inverse = rigidTransformFromPose(pose.inverse(state.pose));
      state.inverse[STATE].inverse = this;
    }
    return state.inverse;
  }
}
defineInterface(XRRigidTransform, 'XRRigidTransform');

/** Build an `XRRigidTransform` from a pose without the checks a page's input needs. */
export function rigidTransformFromPose(aFromB: PoseLike): XRRigidTransform {
  const copy = pose.clone(aFromB);
  quat.normalize(copy.q, copy.q);
  const Internal = XRRigidTransform as unknown as new (key: symbol, p: Pose) => XRRigidTransform;
  return new Internal(CONSTRUCT, copy);
}

/** The pose an `XRRigidTransform` stands for (do not modify the result). */
export function poseOfTransform(transform: XRRigidTransform): Pose {
  return transform[STATE].pose;
}

interface RayState {
  origin: [number, number, number];
  /** Unit length. */
  direction: [number, number, number];
  originPoint: DOMPointReadOnly | null;
  directionPoint: DOMPointReadOnly | null;
  matrix: Float32Array | null;
}

/** A ray: a point it starts from and a unit direction. Used to aim hit tests. */
export class XRRay {
  /** @internal */
  readonly [STATE]: RayState;

  /**
   * WebXR Hit Test Module, "XRRay constructor". Two forms: `new XRRay(origin, direction)`, with a
   * direction that must not be zero and is normalised, and `new XRRay(transform)`, the ray from
   * the transform's position along its −Z axis.
   */
  constructor(origin?: XRPointInit | XRRigidTransform, direction?: XRRayDirectionInit) {
    if (origin instanceof XRRigidTransform && direction === undefined) {
      const t = origin[STATE].pose;
      const d = quat.rotate(t.q, [0, 0, -1]);
      const n = Math.hypot(d[0], d[1], d[2]);
      this[STATE] = {
        origin: [t.p[0], t.p[1], t.p[2]],
        direction: [d[0] / n, d[1] / n, d[2] / n],
        originPoint: null,
        directionPoint: null,
        matrix: null,
      };
      return;
    }
    const o = toDictionary(origin, 'XRRay origin');
    const d = toDictionary(direction, 'XRRay direction');
    const dx = member(d, 'x', 0);
    const dy = member(d, 'y', 0);
    const dz = member(d, 'z', -1);
    const dw = member(d, 'w', 0);
    // XRRayDirectionInit members are `double`, which Web IDL does not let be NaN or infinite.
    for (const value of [dx, dy, dz, dw]) {
      if (!Number.isFinite(value)) throw new TypeError('XRRay: direction must be finite.');
    }
    if (dx === 0 && dy === 0 && dz === 0) {
      throw new TypeError('XRRay: direction must not be the zero vector.');
    }
    if (dw !== 0) throw new TypeError('XRRay: the w of direction must be 0.');
    if (member(o, 'w', 1) !== 1) throw new TypeError('XRRay: the w of origin must be 1.');
    const n = Math.hypot(dx, dy, dz);
    this[STATE] = {
      origin: [member(o, 'x', 0), member(o, 'y', 0), member(o, 'z', 0)],
      direction: [dx / n, dy / n, dz / n],
      originPoint: null,
      directionPoint: null,
      matrix: null,
    };
  }

  /** Where the ray starts, as a point with w = 1. */
  get origin(): DOMPointReadOnly {
    const state = this[STATE];
    state.originPoint ??= makePoint(state.origin[0], state.origin[1], state.origin[2], 1);
    return state.originPoint;
  }

  /** The ray's unit direction, as a vector with w = 0. */
  get direction(): DOMPointReadOnly {
    const state = this[STATE];
    const d = state.direction;
    state.directionPoint ??= makePoint(d[0], d[1], d[2], 0);
    return state.directionPoint;
  }

  /**
   * The matrix that carries a ray starting at the origin and pointing down −Z onto this ray
   * (WebXR Hit Test Module, "obtain the matrix"): the rotation about z × direction by the angle
   * between them, then the translation to the ray's origin.
   */
  get matrix(): Float32Array {
    const state = this[STATE];
    if (state.matrix === null || state.matrix.length !== 16) {
      const [x, y, z] = state.direction;
      const cosAngle = Math.max(-1, Math.min(1, -z));
      let rotation = quat.quat();
      if (cosAngle > -1 && cosAngle < 1) {
        // z × direction with z = (0, 0, −1).
        rotation = quat.fromAxisAngle([y, -x, 0], Math.acos(cosAngle));
      } else if (cosAngle === -1) {
        rotation = quat.fromAxisAngle([1, 0, 0], Math.PI);
      }
      state.matrix = new Float32Array(m4.fromRotationTranslation(rotation, state.origin));
    }
    return state.matrix;
  }
}
defineInterface(XRRay, 'XRRay');

/** A ray's origin and unit direction as plain numbers. */
export function rayComponents(ray: XRRay): {
  origin: readonly [number, number, number];
  direction: readonly [number, number, number];
} {
  return ray[STATE];
}
