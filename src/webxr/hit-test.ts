/**
 * Hit testing (WebXR Hit Test Module): a page subscribes a ray, attached to a space, and reads
 * each frame where that ray meets the real world. The geometry is the device's; this file aims
 * the ray and wraps the answers.
 */

import { pose } from '../math/index.js';
import type { Pose } from '../math/index.js';
import { XRRay, rayComponents } from './geometry.js';
import { listInputSources } from './input.js';
import type { XRInputSource } from './input.js';
import {
  CONSTRUCT,
  STATE,
  defineInterface,
  domError,
  guardConstructor,
  requireArguments,
} from './internal.js';
import type { ConstructKey } from './internal.js';
import { XRPose } from './pose.js';
import type { XRHitTestTrackableType } from './runtime.js';
import { XRSpace, inputOfSpace, locateSpace, populatePose } from './space.js';
import type { FrameState, SessionState } from './state.js';

/** Options of `XRSession.requestHitTestSource()`. */
export interface XRHitTestOptionsInit {
  /** The space the ray is attached to. */
  space: XRSpace;
  /** The kinds of real-world geometry to test against; planes when left out. */
  entityTypes?: XRHitTestTrackableType[];
  /** The ray in that space; from its origin along −Z when left out. */
  offsetRay?: XRRay;
}

/** Options of `XRSession.requestHitTestSourceForTransientInput()`. */
export interface XRTransientInputHitTestOptionsInit {
  /** The input profile name of the transient input sources to follow. */
  profile: string;
  /** The kinds of real-world geometry to test against; planes when left out. */
  entityTypes?: XRHitTestTrackableType[];
  /** The ray in the input source's target ray space; along −Z when left out. */
  offsetRay?: XRRay;
}

/** A subscription to hit tests along a ray attached to a space. */
export class XRHitTestSource {
  /** @internal */
  readonly [STATE]: {
    session: SessionState;
    space: XRSpace;
    entityTypes: readonly XRHitTestTrackableType[];
    offsetRay: XRRay;
  };

  /** @internal Not constructible by pages. */
  constructor(
    key: ConstructKey,
    session: SessionState,
    space: XRSpace,
    entityTypes: readonly XRHitTestTrackableType[],
    offsetRay: XRRay,
  ) {
    guardConstructor(key);
    this[STATE] = { session, space, entityTypes, offsetRay };
  }

  /** Stop the subscription. Throws `InvalidStateError` if it was already stopped. */
  cancel(): void {
    const sources = this[STATE].session.hitTestSources;
    if (!sources.has(this)) {
      throw domError('InvalidStateError', 'This hit test source has already been cancelled.');
    }
    sources.delete(this);
  }
}
defineInterface(XRHitTestSource, 'XRHitTestSource');

/** A subscription to hit tests along the rays of transient input sources (taps, pinches). */
export class XRTransientInputHitTestSource {
  /** @internal */
  readonly [STATE]: {
    session: SessionState;
    profile: string;
    entityTypes: readonly XRHitTestTrackableType[];
    offsetRay: XRRay;
  };

  /** @internal Not constructible by pages. */
  constructor(
    key: ConstructKey,
    session: SessionState,
    profile: string,
    entityTypes: readonly XRHitTestTrackableType[],
    offsetRay: XRRay,
  ) {
    guardConstructor(key);
    this[STATE] = { session, profile, entityTypes, offsetRay };
  }

  /** Stop the subscription. Throws `InvalidStateError` if it was already stopped. */
  cancel(): void {
    const sources = this[STATE].session.transientHitTestSources;
    if (!sources.has(this)) {
      throw domError('InvalidStateError', 'This hit test source has already been cancelled.');
    }
    sources.delete(this);
  }
}
defineInterface(XRTransientInputHitTestSource, 'XRTransientInputHitTestSource');

/** One place where a hit test ray met the world, in one frame. */
export class XRHitTestResult {
  /** @internal */
  readonly [STATE]: { frame: FrameState; originFromHit: Pose; space: XRSpace | null };

  /** @internal Not constructible by pages. */
  constructor(key: ConstructKey, frame: FrameState, originFromHit: Pose) {
    guardConstructor(key);
    this[STATE] = { frame, originFromHit, space: null };
  }

  /**
   * The pose of the hit in `baseSpace`: its position is the point hit and its +Y the surface
   * normal. Only while the frame the result came from is active.
   */
  getPose(baseSpace: XRSpace): XRPose | null {
    requireArguments(arguments.length, 1, 'XRHitTestResult.getPose');
    if (!(baseSpace instanceof XRSpace)) {
      throw new TypeError('XRHitTestResult.getPose: baseSpace must be an XRSpace.');
    }
    const state = this[STATE];
    state.space ??= new XRSpace(CONSTRUCT, state.frame.session, {
      kind: 'fixed',
      originFromSpace: state.originFromHit,
    });
    const result = populatePose(state.frame, state.space, baseSpace);
    return result ? new XRPose(CONSTRUCT, result) : null;
  }
}
defineInterface(XRHitTestResult, 'XRHitTestResult');

