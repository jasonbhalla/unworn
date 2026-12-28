/**
 * The simulated headset as a WebXR device.
 *
 * `HeadsetRuntime` implements the device side of the WebXR layer (`XRRuntime`
 * in `src/webxr/runtime.ts`) on a `Headset`. While a page has an immersive
 * session, the page is the headset's app: the headset wakes it once per frame
 * with the head pose predicted for the moment the frame will be seen, the page
 * draws both eyes into its canvas, and the picture goes through the same
 * compositor, lens and panel as the built-in content does.
 *
 * The tracking origin handed to the page is where the head was when the
 * session began, level with gravity and facing the way the wearer faced, as on
 * a device that has just been put on. `local` is that origin, and
 * `local-floor` is the floor beneath it.
 *
 * A device with a depth sensor also gives the page depth (the WebXR Depth
 * Sensing Module): the image the sensor took with the newest camera frame,
 * together with where the tracker believed the sensor was at that moment. It
 * is what the sensor measured, noise and missing readings included, and it is
 * as old as the camera frame; the WebXR layer brings it into the page's views.
 *
 * Input comes in three kinds, by what the headset was made with
 * (`Headset.input`): controllers, hands, or the eyes and a pinch. What the
 * page is given for each, and where each choice comes from, is in
 * docs/hand-input.md.
 *
 * No GPU here: the picture is taken by the `capture` function given to the
 * constructor (in a browser, one that calls `HeadsetView.setAppImage`), so the
 * rest can be run and tested in Node.
 */

import { pose, quat, v3 } from '../math/index.js';
import type { Pose } from '../math/index.js';
import { NS_PER_MS } from '../sim/clock.js';
import { CONTROLLER_BUTTONS } from '../sim/hands.js';
import type { WorldPlane } from '../sim/world.js';
import type {
  RuntimeDepthImage,
  RuntimeDepthSupport,
  RuntimeDepthTextureEncoding,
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
  XRRuntime,
  XRSessionMode,
} from '../webxr/runtime.js';
import type { HandInputState } from './hand-input.js';
import type { AppClient, AppFrame, Headset } from './headset.js';

/** WebXR input profile names for the controllers, most specific first. */
export const CONTROLLER_PROFILES = [
  'generic-trigger-squeeze-thumbstick',
  'generic-trigger-squeeze',
  'generic-trigger',
] as const;

/**
 * WebXR input profile names for a hand, most specific first. The WebXR Hand
 * Input Module requires `generic-hand-select`
 * (https://www.w3.org/TR/webxr-hand-input-1/#xrinputsource-interface); the
 * input profiles registry lists `generic-hand` with it as its fallback
 * (https://github.com/immersive-web/webxr-input-profiles/tree/main/packages/registry/profiles/generic).
 */
export const HAND_PROFILES = ['generic-hand', 'generic-hand-select'] as const;

export interface HeadsetRuntimeOptions {
  /**
   * Keep the picture the page drew for an app frame. `opaque` is true when the
   * session covers the whole view, so the picture's alpha is to be ignored.
   */
  capture?: (frame: AppFrame, submission: RuntimeSubmission, opaque: boolean) => void;
  /**
   * Whether `capture` will keep the picture of the frame the page is drawing now. Where it
   * answers false, the page's frame is not copied to where `capture` could read it, which is
   * work saved. Default: every picture is kept.
   */
  keepsPicture?: () => boolean;
  /**
   * How long a page's frame is taken to have lasted in simulated time:
   * `'fixed'` uses the headset's `appRenderMs` (the default: reproducible on
   * any machine), `'measured'` uses the real time the page's callbacks took,
   * as given by `now`.
   */
  appTiming?: 'fixed' | 'measured';
  /** A clock in milliseconds for `'measured'` timing. Defaults to `performance.now`. */
  now?: () => number;
  /** Told when a session starts (with its mode) and when it ends (with null). */
  onSession?: (mode: XRImmersiveSessionMode | null) => void;
  /**
   * What a page that reads depth in a shader finds in the texture.
   * `'depth-buffer'` (the default): one array texture of depth-buffer values,
   * the layout three.js reads. `'raw'`: what the WebXR Depth Sensing Module
   * describes, a texture of distances for each view. Reading depth in script
   * is the same either way. See docs/webxr.md.
   */
  depthTexture?: RuntimeDepthTextureEncoding;
}

