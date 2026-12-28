/**
 * `XRSession` and `XRRenderState`, and the frame loop that drives a page.
 *
 * For an immersive session the device sets the pace: the runtime hands over a frame, and this
 * file turns it into what the page observes, in the order the WebXR Device API gives: input
 * sources that came or went, `select` and `squeeze` events, then the page's
 * `requestAnimationFrame` callbacks, and last the render state the page asked for. An inline
 * session draws into the page itself, so its frames are paced by the page's own display.
 */

import { XRInputSourceEvent, XRInputSourcesChangeEvent, XRSessionEvent } from './events.js';
import { XRFrame } from './frame.js';
import { XRHitTestSource, XRTransientInputHitTestSource, readHitTestOptions } from './hit-test.js';
import type { XRHitTestOptionsInit, XRTransientInputHitTestOptionsInit } from './hit-test.js';
import {
  XRInputSource,
  XRInputSourceArray,
  createInputSource,
  disconnectInputSource,
  inputSignature,
  listInputSources,
  setInputSources,
  updateInputSource,
} from './input.js';
import {
  CONSTRUCT,
  STATE,
  defineEventHandlers,
  defineInterface,
  domError,
  guardConstructor,
  reportException,
  requireArguments,
  toDictionary,
  toFiniteNumber,
} from './internal.js';
import type { ConstructKey } from './internal.js';
import {
  XRWebGLLayer,
  beginLayerFrame,
  endLayerFrame,
  fitLayerCanvas,
  layerFramebufferSize,
  layerHandedOver,
  layerViewport,
  sessionOfLayer,
} from './layer.js';
import type { LayerPicture } from './layer.js';
import { resizeCanvas } from './layer-buffers.js';
import type {
  RuntimeFrame,
  RuntimeInput,
  RuntimeSessionHooks,
  XRDepthDataFormat,
  XRDepthType,
  XRDepthUsage,
  XREnvironmentBlendMode,
  XRImmersiveSessionMode,
  XRInteractionMode,
  XRRuntime,
  XRSessionMode,
  XRVisibilityState,
} from './runtime.js';
import {
  REFERENCE_SPACE_TYPES,
  XRBoundedReferenceSpace,
  XRReferenceSpace,
  XRSpace,
  fireReset,
  sessionOfSpace,
} from './space.js';
import type { XRReferenceSpaceType } from './space.js';
import type {
  DepthState,
  FrameData,
  FrameState,
  RenderStateValues,
  ResolvedOptions,
  SessionState,
} from './state.js';
import type { PoseLike } from '../math/index.js';

/** Smallest and largest vertical field of view an inline session may use, radians. */
const MIN_INLINE_FOV = 0.01;
const MAX_INLINE_FOV = 3.13;

/** The `XRRenderStateInit` dictionary accepted by `XRSession.updateRenderState()`. */
export interface XRRenderStateInit {
  /** Near clip distance of the projection matrices, m. */
  depthNear?: number;
  /** Far clip distance of the projection matrices, m. */
  depthFar?: number;
  /** Vertical field of view of an inline session, radians. */
  inlineVerticalFieldOfView?: number;
  /** The layer the session displays. */
  baseLayer?: XRWebGLLayer | null;
  /** WebXR Layers API. Only a list of at most one `XRWebGLLayer` is accepted. */
  layers?: XRWebGLLayer[] | null;
  /** A hint that the page covers the whole view, so passthrough need not be shown. */
  passthroughFullyObscured?: boolean;
}

/**
 * The settings a session renders with. The object is read-only; `updateRenderState()` replaces it
 * at the end of the next frame. It has no `layers` attribute, because the WebXR Layers API is not
 * implemented; libraries take that as the signal to use `XRWebGLLayer`.
 */
export class XRRenderState {
  /** @internal */
  readonly [STATE]: RenderStateValues;

  /** @internal Not constructible by pages. */
  constructor(key: ConstructKey, values: RenderStateValues) {
    guardConstructor(key);
    this[STATE] = values;
  }

  /** Near clip distance of the projection matrices, m. Default 0.1. */
  get depthNear(): number {
    return this[STATE].depthNear;
  }

  /** Far clip distance of the projection matrices, m. Default 1000. */
  get depthFar(): number {
    return this[STATE].depthFar;
  }

  /** Vertical field of view of an inline session, radians (default π/2); null when immersive. */
  get inlineVerticalFieldOfView(): number | null {
    return this[STATE].inlineVerticalFieldOfView;
  }

  /** The layer the session displays, or null when none has been set. */
  get baseLayer(): XRWebGLLayer | null {
    return this[STATE].baseLayer;
  }

  /** The page's hint that it covers the whole view, so passthrough need not be shown. Starts false. */
  get passthroughFullyObscured(): boolean | null {
    return this[STATE].passthroughFullyObscured;
  }
}
defineInterface(XRRenderState, 'XRRenderState');

/** What `XRSystem` supplies to create a session. */
export interface SessionSetup {
  mode: XRSessionMode;
  runtime: XRRuntime;
  options: ResolvedOptions;
  /** Granted feature descriptors. */
  features: readonly string[];
  /** The depth sensing configuration when `'depth-sensing'` is among the features, else null. */
  depth: DepthState | null;
  /** Called once when the session shuts down. */
  onShutdown: () => void;
}

