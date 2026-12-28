/**
 * The device side of the WebXR layer.
 *
 * Everything in `src/webxr/` that a web page can see (`navigator.xr`, `XRSession`, `XRFrame`, ...)
 * is built on the one interface in this file, `XRRuntime`. A runtime answers questions about a
 * device (which session modes it supports, where the head is, what the controllers are doing) and
 * takes the finished image back. The simulated headset implements it; so does the small fake used
 * by the tests (`testing/fake-runtime.ts`).
 *
 * There are no DOM types here, so a runtime can be written and tested in Node.
 *
 * Conventions (docs/conventions.md): right-handed, +Y up, −Z forward, metres, radians; a pose named
 * `aFromB` maps points in frame b to frame a. `origin` below always means the device's one native
 * tracking origin: gravity-aligned, +Y up, fixed in the room for as long as tracking holds.
 */

import type { PoseLike } from '../math/index.js';

/** The kinds of session a page can ask for (WebXR Device API, "XRSessionMode"). */
export type XRSessionMode = 'inline' | 'immersive-vr' | 'immersive-ar';

/** The session modes that take over the device's display. */
export type XRImmersiveSessionMode = 'immersive-vr' | 'immersive-ar';

/** How the device mixes the page's image with the real world (WebXR AR Module). */
export type XREnvironmentBlendMode = 'opaque' | 'alpha-blend' | 'additive';

/** Where the page should draw its user interface (WebXR AR Module). */
export type XRInteractionMode = 'screen-space' | 'world-space';

/** Whether the session's image can be seen, and whether it has input focus. */
export type XRVisibilityState = 'visible' | 'visible-blurred' | 'hidden';

/** Which eye a view is drawn for. */
export type XREye = 'none' | 'left' | 'right';

/** Which hand an input source belongs to. */
export type XRHandedness = 'none' | 'left' | 'right';

/** How an input source's pointing ray is produced. */
export type XRTargetRayMode = 'gaze' | 'tracked-pointer' | 'screen' | 'transient-pointer';

/** The kinds of real-world geometry a hit test can be asked to consider (WebXR Hit Test Module). */
export type XRHitTestTrackableType = 'point' | 'plane' | 'mesh';

/** Where a page reads depth: in script, or in a shader (WebXR Depth Sensing Module). */
export type XRDepthUsage = 'cpu-optimized' | 'gpu-optimized';

/** How one depth value is stored for the page (WebXR Depth Sensing Module). */
export type XRDepthDataFormat = 'luminance-alpha' | 'float32' | 'unsigned-short';

/** Depth as measured, or with the device's noise removal (WebXR Depth Sensing Module). */
export type XRDepthType = 'raw' | 'smooth';

/**
 * What a `'gpu-optimized'` depth texture holds.
 *
 * - `'raw'`: what the Depth Sensing Module describes. One 2D texture per view in the session's
 *   data format; a texel times `rawValueToMeters` is a distance in metres.
 * - `'depth-buffer'`: one `R32F` array texture with a layer per view, whatever the session's data
 *   format, whose texels are the values a depth buffer would hold for the real world under the
 *   view's projection (1 where there is no reading). This is not in the specification; it is the
 *   layout three.js reads, by writing the texel straight to `gl_FragDepth`. See docs/webxr.md.
 */
export type RuntimeDepthTextureEncoding = 'raw' | 'depth-buffer';