const FEATURES: ReadonlySet<string> = new Set([
  'viewer',
  'local',
  'local-floor',
  'bounded-floor',
  'unbounded',
  'hit-test',
]);
const FEATURES_WITH_DEPTH: ReadonlySet<string> = new Set([...FEATURES, 'depth-sensing']);

export class HeadsetRuntime implements XRRuntime, AppClient {
  private hooks: RuntimeSessionHooks | null = null;
  private mode: XRImmersiveSessionMode | null = null;
  /** The page's tracking origin in the head tracker's local frame. */
  private readonly localFromOrigin: Pose = pose.identity();
  private originHeight = 0;
  /** True from the start of a session until the tracker has a pose to fix the origin by. */
  private originPending = false;
  /** The app frame the page is drawing now, while its callbacks run. */
  private drawing: AppFrame | null = null;
  private passthroughBefore = true;
  /** True while the session under way was granted `'hand-tracking'`: its hands come with joints. */
  private jointsGranted = false;
  private readonly options: Required<
    Pick<HeadsetRuntimeOptions, 'appTiming' | 'now' | 'depthTexture'>
  > &
    Pick<HeadsetRuntimeOptions, 'capture' | 'keepsPicture' | 'onSession'>;

  /** Frames the page was woken for, and frames it handed a picture back for, in this session. */
  framesBegun = 0;
  framesSubmitted = 0;
  /** When this session started, in the headset's time, ns. */
  sessionStartNs = 0;

  constructor(
    readonly headset: Headset,
    options: HeadsetRuntimeOptions = {},
  ) {
    this.options = {
      appTiming: 'fixed',
      now: () => performance.now(),
      depthTexture: 'depth-buffer',
      ...options,
    };
  }

  /** The mode of the session under way, or null. */
  get sessionMode(): XRImmersiveSessionMode | null {
    return this.mode;
  }

  /**
   * Where the page's `local` reference space truly is in the room, or null
   * without a session or before the tracker has given the origin a place. For
   * telling the simulated wearer about a point that the page knows.
   */
  get worldFromOrigin(): Pose | null {
    if (!this.mode || this.originPending) return null;
    return pose.inverse(this.originFromWorld());
  }

  // ------------------------------------------------------------------ the device

  supportsMode(mode: XRImmersiveSessionMode): boolean {
    // Augmented reality needs the real world in view.
    return mode === 'immersive-vr' || this.headset.profile.seeThrough !== 'none';
  }

  supportedFeatures(mode: XRSessionMode): ReadonlySet<string> {
    const features = this.sensesDepth(mode) ? FEATURES_WITH_DEPTH : FEATURES;
    // A device that goes by the hands can give their joints; one with controllers does not look.
    return this.headset.input === 'controllers'
      ? features
      : new Set([...features, 'hand-tracking']);
  }

  /**
   * True while a session runs that was granted `'hand-tracking'`. A session is granted it only if
   * the device's input was hands (or the eyes and a pinch) when it was asked for.
   */
  get handJointsGranted(): boolean {
    return this.mode !== null && this.jointsGranted;
  }

  /**
   * True for a session that shows the room through cameras that come with a
   * depth sensor. A session that hides the room is given no depth: it would
   * hide the app's own things behind furniture the wearer cannot see.
   */
  private sensesDepth(mode: XRSessionMode): boolean {
    const profile = this.headset.profile;
    return (
      mode === 'immersive-ar' &&
      profile.seeThrough === 'passthrough' &&
      profile.passthrough.depth !== null
    );
  }

  depthSupport(mode: XRImmersiveSessionMode): RuntimeDepthSupport | null {
    if (!this.sensesDepth(mode)) return null;
    return {
      // A headset's app draws with the GPU, and hides things behind the room there.
      usages: ['gpu-optimized', 'cpu-optimized'],
      // The sensor counts in whole millimetres.
      dataFormats: ['unsigned-short', 'luminance-alpha', 'float32'],
      textureEncoding: this.options.depthTexture,
    };
  }

  /**
   * The depth image that came with the newest camera frame the pipeline had
   * delivered when the page's frame began, as the sensor of that eye's camera
   * took it. Null while there is none, or while the tracker cannot say where
   * the sensor was.
   */
  depthImage(_frame: RuntimeFrame, viewIndex: number): RuntimeDepthImage | null {
    const drawing = this.drawing;
    if (!drawing || this.originPending || !this.mode || !this.sensesDepth(this.mode)) return null;
    const h = this.headset;
    const video = h.newestVideo(drawing.beginNs);
    const eye = h.eyes[viewIndex];
    const image = video?.depth?.[viewIndex];
    if (!video || !video.tracked || !eye || !image) return null;
    return {
      width: image.width,
      height: image.height,
      data: image.image(),
      rawValueToMeters: 1e-3,
      sensor: {
        fov: image.fov,
        originFromSensor: pose.compose(
          this.originFromLocal(),
          pose.compose(video.trackedPose, eye.headFromCamera),
        ),
      },
    };
  }

