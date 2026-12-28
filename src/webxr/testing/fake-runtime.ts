/**
 * A scripted device for tests of the WebXR layer.
 *
 * `FakeRuntime` implements `XRRuntime` with plain fields a test can set (where the head is, which
 * controllers exist, what a hit test returns) and records what the layer does to it (frames
 * submitted, sessions started and ended). Nothing moves by itself: a test calls `frame()` each
 * time the device should deliver a frame.
 */

import type { PoseLike } from '../../math/index.js';
import { HAND_JOINTS } from '../hand.js';
import type { XRWebGLContextLike } from '../layer.js';
import type {
  RuntimeButton,
  RuntimeDepthImage,
  RuntimeDepthSupport,
  RuntimeFrame,
  RuntimeHit,
  RuntimeInput,
  RuntimeSessionHooks,
  RuntimeSessionInfo,
  RuntimeSubmission,
  RuntimeView,
  XREnvironmentBlendMode,
  XRHitTestTrackableType,
  XRImmersiveSessionMode,
  XRInteractionMode,
  XRRuntime,
  XRSessionMode,
} from '../runtime.js';

/** A stereo headset: two 1000×1000 views side by side, eyes 64 mm apart, asymmetric frustums. */
export function stereoViews(): RuntimeView[] {
  return [
    {
      eye: 'left',
      fov: { left: 1.2, right: 0.9, up: 1.0, down: 1.1 },
      viewport: { x: 0, y: 0, width: 1000, height: 1000 },
      viewerFromEye: { p: [-0.032, 0, 0], q: [0, 0, 0, 1] },
    },
    {
      eye: 'right',
      fov: { left: 0.9, right: 1.2, up: 1.0, down: 1.1 },
      viewport: { x: 1000, y: 0, width: 1000, height: 1000 },
      viewerFromEye: { p: [0.032, 0, 0], q: [0, 0, 0, 1] },
    },
  ];
}

/** A `RuntimeInput` whose arrays a test may write to, to change what the device reports. */
export interface FakeInput extends RuntimeInput {
  gamepad: {
    buttons: RuntimeButton[];
    axes: number[];
    mapping?: 'xr-standard' | '';
    haptics?: boolean;
  } | null;
  hand: { originFromJoint: (PoseLike | null)[]; radii: number[] } | null;
}

/** A tracked controller with a trigger, a squeeze button, a touchpad and a thumbstick. */
export function fakeController(
  id: string,
  handedness: 'left' | 'right' | 'none',
  overrides: Partial<FakeInput> = {},
): FakeInput {
  const x = handedness === 'left' ? -0.2 : 0.2;
  return {
    id,
    handedness,
    targetRayMode: 'tracked-pointer',
    profiles: ['fake-touch', 'generic-trigger-squeeze-thumbstick'],
    originFromTargetRay: { p: [x, 1.2, -0.3], q: [0, 0, 0, 1] },
    originFromGrip: { p: [x, 1.15, -0.25], q: [0, 0, 0, 1] },
    gamepad: {
      buttons: [0, 1, 2, 3].map(() => ({ pressed: false, touched: false, value: 0 })),
      axes: [0, 0, 0, 0],
    },
    hand: null,
    selecting: false,
    squeezing: false,
    ...overrides,
  };
}

/** A tracked hand: 25 joints in a row along −Z from `wrist`, 2 cm apart, radii 5 mm upwards. */
export function fakeHand(
  id: string,
  handedness: 'left' | 'right',
  wrist: readonly [number, number, number] = [handedness === 'left' ? -0.2 : 0.2, 1.1, -0.3],
  overrides: Partial<FakeInput> = {},
): FakeInput {
  return {
    id,
    handedness,
    targetRayMode: 'tracked-pointer',
    profiles: ['generic-hand-select'],
    originFromTargetRay: { p: wrist, q: [0, 0, 0, 1] },
    originFromGrip: { p: wrist, q: [0, 0, 0, 1] },
    gamepad: null,
    hand: {
      originFromJoint: HAND_JOINTS.map((_, i): PoseLike => ({
        p: [wrist[0], wrist[1], wrist[2] - 0.02 * i],
        q: [0, 0, 0, 1],
      })),
      radii: HAND_JOINTS.map((_, i) => 0.005 + 0.001 * i),
    },
    selecting: false,
    squeezing: false,
    ...overrides,
  };
}