/** A rectangle of pixels in the framebuffer. The origin is the bottom-left corner, as in WebGL. */
export interface RuntimeViewport {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * A field of view as the tangents of its four half-angles. All four are positive for an ordinary
 * frustum; they need not be equal, because an eye usually sees further outwards than inwards.
 */
export interface RuntimeFov {
  left: number;
  right: number;
  up: number;
  down: number;
}

/** One view the page must draw: normally one per eye. */
export interface RuntimeView {
  /** Which eye this view is for; `'none'` for a single-view device such as a phone. */
  eye: XREye;
  /** The view's frustum. */
  fov: RuntimeFov;
  /**
   * Where this view's image goes in the framebuffer, in pixels of a framebuffer of
   * `framebufferSize()`. The WebXR layer rescales it when the page asks for a different
   * framebuffer scale.
   */
  viewport: RuntimeViewport;
  /** The eye's pose relative to the head (the viewer): for a headset, half the IPD to one side. */
  viewerFromEye: PoseLike;
}

/** The state of one button, with the meaning of the Gamepad API's `GamepadButton`. */
export interface RuntimeButton {
  pressed: boolean;
  touched: boolean;
  /** 0 (released) to 1 (fully pressed). */
  value: number;
}

/** Buttons and axes of a controller, laid out as the WebXR Gamepads Module's mapping describes. */
export interface RuntimeGamepad {
  /** `'xr-standard'` order: trigger, squeeze, touchpad, thumbstick, then any others. */
  buttons: readonly RuntimeButton[];
  /** `'xr-standard'` order: touchpad x, touchpad y, thumbstick x, thumbstick y; each −1 to 1. */
  axes: readonly number[];
  /**
   * The mapping to report. Defaults to `'xr-standard'`, which the specification allows only for a
   * `'tracked-pointer'` source that has a grip; use `''` for anything else.
   */
  mapping?: 'xr-standard' | '';
  /** True when the controller can vibrate; the page then sees one haptic actuator. */
  haptics?: boolean;
}

/** The skeleton of a tracked hand (WebXR Hand Input Module). */
export interface RuntimeHand {
  /**
   * The 25 joint poses in the specification's order (wrist, the four thumb joints, then five for
   * each finger from index to pinky). The specification wants a hand reported whole or not at all:
   * if any entry is `null` the page sees no pose for any joint of this hand in this frame.
   */
  originFromJoint: readonly (PoseLike | null)[];
  /** The radius of each joint in metres, same order. */
  radii: readonly number[];
}

/** One controller, hand or other source of input, as tracked in one frame. */
export interface RuntimeInput {
  /**
   * Identifies the source for as long as it exists. The page sees the same `XRInputSource` object
   * while the id, and the fixed properties below, stay the same.
   */
  id: string;
  /** Which hand holds it. Fixed for the life of the source. */
  handedness: XRHandedness;
  /** How it points. Fixed for the life of the source. */
  targetRayMode: XRTargetRayMode;
  /** Input profile names, most specific first. Fixed for the life of the source. */
  profiles: readonly string[];
  /** The pose of the pointing ray (along its −Z); `null` when not tracked in this frame. */
  originFromTargetRay: PoseLike | null;
  /** The pose of the grip (where a held object sits); `null` when not tracked in this frame. */
  originFromGrip: PoseLike | null;
  /**
   * Whether the source has a grip at all. Defaults to true for `'tracked-pointer'` and
   * `'transient-pointer'` sources and false for `'gaze'` and `'screen'` ones, which the
   * specification says have none. Fixed for the life of the source.
   */
  hasGrip?: boolean;
  /** Buttons and axes, or `null` for a source that has none. Their number is fixed. */
  gamepad: RuntimeGamepad | null;
  /**
   * Joints, when the source is a hand; `null` otherwise. A hand that loses tracking keeps a
   * `RuntimeHand` here with `null` joint poses, so that the page keeps the same input source.
   */
  hand: RuntimeHand | null;
  /**
   * Whether the primary action (trigger, pinch, tap) is held in this frame. The WebXR layer turns
   * changes into `selectstart`, `select` and `selectend` events.
   */
  selecting: boolean;
  /** Whether the squeeze action (grip button) is held; turned into the `squeeze*` events. */
  squeezing: boolean;
  /** True when the positions above are guesses (for example a 3-DoF controller). Default false. */
  emulatedPosition?: boolean;
  /** Linear velocity of the source in the tracking origin, m/s. Left out when unknown. */
  linearVelocity?: readonly [number, number, number];
  /** Angular velocity of the source in the tracking origin, rad/s. Left out when unknown. */
  angularVelocity?: readonly [number, number, number];
  /**
   * True for a source that is tracked but is not what the user is acting with (for example a hand
   * resting while a controller is held). It appears in `session.trackedSources`, and only when the
   * page was granted the `'tracked-sources'` feature. Fixed for the life of the source.
   */
  trackedOnly?: boolean;
  /** True when the user can already see this source, so the page need not draw it. */
  skipRendering?: boolean;
}

/** What the device knows at the moment a frame starts. */
export interface RuntimeFrame {
  /** The timestamp handed to the page's frame callbacks, in milliseconds. */
  time: number;
  /** When this frame's light is predicted to reach the eye, in milliseconds on the same clock. */
  predictedDisplayTime: number;
  /** The head pose in the tracking origin, predicted for display; `null` when tracking is lost. */
  originFromViewer: PoseLike | null;
  /** True when the head position is not really tracked (a 3-DoF device, or tracking lost). */
  emulatedPosition: boolean;
  /** Every input source that exists in this frame. One that is missing has gone away. */
  inputs: readonly RuntimeInput[];
}

/** One place where a hit-test ray met the world. */
export interface RuntimeHit {
  /**
   * The pose of the hit: its position is the point of intersection and its +Y axis is the surface
   * normal there (WebXR Hit Test Module, "hit test result").
   */
  originFromHit: PoseLike;
}

/** What a device that senses depth offers. Returned by `XRRuntime.depthSupport()`. */
export interface RuntimeDepthSupport {
  /**
   * The usages offered, the device's preferred one first. The WebXR layer produces either from
   * the same images, so a device normally lists both.
   */
  usages: readonly XRDepthUsage[];
  /**
   * The data formats offered, the device's preferred one first. The layer converts the device's
   * images to whichever the page is granted. The specification wants `'luminance-alpha'` to be
   * among them.
   */
  dataFormats: readonly XRDepthDataFormat[];
  /**
   * The kinds of depth the device can deliver, preferred first. Leave it out when the device does
   * not make the distinction: a page's `depthTypeRequest` is then ignored and `depthType` is null.
   */
  types?: readonly XRDepthType[];
  /**
   * What a `'gpu-optimized'` depth texture holds. Default `'raw'`. With `'depth-buffer'` the
   * texture is `R32F` whatever data format the session has: a `'gpu-optimized'` session is given
   * `'float32'` unless the page insists on another of `dataFormats`.
   */
  textureEncoding?: RuntimeDepthTextureEncoding;
}

/** The depth sensing configuration a session was granted. */
export interface RuntimeDepthConfiguration {
  usage: XRDepthUsage;
  dataFormat: XRDepthDataFormat;
  /** The kind of depth to deliver, or null when the device named no types. */
  type: XRDepthType | null;
  /**
   * Whether the page wants depth that lines up with each view (the default). The layer does the
   * lining up, so this is for information: a device may use it to choose which image to send.
   */
  matchDepthView: boolean;
}

/** One depth image: how far away the real world is, seen through one view or one sensor. */
export interface RuntimeDepthImage {
  /** Number of columns. */
  width: number;
  /** Number of rows. */
  height: number;
  /**
   * The readings, `width * height` of them, row by row. Row 0 is the bottom row of the image and
   * each row runs from left to right, as WebGL stores an image. 0 (or anything that is not a
   * positive finite number) means there is no reading there. A reading is the distance from the
   * plane through the eye or sensor at right angles to its forward axis, not the length of the
   * ray: a wall faced squarely reads the same everywhere.
   */
  data: Uint16Array | Float32Array;
  /** The factor from a reading to metres: 0.001 for whole millimetres. */
  rawValueToMeters: number;
  /**
   * Leave out when the image is lined up with the view it was asked for: taken from that view's
   * pose in this frame, covering exactly its field of view. Otherwise, the sensor the image came
   * from: its field of view and where it was when the image was taken. The layer then reprojects
   * the image into the view, unless the page asked for depth as the sensor saw it.
   */
  sensor?: RuntimeDepthSensor;
}

/** Where a depth image that is not lined up with a view was taken from. */
export interface RuntimeDepthSensor {
  /** The field of view the image covers. */
  fov: RuntimeFov;
  /**
   * The sensor's pose in the tracking origin when the image was taken, with the axes of a view:
   * +X right, +Y up, looking along −Z.
   */
  originFromSensor: PoseLike;
}

/** The calls a runtime makes into the WebXR layer while an immersive session runs. */
export interface RuntimeSessionHooks {
  /**
   * A frame the page should draw. Call it once per display frame, from the top of a task (not from
   * inside another hook). Before it returns, the layer fires the input events, runs the page's
   * `requestAnimationFrame` callbacks and, if any ran, calls `submit`. Keep calling it when nothing
   * is drawn: changes to the session's render state take effect at the end of a frame.
   */
  onFrame(frame: RuntimeFrame): void;
  /** The device ended the session (the user left, the headset was taken off for good, ...). */
  onEnd(): void;
  /** The session's image was hidden, shown without input focus, or shown again. */
  onVisibility(state: XRVisibilityState): void;
  /**
   * The tracking origin jumped (the user recentred, or tracking was lost and found again). The
   * layer fires `reset` on the page's reference spaces. When the size of the jump is known, pass
   * the pose of the new origin in the old one; the event then carries it as its `transform`.
   */
  onReset(oldOriginFromNewOrigin?: PoseLike): void;
}

/** What the layer tells the runtime when a session starts. */
export interface RuntimeSessionInfo {
  /** The feature descriptors granted to the session, defaults included. */
  features: readonly string[];
  /** The page's DOM overlay root element when `'dom-overlay'` was granted, else `null`. */
  domOverlayRoot: unknown;
  /**
   * The depth sensing configuration when `'depth-sensing'` was granted, else `null`. (Optional
   * only so that code written before depth sensing still compiles; the layer always passes it.)
   */
  depth?: RuntimeDepthConfiguration | null;
}

/** A finished frame: what the page drew, and where. */
export interface RuntimeSubmission {
  /**
   * The canvas that holds the frame (an `HTMLCanvasElement` or `OffscreenCanvas` in a browser).
   * The frame lies at the bottom-left corner of its drawing buffer, the views side by side, each
   * in its own viewport. Its colour is as the page drew it (sRGB-encoded, as on a canvas) and
   * premultiplied by alpha.
   */
  canvas: unknown;
  /** Width of the frame in pixels. */
  framebufferWidth: number;
  /** Height of the frame in pixels. */
  framebufferHeight: number;
  /**
   * Size of the canvas's drawing buffer in pixels, when the layer says so. It is the frame's size
   * unless the canvas holds more than the frame. Absent: the frame's size.
   */
  canvasWidth?: number;
  canvasHeight?: number;
  /**
   * Where the frame's alpha is, when the canvas's own alpha channel cannot hold it (its context
   * was created with `alpha: false` or `premultipliedAlpha: false`): a rectangle of the canvas, in
   * pixels (origin bottom-left) and as large as the frame, that holds a second copy of the frame
   * whose grey level is the alpha. The canvas itself is then opaque everywhere. Absent or null:
   * the alpha is the canvas's own.
   */
  alphaRegion?: RuntimeViewport | null;
  /**
   * The rectangle each view was drawn into, in pixels of the frame (origin bottom-left), in the
   * order of `views()`. These already include the page's framebuffer scale factor and any
   * viewport scale it asked for, so read the image from these and not from `RuntimeView.viewport`.
   */
  viewports: readonly RuntimeViewport[];
  /** The near clip distance the projection matrices were built with, m. */
  depthNear: number;
  /** The far clip distance the projection matrices were built with, m. */
  depthFar: number;
  /**
   * The page's `passthroughFullyObscured` hint: false unless the page set it. (Nullable only
   * because the attribute is in the specification's IDL; the layer never passes `null`.)
   */
  passthroughFullyObscured: boolean | null;
}

/**
 * Everything the WebXR layer needs from a device. One runtime serves one device and at most one
 * immersive session at a time.
 */
export interface XRRuntime {
  /** Whether the device can run sessions of this mode. Inline sessions need no device. */
  supportsMode(mode: XRImmersiveSessionMode): boolean;