  environmentBlendMode(mode: XRImmersiveSessionMode): XREnvironmentBlendMode {
    const seeThrough = this.headset.profile.seeThrough;
    // A display that can only add light cannot hide the world, whatever the page asks for.
    if (seeThrough === 'optical') return 'additive';
    return seeThrough === 'passthrough' && mode === 'immersive-ar' ? 'alpha-blend' : 'opaque';
  }

  views(_mode: XRImmersiveSessionMode): readonly RuntimeView[] {
    const { width, height } = this.headset.profile.eyeBuffer;
    return this.headset.eyes.map((eye, i) => ({
      eye: eye.name,
      // The page draws what the compositor samples: the lens's field and the margin around it.
      fov: eye.renderFov,
      viewport: { x: i * width, y: 0, width, height },
      viewerFromEye: eye.headFromEye,
    }));
  }

  framebufferSize(_mode: XRImmersiveSessionMode): { width: number; height: number } {
    const { width, height } = this.headset.profile.eyeBuffer;
    return { width: 2 * width, height };
  }

  originHeightAboveFloor(): number {
    return this.originHeight;
  }

  /** The room's free floor, less a margin, as the play area. A stand-in for a boundary the wearer drew. */
  bounds(): readonly { x: number; z: number }[] | null {
    const b = this.headset.world.bounds;
    const margin = 0.3;
    const originFromWorld = this.originFromWorld();
    return (
      [
        [b.minX + margin, b.minZ + margin],
        [b.maxX - margin, b.minZ + margin],
        [b.maxX - margin, b.maxZ - margin],
        [b.minX + margin, b.maxZ - margin],
      ] as const
    ).map(([x, z]) => {
      const p = pose.transformPoint(originFromWorld, [x, 0, z]);
      return { x: p[0], z: p[2] };
    });
  }

  frameRate(): number {
    return this.headset.profile.display.refreshHz;
  }

  supportedFrameRates(): readonly number[] {
    return [this.headset.profile.display.refreshHz];
  }

  private originFromLocal(): Pose {
    return pose.inverse(this.localFromOrigin);
  }

  private originFromWorld(): Pose {
    return pose.compose(this.originFromLocal(), pose.inverse(this.headset.tracker.worldFromLocal));
  }

  /**
   * Cast a ray against the room's flat surfaces. This uses the simulator's own
   * list of surfaces, standing in for the planes a device would have detected
   * with its cameras.
   */
  hitTest(
    origin: readonly [number, number, number],
    direction: readonly [number, number, number],
    _entityTypes?: readonly XRHitTestTrackableType[],
  ): readonly RuntimeHit[] {
    const worldFromOrigin = pose.inverse(this.originFromWorld());
    const from = pose.transformPoint(worldFromOrigin, origin);
    const along = v3.normalize(quat.rotate(worldFromOrigin.q, direction));
    const hits: { distance: number; plane: WorldPlane; point: ArrayLike<number> }[] = [];
    for (const plane of this.headset.world.planes) {
      const facing = v3.dot(along, plane.normal);
      // Only surfaces that face the ray: a wall is not hit from behind.
      if (facing > -1e-9) continue;
      const distance = v3.dot(v3.sub(plane.center, from), plane.normal) / facing;
      if (distance <= 0) continue;
      const point = v3.addScaled(from, along, distance);
      const offset = v3.sub(point, plane.center);
      const inside = (half: readonly number[]) =>
        Math.abs(v3.dot(offset, half)) <= v3.dot(half, half);
      if (inside(plane.right) && inside(plane.up)) hits.push({ distance, plane, point });
    }
    hits.sort((a, b) => a.distance - b.distance);
    const originFromWorld = this.originFromWorld();
    return hits.map(({ plane, point }) => {
      // +Y along the surface normal; −Z along the ray's direction laid flat on the surface.
      const y = plane.normal;
      let back = v3.addScaled(along, y, -v3.dot(along, y));
      if (v3.length(back) < 1e-6) back = v3.clone(plane.up);
      const z = v3.normalize(v3.negate(back));
      const x = v3.cross(y, z);
      const q = quaternionFromAxes(x, y, z);
      return { originFromHit: pose.compose(originFromWorld, pose.pose(point, q)) };
    });
  }

