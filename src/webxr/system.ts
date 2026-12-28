/**
 * `XRSystem`: the object behind `navigator.xr`. It answers whether a session mode is supported,
 * creates sessions, and keeps the rules about how many may run at once.
 */

import type { PoseLike } from '../math/index.js';
import { readDepthStateInit, resolveDepthConfiguration } from './depth.js';
import type { DepthRequest, XRDepthStateInit } from './depth.js';
import { resolveFeatures } from './features.js';
import {
  CONSTRUCT,
  STATE,
  defineEventHandlers,
  defineInterface,
  domError,
  guardConstructor,
  toDictionary,
} from './internal.js';
import type { ConstructKey } from './internal.js';
import type { XRHandedness, XRImmersiveSessionMode, XRRuntime, XRSessionMode } from './runtime.js';
import type { XRReferenceSpaceType } from './space.js';
import {
  XRSession,
  createSession,
  markSessionResolved,
  sessionHooks,
  setSessionVisibility,
  shutdownSession,
} from './session.js';
import type { ResolvedOptions } from './state.js';

/** The reference space a page asked for the viewer's pose in: what `onViewerPose` is given. */
export interface ViewerPoseSpace {
  type: XRReferenceSpaceType;
  /** The pose of the space in the device's tracking origin, for this frame. */
  originFromSpace: PoseLike;
  /** The origin offset the page gave the space: the identity unless it made an offset space. */
  originOffset: PoseLike;
}

/** Settings for the WebXR layer. All are optional. */
export interface WebXROptions {
  /**
   * Whether `requestSession()` needs a user gesture, as it does in a browser: immersive sessions
   * always, inline sessions when they ask for features. Default false, so that automated tests
   * and agents can start a session without a click. When true, a request made without transient
   * user activation is rejected with `SecurityError`.
   */
  requireUserActivation?: boolean;
  /**
   * How to tell whether there is a user gesture right now. Default: the
   * `navigator.userActivation.isActive` of the global object the layer is installed on, and
   * false where that does not exist.
   */
  hasUserActivation?: () => boolean;
  /**
   * Whether `new XRWebGLLayer()` for an immersive session throws `InvalidStateError` when the
   * WebGL context was not made XR compatible (by `makeXRCompatible()` or `{ xrCompatible: true }`),
   * as a browser does. Default false, because only some browsers report how a context was
   * created; turn it on to catch a page that forgets the call.
   */
  requireXRCompatible?: boolean;
  /**
   * Receives exceptions thrown by a page's `requestAnimationFrame` callbacks. Default: the
   * platform's `reportError()`, or where there is none (Node) a rethrow from a fresh task, so the
   * error surfaces as an uncaught exception.
   */
  onError?: (error: unknown) => void;
  /**
   * Called each time a session gives the page a reference space, with its type and the
   * session's mode. Not part of WebXR: it lets a tool that drives the page learn which
   * coordinates the page works in.
   */
  onReferenceSpace?: (type: XRReferenceSpaceType, mode: XRSessionMode) => void;
  /**
   * Called each time the page asks a frame for the viewer's pose, with the reference space it
   * asked in: its type, its pose in the device's tracking origin (where the `local` space is)
   * and the origin offset the page has given it. Not part of WebXR: it lets a tool that drives
   * the page speak the coordinates the page draws in, also after the page has moved its space,
   * as a teleport does.
   */
  onViewerPose?: (space: ViewerPoseSpace, mode: XRSessionMode) => void;
  /**
   * Called after the page has been given a `select` or `squeeze` event, or the start or end of
   * one, with the event's type and the hand of its input source. Not part of WebXR: it lets a
   * tool that presses a control say what the page was sent.
   */
  onInputSourceEvent?: (type: string, handedness: XRHandedness) => void;
  /**
   * Schedules one frame of an inline session and returns a function that cancels it. Default:
   * `requestAnimationFrame` of the global object the layer is installed on, or a 16 ms timer where
   * there is none.
   */
  scheduleInlineFrame?: (callback: (time: number) => void) => () => void;
}

