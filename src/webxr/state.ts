/**
 * The internal state of a session and of a frame, as types only.
 *
 * The WebXR classes refer to one another in a circle (a session makes frames, a frame answers
 * about spaces, a space belongs to a session). Keeping the shared state here, with no code, lets
 * every file import the shapes it needs without importing the classes themselves.
 */

import type { PoseLike } from '../math/index.js';
import type {
  RuntimeDepthConfiguration,
  RuntimeDepthSensor,
  RuntimeDepthTextureEncoding,
  RuntimeFrame,
  RuntimeInput,
  RuntimeView,
  XRHandedness,
  XRRuntime,
  XRSessionMode,
  XRVisibilityState,
} from './runtime.js';
import type { XRHitTestSource, XRTransientInputHitTestSource } from './hit-test.js';
import type { XRInputSource, XRInputSourceArray } from './input.js';
import type { XRWebGLLayer } from './layer.js';
import type { LayerBuffers } from './layer-buffers.js';
import type { XRRenderState, XRSession } from './session.js';
import type { XRReferenceSpace, XRReferenceSpaceType, XRSpace } from './space.js';

/** Settings an embedder can change; see `WebXROptions` in system.ts for their meaning. */
export interface ResolvedOptions {
  requireUserActivation: boolean;
  hasUserActivation: () => boolean;
  requireXRCompatible: boolean;
  onError: ((error: unknown) => void) | undefined;
  onReferenceSpace: ((type: XRReferenceSpaceType, mode: XRSessionMode) => void) | undefined;
  onViewerPose:
    | ((
        space: { type: XRReferenceSpaceType; originFromSpace: PoseLike; originOffset: PoseLike },
        mode: XRSessionMode,
      ) => void)
    | undefined;
  onInputSourceEvent: ((type: string, handedness: XRHandedness) => void) | undefined;
  scheduleInlineFrame: (callback: (time: number) => void) => () => void;
}

/** The device state all pose queries of one frame are answered from. */
export interface FrameData {
  /** The runtime's own frame object, handed back to it on submit. */
  runtimeFrame: RuntimeFrame;
  /** Timestamp for the page's callbacks, ms. */
  time: number;
  /** Predicted display time, ms. */
  predictedDisplayTime: number;
  /** The head in the tracking origin, or null when untracked. */
  originFromViewer: PoseLike | null;
  /** Whether the head position is a guess. */
  viewerEmulated: boolean;
  /** Height of the tracking origin above the floor, m. */
  floorHeight: number;
  /** The frame's input sources by runtime id. */
  inputs: ReadonlyMap<string, RuntimeInput>;
  /** The device's views. Empty for an inline session, whose single view comes from its canvas. */
  views: readonly RuntimeView[];
  /** The recommended framebuffer size the views' viewports are given in. */
  framebuffer: { width: number; height: number };
}

/** Dynamic viewport scaling state of one view (WebXR Device API, "XRView"). */
export interface ViewScale {
  /** The scale the page asked for with `requestViewportScale()`. */
  requested: number;
  /** The scale in use. */
  current: number;
  /** Whether the scale may still change in this frame (until `getViewport()` is called). */
  modifiable: boolean;
}

/** One entry of a session's list of animation frame callbacks. */
export interface FrameCallback {
  handle: number;
  callback: (time: number, frame: unknown) => void;
  cancelled: boolean;
}

/** The values of a render state; `XRRenderState` is the read-only object a page sees. */
export interface RenderStateValues {
  depthNear: number;
  depthFar: number;
  inlineVerticalFieldOfView: number | null;
  baseLayer: XRWebGLLayer | null;
  passthroughFullyObscured: boolean | null;
}

/** A session's depth sensing: what was granted, and whether the page has paused it. */
export interface DepthState extends RuntimeDepthConfiguration {
  /** What a `'gpu-optimized'` texture holds, as the device declared. */
  textureEncoding: RuntimeDepthTextureEncoding;
  /** False between `pauseDepthSensing()` and `resumeDepthSensing()`. */
  active: boolean;
}

/**
 * One view's depth for one frame, ready to be handed to the page in any form: the device's image,
 * reprojected into the view when the page wanted that.
 */