const IDENTITY: PoseLike = { p: [0, 0, 0], q: [0, 0, 0, 1] };

/** The state before the first frame arrives: nothing tracked. */
function initialData(mode: XRSessionMode, runtime: XRRuntime): FrameData {
  const immersive = mode !== 'inline';
  return {
    runtimeFrame: {
      time: 0,
      predictedDisplayTime: 0,
      originFromViewer: null,
      emulatedPosition: false,
      inputs: [],
    },
    time: 0,
    predictedDisplayTime: 0,
    originFromViewer: immersive ? null : IDENTITY,
    viewerEmulated: false,
    floorHeight: runtime.originHeightAboveFloor(),
    inputs: new Map(),
    views: immersive ? runtime.views(mode) : [],
    framebuffer: immersive ? runtime.framebufferSize(mode) : { width: 0, height: 0 },
  };
}

const frameRateLists = new WeakMap<SessionState, { key: string; list: Float32Array }>();

/**
 * A connection between a page and the device: created by `navigator.xr.requestSession()`, it
 * gives the page its frames, its reference spaces and its input, until it ends.
 */
export class XRSession extends EventTarget {
  /** @internal */
  readonly [STATE]: SessionState;

  /** Called when the session has ended. */
  declare onend: ((this: XRSession, event: XRSessionEvent) => unknown) | null;
  /** Called when input sources appear or go away. */
  declare oninputsourceschange:
    ((this: XRSession, event: XRInputSourcesChangeEvent) => unknown) | null;
  /** Called when tracked-only sources appear or go away. */
  declare ontrackedsourceschange:
    ((this: XRSession, event: XRInputSourcesChangeEvent) => unknown) | null;
  /** Called when a primary action completes. */
  declare onselect: ((this: XRSession, event: XRInputSourceEvent) => unknown) | null;
  /** Called when a primary action begins. */
  declare onselectstart: ((this: XRSession, event: XRInputSourceEvent) => unknown) | null;
  /** Called when a primary action ends, completed or not. */
  declare onselectend: ((this: XRSession, event: XRInputSourceEvent) => unknown) | null;
  /** Called when a squeeze action completes. */
  declare onsqueeze: ((this: XRSession, event: XRInputSourceEvent) => unknown) | null;
  /** Called when a squeeze action begins. */
  declare onsqueezestart: ((this: XRSession, event: XRInputSourceEvent) => unknown) | null;
  /** Called when a squeeze action ends, completed or not. */
  declare onsqueezeend: ((this: XRSession, event: XRInputSourceEvent) => unknown) | null;
  /** Called when `visibilityState` changes. */
  declare onvisibilitychange: ((this: XRSession, event: XRSessionEvent) => unknown) | null;
  /** Called when `frameRate` changes. */
  declare onframeratechange: ((this: XRSession, event: XRSessionEvent) => unknown) | null;

  /** @internal Not constructible by pages. */
  constructor(key: ConstructKey, setup: SessionSetup) {
    guardConstructor(key);
    super();
    const immersive = setup.mode !== 'inline';
    const state = {
      session: this,
      mode: setup.mode,
      immersive,
      runtime: setup.runtime,
      options: setup.options,
      features: Object.freeze([...setup.features]),
      ended: false,
      promiseResolved: false,
      visibilityState: 'visible',
      activeRenderState: new XRRenderState(CONSTRUCT, {
        depthNear: 0.1,
        depthFar: 1000,
        inlineVerticalFieldOfView: immersive ? null : Math.PI / 2,
        baseLayer: null,
        passthroughFullyObscured: false,
      }),
      pendingRenderState: null,
      callbacks: [],
      runningCallbacks: [],
      nextHandle: 0,
      data: initialData(setup.mode, setup.runtime),
      inFrame: false,
      deferred: [],
      animationFrame: null,
      viewScales: [],
      referenceSpaces: new Set(),
      inputSources: new XRInputSourceArray(CONSTRUCT),
      trackedSources: new XRInputSourceArray(CONSTRUCT),
      sources: new Map(),
      hitTestSources: new Set(),
      transientHitTestSources: new Set(),
      canvasSizes: new Map(),
      layerBuffers: new Set(),
      depth: setup.depth === null ? null : { ...setup.depth },
      domOverlayType: null,
      lastFrameRate: immersive ? setup.runtime.frameRate() : null,
      onShutdown: setup.onShutdown,
      cancelInlineFrame: null,
      endResolvers: [],
    } as unknown as SessionState;
    state.viewerSpace = new XRSpace(CONSTRUCT, state, { kind: 'viewer' });
    sizeViewScales(state);
    this[STATE] = state;
  }

  /** Whether the session's image can be seen and whether it has input focus. */
  get visibilityState(): XRVisibilityState {
    return this[STATE].visibilityState;
  }

  /** The display's frame rate in Hz; null for an inline session. */
  get frameRate(): number | null {
    const state = this[STATE];
    return state.immersive ? state.runtime.frameRate() : null;
  }

  /** The frame rates `updateTargetFrameRate()` accepts; null when the page cannot choose. */
  get supportedFrameRates(): Float32Array | null {
    const state = this[STATE];
    if (!state.immersive) return null;
    const rates = state.runtime.supportedFrameRates();
    if (rates.length === 0) return null;
    const key = rates.join(',');
    let cached = frameRateLists.get(state);
    if (!cached || cached.key !== key) {
      cached = { key, list: new Float32Array(rates) };
      frameRateLists.set(state, cached);
    }
    return cached.list;
  }