  /**
   * The feature descriptors the device can grant for a mode, for example `'local-floor'`,
   * `'bounded-floor'`, `'hand-tracking'`, `'hit-test'`. A feature is granted to a page only when
   * it is listed here and the WebXR layer implements it (see docs/webxr.md); `'viewer'`, and
   * `'local'` for immersive modes, are always granted.
   */
  supportedFeatures(mode: XRSessionMode): ReadonlySet<string>;

  /** How the device shows the page's image over the real world in this mode. */
  environmentBlendMode(mode: XRImmersiveSessionMode): XREnvironmentBlendMode;

  /**
   * Whether the page's interface belongs on the screen (a handheld device) or in the world (a
   * headset). Optional; the default is `'world-space'`.
   */
  interactionMode?(mode: XRImmersiveSessionMode): XRInteractionMode;

  /**
   * The views of the device. Asked once at the start of every frame, so a change (the user moved
   * the lenses apart) shows from the next frame. The number of views must not change during a
   * session.
   */
  views(mode: XRImmersiveSessionMode): readonly RuntimeView[];

  /**
   * The recommended size of the framebuffer the page draws all views into, at scale 1. Asked when
   * the page creates its layer and again at the start of every frame.
   */
  framebufferSize(mode: XRImmersiveSessionMode): { width: number; height: number };

