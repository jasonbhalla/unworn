/**
 * Unworn in a web page: the simulated headset as the page's WebXR device.
 *
 * `install()` puts `navigator.xr` and the WebXR interfaces on the page, backed
 * by a simulated headset. When the page starts an immersive session, the
 * headset wakes it for each frame, takes the picture it draws, and shows what
 * the wearer would see through the lens over the page, until the session ends.
 *
 * A person drives the wearer with the mouse and keyboard. A script drives it
 * through the object `install()` returns (also `window.unworn`):
 * `command('look', { yaw: 30 })` and the other commands of `src/control`,
 * `screenshot()`, and underneath them the same `Headset` the rest of the
 * project uses. With `clock: 'manual'` time moves only when the script says,
 * so a test sees the same frames on every run.
 */

import {
  commands,
  runCommand,
  type AppSpace,
  type CommandDefinition,
  type ControlTarget,
  type SightLine,
  type SightPixel,
} from '../control/commands.js';

import { deviceProfiles, type DeviceProfile, type DeviceProfileName } from '../display/profile.js';
import { createContext, type GL } from '../gl/gl.js';
import { HeadsetView, type Rect } from '../gl/headset-view.js';
import { TrackingCameraRenderer } from '../gl/tracking-cameras.js';
import { WorldRenderer } from '../gl/world-renderer.js';
import { Headset, type EyeName } from '../headset/headset.js';
import type { InputKind } from '../headset/hand-input.js';
import { HeadsetRuntime } from '../headset/xr-runtime.js';
import { pose } from '../math/index.js';
import { NS_PER_MS } from '../sim/clock.js';
import { createLivingRoom } from '../sim/room.js';
import type { World } from '../sim/world.js';
import { installWebXR } from '../webxr/install.js';
import { PageTimers } from './page-timers.js';
import { realClearTimeout, realSetTimeout } from './real-timers.js';
import { Recorder, type AnimationOptions, type RecorderResult } from './recorder.js';
import type {
  RuntimeDepthTextureEncoding,
  RuntimeSubmission,
  XRImmersiveSessionMode,
} from '../webxr/runtime.js';

export interface UnwornOptions {
  /** The device to simulate: a profile, or the name of a built-in one. Default `'mixed-reality'`. */
  device?: DeviceProfileName | DeviceProfile;
  /** The room the wearer is in. Default: the built-in living room. */
  world?: World;
  /** Seed for everything random in the simulation. The same seed gives the same run. */
  seed?: number;
  /**
   * `'realtime'` (default): simulated time follows the display's clock while a
   * session runs. `'manual'`: time moves only when `advance()` is called.
   */
  clock?: 'realtime' | 'manual';
  /** Show the wearer's view over the page during a session. Default true. */
  overlay?: boolean;
  /** Let the mouse and keyboard move the wearer during a session. Default true. */
  controls?: boolean;
  /** Ask for a user gesture before an immersive session, as a browser does. Default false. */
  requireUserActivation?: boolean;
  /**
   * The size of the frames the page is asked to draw, as a fraction of the
   * device's own (1280 × 1280 pixels an eye on the headsets). Default 1. A
   * browser that draws in software, as on most continuous-integration
   * machines, spends its time filling those pixels: 0.5 makes the page's
   * drawing about four times cheaper, for a coarser picture.
   */
  renderScale?: number;
  /**
   * What a page that reads depth in a shader (WebXR depth sensing,
   * `'gpu-optimized'`) finds in the depth texture. `'depth-buffer'` (default):
   * one array texture of depth-buffer values, which is what three.js reads.
   * `'raw'`: a texture of distances for each view, as the WebXR Depth Sensing
   * Module describes it. See docs/webxr.md.
   */
  depthTexture?: RuntimeDepthTextureEncoding;
  /**
   * How the headset knows where the head is. `'stand-in'` (default): it is told
   * the true pose, so the page gets exact poses. `'vio'`: the headset's own
   * tracker, working from the simulated cameras and inertial sensor; it needs
   * about a second of simulated time to start, and its poses carry its error.
   */
  tracking?: 'stand-in' | 'vio';
  /**
   * The kind of input the device has. `'controllers'` (default): a controller
   * in each hand. `'hands'`: empty hands that the headset tracks; each is an
   * input source that points a ray and selects by pinching, with its joints
   * for a session that was granted `'hand-tracking'`. `'gaze-pinch'`: the eyes
   * aim and a pinch selects, through an input source that lasts as long as the
   * pinch. The `set_input` command changes it later. See docs/hand-input.md.
   */
  input?: InputKind;
  /**
   * With `tracking: 'vio'`, where the tracker gets the points it follows.
   * `'emulated'` (default): from a stand-in for the tracking cameras, which
   * projects points of the room. `'images'`: the tracking cameras take
   * pictures of the room, drawn with WebGL at every exposure, and the tracker
   * finds and follows its points in them, as on a device. That costs about ten
   * milliseconds of real time for each simulated exposure with a graphics
   * card, and ten times that where the browser draws in software; and a run
   * then repeats exactly on one machine but not from one graphics card to
   * another.
   */
  features?: 'emulated' | 'images';
  /**
   * Which clock the page's own time follows. `'simulated'`: the headset's
   * clock, so that an app which times its animation or waits with a timer
   * moves in step with the frames it is given. `performance.now()` reads the
   * headset's clock from the start; `setTimeout`, `setInterval`, `Date.now()`
   * and `new Date()` follow it for as long as an immersive session runs, and
   * are the browser's own before and after one, so that a page loads as it
   * always does. `'real'` leaves them all alone. Default: `'simulated'` with
   * the manual clock, `'real'` otherwise.
   */
  pageTime?: 'simulated' | 'real';
  /**
   * `'always'` (default): the picture of every frame the page draws is kept,
   * so the overlay shows each one. `'when-needed'`: while a command runs with
   * the manual clock, only the frames that can still be on the display when it
   * returns are kept. Much faster where pictures are drawn in software and
   * nobody is watching.
   */
  pictures?: 'always' | 'when-needed';
  /**
   * Keep this installation: a later `install()` on the page returns it instead
   * of replacing it. Tools that put Unworn into a page set this, so that a page
   * which installs Unworn itself is still driven by the tool.
   */
  pinned?: boolean;
}

