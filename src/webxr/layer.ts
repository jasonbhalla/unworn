/**
 * `XRLayer` and `XRWebGLLayer`: what a page draws a session's frames into.
 *
 * A real device hands the page a framebuffer of its own. The emulated one cannot, so the layer
 * uses the page's own canvas instead: `framebuffer` is `null`, which in WebGL means the canvas's
 * drawing buffer, and for an immersive session the canvas is resized to hold every view side by
 * side. The session puts the canvas's size back when it ends. As a device's framebuffer would be,
 * the drawing buffer is cleared before each animation frame of an immersive session.
 */

import {
  CONSTRUCT,
  STATE,
  defineInterface,
  domError,
  guardConstructor,
  requireArguments,
  toDictionary,
  toFiniteNumber,
} from './internal.js';
import type { ConstructKey } from './internal.js';
import { XRView, XRViewport } from './pose.js';
import type { RuntimeViewport, XRImmersiveSessionMode } from './runtime.js';
import type { XRSession } from './session.js';
import type { CanvasLike, SessionState } from './state.js';

/** Options of the `XRWebGLLayer` constructor (WebXR Device API, "XRWebGLLayerInit"). */
export interface XRWebGLLayerInit {
  /** Ask for an antialiased framebuffer. Default true. */
  antialias?: boolean;
  /** Ask for a depth buffer. Default true. */
  depth?: boolean;
  /** Ask for a stencil buffer. Default false. */
  stencil?: boolean;
  /** Ask for an alpha channel. Default true. */
  alpha?: boolean;
  /** Tell the compositor not to use the depth buffer. Default false. */
  ignoreDepthValues?: boolean;
  /** Size of the framebuffer relative to the recommended size. Default 1. */
  framebufferScaleFactor?: number;
}

/**
 * The parts of a WebGL rendering context the layer uses. A `WebGLRenderingContext` or
 * `WebGL2RenderingContext` fits; so does a small stand-in for tests.
 */
export interface XRWebGLContextLike {
  /** The canvas the context draws into. */
  readonly canvas: CanvasLike;
  /** Size of the drawing buffer; the canvas's size is used when these are missing. */
  readonly drawingBufferWidth?: number;
  readonly drawingBufferHeight?: number;
  isContextLost?(): boolean;
  getContextAttributes?(): { antialias?: boolean; alpha?: boolean; xrCompatible?: boolean } | null;
}

// WebGL constants, by the names the WebGL 1 and 2 specifications give them. Each is typed by its
// declaration in TypeScript's DOM library, so that a wrong number does not compile.
type GL = WebGL2RenderingContext;
const FRAMEBUFFER: GL['FRAMEBUFFER'] = 0x8d40;
const DRAW_FRAMEBUFFER: GL['DRAW_FRAMEBUFFER'] = 0x8ca9;
const FRAMEBUFFER_BINDING: GL['FRAMEBUFFER_BINDING'] = 0x8ca6;
const SCISSOR_TEST: GL['SCISSOR_TEST'] = 0x0c11;
const RASTERIZER_DISCARD: GL['RASTERIZER_DISCARD'] = 0x8c89;
const COLOR_CLEAR_VALUE: GL['COLOR_CLEAR_VALUE'] = 0x0c22;
const DEPTH_CLEAR_VALUE: GL['DEPTH_CLEAR_VALUE'] = 0x0b73;
const STENCIL_CLEAR_VALUE: GL['STENCIL_CLEAR_VALUE'] = 0x0b91;
const COLOR_WRITEMASK: GL['COLOR_WRITEMASK'] = 0x0c23;
const DEPTH_WRITEMASK: GL['DEPTH_WRITEMASK'] = 0x0b72;
const STENCIL_WRITEMASK: GL['STENCIL_WRITEMASK'] = 0x0b98;
const STENCIL_BACK_WRITEMASK: GL['STENCIL_BACK_WRITEMASK'] = 0x8ca5;
const COLOR_BUFFER_BIT: GL['COLOR_BUFFER_BIT'] = 0x4000;
const DEPTH_BUFFER_BIT: GL['DEPTH_BUFFER_BIT'] = 0x0100;
const STENCIL_BUFFER_BIT: GL['STENCIL_BUFFER_BIT'] = 0x0400;
const FRONT: GL['FRONT'] = 0x0404;
const BACK: GL['BACK'] = 0x0405;