  /**
   * The factor from the recommended framebuffer size to the display's native resolution, reported
   * by `XRWebGLLayer.getNativeFramebufferScaleFactor()`. Optional; the default is 1.
   */
  nativeFramebufferScaleFactor?(mode: XRImmersiveSessionMode): number;

  /**
   * Height of the tracking origin above the floor as the device believes it, in metres. The
   * `'local-floor'` reference space is the tracking origin lowered by this much.
   */
  originHeightAboveFloor(): number;

  /**
   * The play area: a polygon on the floor, as x and z in the tracking origin, in metres; or `null`
   * when the device has none, in which case `'bounded-floor'` cannot be used. The layer puts the
   * points in the clockwise order the specification asks for.
   */
  bounds(): readonly { x: number; z: number }[] | null;

  /** The display's current frame rate in Hz. */
  frameRate(): number;

  /** The frame rates a page may ask for. An empty list means the page cannot choose. */
  supportedFrameRates(): readonly number[];

  /**
   * Change the frame rate to one of `supportedFrameRates()`, on the page's request. Optional:
   * without it `updateTargetFrameRate()` still succeeds but changes nothing.
   */
  setFrameRate?(rate: number): void;

  /**
   * Cast a ray, given in the tracking origin, against what the device knows of the world, and
   * return the hits nearest first. `entityTypes` is the kinds of geometry the page asked about.
   */
  hitTest(
    origin: readonly [number, number, number],
    direction: readonly [number, number, number],
    entityTypes: readonly XRHitTestTrackableType[],
  ): readonly RuntimeHit[];