  /** The settings the session is rendering with now. */
  get renderState(): XRRenderState {
    return this[STATE].activeRenderState;
  }

  /** The input sources the user is acting with. A live list: the same object changes over time. */
  get inputSources(): XRInputSourceArray {
    return this[STATE].inputSources;
  }

  /**
   * Sources that are tracked but not used for input. Filled only when `'tracked-sources'` was
   * granted.
   */
  get trackedSources(): XRInputSourceArray {
    return this[STATE].trackedSources;
  }

  /** The feature descriptors granted to this session, defaults included. */
  get enabledFeatures(): readonly string[] {
    return this[STATE].features;
  }

  /** Whether focusing a text field brings up a system keyboard. Never, here. */
  get isSystemKeyboardSupported(): boolean {
    return false;
  }

  /** WebXR AR Module: how the device mixes the page's image with the real world. */
  get environmentBlendMode(): XREnvironmentBlendMode {
    const state = this[STATE];
    return state.immersive
      ? state.runtime.environmentBlendMode(state.mode as XRImmersiveSessionMode)
      : 'opaque';
  }

  /** WebXR AR Module: whether the page's interface belongs on the screen or in the world. */
  get interactionMode(): XRInteractionMode {
    return interactionModeOf(this[STATE].mode, this[STATE].runtime);
  }

  /** WebXR DOM Overlays Module: how the overlay is shown, or null when there is none. */
  get domOverlayState(): { readonly type: string } | null {
    const type = this[STATE].domOverlayType;
    return type === null ? null : overlayStates[type];
  }

  /**
   * WebXR Depth Sensing Module: whether the page reads depth in script (`'cpu-optimized'`, through
   * `XRFrame.getDepthInformation()`) or in a shader (`'gpu-optimized'`, through `XRWebGLBinding`).
   * Throws `InvalidStateError` when the session was not granted `'depth-sensing'`.
   */
  get depthUsage(): XRDepthUsage {
    return depthOf(this[STATE]).usage;
  }

  /**
   * WebXR Depth Sensing Module: how each depth value is stored. Throws `InvalidStateError` when
   * the session was not granted `'depth-sensing'`.
   */
  get depthDataFormat(): XRDepthDataFormat {
    return depthOf(this[STATE]).dataFormat;
  }

  /**
   * WebXR Depth Sensing Module: the kind of depth delivered, or null when the device does not
   * tell raw depth from smoothed. Throws `InvalidStateError` when the session was not granted
   * `'depth-sensing'`.
   */
  get depthType(): XRDepthType | null {
    return depthOf(this[STATE]).type;
  }

  /**
   * WebXR Depth Sensing Module: false while depth sensing is paused, when no depth is handed out.
   * Throws `InvalidStateError` when the session was not granted `'depth-sensing'`.
   */
  get depthActive(): boolean {
    return depthOf(this[STATE]).active;
  }

  /**
   * Stop handing out depth until `resumeDepthSensing()` (WebXR Depth Sensing Module). Only inside
   * a `requestAnimationFrame` callback; `NotSupportedError` without `'depth-sensing'`.
   */
  pauseDepthSensing(): void {
    setDepthActive(this[STATE], false);
  }

  /**
   * Hand out depth again after `pauseDepthSensing()` (WebXR Depth Sensing Module). Only inside a
   * `requestAnimationFrame` callback; `NotSupportedError` without `'depth-sensing'`.
   */
  resumeDepthSensing(): void {
    setDepthActive(this[STATE], true);
  }