/** The stencil bits a WebGL drawing buffer can have: at most eight. */
const STENCIL_BITS = 0xff;

/** The WebGL calls it takes to clear a drawing buffer and put the context back as it was. */
interface ClearGL {
  isContextLost?(): boolean;
  getParameter(name: number): unknown;
  isEnabled(capability: number): boolean;
  enable(capability: number): void;
  disable(capability: number): void;
  bindFramebuffer(target: number, framebuffer: unknown): void;
  clearColor(red: number, green: number, blue: number, alpha: number): void;
  clearDepth(depth: number): void;
  clearStencil(stencil: number): void;
  colorMask(red: boolean, green: boolean, blue: boolean, alpha: boolean): void;
  depthMask(flag: boolean): void;
  stencilMask(mask: number): void;
  stencilMaskSeparate(face: number, mask: number): void;
  clear(bits: number): void;
}

/** Whether a context is a WebGL 2 one, told by a call that only WebGL 2 has. */
export function isWebGL2(context: object): boolean {
  return typeof (context as { texImage3D?: unknown }).texImage3D === 'function';
}

/** Smallest and largest framebuffer scale factor accepted; requests outside are clamped. */
const MIN_FRAMEBUFFER_SCALE = 0.05;
const MAX_FRAMEBUFFER_SCALE = 4;

const compatibleContexts = new WeakSet<object>();

/** Record that `makeXRCompatible()` was called on a context. */
export function markXRCompatible(context: object): void {
  compatibleContexts.add(context);
}

/** Whether a context was made XR compatible, by `makeXRCompatible()` or at creation. */
export function isXRCompatible(context: XRWebGLContextLike): boolean {
  return compatibleContexts.has(context) || context.getContextAttributes?.()?.xrCompatible === true;
}

const warnedOpaque = new WeakSet<object>();

/**
 * WebXR Device API, "XRWebGLLayerInit": a layer made with `alpha` (the default) has a framebuffer
 * with an alpha channel, whatever the canvas has. Here the framebuffer is the canvas, so on a
 * canvas made with `alpha: false` nothing the page leaves clear is see-through, and in a session
 * whose blend mode is `'alpha-blend'` the real world is hidden where a browser would show it.
 * The page is told so in the console, once for each context.
 */
function warnIfCanvasHidesTheWorld(
  session: SessionState,
  context: XRWebGLContextLike,
  init: XRWebGLLayerInit,
): void {
  if (init.alpha !== undefined && !init.alpha) return;
  if (context.getContextAttributes?.()?.alpha !== false) return;
  const blend = session.runtime.environmentBlendMode(session.mode as XRImmersiveSessionMode);
  if (blend !== 'alpha-blend' || warnedOpaque.has(context)) return;
  warnedOpaque.add(context);
  console.warn(
    'Unworn: this XRWebGLLayer draws into a canvas whose WebGL context was created with ' +
      'alpha: false, so the real world is hidden behind it here. In a browser the layer has an ' +
      'alpha channel of its own. Create the context with alpha: true to see the room on the ' +
      'simulated headset.',
  );
}

/** The base of everything a session can display. */
export class XRLayer extends EventTarget {
  /** @internal Not constructible by pages. */
  constructor(key: ConstructKey) {
    guardConstructor(key);
    super();
  }
}
defineInterface(XRLayer, 'XRLayer');

interface WebGLLayerState {
  session: SessionState;
  context: XRWebGLContextLike;
  antialias: boolean;
  ignoreDepthValues: boolean;
  /** False for an inline session, whose image is simply the page's canvas. */
  compositionEnabled: boolean;
  /** The framebuffer scale factor in use. */
  scale: number;
  /** The viewport object last handed out for each view, reused while its rectangle is unchanged. */
  viewports: (XRViewport | undefined)[];
}

/** The state of an `XRSession`, or null when `value` is not one. */
export function sessionStateOf(value: unknown): SessionState | null {
  if (typeof value !== 'object' || value === null) return null;
  const state = (value as { [STATE]?: SessionState })[STATE];
  return state !== undefined && state.session === value ? state : null;
}

/** A layer backed by a WebGL context: the page draws each view into its own viewport. */
export class XRWebGLLayer extends XRLayer {
  /** @internal */
  readonly [STATE]: WebGLLayerState;