  // ----------------------------------------------------------------- the session

  startSession(
    mode: XRImmersiveSessionMode,
    hooks: RuntimeSessionHooks,
    info?: RuntimeSessionInfo,
  ): void {
    const h = this.headset;
    this.hooks = hooks;
    this.mode = mode;
    this.jointsGranted = info?.features.includes('hand-tracking') ?? false;
    this.framesBegun = 0;
    this.framesSubmitted = 0;
    this.sessionStartNs = h.nowNs;

    // The origin is fixed as soon as the tracker knows where the head is.
    this.originPending = true;
    if (h.tracker.tracking !== false) this.fixOrigin();

    // A session that covers the whole view hides the cameras' video.
    this.passthroughBefore = h.showPassthrough;
    h.showPassthrough = this.environmentBlendMode(mode) !== 'opaque';
    h.app = this;
    this.options.onSession?.(mode);
  }

  /** The origin: where the head is believed to be now, level, facing the way it faces. */
  private fixOrigin(): void {
    const h = this.headset;
    const head = h.tracker.poseAt(h.nowNs, false);
    const forward = quat.rotate(head.q, [0, 0, -1]);
    const yaw = Math.atan2(-forward[0], -forward[2]);
    pose.copy(pose.pose(head.p, quat.fromYawPitchRoll(yaw, 0, 0)), this.localFromOrigin);
    this.originHeight = head.p[1] - h.tracker.floorY;
    this.originPending = false;
  }

  endSession(): void {
    this.stop();
  }

  /** End the session from the device's side, as when the wearer leaves it. */
  exit(): void {
    const hooks = this.hooks;
    this.stop();
    hooks?.onEnd();
  }

  private stop(): void {
    if (!this.hooks) return;
    this.hooks = null;
    this.mode = null;
    this.drawing = null;
    if (this.headset.app === this) this.headset.app = null;
    this.headset.showPassthrough = this.passthroughBefore;
    this.options.onSession?.(null);
  }

  /** The headset wakes the app: hand the page a frame to draw. */
  drawFrame(frame: AppFrame): number | void {
    const hooks = this.hooks;
    if (!hooks) return;
    if (frame.tracked && this.originPending) this.fixOrigin();
    const originFromLocal = this.originFromLocal();
    const runtimeFrame: RuntimeFrame = {
      time: frame.beginNs / NS_PER_MS,
      predictedDisplayTime: frame.displayNs / NS_PER_MS,
      // While the tracker has no pose, the page is told so: it gets no viewer pose.
      originFromViewer: frame.tracked ? pose.compose(originFromLocal, frame.renderPose) : null,
      emulatedPosition: false,
      inputs: this.inputs(originFromLocal, frame.tracked),
    };
    this.framesBegun++;
    this.drawing = frame;
    const started = this.options.appTiming === 'measured' ? this.options.now() : 0;
    try {
      hooks.onFrame(runtimeFrame);
    } finally {
      this.drawing = null;
    }
    if (this.options.appTiming === 'measured') return this.options.now() - started;
  }

  keepsPicture(_frame: RuntimeFrame): boolean {
    return this.options.capture !== undefined && (this.options.keepsPicture?.() ?? true);
  }

  submit(_frame: RuntimeFrame, submission: RuntimeSubmission): void {
    const frame = this.drawing;
    if (!frame || !this.mode) return;
    this.framesSubmitted++;
    this.options.capture?.(frame, submission, this.environmentBlendMode(this.mode) === 'opaque');
  }