  /**
   * Ask for changes to the render state (WebXR Device API, "updateRenderState"). They take effect
   * together at the end of the next frame.
   */
  updateRenderState(state?: XRRenderStateInit): void {
    const session = this[STATE];
    const init = toDictionary(state, 'XRRenderStateInit');
    // Web IDL conversions come first, as in a browser: a bad value is a TypeError.
    const depthNear =
      init.depthNear === undefined ? undefined : toFiniteNumber(init.depthNear, 'depthNear');
    const depthFar =
      init.depthFar === undefined ? undefined : toFiniteNumber(init.depthFar, 'depthFar');
    const inlineFov =
      init.inlineVerticalFieldOfView === undefined
        ? undefined
        : toFiniteNumber(init.inlineVerticalFieldOfView, 'inlineVerticalFieldOfView');
    const obscured =
      init.passthroughFullyObscured === undefined
        ? undefined
        : Boolean(init.passthroughFullyObscured);
    let baseLayer = init.baseLayer as XRWebGLLayer | null | undefined;
    if (baseLayer !== undefined && baseLayer !== null && !(baseLayer instanceof XRWebGLLayer)) {
      throw new TypeError('updateRenderState: baseLayer must be an XRWebGLLayer or null.');
    }
    let layers: unknown[] | undefined;
    if (init.layers !== undefined && init.layers !== null) {
      layers = [...(init.layers as Iterable<unknown>)];
      for (const layer of layers) {
        if (!(layer instanceof XRWebGLLayer)) {
          throw new TypeError('updateRenderState: layers must hold XRLayer objects.');
        }
      }
    }

    if (session.ended) {
      throw domError('InvalidStateError', 'updateRenderState: the session has ended.');
    }
    if (layers !== undefined) {
      // WebXR Layers API, "update the pending layers state", for a session without 'layers'.
      if (baseLayer !== undefined && baseLayer !== null) {
        throw domError(
          'NotSupportedError',
          'updateRenderState: set baseLayer or layers, not both.',
        );
      }
      if (layers.length > 1) {
        throw domError(
          'NotSupportedError',
          "updateRenderState: more than one layer needs the 'layers' feature, which is not supported.",
        );
      }
      baseLayer = (layers[0] as XRWebGLLayer | undefined) ?? null;
    }
    if (baseLayer && sessionOfLayer(baseLayer) !== session) {
      throw domError(
        'InvalidStateError',
        'updateRenderState: baseLayer was created for a different session.',
      );
    }
    if (inlineFov !== undefined && session.immersive) {
      throw domError(
        'InvalidStateError',
        'updateRenderState: inlineVerticalFieldOfView cannot be set on an immersive session.',
      );
    }
    if (
      depthNear === undefined &&
      depthFar === undefined &&
      inlineFov === undefined &&
      baseLayer === undefined &&
      obscured === undefined
    ) {
      return;
    }
    session.pendingRenderState ??= { ...session.activeRenderState[STATE] };
    const pending = session.pendingRenderState;
    if (depthNear !== undefined) pending.depthNear = depthNear;
    if (depthFar !== undefined) pending.depthFar = depthFar;
    if (inlineFov !== undefined) pending.inlineVerticalFieldOfView = inlineFov;
    if (baseLayer !== undefined) pending.baseLayer = baseLayer;
    if (obscured !== undefined) pending.passthroughFullyObscured = obscured;
    scheduleInlineFrame(session);
  }

  /**
   * Ask the display to run at another of `supportedFrameRates` (WebXR Device API,
   * "updateTargetFrameRate").
   */
  updateTargetFrameRate(rate: number): Promise<void> {
    const state = this[STATE];
    if (arguments.length < 1) {
      return Promise.reject(new TypeError('updateTargetFrameRate: 1 argument required.'));
    }
    const wanted = Number(rate);
    if (!Number.isFinite(wanted)) {
      return Promise.reject(new TypeError('updateTargetFrameRate: rate must be a finite number.'));
    }
    if (state.ended) {
      return Promise.reject(domError('InvalidStateError', 'The session has ended.'));
    }
    const supported = this.supportedFrameRates;
    if (supported === null) {
      return Promise.reject(
        domError('InvalidStateError', 'This session does not let the page choose a frame rate.'),
      );
    }
    if (!supported.includes(Math.fround(wanted))) {
      return Promise.reject(
        new TypeError(`updateTargetFrameRate: ${wanted} is not one of supportedFrameRates.`),
      );
    }
    state.runtime.setFrameRate?.(wanted);
    noticeFrameRate(state);
    return Promise.resolve();
  }

  /**
   * Ask for a reference space (WebXR Device API, "requestReferenceSpace"). Rejects with
   * `NotSupportedError` when the type was not granted to the session or the device cannot provide
   * it.
   */
  requestReferenceSpace(type: XRReferenceSpaceType): Promise<XRReferenceSpace> {
    const state = this[STATE];
    if (arguments.length < 1) {
      return Promise.reject(new TypeError('requestReferenceSpace: 1 argument required.'));
    }
    const wanted = String(type) as XRReferenceSpaceType;
    if (!REFERENCE_SPACE_TYPES.includes(wanted)) {
      return Promise.reject(
        new TypeError(`requestReferenceSpace: '${wanted}' is not a valid XRReferenceSpaceType.`),
      );
    }
    if (state.ended) {
      return Promise.reject(domError('InvalidStateError', 'The session has ended.'));
    }
    if (!referenceSpaceSupported(state, wanted)) {
      return Promise.reject(
        domError(
          'NotSupportedError',
          `The '${wanted}' reference space is not available: it was not granted to this session, or the device cannot provide it.`,
        ),
      );
    }
    const Class = wanted === 'bounded-floor' ? XRBoundedReferenceSpace : XRReferenceSpace;
    const space = new Class(CONSTRUCT, state, wanted);
    try {
      state.options.onReferenceSpace?.(wanted, state.mode);
    } catch (error) {
      // A listener's mistake is not the page's: the page still gets its space.
      reportException(error, state.options.onError);
    }
    return Promise.resolve(space);
  }

  /**
   * Run `callback(time, frame)` in the session's next frame. Returns a handle for
   * `cancelAnimationFrame()`, or 0 when the session has ended.
   */
  requestAnimationFrame(callback: (time: number, frame: XRFrame) => void): number {
    requireArguments(arguments.length, 1, 'XRSession.requestAnimationFrame');
    if (typeof callback !== 'function') {
      throw new TypeError('XRSession.requestAnimationFrame: the callback must be a function.');
    }
    const state = this[STATE];
    if (state.ended) return 0;
    const handle = ++state.nextHandle;
    state.callbacks.push({
      handle,
      callback: callback as (time: number, frame: unknown) => void,
      cancelled: false,
    });
    scheduleInlineFrame(state);
    return handle;
  }