/**
 * A depth image of whole millimetres, as a device hands one over: `at(column, row)` gives each
 * reading, with row 0 the bottom row of the image.
 */
export function fakeDepthImage(
  width: number,
  height: number,
  at: (column: number, row: number) => number,
): RuntimeDepthImage {
  const data = new Uint16Array(width * height);
  for (let row = 0; row < height; row++) {
    for (let column = 0; column < width; column++) data[row * width + column] = at(column, row);
  }
  return { width, height, data, rawValueToMeters: 0.001 };
}

/** A device that senses depth: both usages, all three data formats, in both immersive modes. */
export function depthRuntime(support: Partial<RuntimeDepthSupport> = {}): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.features['immersive-vr'].add('depth-sensing');
  runtime.features['immersive-ar'].add('depth-sensing');
  runtime.depth = {
    usages: ['cpu-optimized', 'gpu-optimized'],
    dataFormats: ['luminance-alpha', 'float32', 'unsigned-short'],
    ...support,
  };
  return runtime;
}

/** A device that does what the test tells it and remembers what the layer asked of it. */
export class FakeRuntime implements XRRuntime {
  /** Modes `supportsMode()` accepts. */
  modes = new Set<XRImmersiveSessionMode>(['immersive-vr', 'immersive-ar']);
  /** Features offered per mode. */
  features: Record<XRSessionMode, Set<string>> = {
    inline: new Set(),
    'immersive-vr': new Set(['local-floor', 'bounded-floor', 'unbounded', 'hand-tracking']),
    'immersive-ar': new Set(['local-floor', 'hit-test', 'dom-overlay', 'hand-tracking']),
  };
  blendModes: Record<XRImmersiveSessionMode, XREnvironmentBlendMode> = {
    'immersive-vr': 'opaque',
    'immersive-ar': 'alpha-blend',
  };
  interaction: XRInteractionMode = 'world-space';
  eyeViews: RuntimeView[] = stereoViews();
  size = { width: 2000, height: 1000 };
  nativeScale = 1.5;
  floorHeight = 1.5;
  boundsPolygon: { x: number; z: number }[] | null = null;
  rate = 90;
  rates: number[] = [72, 90, 120];

  /** The head pose and inputs the next `frame()` reports. */
  head: PoseLike | null = { p: [0, 0, 0], q: [0, 0, 0, 1] };
  emulatedPosition = false;
  inputs: RuntimeInput[] = [];
  /** Advanced by 10 ms on every `frame()`. */
  time = 1000;

  /** What `hitTest()` returns, and the rays it was called with. */
  hits: RuntimeHit[] = [];
  hitTestCalls: {
    origin: readonly number[];
    direction: readonly number[];
    entityTypes: readonly XRHitTestTrackableType[];
  }[] = [];

  /** What `depthSupport()` returns: null for a device that does not sense depth. */
  depth: RuntimeDepthSupport | null = null;
  /** The image `depthImage()` returns for each view index; a missing entry means none. */
  depthImages: (RuntimeDepthImage | null)[] = [];
  /** The view index of every call to `depthImage()`, in order. */
  depthCalls: number[] = [];

  /** What the layer did. */
  hooks: RuntimeSessionHooks | null = null;
  startedMode: XRImmersiveSessionMode | null = null;
  startedInfo: RuntimeSessionInfo | null = null;
  startCount = 0;
  endCount = 0;
  submissions: { frame: RuntimeFrame; submission: RuntimeSubmission }[] = [];
  pulses: { inputId: string; intensity: number; durationMs: number }[] = [];
  deviceChangeListener: (() => void) | null = null;
  /** Called at the end of `startSession()`, to test what a runtime may do there. */
  onStart: ((hooks: RuntimeSessionHooks) => void) | null = null;
  /**
   * Set to make the device report poses for inline sessions: the layer then calls it for each
   * inline frame. Left undefined, the device has no `inlineFrame` at all.
   */
  inlineFrame?: (time: number) => RuntimeFrame;

