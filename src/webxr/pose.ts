/**
 * What a frame hands back when asked where things are: `XRPose`, `XRViewerPose` and the `XRView`s
 * it holds, and the `XRViewport` each view is drawn into.
 */

import { rigidTransformFromPose } from './geometry.js';
import type { XRRigidTransform } from './geometry.js';
import { STATE, defineInterface, guardConstructor, makePoint } from './internal.js';
import type { ConstructKey } from './internal.js';
import type { XREye } from './runtime.js';
import type { PoseResult } from './space.js';
import type { FrameState, SessionState } from './state.js';

interface PoseState {
  transform: XRRigidTransform;
  emulatedPosition: boolean;
  linearVelocity: DOMPointReadOnly | null;
  angularVelocity: DOMPointReadOnly | null;
}

/** The position and orientation of one space in another at the time of a frame. */
export class XRPose {
  /** @internal */
  readonly [STATE]: PoseState;

  /** @internal Not constructible by pages. */
  constructor(key: ConstructKey, result: PoseResult) {
    guardConstructor(key);
    const lv = result.linearVelocity;
    const av = result.angularVelocity;
    this[STATE] = {
      transform: rigidTransformFromPose(result.baseFromSpace),
      emulatedPosition: result.emulatedPosition,
      linearVelocity: lv ? makePoint(lv[0], lv[1], lv[2], 0) : null,
      angularVelocity: av ? makePoint(av[0], av[1], av[2], 0) : null,
    };
  }

  /** The pose as a transform from the space into the base space. */
  get transform(): XRRigidTransform {
    return this[STATE].transform;
  }

  /** True when the position is a guess (the device tracks orientation only, or lost tracking). */
  get emulatedPosition(): boolean {
    return this[STATE].emulatedPosition;
  }

  /** Linear velocity in m/s in the base space's axes, or null when the device does not report it. */
  get linearVelocity(): DOMPointReadOnly | null {
    return this[STATE].linearVelocity;
  }

  /** Angular velocity in rad/s in the base space's axes, or null when not reported. */
  get angularVelocity(): DOMPointReadOnly | null {
    return this[STATE].angularVelocity;
  }
}
defineInterface(XRPose, 'XRPose');

/** The pose of the viewer (the head), with the views to draw from it. */
export class XRViewerPose extends XRPose {
  /** @internal */
  declare readonly [STATE]: PoseState & { views: readonly XRView[] };

  /** @internal Not constructible by pages. */
  constructor(key: ConstructKey, result: PoseResult, views: readonly XRView[]) {
    super(key, result);
    this[STATE].views = Object.freeze([...views]);
  }

  /** One view per eye (or a single view on a one-screen device), in the device's order. */
  get views(): readonly XRView[] {
    return this[STATE].views;
  }
}
defineInterface(XRViewerPose, 'XRViewerPose');

/** A rectangle of the framebuffer, in pixels, origin at the bottom-left as in WebGL. */
export class XRViewport {
  /** @internal */
  readonly [STATE]: { x: number; y: number; width: number; height: number };

  /** @internal Not constructible by pages. */
  constructor(key: ConstructKey, x: number, y: number, width: number, height: number) {
    guardConstructor(key);
    this[STATE] = { x, y, width, height };
  }

  /** Left edge, pixels. */
  get x(): number {
    return this[STATE].x;
  }

  /** Bottom edge, pixels. */
  get y(): number {
    return this[STATE].y;
  }

  /** Width, pixels. */
  get width(): number {
    return this[STATE].width;
  }

  /** Height, pixels. */
  get height(): number {
    return this[STATE].height;
  }
}
defineInterface(XRViewport, 'XRViewport');

interface ViewState {
  session: SessionState;
  frame: FrameState;
  index: number;
  eye: XREye;
  projectionMatrix: Float32Array;
  transform: XRRigidTransform;
}

/** One image the page must draw: where its camera is and how it projects. */
export class XRView {
  /** @internal */
  readonly [STATE]: ViewState;

  /** @internal Not constructible by pages. */
  constructor(key: ConstructKey, state: ViewState) {
    guardConstructor(key);
    this[STATE] = state;
  }

  /** Which eye the view is for; `'none'` on a one-screen device. */
  get eye(): XREye {
    return this[STATE].eye;
  }

  /** The position of this view in the session's list of views. */
  get index(): number {
    return this[STATE].index;
  }

  /**
   * The projection for this view, column-major, with OpenGL's clip space: built from the device's
   * field of view and the session's `depthNear` and `depthFar`.
   */
  get projectionMatrix(): Float32Array {
    return this[STATE].projectionMatrix;
  }

  /** The pose of this view's camera in the reference space the viewer pose was asked in. */
  get transform(): XRRigidTransform {
    return this[STATE].transform;
  }

  /**
   * The viewport scale the device suggests for keeping the frame rate up, or null when it has no
   * suggestion. Always null here: the emulated device does not make one.
   */
  get recommendedViewportScale(): number | null {
    return null;
  }

  /** WebXR AR Module: true for a view drawn for an observer's camera. Never, here. */
  get isFirstPersonObserver(): boolean {
    return false;
  }

  /**
   * Ask for this view to be drawn into a smaller part of its viewport (WebXR Device API,
   * "requestViewportScale"). Takes effect at the next `getViewport()` that is the first of a frame.
   */
  requestViewportScale(scale: number | null): void {
    if (scale === null || scale === undefined) return;
    const value = Number(scale);
    if (!(value > 0)) return;
    const state = this[STATE];
    const viewScale = state.session.viewScales[state.index];
    if (viewScale) viewScale.requested = Math.min(value, 1);
  }
}
defineInterface(XRView, 'XRView');