  /**
   * WebXR Device API, "XRWebGLLayer constructor". Fails with `InvalidStateError` when the session
   * has ended or the context is lost.
   */
  constructor(session: XRSession, context: XRWebGLContextLike, layerInit?: XRWebGLLayerInit) {
    requireArguments(arguments.length, 2, 'XRWebGLLayer constructor');
    const sessionState = sessionStateOf(session);
    if (sessionState === null) {
      throw new TypeError('XRWebGLLayer: the first argument must be an XRSession.');
    }
    if (typeof context !== 'object' || context === null || !('canvas' in context)) {
      throw new TypeError('XRWebGLLayer: the second argument must be a WebGL rendering context.');
    }
    const init = toDictionary(layerInit, 'XRWebGLLayerInit');
    const requestedScale =
      init.framebufferScaleFactor === undefined
        ? 1
        : toFiniteNumber(init.framebufferScaleFactor, 'framebufferScaleFactor');
    super(CONSTRUCT);

    if (sessionState.ended) {
      throw domError('InvalidStateError', 'XRWebGLLayer: the session has ended.');
    }
    if (context.isContextLost?.() === true) {
      throw domError('InvalidStateError', 'XRWebGLLayer: the WebGL context is lost.');
    }
    if (
      sessionState.immersive &&
      sessionState.options.requireXRCompatible &&
      !isXRCompatible(context)
    ) {
      throw domError(
        'InvalidStateError',
        'XRWebGLLayer: the WebGL context is not XR compatible. Call makeXRCompatible() or create it with { xrCompatible: true }.',
      );
    }
    const antialiasRequested = init.antialias === undefined ? true : Boolean(init.antialias);
    this[STATE] = {
      session: sessionState,
      context,
      // The framebuffer is the canvas, so it is antialiased exactly when the context is.
      antialias: context.getContextAttributes?.()?.antialias ?? antialiasRequested,
      // The emulated compositor takes the colour image only.
      ignoreDepthValues: true,
      compositionEnabled: sessionState.immersive,
      scale: Math.min(MAX_FRAMEBUFFER_SCALE, Math.max(MIN_FRAMEBUFFER_SCALE, requestedScale)),
      viewports: [],
    };
    if (sessionState.immersive) {
      fitLayerCanvas(this);
      warnIfCanvasHidesTheWorld(sessionState, context, init);
    }
  }

  /** Whether the framebuffer is antialiased. */
  get antialias(): boolean {
    return this[STATE].antialias;
  }

  /** True: the emulated compositor does not read the depth buffer. */
  get ignoreDepthValues(): boolean {
    return this[STATE].ignoreDepthValues;
  }

  /** The amount of fixed foveation, or null when the device has none. Always null here. */
  get fixedFoveation(): number | null {
    return null;
  }

  set fixedFoveation(_value: number | null) {
    // Not supported: assignments are ignored, as on any device without foveated rendering.
  }

  /**
   * The framebuffer to draw into. Always `null`: bind it and WebGL draws into the canvas, which is
   * where the emulated device takes the image from.
   */
  get framebuffer(): null {
    return null;
  }

  /** Width of the framebuffer (the canvas's drawing buffer), pixels. */
  get framebufferWidth(): number {
    return layerFramebufferSize(this).width;
  }

  /** Height of the framebuffer (the canvas's drawing buffer), pixels. */
  get framebufferHeight(): number {
    return layerFramebufferSize(this).height;
  }

  /**
   * The part of the framebuffer to draw `view` into (WebXR Device API, "getViewport"). Only for a
   * view of the frame whose `requestAnimationFrame` callbacks are running.
   */
  getViewport(view: XRView): XRViewport | null {
    requireArguments(arguments.length, 1, 'XRWebGLLayer.getViewport');
    if (!(view instanceof XRView)) {
      throw new TypeError('XRWebGLLayer.getViewport: the argument must be an XRView.');
    }
    const state = this[STATE];
    const viewState = view[STATE];
    const session = state.session;
    if (viewState.session !== session) {
      throw domError(
        'InvalidStateError',
        'The view belongs to a different XRSession than the layer.',
      );
    }
    const frame = session.animationFrame;
    if (frame === null || !frame.active || viewState.frame !== frame) {
      throw domError(
        'InvalidStateError',
        'getViewport can only be called with a view of the current animation frame.',
      );
    }
    const scale = session.viewScales[viewState.index];
    if (scale) {
      // A requested viewport scale takes effect at the first getViewport() of a frame.
      if (scale.modifiable && scale.requested !== scale.current) scale.current = scale.requested;
      scale.modifiable = false;
    }
    const rect = layerViewport(this, viewState.index);
    const cached = state.viewports[viewState.index];
    if (
      cached &&
      cached.x === rect.x &&
      cached.y === rect.y &&
      cached.width === rect.width &&
      cached.height === rect.height
    ) {
      return cached;
    }
    const viewport = new XRViewport(CONSTRUCT, rect.x, rect.y, rect.width, rect.height);
    state.viewports[viewState.index] = viewport;
    return viewport;
  }