  private inputs(originFromLocal: Pose, tracked: boolean): RuntimeInput[] {
    const kind = this.headset.input;
    if (kind === 'controllers') return this.controllerInputs(originFromLocal, tracked);
    const hands = (['left', 'right'] as const).map((hand) => this.headset.handInput.state(hand));
    if (kind === 'hands') {
      return hands.map((hand) => this.handInput(hand, originFromLocal, tracked, true));
    }
    // The eyes and a pinch. The page has no input source at all until a pinch begins. If it was
    // granted the hands' joints, the two hands come first, for their poses only, and the pinches
    // after them: the order WebKit describes for visionOS (see docs/hand-input.md).
    const inputs: RuntimeInput[] = this.jointsGranted
      ? hands.map((hand) => this.handInput(hand, originFromLocal, tracked, false))
      : [];
    for (const hand of hands) {
      const { localFromPinch, pinchFromGaze } = hand;
      if (!tracked || !hand.pinching || !localFromPinch || !pinchFromGaze) continue;
      const originFromPinch = pose.compose(originFromLocal, localFromPinch);
      inputs.push({
        // A new source for every pinch.
        id: `pinch-${hand.hand}-${hand.pinches}`,
        handedness: hand.hand,
        targetRayMode: 'transient-pointer',
        profiles: [],
        // Where the eyes looked when the pinch began, carried along by the hand since.
        originFromTargetRay: pose.compose(originFromPinch, pinchFromGaze),
        originFromGrip: originFromPinch,
        gamepad: null,
        hand: null,
        selecting: true,
        squeezing: false,
      });
    }
    return inputs;
  }

  /**
   * A hand as an input source that stays: a pointer with a ray and a grip, and the joints for a
   * page that was granted them. `selects` is false for a hand that is there for its pose only.
   */
  private handInput(
    hand: HandInputState,
    originFromLocal: Pose,
    tracked: boolean,
    selects: boolean,
  ): RuntimeInput {
    // Hands are placed relative to the head, as controllers are: without a head pose they have none.
    const seen = tracked && hand.tracked;
    const place = (p: Pose | null) => (p && seen ? pose.compose(originFromLocal, p) : null);
    const joints = hand.localFromJoint;
    return {
      id: `hand-${hand.hand}`,
      handedness: hand.hand,
      targetRayMode: 'tracked-pointer',
      profiles: HAND_PROFILES,
      originFromTargetRay: place(hand.localFromRay),
      originFromGrip: place(hand.localFromGrip),
      // One button, the pinch, as the registry lays out `generic-hand`; none for a hand that
      // selects nothing.
      gamepad: selects
        ? {
            buttons: [{ value: hand.pinch, pressed: hand.pinching, touched: hand.pinch > 0 }],
            axes: [],
          }
        : null,
      hand: {
        // All joints or none: the page is never given part of a hand.
        originFromJoint: hand.radii.map((_, i) => (joints && seen ? place(joints[i]) : null)),
        radii: hand.radii,
      },
      selecting: selects && seen && hand.pinching,
      squeezing: false,
    };
  }

  private controllerInputs(originFromLocal: Pose, tracked: boolean): RuntimeInput[] {
    const tracker = this.headset.controllerTracker;
    return tracker.controllers.map((hand) => {
      const c = tracker.state(hand);
      // Controllers are placed relative to the head: without a head pose they have none.
      const place = (p: Pose | null) => (p && tracked ? pose.compose(originFromLocal, p) : null);
      return {
        id: `controller-${hand}`,
        handedness: hand,
        targetRayMode: 'tracked-pointer',
        profiles: CONTROLLER_PROFILES,
        originFromTargetRay: place(c.localFromRay),
        originFromGrip: place(c.localFromGrip),
        gamepad: {
          buttons: CONTROLLER_BUTTONS.map((name) => ({ ...c.buttons[name] })),
          // xr-standard: touchpad x and y (there is no touchpad), then the thumbstick.
          axes: [0, 0, c.stick[0], c.stick[1]],
        },
        hand: null,
        selecting: c.buttons.trigger.pressed,
        squeezing: c.buttons.squeeze.pressed,
      };
    });
  }
}

/** The rotation whose columns are the given unit axes (a right-handed, orthogonal set). */
function quaternionFromAxes(x: ArrayLike<number>, y: ArrayLike<number>, z: ArrayLike<number>) {
  // Shepperd's method on the matrix [x y z].
  const m00 = x[0],
    m10 = x[1],
    m20 = x[2];
  const m01 = y[0],
    m11 = y[1],
    m21 = y[2];
  const m02 = z[0],
    m12 = z[1],
    m22 = z[2];
  const trace = m00 + m11 + m22;
  let q: [number, number, number, number];
  if (trace > 0) {
    const s = Math.sqrt(trace + 1) * 2;
    q = [(m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s, s / 4];
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
    q = [s / 4, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s];
  } else if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
    q = [(m01 + m10) / s, s / 4, (m12 + m21) / s, (m02 - m20) / s];
  } else {
    const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
    q = [(m02 + m20) / s, (m12 + m21) / s, s / 4, (m10 - m01) / s];
  }
  return quat.normalize(q);
}
