/**
 * The event classes of the WebXR Device API. Each is an ordinary `Event` with a few read-only
 * attributes, and can be constructed by a page with an init dictionary, as in a browser.
 */

import { STATE, defineInterface, requireArguments, toDictionary } from './internal.js';
import type { XRFrame } from './frame.js';
import type { XRRigidTransform } from './geometry.js';
import type { XRInputSource } from './input.js';
import type { XRSession } from './session.js';
import type { XRReferenceSpace } from './space.js';

function required<T>(dictionary: Record<string, unknown>, key: string, event: string): T {
  const value = dictionary[key];
  if (value === undefined || value === null) {
    throw new TypeError(`Failed to construct '${event}': required member ${key} is missing.`);
  }
  return value as T;
}

/** Init dictionary of `XRSessionEvent`. */
export interface XRSessionEventInit extends EventInit {
  session: XRSession;
}

/** Fired on a session for `end`, `visibilitychange` and `frameratechange`. */
export class XRSessionEvent extends Event {
  /** @internal */
  readonly [STATE]: { session: XRSession };

  constructor(type: string, eventInitDict: XRSessionEventInit) {
    requireArguments(arguments.length, 2, 'XRSessionEvent constructor');
    const init = toDictionary(eventInitDict, 'XRSessionEventInit');
    super(type, init);
    this[STATE] = { session: required(init, 'session', 'XRSessionEvent') };
  }

  /** The session the event is about. */
  get session(): XRSession {
    return this[STATE].session;
  }
}
defineInterface(XRSessionEvent, 'XRSessionEvent');

/** Init dictionary of `XRInputSourceEvent`. */
export interface XRInputSourceEventInit extends EventInit {
  frame: XRFrame;
  inputSource: XRInputSource;
}

/** Fired on a session for `select`, `selectstart`, `selectend` and the three `squeeze` events. */
export class XRInputSourceEvent extends Event {
  /** @internal */
  readonly [STATE]: { frame: XRFrame; inputSource: XRInputSource };

  constructor(type: string, eventInitDict: XRInputSourceEventInit) {
    requireArguments(arguments.length, 2, 'XRInputSourceEvent constructor');
    const init = toDictionary(eventInitDict, 'XRInputSourceEventInit');
    super(type, init);
    this[STATE] = {
      frame: required(init, 'frame', 'XRInputSourceEvent'),
      inputSource: required(init, 'inputSource', 'XRInputSourceEvent'),
    };
  }

  /**
   * A frame for the moment the action happened. It is active while the event is dispatched, and
   * gives poses of spaces but, not being an animation frame, no viewer pose.
   */
  get frame(): XRFrame {
    return this[STATE].frame;
  }

  /** The input source that acted. */
  get inputSource(): XRInputSource {
    return this[STATE].inputSource;
  }
}
defineInterface(XRInputSourceEvent, 'XRInputSourceEvent');

/** Init dictionary of `XRInputSourcesChangeEvent`. */
export interface XRInputSourcesChangeEventInit extends EventInit {
  session: XRSession;
  added: Iterable<XRInputSource>;
  removed: Iterable<XRInputSource>;
}

/** Fired on a session for `inputsourceschange` and `trackedsourceschange`. */
export class XRInputSourcesChangeEvent extends Event {
  /** @internal */
  readonly [STATE]: {
    session: XRSession;
    added: readonly XRInputSource[];
    removed: readonly XRInputSource[];
  };

  constructor(type: string, eventInitDict: XRInputSourcesChangeEventInit) {
    requireArguments(arguments.length, 2, 'XRInputSourcesChangeEvent constructor');
    const init = toDictionary(eventInitDict, 'XRInputSourcesChangeEventInit');
    super(type, init);
    const added = required<Iterable<XRInputSource>>(init, 'added', 'XRInputSourcesChangeEvent');
    const removed = required<Iterable<XRInputSource>>(init, 'removed', 'XRInputSourcesChangeEvent');
    this[STATE] = {
      session: required(init, 'session', 'XRInputSourcesChangeEvent'),
      added: Object.freeze([...added]),
      removed: Object.freeze([...removed]),
    };
  }

  /** The session whose input sources changed. */
  get session(): XRSession {
    return this[STATE].session;
  }

  /** The input sources that appeared. */
  get added(): readonly XRInputSource[] {
    return this[STATE].added;
  }

  /** The input sources that went away. */
  get removed(): readonly XRInputSource[] {
    return this[STATE].removed;
  }
}
defineInterface(XRInputSourcesChangeEvent, 'XRInputSourcesChangeEvent');

/** Init dictionary of `XRReferenceSpaceEvent`. */
export interface XRReferenceSpaceEventInit extends EventInit {
  referenceSpace: XRReferenceSpace;
  transform?: XRRigidTransform | null;
}

/** Fired on a reference space for `reset`. */
export class XRReferenceSpaceEvent extends Event {
  /** @internal */
  readonly [STATE]: { referenceSpace: XRReferenceSpace; transform: XRRigidTransform | null };

  constructor(type: string, eventInitDict: XRReferenceSpaceEventInit) {
    requireArguments(arguments.length, 2, 'XRReferenceSpaceEvent constructor');
    const init = toDictionary(eventInitDict, 'XRReferenceSpaceEventInit');
    super(type, init);
    this[STATE] = {
      referenceSpace: required(init, 'referenceSpace', 'XRReferenceSpaceEvent'),
      transform: (init.transform as XRRigidTransform | null | undefined) ?? null,
    };
  }

  /** The reference space whose origin jumped. */
  get referenceSpace(): XRReferenceSpace {
    return this[STATE].referenceSpace;
  }

  /**
   * The pose of the space's origin after the jump, in its coordinates from before; null when the
   * device could not tell.
   */
  get transform(): XRRigidTransform | null {
    return this[STATE].transform;
  }
}
defineInterface(XRReferenceSpaceEvent, 'XRReferenceSpaceEvent');