export interface ScreenshotOptions {
  /**
   * `'wearer'` (default): what the wearer sees through the lens. `'app'`: the
   * frame the page drew, before the headset touched it. `'outside'`: the room
   * from outside, with the wearer and the controllers in it.
   */
  view?: 'wearer' | 'app' | 'outside';
  /** Which eye, for the wearer's view and the app's frame. Default `'left'`. */
  eye?: EyeName | 'both';
  /** Width of the picture in pixels. Default 960. Its height follows from what is shown. */
  width?: number;
  /** `'png'` (default) or `'jpeg'`. */
  format?: 'png' | 'jpeg';
}

export interface RecordingOptions {
  /** What to record: as for a screenshot. Default `'wearer'`. */
  view?: 'wearer' | 'app' | 'outside';
  /** Which eye, for the wearer's view and the app's frame. Default `'left'`. */
  eye?: EyeName | 'both';
  /** Width of the video in pixels. Default 640. */
  width?: number;
  /** Frames for each second of simulated time. Default 30. */
  fps?: number;
  /** Bits per second. Default: a tenth of a bit for every pixel of every frame. */
  bitrate?: number;
}

/** What a recording gives when it is stopped. */
export interface Recording extends Omit<RecorderResult, 'video' | 'animation'> {
  /** The video file: its bytes, or with `as: 'base64'` the same as text. */
  video: Uint8Array | string;
  /** The run as an animated picture (WebP), if one was asked for: its bytes or text likewise. */
  animation?: Omit<NonNullable<RecorderResult['animation']>, 'data'> & {
    data: Uint8Array | string;
    mimeType: 'image/webp';
  };
  mimeType: 'video/webm';
  view: 'wearer' | 'app' | 'outside';
  /** Says so if the recording reached the greatest length a video may have. */
  note?: string;
}

/** The most frames one recording holds: two minutes at 30 a second. */
const MAX_RECORDED_FRAMES = 3600;
/** Where the page's timers come among the events of one instant: after all of the headset's. */
const PAGE_TIMER_PRIORITY = 1000;
/** How early a recorded frame may be taken, microseconds. */
const EARLY_US = 500;

function toBase64(bytes: Uint8Array): string {
  let text = '';
  // In pieces: a call takes only so many arguments.
  for (let at = 0; at < bytes.length; at += 0x8000)
    text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
}

/** A command as a script or an agent is told about it: no code, only its description. */
export type CommandDescription = Pick<
  CommandDefinition,
  'name' | 'summary' | 'details' | 'params' | 'readOnly'
>;

/** Which of the two kinds of room-fixed space a reference space type is; null for `viewer`. */
function spaceKind(type: string): 'local' | 'local-floor' | null {
  if (type === 'local' || type === 'unbounded') return 'local';
  if (type === 'local-floor' || type === 'bounded-floor') return 'local-floor';
  return null;
}

/** Let the page's waiting work run (promises, messages, timers that are due) before going on. */
function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(0);
  });
}

/** What the mouse and the keys do, shown for a moment when the wearer's view appears. */
function hintFor(input: InputKind): string {
  const aim =
    input === 'gaze-pinch'
      ? 'Move the mouse to look with the eyes · click to pinch'
      : input === 'hands'
        ? 'Move the mouse to point the hand · click to pinch'
        : 'Move the mouse to point · click for the trigger';
  return `${aim} · right-drag or arrow keys to look · W A S D to walk · Esc to leave`;
}

export class Unworn {
  readonly headset: Headset;
  readonly runtime: HeadsetRuntime;
  /** True if a later `install()` leaves this installation in place. */
  readonly pinned: boolean;
  /** Draws the headset's pictures. Made when the first session starts. */
  view: HeadsetView | null = null;