  /**
   * The framebuffer scale factor at which one framebuffer pixel is one display pixel (WebXR
   * Device API, "getNativeFramebufferScaleFactor"). 0 for a session that has ended.
   */
  static getNativeFramebufferScaleFactor(session: XRSession): number {
    requireArguments(arguments.length, 1, 'XRWebGLLayer.getNativeFramebufferScaleFactor');
    const state = sessionStateOf(session);
    if (state === null) {
      throw new TypeError('getNativeFramebufferScaleFactor: the argument must be an XRSession.');
    }
    if (state.ended) return 0;
    if (!state.immersive) return 1;
    return state.runtime.nativeFramebufferScaleFactor?.(state.mode as XRImmersiveSessionMode) ?? 1;
  }
}
defineInterface(XRWebGLLayer, 'XRWebGLLayer');

/**
 * WebXR Device API, "XRWebGLLayer": the buffers of an opaque framebuffer are cleared before each
 * XR animation frame, whatever the context's `preserveDrawingBuffer`: colour to transparent black,
 * depth to 1, stencil to 0. Here the framebuffer is the canvas's drawing buffer, so that is what
 * is cleared. Renderers count on it: one that hides virtual things behind real ones may draw the
 * real depth first and never clear.
 *
 * A clear is limited by the scissor rectangle, the write masks and (in WebGL 2) rasterizer
 * discard, and goes to whatever framebuffer is bound. All of that is set aside for the clear and
 * put back, with the clear values, exactly as it was. A stand-in context without `clear` is left
 * alone, as is a lost context and the canvas of an inline session.
 */
export function clearLayerFramebuffer(layer: XRWebGLLayer): void {
  const state = layer[STATE];
  if (!state.compositionEnabled) return;
  const gl = state.context as unknown as ClearGL;
  if (typeof gl.clear !== 'function' || typeof gl.getParameter !== 'function') return;
  if (gl.isContextLost?.() === true) return;

  const undo: (() => void)[] = [];
  const webgl2 = isWebGL2(gl);
  const target = webgl2 ? DRAW_FRAMEBUFFER : FRAMEBUFFER;
  // In WebGL 2 this name gives the framebuffer that is drawn to.
  const framebuffer = gl.getParameter(FRAMEBUFFER_BINDING) ?? null;
  if (framebuffer !== null) {
    gl.bindFramebuffer(target, null);
    undo.push(() => gl.bindFramebuffer(target, framebuffer));
  }
  for (const capability of webgl2 ? [SCISSOR_TEST, RASTERIZER_DISCARD] : [SCISSOR_TEST]) {
    if (gl.isEnabled(capability)) {
      gl.disable(capability);
      undo.push(() => gl.enable(capability));
    }
  }
  const colorMask = gl.getParameter(COLOR_WRITEMASK) as ArrayLike<boolean>;
  if (!(colorMask[0] && colorMask[1] && colorMask[2] && colorMask[3])) {
    gl.colorMask(true, true, true, true);
    undo.push(() => gl.colorMask(colorMask[0], colorMask[1], colorMask[2], colorMask[3]));
  }
  if (gl.getParameter(DEPTH_WRITEMASK) !== true) {
    gl.depthMask(true);
    undo.push(() => gl.depthMask(false));
  }
  const stencilFront = gl.getParameter(STENCIL_WRITEMASK) as number;
  const stencilBack = gl.getParameter(STENCIL_BACK_WRITEMASK) as number;
  if ((stencilFront & STENCIL_BITS) !== STENCIL_BITS) {
    gl.stencilMaskSeparate(FRONT, STENCIL_BITS);
    undo.push(() => gl.stencilMaskSeparate(FRONT, stencilFront));
  }
  if ((stencilBack & STENCIL_BITS) !== STENCIL_BITS) {
    gl.stencilMaskSeparate(BACK, STENCIL_BITS);
    undo.push(() => gl.stencilMaskSeparate(BACK, stencilBack));
  }
  const color = gl.getParameter(COLOR_CLEAR_VALUE) as ArrayLike<number>;
  if (color[0] !== 0 || color[1] !== 0 || color[2] !== 0 || color[3] !== 0) {
    gl.clearColor(0, 0, 0, 0);
    undo.push(() => gl.clearColor(color[0], color[1], color[2], color[3]));
  }
  const depth = gl.getParameter(DEPTH_CLEAR_VALUE) as number;
  if (depth !== 1) {
    gl.clearDepth(1);
    undo.push(() => gl.clearDepth(depth));
  }
  const stencil = gl.getParameter(STENCIL_CLEAR_VALUE) as number;
  if (stencil !== 0) {
    gl.clearStencil(0);
    undo.push(() => gl.clearStencil(stencil));
  }
  try {
    gl.clear(COLOR_BUFFER_BIT | DEPTH_BUFFER_BIT | STENCIL_BUFFER_BIT);
  } finally {
    for (let i = undo.length - 1; i >= 0; i--) undo[i]();
  }
}