  /**
   * Begin an immersive session and start delivering frames through `hooks.onFrame`. Frames
   * delivered before this call returns are ignored. See `RuntimeSessionHooks` for the calls the
   * runtime makes from here on.
   */
  startSession(
    mode: XRImmersiveSessionMode,
    hooks: RuntimeSessionHooks,
    info: RuntimeSessionInfo,
  ): void;

  /**
   * Whether the runtime will read the picture of `frame` when it is submitted. Asked from inside
   * `hooks.onFrame`, after the page's callbacks return. Optional: without it every frame's
   * picture is put in the canvas. A runtime that looks at only some of the pictures answers
   * false for the others, which spares the page's WebGL context the copy; `submit()` is called
   * all the same, and the canvas then does not hold that frame.
   */
  keepsPicture?(frame: RuntimeFrame): boolean;

  /**
   * The page has drawn `frame`. Called from inside `hooks.onFrame`, after the page's callbacks
   * return, and only for frames in which at least one callback ran.
   *
   * Take the picture out of `submission.canvas` before returning (draw it, or upload it as a
   * texture): the canvas is the page's, the next frame is written over it, and only during this
   * call does the layer see to it that the browser can copy it whatever the page has done to its
   * WebGL state.
   */
  submit(frame: RuntimeFrame, submission: RuntimeSubmission): void;

  /**
   * The page (or the WebXR layer) ended the session started by `startSession`. Not called when
   * the runtime itself ended it through `hooks.onEnd`. Do not call the hooks after this.
   */
  endSession(): void;

  /**
   * The device state for a frame of an inline session (one drawn into the page, not the device).
   * Inline frames are paced by the page's own display, so the layer asks for this instead of
   * being called. Optional: without it an inline session has a viewer that stays at the tracking
   * origin and no input sources. A runtime that grants `'local'` to inline sessions needs it.
   */
  inlineFrame?(time: number): RuntimeFrame;

  /**
   * Vibrate a controller on the page's request (`gamepad.hapticActuators[0].pulse()`). Return
   * whether the pulse was played. Optional.
   */
  hapticPulse?(inputId: string, intensity: number, durationMs: number): boolean;

  /**
   * What the device offers for depth sensing in this mode, or `null` for none. Optional. The
   * `'depth-sensing'` feature is granted only when this returns something, `supportedFeatures()`
   * lists `'depth-sensing'`, and the page's preferences can be met (see docs/webxr.md).
   */
  depthSupport?(mode: XRImmersiveSessionMode): RuntimeDepthSupport | null;

  /**
   * The depth image for one view of `frame` (`viewIndex` counts through `views()`), or `null`
   * when there is none for this frame. Asked at most once per frame and view, from inside
   * `hooks.onFrame`, and only when the page reads depth while depth sensing is not paused. The
   * image must stay as it is until `hooks.onFrame` returns, so each view of a frame needs arrays
   * of its own; after that the device may reuse them.
   */
  depthImage?(frame: RuntimeFrame, viewIndex: number): RuntimeDepthImage | null;

  /**
   * Register the function to call when the device appears, disappears or changes, so that the
   * page gets `devicechange` on `navigator.xr`; `null` unregisters. Optional.
   */
  setDeviceChangeListener?(listener: (() => void) | null): void;
}