/** The `XRSessionInit` dictionary accepted by `requestSession()`. */
export interface XRSessionInit {
  /** Features the session cannot do without: the request fails if one cannot be granted. */
  requiredFeatures?: string[];
  /** Features the session would like: granted when possible. */
  optionalFeatures?: string[];
  /** WebXR DOM Overlays Module: the element to show over the scene. */
  domOverlay?: { root: unknown } | null;
  /**
   * WebXR Depth Sensing Module: how the page wants to read depth. Needed for `'depth-sensing'`
   * to be granted.
   */
  depthSensing?: XRDepthStateInit;
}

const SESSION_MODES: readonly XRSessionMode[] = ['inline', 'immersive-vr', 'immersive-ar'];

interface SystemState {
  runtime: XRRuntime;
  options: ResolvedOptions;
  /** True from an immersive request being accepted until its session exists or it fails. */
  pendingImmersive: boolean;
  activeImmersive: XRSession | null;
  inlineSessions: Set<XRSession>;
  /** Set when the layer is uninstalled: nothing can be started any more. */
  disposed: boolean;
}

interface ScheduleGlobals {
  requestAnimationFrame?: (callback: (time: number) => void) => number;
  cancelAnimationFrame?: (handle: number) => void;
  navigator?: { userActivation?: { isActive?: boolean } };
}

/** Fill in the defaults of `WebXROptions`, reading the platform's functions from `target`. */
export function resolveOptions(options: WebXROptions, target: object): ResolvedOptions {
  const globals = target as ScheduleGlobals;
  return {
    requireUserActivation: options.requireUserActivation === true,
    hasUserActivation:
      options.hasUserActivation ?? (() => globals.navigator?.userActivation?.isActive === true),
    requireXRCompatible: options.requireXRCompatible === true,
    onError: options.onError,
    onReferenceSpace: options.onReferenceSpace,
    onViewerPose: options.onViewerPose,
    onInputSourceEvent: options.onInputSourceEvent,
    scheduleInlineFrame:
      options.scheduleInlineFrame ??
      ((callback) => {
        if (typeof globals.requestAnimationFrame === 'function') {
          const handle = globals.requestAnimationFrame(callback);
          return () => globals.cancelAnimationFrame?.(handle);
        }
        const timer = setTimeout(() => callback(performance.now()), 16);
        return () => clearTimeout(timer);
      }),
  };
}

function readFeatures(value: unknown, name: string): string[] {
  if (value === undefined) return [];
  if (value === null || typeof (value as Iterable<unknown>)[Symbol.iterator] !== 'function') {
    throw new TypeError(`XRSessionInit.${name} must be a sequence of strings.`);
  }
  return [...(value as Iterable<unknown>)].map(String);
}

/**
 * The entry point of WebXR, found at `navigator.xr`. Pages cannot construct it; use
 * `createXRSystem()` or `installWebXR()`.
 */
export class XRSystem extends EventTarget {
  /** @internal */
  readonly [STATE]: SystemState;

  /** Called when the XR device appears, disappears or changes. */
  declare ondevicechange: ((this: XRSystem, event: Event) => unknown) | null;

  /** @internal Not constructible by pages. */
  constructor(key: ConstructKey, runtime: XRRuntime, options: ResolvedOptions) {
    guardConstructor(key);
    super();
    this[STATE] = {
      runtime,
      options,
      pendingImmersive: false,
      activeImmersive: null,
      inlineSessions: new Set(),
      disposed: false,
    };
  }

  /**
   * Whether a session of this mode could be created (WebXR Device API, "isSessionSupported").
   * Inline sessions always can.
   */
  isSessionSupported(mode: XRSessionMode): Promise<boolean> {
    const system = this[STATE];
    if (arguments.length < 1) {
      return Promise.reject(new TypeError('isSessionSupported: 1 argument required.'));
    }
    const wanted = String(mode) as XRSessionMode;
    if (!SESSION_MODES.includes(wanted)) {
      return Promise.reject(
        new TypeError(`isSessionSupported: '${wanted}' is not a valid XRSessionMode.`),
      );
    }
    if (wanted === 'inline') return Promise.resolve(true);
    return Promise.resolve(!system.disposed && system.runtime.supportsMode(wanted));
  }