  private readonly options: Required<
    Omit<
      UnwornOptions,
      | 'device'
      | 'world'
      | 'seed'
      | 'tracking'
      | 'features'
      | 'input'
      | 'pinned'
      | 'renderScale'
      | 'depthTexture'
    >
  >;
  private readonly uninstallWebXR: () => void;
  private restorePageTime: (() => void) | null = null;
  /** The page's timers and date, while they can follow the headset's clock. */
  private pageTimers: PageTimers | null = null;
  /** The real clock, ms: `performance.now()` as it was before this page's time was simulated. */
  private realNow: () => number = () => Date.now();
  /** When the page's own tasks last had their turn, and how long that took, in real ms. */
  private lastYield = 0;
  private yieldCost = 0;
  /** True if simulated time has moved since the page's tasks last had their turn. */
  private owesYield = false;
  /** True if the overlay no longer shows the present state. */
  private overlayStale = true;
  private overlaySize = '';
  /**
   * The reference space the page draws in: the one it last asked the viewer's pose in, and
   * before its first frame the one it asked for last.
   */
  private appSpace: AppSpace | null = null;
  /** The `select` and `squeeze` events the page has been given and no command has reported yet. */
  private readonly inputEvents: { type: string; hand: string }[] = [];
  /** The size and the eyes of the last picture of the wearer's view: what `pixel` counts in. */
  private wearerPicture: { width: number; eyes: EyeName[] } = { width: 960, eyes: ['left'] };
  private lastPicture: { width: number; height: number } | null = null;
  /** False while a command runs a stretch whose frames nobody will look at. */
  private keepPictures = true;
  /** The recording that is running, if one is. */
  private recorder: Recorder | null = null;
  private recordingState: {
    picture: ScreenshotOptions;
    startNs: number;
    /** When the next frame is due, microseconds from the start. */
    nextUs: number;
    /** True once the recording has reached its greatest length. */
    cut: boolean;
  } | null = null;
  /** The commands run one after another: each waits here for the one before. */
  private queue: Promise<unknown> = Promise.resolve();
  private gl: GL | null = null;
  /** Draws the room: shared by the tracking cameras' pictures and the headset's views. */
  private worldRenderer: WorldRenderer | null = null;
  /** Takes the tracking cameras' pictures, with `features: 'images'`; null otherwise. */
  trackingCameras: TrackingCameraRenderer | null = null;
  private root: HTMLElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private status: HTMLElement | null = null;
  private viewports: { eye: EyeName; rect: Rect }[] = [];
  private raf = 0;
  private lastTick = 0;
  private lastStatus = 0;
  private readonly keys = new Set<string>();
  private readonly cleanups: (() => void)[] = [];

  constructor(options: UnwornOptions = {}) {
    const clock = options.clock ?? 'realtime';
    this.pinned = options.pinned ?? false;
    this.options = {
      clock,
      overlay: options.overlay ?? true,
      controls: options.controls ?? true,
      requireUserActivation: options.requireUserActivation ?? false,
      pageTime: options.pageTime ?? (clock === 'manual' ? 'simulated' : 'real'),
      pictures: options.pictures ?? 'always',
    };
    const device =
      typeof options.device === 'object'
        ? options.device
        : deviceProfiles[options.device ?? 'mixed-reality'];
    if (!device) throw new Error(`Unworn: no device called "${String(options.device)}"`);
    const scale = options.renderScale ?? 1;
    if (!(scale > 0 && scale <= 1))
      throw new Error(`Unworn: renderScale must be above 0 and at most 1, but is ${String(scale)}`);
    const profile: DeviceProfile =
      scale === 1
        ? device
        : {
            ...device,
            eyeBuffer: {
              ...device.eyeBuffer,
              width: Math.max(16, Math.round(device.eyeBuffer.width * scale)),
              height: Math.max(16, Math.round(device.eyeBuffer.height * scale)),
            },
          };
    const world = options.world ?? createLivingRoom(options.seed ?? 1);
    const tracking = options.tracking ?? 'stand-in';
    // The real clock, taken before the page's time is simulated: for timing the work itself.
    const performance = globalThis.performance;
    const realNow = performance ? performance.now.bind(performance) : () => Date.now();
    if (tracking === 'vio' && options.features === 'images') {
      // The tracking cameras take pictures from the first instant: they need the context now.
      const gl = this.context();
      this.worldRenderer = new WorldRenderer(gl, world);
      this.trackingCameras = new TrackingCameraRenderer(gl, world, {
        worldRenderer: this.worldRenderer,
        clock: realNow,
      });
    }
    this.headset = new Headset({
      profile,
      world,
      seed: options.seed ?? 1,
      tracking,
      input: options.input ?? 'controllers',
      sensors: this.trackingCameras ? { images: this.trackingCameras } : undefined,
      tracker: this.trackingCameras ? { frontEnd: { clock: realNow } } : undefined,
    });
    this.runtime = new HeadsetRuntime(this.headset, {
      capture: (frame, submission, opaque) => this.capture(frame, submission, opaque),
      keepsPicture: () => this.keepPictures,
      onSession: (mode) => (mode ? this.sessionStarted(mode) : this.sessionEnded()),
      depthTexture: options.depthTexture ?? 'depth-buffer',
    });
    this.uninstallWebXR = installWebXR(globalThis, this.runtime, {
      requireUserActivation: this.options.requireUserActivation,
      // Which reference space the page works in, so that the commands can take and give points
      // in the page's own coordinates. Until the page draws a frame, the space it asked for last
      // is the best guess; from then on it is the space the page asks the viewer's pose in,
      // wherever the page has moved it.
      onReferenceSpace: (type, mode) => {
        if (mode === 'inline' || this.appSpace?.localFromSpace) return;
        const kind = spaceKind(type);
        if (kind) this.appSpace = { type: kind };
      },
      onViewerPose: (space, mode) => {
        if (mode === 'inline') return;
        const kind = spaceKind(space.type);
        if (!kind) return;
        const o = space.originOffset;
        this.appSpace = {
          type: kind,
          localFromSpace: pose.clone(space.originFromSpace),
          moved:
            Math.hypot(o.p[0], o.p[1], o.p[2]) > 1e-9 || Math.hypot(o.q[0], o.q[1], o.q[2]) > 1e-9,
        };
      },
      // What the page was sent for a press of a control, so that the command that pressed it
      // can say so.
      onInputSourceEvent: (type, hand) => {
        this.inputEvents.push({ type, hand });
        if (this.inputEvents.length > 256) this.inputEvents.shift();
      },
    });
    if (this.options.pageTime === 'simulated') this.simulatePageTime();
  }