export interface PreparedDepth {
  width: number;
  height: number;
  /** Row 0 at the bottom, left to right; a value that is not positive means no reading. */
  readings: Uint16Array | Float32Array;
  /** Factor from a reading to metres. */
  rawValueToMeters: number;
  /** Null when the image is lined up with the view; else where it was taken from. */
  sensor: RuntimeDepthSensor | null;
  /** The buffer made for `XRCPUDepthInformation.data`, once it has been asked for. */
  cpu: { data: ArrayBuffer; rawValueToMeters: number } | null;
}

/** Something that has a size we change and put back: a canvas. */
export interface CanvasLike {
  width: number;
  height: number;
}

/** Everything a session knows. Lives under `STATE` on its `XRSession`. */
export interface SessionState {
  session: XRSession;
  mode: XRSessionMode;
  immersive: boolean;
  runtime: XRRuntime;
  options: ResolvedOptions;
  /** Granted feature descriptors, in the order they were granted. */
  features: readonly string[];
  /** Set by "shut down the session"; nothing works afterwards. */
  ended: boolean;
  /**
   * The specification's "promise resolved" flag: input sources are announced only once the page
   * has had the chance to add its listeners.
   */
  promiseResolved: boolean;
  visibilityState: XRVisibilityState;
  activeRenderState: XRRenderState;
  pendingRenderState: RenderStateValues | null;
  /** The list of animation frame callbacks, and the one being run. */
  callbacks: FrameCallback[];
  runningCallbacks: FrameCallback[];
  nextHandle: number;
  /** The latest device state. */
  data: FrameData;
  /** True while a frame is being processed; hooks that arrive then are held until it ends. */
  inFrame: boolean;
  /** Work held back until the current frame ends. */
  deferred: (() => void)[];
  /** The frame whose callbacks are running, for `XRWebGLLayer.getViewport()`. */
  animationFrame: FrameState | null;
  /** Per view, by index. */
  viewScales: ViewScale[];
  /** The viewer's own space, used by `getViewerPose()`. */
  viewerSpace: XRSpace;
  /** Reference spaces handed to the page, to fire `reset` on. Weak, so they can be collected. */
  referenceSpaces: Set<WeakRef<XRReferenceSpace>>;
  /** The page-visible lists, and every live source by runtime id. */
  inputSources: XRInputSourceArray;
  trackedSources: XRInputSourceArray;
  sources: Map<string, XRInputSource>;
  /** Hit test sources that have not been cancelled. */
  hitTestSources: Set<XRHitTestSource>;
  transientHitTestSources: Set<XRTransientInputHitTestSource>;
  /**
   * For each canvas a layer resized: the size to put back when the session ends, the size we
   * gave it (to tell our own resizing from the page's), and its context.
   */
  canvasSizes: Map<
    CanvasLike,
    {
      width: number;
      height: number;
      ours: { width: number; height: number };
      /** The canvas's context when it is a real WebGL 2 one: resizing takes some care of it. */
      gl: WebGL2RenderingContext | null;
    }
  >;
  /** The framebuffers this session's layers made in the page's WebGL contexts, to free at its end. */
  layerBuffers: Set<LayerBuffers>;
  /** Depth sensing, when `'depth-sensing'` was granted, else null. */
  depth: DepthState | null;
  /** The DOM overlay type when `'dom-overlay'` was granted, else null. */
  domOverlayType: 'screen' | 'floating' | 'head-locked' | null;
  /** The frame rate last seen, to notice changes. */
  lastFrameRate: number | null;
  /** Tells the XRSystem that the session is over. */
  onShutdown: () => void;
  /** Cancels the inline session's scheduled frame, when one is scheduled. */
  cancelInlineFrame: (() => void) | null;
  /** Resolves the promises returned by `end()`. */
  endResolvers: (() => void)[];
}

/** The internal state of an `XRFrame`. */
export interface FrameState {
  session: SessionState;
  data: FrameData;
  /** Poses can be read only while this is true. */
  active: boolean;
  /** True for frames handed to `requestAnimationFrame` callbacks; only they give viewer poses. */
  animationFrame: boolean;
  /** Hit test results worked out so far in this frame, by source. */
  hitTestResults: Map<object, readonly unknown[]>;
  /** Depth asked of the device so far in this frame, by view index; made on first use. */
  depth?: Map<number, PreparedDepth | null>;
}