  /**
   * Start a session (WebXR Device API, "requestSession"). Rejects with `SecurityError` when a user
   * gesture is required and missing, `InvalidStateError` when an immersive session is already
   * running or being started, and `NotSupportedError` when the device does not support the mode or
   * a required feature.
   */
  requestSession(mode: XRSessionMode, options?: XRSessionInit): Promise<XRSession> {
    const system = this[STATE];
    let wanted: XRSessionMode;
    let requiredFeatures: string[];
    let optionalFeatures: string[];
    let overlayRoot: unknown = null;
    let depthRequest: DepthRequest | null = null;
    try {
      if (arguments.length < 1) throw new TypeError('requestSession: 1 argument required.');
      wanted = String(mode) as XRSessionMode;
      if (!SESSION_MODES.includes(wanted)) {
        throw new TypeError(`requestSession: '${wanted}' is not a valid XRSessionMode.`);
      }
      const init = toDictionary(options, 'XRSessionInit');
      requiredFeatures = readFeatures(init.requiredFeatures, 'requiredFeatures');
      optionalFeatures = readFeatures(init.optionalFeatures, 'optionalFeatures');
      if (init.domOverlay !== undefined && init.domOverlay !== null) {
        const overlay = toDictionary(init.domOverlay, 'XRSessionInit.domOverlay');
        if (typeof overlay.root !== 'object' || overlay.root === null) {
          throw new TypeError('XRSessionInit.domOverlay.root must be an Element.');
        }
        overlayRoot = overlay.root;
      }
      if (init.depthSensing !== undefined) depthRequest = readDepthStateInit(init.depthSensing);
    } catch (error) {
      return Promise.reject(error);
    }
    const immersive = wanted !== 'inline';
    const { requireUserActivation, hasUserActivation } = system.options;
    if (immersive) {
      // "Immersive session request is allowed": only from a user gesture.
      if (requireUserActivation && !hasUserActivation()) {
        return Promise.reject(
          domError('SecurityError', 'An immersive session must be requested from a user gesture.'),
        );
      }
      if (system.pendingImmersive || system.activeImmersive !== null) {
        return Promise.reject(
          domError(
            'InvalidStateError',
            'There is already an immersive session, or one is being started.',
          ),
        );
      }
      system.pendingImmersive = true;
    } else {
      // "Inline session request is allowed": asking for features needs a user gesture.
      const asksForFeatures = [...requiredFeatures, ...optionalFeatures].some(
        (feature) => feature !== 'inline-stereo',
      );
      if (asksForFeatures && requireUserActivation && !hasUserActivation()) {
        return Promise.reject(
          domError(
            'SecurityError',
            'An inline session with features must be requested from a user gesture.',
          ),
        );
      }
    }

    return new Promise<XRSession>((resolve, reject) => {
      queueMicrotask(() => {
        try {
          const session = startSession(
            this,
            wanted,
            requiredFeatures,
            optionalFeatures,
            overlayRoot,
            depthRequest,
          );
          // Input sources are announced only once the page could be listening. A frame that a
          // runtime delivers from a microtask it queued while starting would run before the
          // page's continuation; this flag, set by a microtask queued behind it, holds it back.
          queueMicrotask(() => markSessionResolved(session));
          resolve(session);
        } catch (error) {
          reject(error);
        } finally {
          if (immersive) system.pendingImmersive = false;
        }
      });
    });
  }
}
defineInterface(XRSystem, 'XRSystem');
defineEventHandlers(XRSystem, ['devicechange']);