  /** Cancel a callback registered with `requestAnimationFrame()` that has not run yet. */
  cancelAnimationFrame(handle: number): void {
    requireArguments(arguments.length, 1, 'XRSession.cancelAnimationFrame');
    const state = this[STATE];
    const id = Number(handle);
    // A callback of the frame in progress is still in the running list: mark it there too.
    for (const entry of state.runningCallbacks) if (entry.handle === id) entry.cancelled = true;
    const index = state.callbacks.findIndex((entry) => entry.handle === id);
    if (index >= 0) {
      state.callbacks[index].cancelled = true;
      state.callbacks.splice(index, 1);
    }
  }

  /**
   * End the session (WebXR Device API, "end"). The `end` event fires and the promise resolves
   * once the device has let go. Rejects with `InvalidStateError` if it had already ended.
   */
  end(): Promise<void> {
    const state = this[STATE];
    if (state.ended) {
      return Promise.reject(domError('InvalidStateError', 'The session has already ended.'));
    }
    const done = new Promise<void>((resolve) => state.endResolvers.push(resolve));
    shutdownSession(this, false);
    return done;
  }

  /**
   * Subscribe to hit tests along a ray attached to a space (WebXR Hit Test Module). Needs the
   * `'hit-test'` feature.
   */
  requestHitTestSource(options: XRHitTestOptionsInit): Promise<XRHitTestSource> {
    const state = this[STATE];
    try {
      requireArguments(arguments.length, 1, 'XRSession.requestHitTestSource');
      const init = toDictionary(options, 'XRHitTestOptionsInit');
      if (!(init.space instanceof XRSpace)) {
        throw new TypeError('requestHitTestSource: options.space must be an XRSpace.');
      }
      const { entityTypes, offsetRay } = readHitTestOptions(init);
      if (!state.features.includes('hit-test')) {
        throw domError('NotSupportedError', "The session was not granted the 'hit-test' feature.");
      }
      if (state.ended) throw domError('InvalidStateError', 'The session has ended.');
      if (sessionOfSpace(init.space) !== state) {
        throw domError('InvalidStateError', 'options.space belongs to a different session.');
      }
      const source = new XRHitTestSource(CONSTRUCT, state, init.space, entityTypes, offsetRay);
      state.hitTestSources.add(source);
      return Promise.resolve(source);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  /**
   * Subscribe to hit tests along the rays of transient input sources with a given profile, such as
   * taps on a phone's screen (WebXR Hit Test Module). Needs the `'hit-test'` feature.
   */
  requestHitTestSourceForTransientInput(
    options: XRTransientInputHitTestOptionsInit,
  ): Promise<XRTransientInputHitTestSource> {
    const state = this[STATE];
    try {
      requireArguments(arguments.length, 1, 'XRSession.requestHitTestSourceForTransientInput');
      const init = toDictionary(options, 'XRTransientInputHitTestOptionsInit');
      if (init.profile === undefined) {
        throw new TypeError('requestHitTestSourceForTransientInput: options.profile is required.');
      }
      const { entityTypes, offsetRay } = readHitTestOptions(init);
      if (!state.features.includes('hit-test')) {
        throw domError('NotSupportedError', "The session was not granted the 'hit-test' feature.");
      }
      if (state.ended) throw domError('InvalidStateError', 'The session has ended.');
      const source = new XRTransientInputHitTestSource(
        CONSTRUCT,
        state,
        String(init.profile),
        entityTypes,
        offsetRay,
      );
      state.transientHitTestSources.add(source);
      return Promise.resolve(source);
    } catch (error) {
      return Promise.reject(error);
    }
  }
}
defineInterface(XRSession, 'XRSession');
defineEventHandlers(XRSession, [
  'end',
  'inputsourceschange',
  'trackedsourceschange',
  'select',
  'selectstart',
  'selectend',
  'squeeze',
  'squeezestart',
  'squeezeend',
  'visibilitychange',
  'frameratechange',
]);

/** The depth state behind the depth attributes, which exist only with `'depth-sensing'`. */
function depthOf(state: SessionState): DepthState {
  if (state.depth === null) {
    throw domError('InvalidStateError', "The session was not granted 'depth-sensing'.");
  }
  return state.depth;
}

/** WebXR Depth Sensing Module, "pauseDepthSensing" and "resumeDepthSensing". */
function setDepthActive(state: SessionState, active: boolean): void {
  if (state.ended) throw domError('InvalidStateError', 'The session has ended.');
  if (state.animationFrame === null || !state.animationFrame.active) {
    throw domError(
      'InvalidStateError',
      'Depth sensing can only be paused or resumed inside a requestAnimationFrame callback.',
    );
  }
  if (state.depth === null) {
    throw domError('NotSupportedError', "The session was not granted 'depth-sensing'.");
  }
  state.depth.active = active;
}

const overlayStates = {
  screen: Object.freeze({ type: 'screen' }),
  floating: Object.freeze({ type: 'floating' }),
  'head-locked': Object.freeze({ type: 'head-locked' }),
};

function interactionModeOf(mode: XRSessionMode, runtime: XRRuntime): XRInteractionMode {
  if (mode === 'inline') return 'screen-space';
  return runtime.interactionMode?.(mode) ?? 'world-space';
}

/** Make a session. Only `XRSystem` does this. */
export function createSession(setup: SessionSetup, domOverlay: boolean): XRSession {
  const session = new XRSession(CONSTRUCT, setup);
  if (domOverlay) {
    // A handheld screen shows the overlay over the camera image; a headset floats it in the world.
    session[STATE].domOverlayType =
      interactionModeOf(setup.mode, setup.runtime) === 'screen-space' ? 'screen' : 'floating';
  }
  return session;
}

/** WebXR Device API, "reference space is supported". */
function referenceSpaceSupported(state: SessionState, type: XRReferenceSpaceType): boolean {
  if (!state.features.includes(type)) return false;
  switch (type) {
    case 'viewer':
      return true;
    case 'local':
    case 'local-floor':
      // An inline session needs a device that reports at least orientation.
      return state.immersive || typeof state.runtime.inlineFrame === 'function';
    case 'bounded-floor':
      return state.immersive && state.runtime.bounds() !== null;
    case 'unbounded':
      return state.immersive;
  }
}

function sizeViewScales(state: SessionState): void {
  const count = state.immersive ? state.data.views.length : 1;
  while (state.viewScales.length < count) {
    state.viewScales.push({ requested: 1, current: 1, modifiable: true });
  }
  state.viewScales.length = count;
}

function noticeFrameRate(state: SessionState): void {
  if (!state.immersive || state.ended) return;
  const rate = state.runtime.frameRate();
  if (rate === state.lastFrameRate) return;
  state.lastFrameRate = rate;
  state.session.dispatchEvent(new XRSessionEvent('frameratechange', { session: state.session }));
}

function makeFrameData(state: SessionState, frame: RuntimeFrame): FrameData {
  const runtime = state.runtime;
  const inputs = new Map<string, RuntimeInput>();
  for (const input of frame.inputs) if (!inputs.has(input.id)) inputs.set(input.id, input);
  return {
    runtimeFrame: frame,
    time: frame.time,
    predictedDisplayTime: frame.predictedDisplayTime,
    originFromViewer: frame.originFromViewer,
    viewerEmulated: frame.emulatedPosition,
    floorHeight: runtime.originHeightAboveFloor(),
    inputs,
    views: state.immersive ? runtime.views(state.mode as XRImmersiveSessionMode) : [],
    framebuffer: state.immersive
      ? runtime.framebufferSize(state.mode as XRImmersiveSessionMode)
      : { width: 0, height: 0 },
  };
}

/**
 * One frame, start to finish (WebXR Device API, "XR animation frame", with the input steps of
 * "XRInputSource" before it).
 */
function processFrame(state: SessionState, runtimeFrame: RuntimeFrame): void {
  if (state.ended || state.inFrame) return;
  state.inFrame = true;
  try {
    const data = makeFrameData(state, runtimeFrame);
    state.data = data;
    sizeViewScales(state);
    const layer = state.activeRenderState[STATE].baseLayer;
    if (layer && state.immersive) fitLayerCanvas(layer);
    noticeFrameRate(state);
    // Input sources are announced only once the page has had its turn after requestSession().
    if (!state.ended && state.promiseResolved) processInputs(state, data);
    if (!state.ended) runAnimationFrame(state, data);
    if (!state.ended) applyPendingRenderState(state);
  } finally {
    state.inFrame = false;
    for (const work of state.deferred.splice(0)) work();
  }
}

function fireInputEvent(
  state: SessionState,
  type: string,
  inputSource: XRInputSource,
  data: FrameData,
): void {
  if (state.ended) return;
  // WebXR Device API, "fire an input source event": the frame is active for the dispatch only. It
  // is not an animation frame, so it gives poses of spaces but no viewer pose.
  const frameState: FrameState = {
    session: state,
    data,
    active: true,
    animationFrame: false,
    hitTestResults: new Map(),
  };
  const frame = new XRFrame(CONSTRUCT, frameState);
  try {
    state.session.dispatchEvent(new XRInputSourceEvent(type, { frame, inputSource }));
  } finally {
    frameState.active = false;
  }
  try {
    state.options.onInputSourceEvent?.(type, inputSource.handedness);
  } catch (error) {
    // A listener's mistake is not the page's.
    reportException(error, state.options.onError);
  }
}

/** The frame's data with one input replaced by a saved copy: for a source that has just gone. */
function dataWithInput(data: FrameData, input: RuntimeInput): FrameData {
  const inputs = new Map(data.inputs);
  inputs.set(input.id, input);
  return { ...data, inputs };
}

function isTransient(source: XRInputSource): boolean {
  const mode = source.targetRayMode;
  return mode === 'screen' || mode === 'transient-pointer';
}

function processInputs(state: SessionState, data: FrameData): void {
  const trackedGranted = state.features.includes('tracked-sources');
  const next: XRInputSource[] = [];
  const added: XRInputSource[] = [];
  const replaced: XRInputSource[] = [];
  for (const input of data.inputs.values()) {
    if (input.trackedOnly === true && !trackedGranted) continue;
    let source = state.sources.get(input.id);
    // A change to a fixed property makes it a new input source for the page.
    if (source && source[STATE].signature !== inputSignature(input)) {
      replaced.push(source);
      source = undefined;
    }
    if (!source) {
      source = createInputSource(state, input);
      added.push(source);
    }
    next.push(source);
  }
  const gone = [...state.sources.values()].filter(
    (source) => !next.includes(source) && !replaced.includes(source),
  );

  // Actions still in progress on a source that is going away end first, while the source is
  // still listed. A transient source (a tap, a pinch) that disappears has completed its action; a
  // tracked one has been disconnected, which ends the action without completing it.
  for (const source of [...gone, ...replaced]) {
    const sourceState = source[STATE];
    const completed = isTransient(source) && gone.includes(source);
    const last = dataWithInput(data, sourceState.lastInput);
    if (sourceState.selecting) {
      sourceState.selecting = false;
      if (completed) fireInputEvent(state, 'select', source, last);
      fireInputEvent(state, 'selectend', source, last);
    }
    if (sourceState.squeezing) {
      sourceState.squeezing = false;
      if (completed) fireInputEvent(state, 'squeeze', source, last);
      fireInputEvent(state, 'squeezeend', source, last);
    }
    if (state.ended) return;
  }

  const removed = [...gone, ...replaced];
  for (const source of removed) disconnectInputSource(source);
  state.sources = new Map(next.map((source) => [source[STATE].id, source]));
  for (const source of next) {
    const input = data.inputs.get(source[STATE].id);
    if (input) updateInputSource(source, input, data.time);
  }
  const primary = (source: XRInputSource) => !source[STATE].tracked;
  const tracked = (source: XRInputSource) => source[STATE].tracked;
  if (added.some(primary) || removed.some(primary)) {
    setInputSources(state.inputSources, next.filter(primary));
    state.session.dispatchEvent(
      new XRInputSourcesChangeEvent('inputsourceschange', {
        session: state.session,
        added: added.filter(primary),
        removed: removed.filter(primary),
      }),
    );
  }
  if (added.some(tracked) || removed.some(tracked)) {
    setInputSources(state.trackedSources, next.filter(tracked));
    state.session.dispatchEvent(
      new XRInputSourcesChangeEvent('trackedsourceschange', {
        session: state.session,
        added: added.filter(tracked),
        removed: removed.filter(tracked),
      }),
    );
  }

  // Input is processed only while the session has input focus.
  if (state.visibilityState !== 'visible') return;
  for (const source of [...listInputSources(state.inputSources)]) {
    if (state.ended) return;
    const sourceState = source[STATE];
    const input = data.inputs.get(sourceState.id);
    if (!input || state.sources.get(sourceState.id) !== source) continue;
    if (input.selecting && !sourceState.selecting) {
      sourceState.selecting = true;
      fireInputEvent(state, 'selectstart', source, data);
    } else if (!input.selecting && sourceState.selecting) {
      sourceState.selecting = false;
      fireInputEvent(state, 'select', source, data);
      fireInputEvent(state, 'selectend', source, data);
    }
    if (input.squeezing && !sourceState.squeezing) {
      sourceState.squeezing = true;
      fireInputEvent(state, 'squeezestart', source, data);
    } else if (!input.squeezing && sourceState.squeezing) {
      sourceState.squeezing = false;
      fireInputEvent(state, 'squeeze', source, data);
      fireInputEvent(state, 'squeezeend', source, data);
    }
  }
}

/** End, without completing, every action in progress: the session is losing input focus. */
function cancelActions(state: SessionState): void {
  for (const source of [...listInputSources(state.inputSources)]) {
    const sourceState = source[STATE];
    if (sourceState.selecting) {
      sourceState.selecting = false;
      fireInputEvent(state, 'selectend', source, state.data);
    }
    if (sourceState.squeezing) {
      sourceState.squeezing = false;
      fireInputEvent(state, 'squeezeend', source, state.data);
    }
  }
}

function runAnimationFrame(state: SessionState, data: FrameData): void {
  for (const scale of state.viewScales) scale.modifiable = true;
  const render = state.activeRenderState[STATE];
  // "A frame should be rendered" only with a base layer; a hidden session gets no callbacks.
  if (render.baseLayer === null || state.visibilityState === 'hidden') return;
  if (state.callbacks.length === 0) return;
  const layer = render.baseLayer;
  // A device's framebuffer starts every frame cleared, and can be drawn to from here on.
  if (state.immersive) beginLayerFrame(layer);
  const running = state.callbacks;
  state.callbacks = [];
  state.runningCallbacks = running;
  const frameState: FrameState = {
    session: state,
    data,
    active: true,
    animationFrame: true,
    hitTestResults: new Map(),
  };
  const frame = new XRFrame(CONSTRUCT, frameState);
  state.animationFrame = frameState;
  let invoked = 0;
  let picture: LayerPicture | null = null;
  try {
    for (const entry of running) {
      if (entry.cancelled) continue;
      if (state.ended) break;
      invoked++;
      try {
        entry.callback.call(undefined, data.time, frame);
      } catch (error) {
        // One callback's exception must not stop the others or the loop.
        reportException(error, state.options.onError);
      }
    }
  } finally {
    state.runningCallbacks = [];
    frameState.active = false;
    state.animationFrame = null;
    // The frame is over for the layer too, whatever happened in it: its framebuffer takes no
    // more drawing, and what was drawn is put where the device can take it.
    if (state.immersive) {
      const drawn = invoked > 0 && !state.ended;
      const wanted = drawn && (state.runtime.keepsPicture?.(data.runtimeFrame) ?? true);
      picture = endLayerFrame(layer, drawn, wanted);
    }
  }
  // Nothing is handed over when no callback ran, or when there is no picture (a lost context).
  if (picture === null) return;
  const size = layerFramebufferSize(layer);
  try {
    state.runtime.submit(data.runtimeFrame, {
      canvas: picture.canvas,
      canvasWidth: picture.canvasWidth,
      canvasHeight: picture.canvasHeight,
      alphaRegion: picture.alphaRegion,
      framebufferWidth: size.width,
      framebufferHeight: size.height,
      viewports: data.views.map((_, index) => layerViewport(layer, index)),
      depthNear: render.depthNear,
      depthFar: render.depthFar,
      passthroughFullyObscured: render.passthroughFullyObscured,
    });
  } finally {
    layerHandedOver(layer);
  }
}

/** WebXR Device API, "apply the pending render state". */
function applyPendingRenderState(state: SessionState): void {
  const pending = state.pendingRenderState;
  if (pending === null) return;
  state.pendingRenderState = null;
  if (pending.inlineVerticalFieldOfView !== null) {
    pending.inlineVerticalFieldOfView = Math.min(
      MAX_INLINE_FOV,
      Math.max(MIN_INLINE_FOV, pending.inlineVerticalFieldOfView),
    );
  }
  // The nearest allowed near plane is 0; any far plane is allowed.
  pending.depthNear = Math.max(0, pending.depthNear);
  state.activeRenderState = new XRRenderState(CONSTRUCT, pending);
  if (pending.baseLayer && state.immersive) fitLayerCanvas(pending.baseLayer);
}

/**
 * An inline session has no device to pace it, so it asks the page's display for a frame whenever
 * there is something to do: callbacks waiting for a session that can render, or a render state to
 * apply.
 */
function scheduleInlineFrame(state: SessionState): void {
  if (state.immersive || state.ended || state.cancelInlineFrame !== null) return;
  if (state.visibilityState === 'hidden') return;
  const canRender = state.activeRenderState[STATE].baseLayer !== null;
  if (state.pendingRenderState === null && !(canRender && state.callbacks.length > 0)) return;
  state.cancelInlineFrame = state.options.scheduleInlineFrame((time) => {
    state.cancelInlineFrame = null;
    if (state.ended) return;
    const frame: RuntimeFrame = state.runtime.inlineFrame?.(time) ?? {
      time,
      predictedDisplayTime: time,
      originFromViewer: IDENTITY,
      emulatedPosition: false,
      inputs: [],
    };
    processFrame(state, frame);
    scheduleInlineFrame(state);
  });
}

/** Change a session's visibility state and tell the page. */
export function setSessionVisibility(session: XRSession, visibility: XRVisibilityState): void {
  const state = session[STATE];
  if (visibility !== 'visible' && visibility !== 'visible-blurred' && visibility !== 'hidden') {
    return;
  }
  // The specification does not let visibility change in the middle of a frame.
  if (state.inFrame) {
    state.deferred.push(() => setSessionVisibility(session, visibility));
    return;
  }
  if (state.ended || state.visibilityState === visibility) return;
  if (state.visibilityState === 'visible') cancelActions(state);
  if (state.ended) return;
  state.visibilityState = visibility;
  session.dispatchEvent(new XRSessionEvent('visibilitychange', { session }));
  scheduleInlineFrame(state);
}

/**
 * WebXR Device API, "shut down the session". `byRuntime` says the device ended it, so the runtime
 * is not told again.
 */
export function shutdownSession(session: XRSession, byRuntime: boolean): void {
  const state = session[STATE];
  if (state.ended) return;
  state.ended = true;
  state.cancelInlineFrame?.();
  state.cancelInlineFrame = null;
  state.callbacks = [];
  state.pendingRenderState = null;
  for (const source of state.sources.values()) disconnectInputSource(source);
  state.hitTestSources.clear();
  state.transientHitTestSources.clear();
  // Give each canvas its size back, unless the page has resized it since and so owns its size.
  for (const [canvas, saved] of state.canvasSizes) {
    if (canvas.width === saved.ours.width && canvas.height === saved.ours.height) {
      resizeCanvas(saved.gl, canvas, saved.width, saved.height);
    }
  }
  state.canvasSizes.clear();
  for (const buffers of state.layerBuffers) buffers.release();
  state.layerBuffers.clear();
  state.onShutdown();
  if (state.immersive && !byRuntime) state.runtime.endSession();
  queueMicrotask(() => {
    session.dispatchEvent(new XRSessionEvent('end', { session }));
    for (const resolve of state.endResolvers.splice(0)) resolve();
  });
}

/** The specification's "promise resolved" flag: from now on input sources are announced. */
export function markSessionResolved(session: XRSession): void {
  session[STATE].promiseResolved = true;
}

/** The calls a runtime makes into an immersive session. */
export function sessionHooks(session: XRSession): RuntimeSessionHooks {
  const state = session[STATE];
  return {
    onFrame: (frame) => processFrame(state, frame),
    onEnd: () => {
      if (state.inFrame) state.deferred.push(() => shutdownSession(session, true));
      else shutdownSession(session, true);
    },
    onVisibility: (visibility) => setSessionVisibility(session, visibility),
    onReset: (oldOriginFromNewOrigin) => {
      const reset = () => {
        if (!state.ended) fireReset(state, oldOriginFromNewOrigin);
      };
      if (state.inFrame) state.deferred.push(reset);
      else reset();
    },
  };
}