  /**
   * Make `performance.now()` read the headset's clock, and the page's timers
   * and date follow it while a session runs, until `uninstall()`.
   */
  private simulatePageTime(): void {
    const scheduler = this.headset.scheduler;
    const timers = new PageTimers({
      nowNs: () => scheduler.nowNs,
      // After everything else that falls at the same instant: a frame due then comes first.
      at: (tNs, fn) => scheduler.at('page timer', tNs, fn, PAGE_TIMER_PRIORITY),
      runDue: () => scheduler.advanceBy(0),
    });
    timers.install();
    this.pageTimers = timers;
    const clock = globalThis.performance;
    const own = clock && Object.getOwnPropertyDescriptor(clock, 'now');
    if (clock) {
      this.realNow = clock.now.bind(clock);
      Object.defineProperty(clock, 'now', {
        configurable: true,
        writable: true,
        value: () => this.headset.nowNs / NS_PER_MS,
      });
    }
    this.restorePageTime = () => {
      timers.uninstall();
      this.pageTimers = null;
      if (!clock) return;
      if (own) Object.defineProperty(clock, 'now', own);
      else delete (clock as { now?: unknown }).now;
    };
  }

  // ------------------------------------------------------------------- for scripts

  /**
   * The commands that drive the wearer and the headset, each with a name, a
   * description and a JSON Schema of its arguments (`params`).
   */
  get commands(): CommandDescription[] {
    return commands.map(({ name, summary, details, params, readOnly }) => ({
      name,
      summary,
      ...(details ? { details } : {}),
      params,
      ...(readOnly ? { readOnly } : {}),
    }));
  }