function startSession(
  xr: XRSystem,
  mode: XRSessionMode,
  requiredFeatures: readonly string[],
  optionalFeatures: readonly string[],
  overlayRoot: unknown,
  depthRequest: DepthRequest | null,
): XRSession {
  const system = xr[STATE];
  const runtime = system.runtime;
  if (system.disposed || (mode !== 'inline' && !runtime.supportsMode(mode))) {
    throw domError('NotSupportedError', `The device does not support '${mode}' sessions.`);
  }
  // Depth Sensing Module, "Initialization": without a `depthSensing` dictionary, or when its
  // preferences cannot be met, the feature is unresolved: fatal when required, dropped otherwise.
  const depthConfiguration =
    mode !== 'inline' && depthRequest !== null
      ? resolveDepthConfiguration(depthRequest, runtime.depthSupport?.(mode) ?? null)
      : null;
  const features = resolveFeatures({
    mode,
    requiredFeatures,
    optionalFeatures,
    hasDomOverlayRoot: overlayRoot !== null,
    hasDepthConfiguration: depthConfiguration !== null,
    runtime,
  });
  if (features === null) {
    throw domError('NotSupportedError', 'A required feature is not supported by the device.');
  }
  const depth = features.includes('depth-sensing') ? depthConfiguration : null;
  let session: XRSession;
  const onShutdown = () => {
    if (mode === 'inline') {
      system.inlineSessions.delete(session);
      return;
    }
    if (system.activeImmersive === session) {
      system.activeImmersive = null;
      // Inline sessions are hidden while an immersive one has the device.
      for (const inline of system.inlineSessions) setSessionVisibility(inline, 'visible');
    }
  };
  session = createSession(
    { mode, runtime, options: system.options, features, depth, onShutdown },
    features.includes('dom-overlay'),
  );
  if (mode === 'inline') {
    system.inlineSessions.add(session);
    if (system.activeImmersive !== null) setSessionVisibility(session, 'hidden');
    return session;
  }
  const hooks = sessionHooks(session);
  let started = false;
  runtime.startSession(
    mode satisfies XRImmersiveSessionMode,
    {
      // Frames that arrive before the session exists for the page are dropped.
      onFrame: (frame) => {
        if (started) hooks.onFrame(frame);
      },
      onEnd: hooks.onEnd,
      onVisibility: hooks.onVisibility,
      onReset: hooks.onReset,
    },
    {
      features,
      domOverlayRoot: features.includes('dom-overlay') ? overlayRoot : null,
      depth:
        depth === null
          ? null
          : {
              usage: depth.usage,
              dataFormat: depth.dataFormat,
              type: depth.type,
              matchDepthView: depth.matchDepthView,
            },
    },
  );
  started = true;
  if (session[STATE].ended) {
    throw domError('NotSupportedError', 'The device ended the session while it was starting.');
  }
  system.activeImmersive = session;
  for (const inline of system.inlineSessions) setSessionVisibility(inline, 'hidden');
  return session;
}

/**
 * Make an `XRSystem` on a runtime without touching any global. `target` is where the defaults of
 * the options are read from (`requestAnimationFrame`, `navigator.userActivation`).
 */
export function createXRSystem(
  runtime: XRRuntime,
  options: WebXROptions = {},
  target: object = globalThis,
): XRSystem {
  const xr = new XRSystem(CONSTRUCT, runtime, resolveOptions(options, target));
  runtime.setDeviceChangeListener?.(() => {
    const system = xr[STATE];
    if (system.disposed) return;
    // WebXR Device API, "devicechange": sessions on the old device are shut down, then the event.
    endAllSessions(xr);
    queueMicrotask(() => xr.dispatchEvent(new Event('devicechange')));
  });
  return xr;
}

function endAllSessions(xr: XRSystem): void {
  const system = xr[STATE];
  if (system.activeImmersive) shutdownSession(system.activeImmersive, false);
  for (const session of [...system.inlineSessions]) shutdownSession(session, false);
}

/** End an `XRSystem`'s sessions and detach it from its runtime. It cannot start sessions after. */
export function disposeXRSystem(xr: XRSystem): void {
  const system = xr[STATE];
  if (system.disposed) return;
  endAllSessions(xr);
  system.disposed = true;
  system.runtime.setDeviceChangeListener?.(null);
}