  supportsMode(mode: XRImmersiveSessionMode): boolean {
    return this.modes.has(mode);
  }

  supportedFeatures(mode: XRSessionMode): ReadonlySet<string> {
    return this.features[mode];
  }

  environmentBlendMode(mode: XRImmersiveSessionMode): XREnvironmentBlendMode {
    return this.blendModes[mode];
  }

  interactionMode(): XRInteractionMode {
    return this.interaction;
  }

  views(): readonly RuntimeView[] {
    return this.eyeViews;
  }

  framebufferSize(): { width: number; height: number } {
    return this.size;
  }

  nativeFramebufferScaleFactor(): number {
    return this.nativeScale;
  }

  originHeightAboveFloor(): number {
    return this.floorHeight;
  }

  bounds(): readonly { x: number; z: number }[] | null {
    return this.boundsPolygon;
  }

  frameRate(): number {
    return this.rate;
  }

  supportedFrameRates(): readonly number[] {
    return this.rates;
  }

  setFrameRate(rate: number): void {
    this.rate = rate;
  }

  hitTest(
    origin: readonly [number, number, number],
    direction: readonly [number, number, number],
    entityTypes: readonly XRHitTestTrackableType[],
  ): readonly RuntimeHit[] {
    this.hitTestCalls.push({ origin, direction, entityTypes });
    return this.hits;
  }

  startSession(
    mode: XRImmersiveSessionMode,
    hooks: RuntimeSessionHooks,
    info: RuntimeSessionInfo,
  ): void {
    this.hooks = hooks;
    this.startedMode = mode;
    this.startedInfo = info;
    this.startCount++;
    this.onStart?.(hooks);
  }

  submit(frame: RuntimeFrame, submission: RuntimeSubmission): void {
    this.submissions.push({ frame, submission });
  }

  endSession(): void {
    this.endCount++;
    this.hooks = null;
  }

  depthSupport(): RuntimeDepthSupport | null {
    return this.depth;
  }

  depthImage(_frame: RuntimeFrame, viewIndex: number): RuntimeDepthImage | null {
    this.depthCalls.push(viewIndex);
    return this.depthImages[viewIndex] ?? null;
  }

  hapticPulse(inputId: string, intensity: number, durationMs: number): boolean {
    this.pulses.push({ inputId, intensity, durationMs });
    return true;
  }

  setDeviceChangeListener(listener: (() => void) | null): void {
    this.deviceChangeListener = listener;
  }

  /** Build the frame the device would report now, without delivering it. */
  makeFrame(overrides: Partial<RuntimeFrame> = {}): RuntimeFrame {
    this.time += 10;
    return {
      time: this.time,
      predictedDisplayTime: this.time + 15,
      originFromViewer: this.head,
      emulatedPosition: this.emulatedPosition,
      inputs: this.inputs,
      ...overrides,
    };
  }

  /** Deliver one frame to the running immersive session and return it. */
  frame(overrides: Partial<RuntimeFrame> = {}): RuntimeFrame {
    const frame = this.makeFrame(overrides);
    this.hooks?.onFrame(frame);
    return frame;
  }
}

/** The canvas of a fake WebGL context. */
export interface FakeCanvas {
  width: number;
  height: number;
}

/** A stand-in for a WebGL context: a canvas with a size, and the few calls the layer makes. */
export interface FakeGL extends XRWebGLContextLike {
  canvas: FakeCanvas;
  /** Set to make `isContextLost()` report a lost context. */
  lost: boolean;
  /** What `getContextAttributes()` returns. */
  attributes: { antialias?: boolean; alpha?: boolean; xrCompatible?: boolean } | null;
}

/** Make a fake WebGL context whose drawing buffer always has the size of its canvas. */
export function createFakeGL(width = 300, height = 150): FakeGL {
  const canvas: FakeCanvas = { width, height };
  return {
    canvas,
    lost: false,
    attributes: { antialias: true },
    get drawingBufferWidth() {
      return canvas.width;
    },
    get drawingBufferHeight() {
      return canvas.height;
    },
    isContextLost() {
      return this.lost;
    },
    getContextAttributes() {
      return this.attributes;
    },
  };
}