  /**
   * Run a command: `await unworn.command('look', { yaw: 30 })`. Resolves with
   * the command's result (plain JSON) when what it asked for has happened: a
   * command that moves the head or a hand lets simulated time pass until the
   * motion is over. Commands given together run one after another. Rejects
   * with a message that says what to change if the arguments do not fit.
   */
  command(name: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const target: ControlTarget = {
      headset: this.headset,
      runtime: this.runtime,
      appSpace: () => this.appSpace,
      sightLine: (pixel) => this.sightLine(pixel),
      sightPixel: (point) => this.sightPixel(point),
      takeInputEvents: () => this.inputEvents.splice(0),
      step: (ms, seen) => this.step(ms, seen),
    };
    const run = this.queue.then(async () => {
      try {
        return await runCommand(target, name, params);
      } finally {
        // What the page does in answer to the last frames is done before the command returns.
        if (this.owesYield) await this.yieldToPage();
      }
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Move simulated time on by `ms` milliseconds, running the page's frames that fall in it. */
  advance(ms: number): void {
    this.headset.advance(Math.round(ms * NS_PER_MS));
    if (this.keepPictures) this.overlayStale = true;
  }

  /** Give the page's waiting work its turn: promises, messages, timers that are due. */
  private async yieldToPage(): Promise<void> {
    const before = this.realNow();
    await nextTask();
    // A timer the page set for "at once" while its work ran is part of that work.
    this.pageTimers?.runDue();
    this.lastYield = this.realNow();
    this.yieldCost = this.lastYield - before;
    this.owesYield = false;
  }

  /** Let `ms` of simulated time pass, and the page's own waiting work run. */
  private async step(ms: number, seen: boolean): Promise<void> {
    if (this.options.clock === 'manual' || !this.raf) {
      this.keepPictures = seen || this.options.pictures === 'always' || this.recorder !== null;
      try {
        this.advance(ms);
      } finally {
        this.keepPictures = true;
      }
      if (this.recorder) {
        this.recordFrame();
        await this.recorder.caughtUp();
      }
      this.owesYield = true;
      // The page's tasks get their turn after every step where that costs nothing to speak
      // of. Where it is dear (a browser that draws in software hands the page's canvas over
      // each time, which can take longer than the frame did), it is given a third of the time.
      if (this.yieldCost < 1 || this.realNow() - this.lastYield >= 2 * this.yieldCost)
        await this.yieldToPage();
      return;
    }
    // Real time: wait for the display's clock to carry the simulation that far.
    const target = this.headset.nowNs + Math.round(ms * NS_PER_MS);
    while (this.raf && this.headset.nowNs < target) {
      const before = this.headset.nowNs;
      await new Promise<void>((resolve) => {
        const timer = realSetTimeout(resolve, 250);
        requestAnimationFrame(() => {
          realClearTimeout(timer);
          resolve();
        });
      });
      // A tab that is not being shown gets no frames: move time on by hand.
      if (this.headset.nowNs === before) this.headset.advance(target - before);
    }
  }

  /** True while the page has an immersive session. */
  get presenting(): boolean {
    return this.runtime.sessionMode !== null;
  }

  /** End the session from the device's side, as when the wearer leaves it. */
  exit(): void {
    this.runtime.exit();
  }

  /** The size in pixels of the picture `screenshot()` made last, or null before the first. */
  get pictureSize(): { width: number; height: number } | null {
    return this.lastPicture;
  }

  /**
   * The wearer's line of sight through a pixel of the picture of their view:
   * the picture `screenshot()` would make now, with the size and the eyes of
   * the last one made of the wearer's view. Counted from the top left corner.
   */
  private sightLine(pixel: readonly [number, number]): SightLine {
    const view = this.ensureView();
    const { width, eyes } = this.wearerPicture;
    const height = Math.round(width / eyes.length / (view.viewAspect(eyes[0]) || 4 / 3));
    const each = Math.floor(width / eyes.length);
    const [x, y] = pixel;
    const index = Math.floor(x / each);
    const eye = eyes[Math.min(Math.max(index, 0), eyes.length - 1)];
    const picture = { width, height, eye };
    if (!(x >= 0 && y >= 0 && y < height && index < eyes.length))
      return { picture, line: null, shown: false };
    // The middle of the pixel, counted from the bottom as the view's own rectangles are.
    const rect = { x: index * each, y: 0, width: each, height };
    const cx = x + 0.5,
      cy = height - (y + 0.5);
    return {
      picture,
      line: view.viewRay(eye, rect, cx, cy),
      shown: view.viewShows(eye, rect, cx, cy),
    };
  }

  /**
   * The other way round: the pixel of that picture at which a point of the
   * room is seen now, by the first eye in the picture.
   */
  private sightPixel(point: ArrayLike<number>): SightPixel {
    const view = this.ensureView();
    const { width, eyes } = this.wearerPicture;
    const eye = eyes[0];
    const height = Math.round(width / eyes.length / (view.viewAspect(eye) || 4 / 3));
    const each = Math.floor(width / eyes.length);
    const picture = { width, height, eye };
    const rect = { x: 0, y: 0, width: each, height };
    const at = view.viewPoint(eye, rect, point);
    if (!at) return { picture, pixel: null, distance: 0, shown: false };
    const x = Math.floor(at.x),
      y = Math.floor(height - at.y);
    const inside = x >= 0 && x < each && y >= 0 && y < height;
    return {
      picture,
      pixel: [x, y],
      distance: at.distance,
      shown: inside && view.viewShows(eye, rect, at.x, at.y),
    };
  }

  /**
   * A picture of the headset now, as a data URL: what the wearer sees (the
   * default), the frame the app drew, or the room from outside.
   */
  screenshot(options: ScreenshotOptions = {}): string {
    const { canvas, width, height, eyes } = this.render(options);
    this.lastPicture = { width, height };
    if ((options.view ?? 'wearer') === 'wearer') this.wearerPicture = { width, eyes };
    // The overlay sets the canvas back to its own size the next time it draws.
    return options.format === 'jpeg'
      ? canvas.toDataURL('image/jpeg', 0.85)
      : canvas.toDataURL('image/png');
  }

  /**
   * Draw a picture of the headset now on this installation's own canvas. `even` makes the
   * height an even number, as a video encoder needs.
   */
  private render(
    options: ScreenshotOptions,
    even = false,
  ): { canvas: HTMLCanvasElement; width: number; height: number; eyes: EyeName[] } {
    const view = this.ensureView();
    const canvas = this.canvas,
      gl = this.gl;
    if (!canvas || !gl) throw new Error('Unworn: no canvas to draw on');
    const kind = options.view ?? 'wearer';
    let width = Math.round(Math.min(Math.max(options.width ?? 960, 64), 4096));
    if (even) width -= width % 2;
    const eyes: EyeName[] = options.eye === 'both' ? ['left', 'right'] : [options.eye ?? 'left'];
    // The overlay shares this canvas: it draws itself again at its next turn.
    this.overlayStale = true;

    let height: number;
    let draw: (rect: Rect, eye: EyeName) => void;
    if (kind === 'outside') {
      eyes.length = 1;
      height = Math.round(width * 0.625);
      draw = (rect) => view.drawOutside(rect);
    } else {
      // An optical see-through eye sees the whole world: any shape will do.
      const each = view.viewAspect(eyes[0]) || 4 / 3;
      height = Math.round(width / eyes.length / each);
      const stereo = view.stereo;
      view.stereo = eyes.length > 1 || eyes[0] === 'right' || stereo;
      draw =
        kind === 'app'
          ? (rect, eye) => view.drawEyeBuffer(eye, rect)
          : (rect, eye) => view.drawEyeView(eye, rect);
    }
    if (even) height += height % 2;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.disable(gl.SCISSOR_TEST);
    gl.viewport(0, 0, width, height);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const each = Math.floor(width / eyes.length);
    eyes.forEach((eye, i) => draw({ x: i * each, y: 0, width: each, height }, eye));
    return { canvas, width, height, eyes: [...eyes] };
  }

  /** True while a recording is running. */
  get recording(): boolean {
    return this.recorder !== null;
  }

  /**
   * Start recording a video of the headset: what the wearer sees (the default), the frame the
   * app drew, or the room from outside. Frames are taken as simulated time passes, `fps` of
   * them for each second of it, so the video plays at the headset's own speed however long the
   * machine took to draw it. `stopRecording()` returns the video.
   */
  startRecording(
    options: RecordingOptions = {},
  ): Promise<{ width: number; height: number; fps: number; codec: string }> {
    const run = this.queue.then(async () => {
      if (this.recorder) throw new Error('A recording is already running: stop it first.');
      const fps = Math.min(Math.max(Math.round(options.fps ?? 30), 1), 120);
      const picture: ScreenshotOptions = {
        view: options.view ?? 'wearer',
        eye: options.eye ?? 'left',
        width: Math.min(Math.max(options.width ?? 640, 64), 1920),
      };
      // Drawn once to learn the size of the picture.
      const { width, height } = this.render(picture, true);
      this.overlayStale = true;
      const recorder = await Recorder.create(width, height, { fps, bitrate: options.bitrate });
      this.recorder = recorder;
      this.recordingState = { picture, startNs: this.headset.nowNs, nextUs: 0, cut: false };
      this.recordFrame();
      return { width, height, fps, codec: recorder.codec };
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /**
   * End the recording and return the video (WebM), with a film strip: one picture of frames
   * spread evenly over the run, each marked with its time. With `animation`, the run is also
   * returned as an animated picture (WebP), which a README or a pull request shows moving.
   */
  stopRecording(
    options: {
      stripFrames?: number;
      animation?: boolean | AnimationOptions;
      as?: 'bytes' | 'base64';
    } = {},
  ): Promise<Recording> {
    const run = this.queue.then(async () => {
      const recorder = this.recorder;
      const state = this.recordingState;
      if (!recorder || !state) throw new Error('No recording is running.');
      try {
        // The state at the end, if time has moved since the last frame.
        this.recordFrame(true);
        const { animation, ...result } = await recorder.finish(
          options.stripFrames,
          options.animation === true ? {} : options.animation || undefined,
        );
        const bytes = (data: Uint8Array) => (options.as === 'base64' ? toBase64(data) : data);
        return {
          ...result,
          video: bytes(result.video),
          ...(animation
            ? {
                animation: {
                  ...animation,
                  data: bytes(animation.data),
                  mimeType: 'image/webp' as const,
                },
              }
            : {}),
          mimeType: 'video/webm' as const,
          view: state.picture.view ?? 'wearer',
          ...(state.cut
            ? {
                note: `The recording stopped taking frames after ${MAX_RECORDED_FRAMES}, the most one video holds.`,
              }
            : {}),
        };
      } finally {
        recorder.cancel();
        this.recorder = null;
        this.recordingState = null;
        this.overlayStale = true;
      }
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Take a frame of the recording if one is due (or, with `now`, if time has moved at all). */
  private recordFrame(now = false): void {
    const recorder = this.recorder;
    const state = this.recordingState;
    if (!recorder || !state) return;
    const us = Math.round((this.headset.nowNs - state.startNs) / 1000);
    // Half a millisecond early counts as due: the display's frames fall on whole periods of the
    // video only as nearly as numbers allow (three frames of 90 Hz are one of 30).
    if (now ? us <= recorder.lastUs : us < state.nextUs - EARLY_US) return;
    if (recorder.frames >= MAX_RECORDED_FRAMES) {
      state.cut = true;
      return;
    }
    const { canvas } = this.render(state.picture, true);
    this.overlayStale = true;
    recorder.add(canvas, us);
    // The next is due at the next whole frame period after this one.
    const period = 1e6 / recorder.fps;
    state.nextUs = (Math.floor((us + EARLY_US) / period) + 1) * period;
  }

  /**
   * Show the wearer's view over the page now, or take it away, whatever the
   * `overlay` option says. A tool that runs with the overlay off uses this
   * around a picture of the browser window, so that the picture shows what a
   * person would see. Does nothing without a session.
   */
  setOverlay(shown: boolean): void {
    if (shown) {
      if (!this.presenting) return;
      this.ensureView();
      this.showOverlay();
      this.overlayStale = false;
      this.draw();
      this.updateStatus();
    } else if (this.root) {
      this.root.remove();
      this.root = null;
      this.status = null;
    }
  }

  /** Take Unworn off the page: end any session and put back what `install()` replaced. */
  uninstall(): void {
    this.recorder?.cancel();
    this.recorder = null;
    this.recordingState = null;
    this.restorePageTime?.();
    this.restorePageTime = null;
    this.uninstallWebXR();
    this.sessionEnded();
    this.view?.dispose();
    this.view = null;
    this.trackingCameras?.dispose();
    this.trackingCameras = null;
    const scope = globalThis as { unworn?: Unworn };
    if (scope.unworn === this) delete scope.unworn;
  }

  // ------------------------------------------------------------------- the session

  /** The WebGL context everything of the headset is drawn with, made when first needed. */
  private context(): GL {
    if (!this.gl) {
      this.canvas = document.createElement('canvas');
      this.gl = createContext(this.canvas);
    }
    return this.gl;
  }

  private ensureView(): HeadsetView {
    this.view ??= new HeadsetView(this.context(), this.headset, {
      worldRenderer: this.worldRenderer ?? undefined,
    });
    return this.view;
  }

  private capture(
    frame: Parameters<HeadsetView['setAppImage']>[0],
    submission: RuntimeSubmission,
    opaque: boolean,
  ): void {
    const [left, right] = submission.viewports;
    if (!left || !right || !this.keepPictures) return;
    // The frame lies at the canvas's bottom-left corner. A canvas that cannot hold the frame's
    // alpha in its own alpha channel holds it as grey in a second copy of the frame.
    const alpha = submission.alphaRegion ?? null;
    this.ensureView().setAppImage(
      frame,
      submission.canvas as TexImageSource,
      {
        width: submission.canvasWidth ?? submission.framebufferWidth,
        height: submission.canvasHeight ?? submission.framebufferHeight,
      },
      { left, right },
      opaque,
      alpha && { x: alpha.x, y: alpha.y },
    );
  }

  private sessionStarted(_mode: XRImmersiveSessionMode): void {
    this.pageTimers?.enter();
    this.ensureView();
    if (this.options.overlay) this.showOverlay();
    this.lastTick = 0;
    if (!this.raf) this.raf = requestAnimationFrame(this.tick);
  }

  private sessionEnded(): void {
    this.pageTimers?.leave();
    this.appSpace = null;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    this.keys.clear();
    this.headset.wearer.setWalk(0, 0);
    this.root?.remove();
    this.root = null;
  }

  private readonly tick = (now: number): void => {
    this.raf = requestAnimationFrame(this.tick);
    if (this.options.clock === 'realtime') {
      // A long pause (a hidden tab, a slow frame) is not caught up all at once.
      const elapsed = this.lastTick ? Math.min(now - this.lastTick, 50) : 0;
      this.applyKeys(elapsed / 1000);
      if (elapsed > 0) this.advance(elapsed);
      this.recordFrame();
    }
    this.lastTick = now;
    if (this.root && this.canvas) {
      // Drawn again only when there is something new to show: with the manual clock the
      // picture stands still between commands.
      const size = `${this.canvas.clientWidth}x${this.canvas.clientHeight}`;
      if (!this.overlayStale && size === this.overlaySize) return;
      this.overlayStale = false;
      this.overlaySize = size;
      this.draw();
      if (now - this.lastStatus > 250) {
        this.lastStatus = now;
        this.updateStatus();
      }
    }
  };

  // --------------------------------------------------------------------- the overlay

  private showOverlay(): void {
    if (this.root || !this.canvas) return;
    const root = document.createElement('div');
    root.setAttribute('data-unworn', '');
    // Its own shadow tree, so the page's styles and ours leave each other alone.
    const shadow = root.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      :host { position: fixed; inset: 0; z-index: 2147483647; background: #000; display: block;
        font: 13px/1.4 system-ui, sans-serif; color: #dfe6ee; user-select: none; }
      canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; touch-action: none; }
      .bar { position: absolute; left: 12px; top: 12px; display: flex; gap: 10px; align-items: center;
        background: rgba(8, 10, 13, 0.72); border: 1px solid rgba(255, 255, 255, 0.14);
        border-radius: 999px; padding: 5px 6px 5px 14px; }
      .bar b { font-weight: 600; }
      .bar span { color: #9fb0c2; font-variant-numeric: tabular-nums; }
      button { font: inherit; color: inherit; background: rgba(255, 255, 255, 0.1); border: 0;
        border-radius: 999px; padding: 3px 12px; cursor: pointer; }
      button:hover { background: rgba(255, 255, 255, 0.2); }
      .hint { position: absolute; left: 50%; bottom: 14px; transform: translateX(-50%);
        background: rgba(8, 10, 13, 0.72); border-radius: 999px; padding: 6px 14px;
        max-width: 92%; text-align: center; transition: opacity 0.8s; pointer-events: none; }
      .hint.gone { opacity: 0; }
    `;
    const bar = document.createElement('div');
    bar.className = 'bar';
    const name = document.createElement('b');
    name.textContent = 'Unworn';
    const status = document.createElement('span');
    const leave = document.createElement('button');
    leave.type = 'button';
    leave.textContent = 'Leave';
    leave.addEventListener('click', () => this.exit());
    bar.append(name, status, leave);
    shadow.append(style, this.canvas, bar);
    if (this.options.controls) {
      const hint = document.createElement('div');
      hint.className = 'hint';
      hint.textContent = hintFor(this.headset.input);
      shadow.append(hint);
      const timer = realSetTimeout(() => hint.classList.add('gone'), 7000);
      this.cleanups.push(() => realClearTimeout(timer));
      this.attachControls(this.canvas);
    }
    document.documentElement.append(root);
    this.root = root;
    this.status = status;
    this.updateStatus();
  }

  private updateStatus(): void {
    if (!this.status) return;
    const h = this.headset;
    const mode = this.runtime.sessionMode === 'immersive-ar' ? 'AR' : 'VR';
    const tracking = h.tracker.standIn ? ' · tracking: stand-in' : '';
    this.status.textContent = `${h.profile.name} · ${mode} · app ${h.timing.appFps} fps${tracking}`;
  }

  /** Draw the wearer's view into the overlay's canvas: both eyes if the window is wide enough. */
  private draw(): void {
    const canvas = this.canvas,
      gl = this.gl,
      view = this.view;
    if (!canvas || !gl || !view) return;
    const scale = Math.min(globalThis.devicePixelRatio || 1, 2);
    const width = Math.max(2, Math.round((canvas.clientWidth || 1280) * scale));
    const height = Math.max(2, Math.round((canvas.clientHeight || 720) * scale));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.disable(gl.SCISSOR_TEST);
    gl.viewport(0, 0, width, height);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    const aspect = view.viewAspect('left');
    const both = aspect > 0 && width / height > 1.7 * aspect;
    view.stereo = both;
    this.viewports = [];
    if (aspect === 0) {
      this.viewports.push({ eye: 'left', rect: { x: 0, y: 0, width, height } });
    } else if (both) {
      const w = Math.floor(Math.min(width / 2, height * aspect));
      const h = Math.floor(w / aspect);
      const y = Math.floor((height - h) / 2);
      this.viewports.push(
        { eye: 'left', rect: { x: Math.floor(width / 2) - w, y, width: w, height: h } },
        { eye: 'right', rect: { x: Math.floor(width / 2), y, width: w, height: h } },
      );
    } else {
      const w = Math.floor(Math.min(width, height * aspect));
      const h = Math.floor(w / aspect);
      this.viewports.push({
        eye: 'left',
        rect: {
          x: Math.floor((width - w) / 2),
          y: Math.floor((height - h) / 2),
          width: w,
          height: h,
        },
      });
    }
    for (const { eye, rect } of this.viewports) view.drawEyeView(eye, rect);
  }

  // -------------------------------------------------------------------- the controls

  /** The wearer's line of sight through a point of the overlay, or null outside every view. */
  private rayAt(clientX: number, clientY: number) {
    const canvas = this.canvas;
    if (!canvas || !this.view) return null;
    const box = canvas.getBoundingClientRect();
    const sx = canvas.width / (box.width || 1),
      sy = canvas.height / (box.height || 1);
    const x = (clientX - box.left) * sx,
      y = (box.bottom - clientY) * sy;
    for (const { eye, rect } of this.viewports) {
      if (x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height) {
        return this.view.viewRay(eye, rect, x, y);
      }
    }
    return null;
  }

  private aimAt(clientX: number, clientY: number): void {
    const ray = this.rayAt(clientX, clientY);
    if (!ray) return;
    const reach = 3;
    const target: [number, number, number] = [
      ray.origin[0] + ray.direction[0] * reach,
      ray.origin[1] + ray.direction[1] * reach,
      ray.origin[2] + ray.direction[2] * reach,
    ];
    if (this.headset.input === 'gaze-pinch') {
      // The eyes aim on this device: the hand only has to be where the headset sees it.
      this.headset.wearer.lookWithEyesAt(target);
      if (!this.headset.handInput.state('right').tracked && !this.headset.hands.busy) {
        this.headset.hands.enqueue('right', { type: 'ready' });
      }
      return;
    }
    this.headset.hands.aimAt('right', target);
  }

  private attachControls(canvas: HTMLCanvasElement): void {
    const hands = this.headset.hands;
    const wearer = this.headset.wearer;
    let looking = false;
    let triggerDown = false;
    const on = <K extends keyof HTMLElementEventMap>(
      target: EventTarget,
      type: K | string,
      handler: (event: never) => void,
      options?: AddEventListenerOptions,
    ) => {
      target.addEventListener(type, handler as EventListener, options);
      this.cleanups.push(() => target.removeEventListener(type, handler as EventListener, options));
    };

    on(canvas, 'contextmenu', (e: Event) => e.preventDefault());
    on(canvas, 'pointerdown', (e: PointerEvent) => {
      canvas.setPointerCapture(e.pointerId);
      const look = e.pointerType === 'touch' || e.button !== 0 || e.shiftKey;
      if (look) {
        looking = true;
        return;
      }
      this.aimAt(e.clientX, e.clientY);
      hands.enqueue('right', { type: 'press', button: 'trigger' });
      triggerDown = true;
    });
    on(canvas, 'pointermove', (e: PointerEvent) => {
      if (looking) {
        // The scene follows the pointer, as if taken hold of.
        const k = 2.2 / Math.max(canvas.clientHeight, 200);
        wearer.lookBy(e.movementX * k, e.movementY * k);
      } else {
        this.aimAt(e.clientX, e.clientY);
      }
    });
    const up = () => {
      looking = false;
      if (triggerDown) hands.enqueue('right', { type: 'release', button: 'trigger' });
      triggerDown = false;
    };
    on(canvas, 'pointerup', up);
    on(canvas, 'pointercancel', up);

    on(globalThis, 'keydown', (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        this.exit();
        return;
      }
      const key = e.key.toLowerCase();
      if (CONTROL_KEYS.has(key)) {
        this.keys.add(key);
        e.preventDefault();
      }
    });
    on(globalThis, 'keyup', (e: KeyboardEvent) => this.keys.delete(e.key.toLowerCase()));
    on(globalThis, 'blur', () => this.keys.clear());
  }

  /** Walk and turn from the keys held, over `seconds` of real time. */
  private applyKeys(seconds: number): void {
    if (!this.options.controls) return;
    const k = this.keys;
    const held = (key: string) => (k.has(key) ? 1 : 0);
    this.headset.wearer.setWalk(held('w') - held('s'), held('d') - held('a'));
    const turn = held('arrowleft') - held('arrowright');
    const tilt = held('arrowup') - held('arrowdown');
    if (turn || tilt) this.headset.wearer.lookBy(turn * 1.6 * seconds, tilt * 1.2 * seconds);
  }
}

const CONTROL_KEYS = new Set([
  'w',
  'a',
  's',
  'd',
  'arrowleft',
  'arrowright',
  'arrowup',
  'arrowdown',
]);

/**
 * Install Unworn on this page. Call it before the page asks for
 * `navigator.xr`. Returns the object that drives the simulation, which is also
 * left on `window.unworn`. If a tool has already put Unworn into the page to
 * drive it, that installation is kept and returned, whatever the options.
 */
export function install(options: UnwornOptions = {}): Unworn {
  const scope = globalThis as { unworn?: Unworn };
  if (scope.unworn?.pinned) return scope.unworn;
  scope.unworn?.uninstall();
  const unworn = new Unworn(options);
  scope.unworn = unworn;
  return unworn;
}