/** The hits along the ray of one transient input source, in one frame. */
export class XRTransientInputHitTestResult {
  /** @internal */
  readonly [STATE]: { inputSource: XRInputSource; results: readonly XRHitTestResult[] };

  /** @internal Not constructible by pages. */
  constructor(key: ConstructKey, inputSource: XRInputSource, results: readonly XRHitTestResult[]) {
    guardConstructor(key);
    this[STATE] = { inputSource, results };
  }

  /** The input source whose ray was tested. */
  get inputSource(): XRInputSource {
    return this[STATE].inputSource;
  }

  /** The hits, nearest first. */
  get results(): readonly XRHitTestResult[] {
    return this[STATE].results;
  }
}
defineInterface(XRTransientInputHitTestResult, 'XRTransientInputHitTestResult');

function castRay(
  frame: FrameState,
  space: XRSpace,
  offsetRay: XRRay,
  entityTypes: readonly XRHitTestTrackableType[],
): readonly XRHitTestResult[] {
  // Input sources have no poses while the session lacks input focus, so their rays hit nothing.
  if (frame.session.visibilityState !== 'visible' && inputOfSpace(space) !== null) {
    return Object.freeze([]);
  }
  if (entityTypes.length === 0) return Object.freeze([]);
  const located = locateSpace(space, frame.data);
  if (located === null) return Object.freeze([]);
  const ray = rayComponents(offsetRay);
  const origin = pose.transformPoint(located.originFromSpace, ray.origin);
  const direction = pose.transformDirection(located.originFromSpace, ray.direction);
  const hits = frame.session.runtime.hitTest(
    [origin[0], origin[1], origin[2]],
    [direction[0], direction[1], direction[2]],
    entityTypes,
  );
  return Object.freeze(
    hits.map((hit) => new XRHitTestResult(CONSTRUCT, frame, pose.clone(hit.originFromHit))),
  );
}

/** The results of a hit test source for a frame, worked out on first use and then kept. */
export function hitTestResultsFor(
  frame: FrameState,
  source: XRHitTestSource,
): readonly XRHitTestResult[] {
  let results = frame.hitTestResults.get(source) as readonly XRHitTestResult[] | undefined;
  if (results === undefined) {
    const state = source[STATE];
    results = castRay(frame, state.space, state.offsetRay, state.entityTypes);
    frame.hitTestResults.set(source, results);
  }
  return results;
}

/** The results of a transient-input hit test source for a frame: one entry per matching source. */
export function transientHitTestResultsFor(
  frame: FrameState,
  source: XRTransientInputHitTestSource,
): readonly XRTransientInputHitTestResult[] {
  let results = frame.hitTestResults.get(source) as
    readonly XRTransientInputHitTestResult[] | undefined;
  if (results === undefined) {
    const state = source[STATE];
    const found: XRTransientInputHitTestResult[] = [];
    for (const inputSource of listInputSources(frame.session.inputSources)) {
      const mode = inputSource.targetRayMode;
      if (mode !== 'screen' && mode !== 'transient-pointer') continue;
      // Match on the device's profile names: an inline session hides them from the page.
      const input = frame.data.inputs.get(inputSource[STATE].id);
      if (!input || !input.profiles.includes(state.profile)) continue;
      const hits = castRay(frame, inputSource.targetRaySpace, state.offsetRay, state.entityTypes);
      found.push(new XRTransientInputHitTestResult(CONSTRUCT, inputSource, hits));
    }
    results = Object.freeze(found);
    frame.hitTestResults.set(source, results);
  }
  return results;
}

const TRACKABLE_TYPES: readonly XRHitTestTrackableType[] = ['point', 'plane', 'mesh'];

/** Read the `entityTypes` and `offsetRay` members shared by both hit test option dictionaries. */
export function readHitTestOptions(options: Record<string, unknown>): {
  entityTypes: readonly XRHitTestTrackableType[];
  offsetRay: XRRay;
} {
  let entityTypes: XRHitTestTrackableType[] = ['plane'];
  if (options.entityTypes !== undefined) {
    const given = [...(options.entityTypes as Iterable<unknown>)].map(String);
    for (const type of given) {
      if (!TRACKABLE_TYPES.includes(type as XRHitTestTrackableType)) {
        throw new TypeError(`'${type}' is not a valid XRHitTestTrackableType.`);
      }
    }
    // A list that is given is used as it is. An empty one matches no kind of geometry, so the
    // source never has results (WebXR Hit Test Module, "create a hit test result").
    entityTypes = given as XRHitTestTrackableType[];
  }
  let offsetRay: XRRay;
  if (options.offsetRay === undefined) {
    offsetRay = new XRRay();
  } else if (options.offsetRay instanceof XRRay) {
    offsetRay = options.offsetRay;
  } else {
    throw new TypeError('offsetRay must be an XRRay.');
  }
  return { entityTypes: Object.freeze(entityTypes), offsetRay };
}