/** The session a layer was created for. */
export function sessionOfLayer(layer: XRWebGLLayer): SessionState {
  return layer[STATE].session;
}

/** The canvas a layer draws into. */
export function canvasOfLayer(layer: XRWebGLLayer): CanvasLike {
  return layer[STATE].context.canvas;
}

/** The size of a layer's framebuffer: the drawing buffer of its canvas. */
export function layerFramebufferSize(layer: XRWebGLLayer): { width: number; height: number } {
  const context = layer[STATE].context;
  return {
    width: context.drawingBufferWidth ?? context.canvas.width,
    height: context.drawingBufferHeight ?? context.canvas.height,
  };
}

/**
 * Give an immersive session's canvas the size its framebuffer needs: the device's recommended
 * size times the layer's scale factor. The size the canvas had is remembered for the end of the
 * session; if the page resized the canvas in the meantime, that newer size is the one remembered.
 */
export function fitLayerCanvas(layer: XRWebGLLayer): void {
  const state = layer[STATE];
  const session = state.session;
  if (!session.immersive || session.ended) return;
  const recommended = session.runtime.framebufferSize(session.mode as XRImmersiveSessionMode);
  const width = Math.max(1, Math.round(recommended.width * state.scale));
  const height = Math.max(1, Math.round(recommended.height * state.scale));
  const canvas = state.context.canvas;
  if (canvas.width === width && canvas.height === height && session.canvasSizes.has(canvas)) return;
  const saved = session.canvasSizes.get(canvas);
  if (!saved) {
    session.canvasSizes.set(canvas, {
      width: canvas.width,
      height: canvas.height,
      ours: { width, height },
    });
  } else {
    if (canvas.width !== saved.ours.width || canvas.height !== saved.ours.height) {
      saved.width = canvas.width;
      saved.height = canvas.height;
    }
    saved.ours = { width, height };
  }
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
}

/**
 * The rectangle a view is drawn into, in pixels of the layer's framebuffer: the device's viewport
 * for the view, rescaled to the framebuffer's actual size, then shrunk by the view's viewport
 * scale. An inline session's single view covers the whole canvas.
 */
export function layerViewport(layer: XRWebGLLayer, index: number): RuntimeViewport {
  const state = layer[STATE];
  const session = state.session;
  const size = layerFramebufferSize(layer);
  if (!state.compositionEnabled) return { x: 0, y: 0, width: size.width, height: size.height };
  const view = session.data.views[index];
  const full = session.data.framebuffer;
  if (!view || !(full.width > 0) || !(full.height > 0)) return { x: 0, y: 0, width: 0, height: 0 };
  const sx = size.width / full.width;
  const sy = size.height / full.height;
  // Scale the edges, not the sizes, so that neighbouring viewports still meet exactly.
  const x0 = Math.round(view.viewport.x * sx);
  const x1 = Math.round((view.viewport.x + view.viewport.width) * sx);
  const y0 = Math.round(view.viewport.y * sy);
  const y1 = Math.round((view.viewport.y + view.viewport.height) * sy);
  const scale = session.viewScales[index]?.current ?? 1;
  return {
    x: x0,
    y: y0,
    width: Math.max(1, Math.round((x1 - x0) * scale)),
    height: Math.max(1, Math.round((y1 - y0) * scale)),
  };
}
