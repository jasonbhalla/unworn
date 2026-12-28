/**
 * The headset: simulated hardware and the runtime that drives it, on one clock.
 *
 * What happens in every display refresh, as on a real device:
 *
 *   1. At a refresh, the app is woken with a prediction of where the head will
 *      be when its frame is shown, and renders the virtual content for that
 *      pose. Rendering takes time (`appRenderMs`), so the frame is ready later.
 *   2. Meanwhile the see-through cameras film the room; each video frame is
 *      ready a few milliseconds after it was exposed.
 *   3. Shortly before the next refresh the compositor takes the newest finished
 *      app frame and video frame, asks the tracker again for the head pose at
 *      the moment the panel will light up, turns each layer from the pose it
 *      was made for to that pose (reprojection), bends the result to cancel the
 *      lens (lens correction), and hands it to the panel.
 *   4. The panel lights up, briefly (low persistence) or for the whole refresh.
 *
 * The wearer's head keeps moving through all of it. The simulator knows where
 * the head truly is at every instant, so it can show what the eye would see and
 * measure how far the virtual content lands from where it belongs. Every stage
 * has a switch; turning one off shows what it was for.
 *
 * Timing and measurement never touch the GPU. Images are drawn only when
 * something looks at them: asking for the wearer's view draws the one panel
 * image being shown and the app and video frames it was made from. Simulated
 * time can therefore run far faster than real time when nothing is watching,
 * which is how tests and agents use it.
 *
 * One thing is an exception, and only when it is asked for. Given a source of
 * pictures (`sensors.images`), the tracking cameras take a picture at every
 * exposure, and the head tracker finds its way from those pictures. The
 * pictures are part of what the headset senses, so they are made at each
 * exposure whether or not anything is watching, and a simulated second then
 * costs what thirty exposures cost to draw and to track. The source is handed
 * in by whoever has a graphics context: nothing here knows how a picture is
 * drawn.
 */

import { m3, pose, quat, v3 } from '../math/index.js';
import type { Pose, Vec3 } from '../math/index.js';
import {
  lensFov,
  panelExtent,
  renderFov,
  type DeviceProfile,
  type FovTangents,
  type PanelExtent,
} from '../display/profile.js';
import { GREEN, lensDistort } from '../display/lens.js';
import { NS_PER_MS, NS_PER_S, Scheduler, periodNs } from '../sim/clock.js';
import { DepthCamera, type DepthImage } from '../sim/depth-camera.js';
import { WorldRaycaster, type RayHit } from '../sim/raycast.js';
import { Hands, type HandsConfig } from '../sim/hands.js';
import { Wearer, type WearerConfig } from '../sim/wearer.js';
import type { World } from '../sim/world.js';
import { RelativeTruthControllerTracker, type ControllerTracker } from './controllers.js';
import { TruthEyeTracker, type EyeTracker } from './eye-tracking.js';
import { HandInput, type InputKind } from './hand-input.js';
import { RelativeTruthHandTracker, type HandTracker } from './hand-tracking.js';
import { GroundTruthTracker, type HeadTracker } from './tracker.js';
import { TrackingSensors, type TrackingSensorsOptions } from '../sim/tracking-sensors.js';
import { VioHeadTracker, type VioHeadTrackerOptions } from './vio-tracker.js';

export type EyeName = 'left' | 'right';

/** The stages of the display path that can be switched off. */
export interface StageSwitches {
  /** Predict the head pose forward to the moment of display, instead of using the latest pose. */
  prediction: boolean;
  /** Reproject the app's frame to the newest head pose just before display (timewarp). */
  reprojection: boolean;
  /** Reproject the passthrough video the same way. */
  videoReprojection: boolean;
  /**
   * Shift each part of the passthrough video by how far away it is, to where
   * the eye would see it: the cameras are not where the eyes are, and the head
   * has moved on since the exposure. Needs a depth sensor, and
   * `videoReprojection`.
   */
  depthReprojection: boolean;
  /** Pre-distort the image to cancel the lens's pincushion distortion. */
  lensCorrection: boolean;
  /** Shift the colour channels to cancel the lens's chromatic aberration. */
  chromaCorrection: boolean;
  /** Light the panel in a short flash each refresh instead of for the whole refresh. */
  lowPersistence: boolean;
}

export const defaultSwitches: StageSwitches = {
  prediction: true,
  reprojection: true,
  videoReprojection: true,
  depthReprojection: true,
  lensCorrection: true,
  chromaCorrection: true,
  lowPersistence: true,
};

export interface HeadsetOptions {
  profile: DeviceProfile;
  world: World;
  seed?: number;
  /** Settings for the simulated wearer, such as how restless they are. */
  wearer?: Partial<WearerConfig>;
  /** Settings for the wearer's hands. */
  hands?: Partial<HandsConfig>;
  /**
   * The kind of input the device has. `'controllers'` (default): a controller
   * in each hand. `'hands'`: the hands are empty and tracked; each points a
   * ray and selects by pinching. `'gaze-pinch'`: the hands are empty, the eyes
   * aim and a pinch selects. `setInput()` changes it later.
   */
  input?: InputKind;
  /**
   * How the headset knows where the head is. `'vio'`: its own tracker, working
   * from the simulated inertial sensor and tracking cameras. `'stand-in'`
   * (default): the simulator's true head pose, for studying the display path
   * alone. `headset.tracker` can also be replaced after construction.
   */
  tracking?: 'stand-in' | 'vio';
  /**
   * Settings for the `'vio'` tracker and for the simulated sensors it works
   * from. With `sensors.images` (something that draws the tracking cameras'
   * pictures, such as `TrackingCameraRenderer`), the tracker finds its features
   * in those pictures; without, they are emulated.
   */
  tracker?: VioHeadTrackerOptions;
  sensors?: TrackingSensorsOptions;
  /**
   * The point, in world coordinates, whose registration is measured: where a
   * piece of virtual content is pinned. Defaults to the world's `tableTop`
   * anchor. On a device with video passthrough it should lie on a real
   * surface: the virtual point is compared with that surface as the video
   * shows it.
   */
  probe?: Vec3;
}

/** The fixed geometry of one eye's display. */
export interface EyeGeometry {
  name: EyeName;
  headFromEye: Pose;
  /** Where this eye's see-through camera is. The same as the eye on a device without one. */
  headFromCamera: Pose;
  /** What the lens shows of the panel, as tangents of the half-angles. */
  lensFov: FovTangents;
  /** What the app and the passthrough cameras draw: the lens field plus a margin. */
  renderFov: FovTangents;
  /** The panel's edges in lens coordinates. */
  panelExtent: PanelExtent;
}

export interface RegistrationStats {
  /**
   * Angle between where a virtual point is shown and where the real thing it
   * is pinned to is seen, arcminutes: latest, mean and peak.
   */
  arcmin: number;
  meanArcmin: number;
  peakArcmin: number;
  /** The same error as a distance at the object, millimetres (mean). */
  meanMm: number;
  /**
   * For video passthrough: angle between where the room is shown and where it
   * really is at that moment, arcminutes (mean). Zero for see-through optics.
   */
  worldLagArcmin: number;
  /**
   * How many of the frames of that second could be measured: the eye, and with
   * passthrough the camera, had a point of the room to see. The figures above
   * are over those frames; with none, they are all zero and mean nothing.
   */
  samples: number;
}

export interface TimingStats {
  displayHz: number;
  /** App frames finished per second. */
  appFps: number;
  /** Fraction of refreshes that showed an app frame already shown before. */
  repeatedFraction: number;
  /** From the app sampling the head pose to its frame's light reaching the eye, ms (mean). */
  appFrameAgeMs: number;
  /** From the compositor sampling the head pose to the light reaching the eye, ms. */
  finalPoseAgeMs: number;
  /** From the camera exposure to the video's light reaching the eye, ms (mean); 0 without passthrough. */
  videoAgeMs: number;
}

/** One frame of the app: the pose it was drawn for, and when. */
export interface AppFrame {
  id: number;
  /** When the app was woken to draw it. */
  beginNs: number;
  /** When it finished drawing. */
  readyNs: number;
  /** When the headset expected the frame's light to reach the eye, as it told the app. */
  displayNs: number;
  /** The head pose the app was told to draw for, in the tracker's frame. */
  renderPose: Pose;
  /** The time the app animated its content for, seconds. */
  contentTime: number;
  /** True if an `AppClient` drew this frame, false for the built-in content. */
  external: boolean;
  /** False if the tracker had no pose to give when the frame began: `renderPose` means nothing. */
  tracked: boolean;
}

/**
 * A real application that draws the app's frames in place of the built-in
 * content: for example a WebXR page. The headset wakes it once per frame, as a
 * device's runtime wakes an app.
 */
export interface AppClient {
  /**
   * Draw one frame for `frame.renderPose`, to be shown at `frame.displayNs`.
   * Called at simulated time `frame.beginNs`. The client keeps the picture (see
   * `HeadsetView.setAppImage`). If it returns a number, that is how long the
   * drawing is taken to have lasted, in milliseconds of simulated time;
   * otherwise the headset's `appRenderMs` is used.
   */
  drawFrame(frame: AppFrame): number | void;
}

/** One frame from the passthrough cameras. */
export interface VideoFrame {
  captureNs: number;
  readyNs: number;
  /** Where the tracker believed the head was at exposure. */
  trackedPose: Pose;
  /** False if the tracker had no pose to give at exposure: `trackedPose` means nothing. */
  tracked: boolean;
  /** Where the head really was at exposure (used to draw the frame and to measure). */
  truePose: Pose;
  /** The depth image taken with the frame, one for each eye's camera; null without a depth sensor. */
  depth: DepthImage[] | null;
}

/** One image for the panel: the layers the compositor chose and how it turned them. */
export interface PanelFrame {
  composeNs: number;
  litStartNs: number;
  litEndNs: number;
  displayPose: Pose;
  app: AppFrame | null;
  video: VideoFrame | null;
  /** Row-major rotations taking a direction in the display frame to each layer's frame. */
  appRotation: Float64Array;
  videoRotation: Float64Array;
  reprojection: boolean;
  videoReprojection: boolean;
  /**
   * True if the video is corrected with its depth image. `displayFromVideo`
   * is then the pose of the head at the video's exposure in the frame of the
   * head at display, as far as the tracker knew.
   */
  videoDepth: boolean;
  displayFromVideo: Pose;
  lensCorrection: boolean;
  chromaCorrection: boolean;
  measured: boolean;
}

const HISTORY = 128;

/** How far the measurement looks for a surface in the middle of the view, metres. */
const MEASURE_RANGE = 50;
/**
 * A surface this close to a point, metres, is the one the point lies on and does not
 * hide it.
 */
const SURFACE_SLACK = 5e-3;

/**
 * The distance the compositor gives to a part of the video that has no depth
 * reading, metres: so far that only the head's turning matters.
 */
export const NO_DEPTH_DISTANCE = 1000;

/** Row-major 3×3 taking a direction in frame b to frame a, given world-from-a and world-from-b rotations. */
export function relativeRotation(
  worldFromA: ArrayLike<number>,
  worldFromB: ArrayLike<number>,
  out: Float64Array,
) {
  return m3.fromQuat(quat.mul(quat.conj(worldFromA), worldFromB), out);
}

export class Headset {
  readonly scheduler = new Scheduler();
  readonly wearer: Wearer;
  /** The wearer's hands and the controllers in them: the truth, as `wearer` is for the head. */
  readonly hands: Hands;
  readonly world: World;
  readonly profile: DeviceProfile;
  readonly eyes: readonly EyeGeometry[];
  readonly switches: StageSwitches = { ...defaultSwitches };
  /**
   * The point whose registration is measured, in world coordinates. While the
   * eye cannot see it, the point of the room in the middle of the view is
   * measured in its place: see `registrationPoint`.
   */
  readonly probe: Vec3;

  /** What answers "where is the head?" for the app and the compositor. */
  tracker: HeadTracker;
  /**
   * The simulated tracking sensors (inertial sensor and cameras) that a real
   * tracker works from; null with the stand-in tracker, which needs none.
   */
  readonly sensors: TrackingSensors | null;
  /** What answers "where are the controllers, and what is pressed?" for the app. */
  controllerTracker: ControllerTracker;
  /** What answers "where are the joints of each hand?", for a device whose input is the hands. */
  handTracker: HandTracker;
  /** What answers "which way do the eyes look?", for a device whose input is the eyes and a pinch. */
  eyeTracker: EyeTracker;
  /** What the headset makes of the tracked hands: pinches, pointing rays, grips. */
  readonly handInput: HandInput;
  private inputKind: InputKind;
  /**
   * Whether the compositor shows the see-through cameras' video (on a device
   * that has them). An app that covers the whole view, such as a
   * virtual-reality session, turns it off.
   */
  showPassthrough = true;
  /** Simulated time the app takes to render one frame, ms. */
  appRenderMs = 5;
  /** A real application to draw the frames, or null for the built-in content. */
  app: AppClient | null = null;

  private readonly refreshNs: number;
  private appBusy = false;
  /** How long the application said its last frame took, ns: the best guess for its next. */
  private reportedRenderNs: number | null = null;
  private appFrameCounter = 0;
  private newestApp: AppFrame | null = null;
  private videoFrames: VideoFrame[] = [];
  private videoCounter = 0;
  /** The simulated depth sensor of the see-through cameras, if the device has one. */
  private readonly depthCamera: DepthCamera | null;
  /** The room, for the measurement's lines of sight. */
  private readonly raycaster: WorldRaycaster;
  private readonly hit: RayHit = { distance: 0, triangle: 0 };
  private readonly rayHit: RayHit = { distance: 0, triangle: 0 };
  private measuredPoint: Vec3 | null = null;
  private front: PanelFrame | null = null;
  private back: PanelFrame | null = null;
  private lastShownAppId = -1;

  // Rolling statistics.
  private readonly regSamples = new Float64Array(HISTORY);
  private readonly regMm = new Float64Array(HISTORY);
  private readonly lagSamples = new Float64Array(HISTORY);
  private readonly ageSamples = new Float64Array(HISTORY);
  private readonly videoAgeSamples = new Float64Array(HISTORY);
  private readonly repeatSamples = new Float64Array(HISTORY);
  private statCount = 0;
  private finalPoseAgeMs = 0;
  private appFinishTimes: number[] = [];

  constructor(options: HeadsetOptions) {
    this.world = options.world;
    this.profile = options.profile;
    const profile = this.profile;

    this.wearer = new Wearer({
      position: options.world.start.position,
      yaw: options.world.start.yaw,
      bounds: options.world.bounds,
      obstacles: options.world.obstacles,
      seed: options.seed ?? 1,
      ...options.wearer,
    });
    this.inputKind = options.input ?? 'controllers';
    this.hands = new Hands(this.wearer, {
      seed: options.seed ?? 1,
      holding: this.inputKind === 'controllers' ? 'controller' : 'nothing',
      ...options.hands,
    });
    if (options.tracking === 'vio') {
      this.sensors = new TrackingSensors(
        this.wearer,
        options.world,
        profile,
        { seed: options.seed ?? 1, ...options.sensors },
        this.hands,
      );
      this.tracker = new VioHeadTracker(this.sensors, options.tracker);
    } else {
      this.sensors = null;
      this.tracker = new GroundTruthTracker(this.wearer);
    }
    this.controllerTracker = new RelativeTruthControllerTracker(
      this.wearer,
      this.hands,
      () => this.tracker,
    );
    this.handTracker = new RelativeTruthHandTracker(
      this.wearer,
      this.hands,
      () => this.tracker,
      profile.tracking.cameras,
    );
    this.eyeTracker = new TruthEyeTracker(this.wearer);
    this.handInput = new HandInput(
      () => this.handTracker,
      () => this.eyeTracker,
      () => this.tracker,
    );
    if (this.inputKind !== 'controllers') this.handInput.step(0);
    const table = options.world.anchors.tableTop ?? [0, 1, 0];
    this.probe = options.probe ?? v3.vec3(table[0], table[1], table[2]);

    const passthrough = profile.seeThrough === 'passthrough';
    this.eyes = (['left', 'right'] as EyeName[]).map((name) => {
      const side = name === 'left' ? -1 : 1;
      const headFromEye = pose.pose([side * (profile.ipd / 2), 0, 0]);
      const c = profile.passthrough.cameraOffset;
      return {
        name,
        headFromEye,
        headFromCamera: passthrough
          ? pose.compose(headFromEye, pose.pose([side * c[0], c[1], c[2]]))
          : headFromEye,
        lensFov: lensFov(profile, name),
        renderFov: renderFov(profile, name),
        panelExtent: panelExtent(profile, name),
      };
    });
    this.raycaster = new WorldRaycaster(options.world.mesh);
    this.depthCamera =
      passthrough && profile.passthrough.depth
        ? new DepthCamera(this.raycaster, profile.passthrough.depth)
        : null;

    this.refreshNs = periodNs(profile.display.refreshHz);

    // Order of events that fall on the same instant: the world moves first,
    // then sensors, then the compositor, then the display, then the app.
    const s = this.scheduler;
    s.every(
      'wearer',
      NS_PER_MS,
      (t) => {
        this.wearer.advanceTo(t);
        this.hands.advanceTo(t);
        this.sensors?.step(t);
        this.tracker.step?.(t);
        this.placeTracker(t);
        // Hands are looked for only by a device that uses them.
        if (this.inputKind !== 'controllers') this.handInput.step(t);
      },
      { priority: 0 },
    );
    if (profile.seeThrough === 'passthrough') {
      s.every('video', periodNs(profile.passthrough.rateHz), (t) => this.captureVideo(t), {
        priority: 10,
      });
    }
    const lead = Math.round(profile.compositor.leadMs * NS_PER_MS);
    s.every('compose', this.refreshNs, (t) => this.compose(t), {
      startNs: this.refreshNs - lead,
      priority: 30,
    });
    s.every('refresh', this.refreshNs, (t) => this.refresh(t), { priority: 40 });
  }

  // ---------------------------------------------------------------------- input

  /** The kind of input the device has now. */
  get input(): InputKind {
    return this.inputKind;
  }

  /**
   * Change the kind of input: the wearer picks the controllers up or puts them
   * down, and the device goes by them or by the hands from the next step on.
   */
  setInput(kind: InputKind): void {
    this.inputKind = kind;
    const holding = kind === 'controllers' ? 'controller' : 'nothing';
    this.hands.setHolding('left', holding);
    this.hands.setHolding('right', holding);
    if (kind === 'controllers') this.handInput.stop();
    else this.handInput.step(this.nowNs);
  }

  // --------------------------------------------------------------------- timing

  /** How long the panel is lit in each refresh, ns. */
  private litDurationNs(): number {
    return this.switches.lowPersistence
      ? Math.round(this.profile.display.persistenceMs * NS_PER_MS)
      : this.refreshNs;
  }

  /** The middle of the lit interval of the refresh that starts at `refreshNs`. */
  private photonTimeNs(refreshStartNs: number): number {
    return (
      refreshStartNs +
      Math.round(this.profile.display.scanoutLatencyMs * NS_PER_MS) +
      Math.round(this.litDurationNs() / 2)
    );
  }

  /** The tracker's answer for the pose to use for light emitted at `photonNs`. */
  /**
   * A stand-in for the wearer placing content: when a tracker with a frame of
   * its own starts tracking, line that frame up with the room, once, so that
   * the demo's content has its place. The simulator's truth is used for this
   * one moment and not again.
   */
  private placeTracker(nowNs: number): void {
    const tracker = this.tracker;
    if (!(tracker instanceof VioHeadTracker) || tracker.placed || !tracker.tracking) return;
    if (this.sensors) tracker.placeInWorld(this.sensors.trueImuPose(nowNs));
  }

  private poseForDisplay(nowNs: number, photonNs: number): Pose {
    return this.switches.prediction
      ? this.tracker.poseAt(photonNs, true)
      : this.tracker.poseAt(nowNs, false);
  }

  // ------------------------------------------------------------------ app frames

  private beginAppFrame(nowNs: number): void {
    if (!this.app) this.reportedRenderNs = null;
    // How long the frame is expected to take decides which refresh it is aimed at. For a
    // real application that is its previous frame's time, as on a device.
    const renderNs = this.reportedRenderNs ?? Math.round(this.appRenderMs * NS_PER_MS);
    const lead = Math.round(this.profile.compositor.leadMs * NS_PER_MS);
    // The first refresh whose compositor deadline this frame can make.
    const refreshes = Math.max(1, Math.ceil((renderNs + lead) / this.refreshNs));
    const photonNs = this.photonTimeNs(nowNs + refreshes * this.refreshNs);
    const renderPose = this.poseForDisplay(nowNs, photonNs);

    const frame: AppFrame = {
      id: this.appFrameCounter++,
      beginNs: nowNs,
      readyNs: nowNs + renderNs,
      displayNs: photonNs,
      renderPose,
      contentTime: photonNs / NS_PER_S,
      external: this.app !== null,
      tracked: this.tracker.tracking !== false,
    };
    const tookMs = this.app?.drawFrame(frame);
    if (typeof tookMs === 'number' && Number.isFinite(tookMs)) {
      this.reportedRenderNs = Math.max(0, Math.round(tookMs * NS_PER_MS));
      frame.readyNs = nowNs + this.reportedRenderNs;
    }
    this.appBusy = true;
    this.scheduler.at(
      'app frame ready',
      frame.readyNs,
      (t) => {
        this.newestApp = frame;
        this.appBusy = false;
        this.appFinishTimes.push(t);
      },
      20,
    );
  }

  // ---------------------------------------------------------------- passthrough

  private captureVideo(nowNs: number): void {
    const latency = Math.round(this.profile.passthrough.latencyMs * NS_PER_MS);
    // Keep only frames that can still be chosen or are being shown.
    const keepFrom = nowNs - latency - 4 * this.refreshNs;
    this.videoFrames = this.videoFrames.filter(
      (f) => f.captureNs >= keepFrom || f === this.front?.video || f === this.back?.video,
    );
    const truePose = pose.clone(this.wearer.kinematics.worldFromHead);
    const index = this.videoCounter++;
    const depthCamera = this.depthCamera;
    this.videoFrames.push({
      captureNs: nowNs,
      readyNs: nowNs + latency,
      trackedPose: this.tracker.poseAt(nowNs, false),
      tracked: this.tracker.tracking !== false,
      truePose,
      // Nothing is measured until a reading is asked for.
      depth: depthCamera
        ? this.eyes.map((eye, e) =>
            depthCamera.capture(
              pose.compose(truePose, eye.headFromCamera),
              eye.renderFov,
              (index * 2 + e) & 0x7fffffff,
            ),
          )
        : null,
    });
  }

  /** The newest passthrough frame that has come out of the camera pipeline by `nowNs`. */
  newestVideo(nowNs: number): VideoFrame | null {
    let best: VideoFrame | null = null;
    for (const f of this.videoFrames) {
      if (f.readyNs <= nowNs && (!best || f.captureNs > best.captureNs)) best = f;
    }
    return best;
  }

  // ------------------------------------------------------------------ compositor

  private compose(nowNs: number): void {
    const profile = this.profile;
    const lead = Math.round(profile.compositor.leadMs * NS_PER_MS);
    const refreshStart = nowNs + lead;
    const photonNs = this.photonTimeNs(refreshStart);
    const displayPose = this.poseForDisplay(nowNs, photonNs);
    // A frame drawn while the tracker had no pose was drawn for nowhere: it is not shown.
    const app = this.newestApp?.tracked ? this.newestApp : null;
    const video =
      profile.seeThrough === 'passthrough' && this.showPassthrough ? this.newestVideo(nowNs) : null;
    const sw = this.switches;
    // Video can be turned to the head's new direction only if the tracker knew both directions;
    // otherwise it is shown as the cameras took it.
    const videoReprojection =
      sw.videoReprojection && (!video || (video.tracked && this.tracker.tracking !== false));

    // With a depth image the video can also be corrected for where the eye is.
    const videoDepth = Boolean(video?.depth) && videoReprojection && sw.depthReprojection;

    const appRotation = m3.identity();
    const videoRotation = m3.identity();
    const displayFromVideo = pose.identity();
    if (app && sw.reprojection) relativeRotation(app.renderPose.q, displayPose.q, appRotation);
    if (video && videoReprojection) {
      relativeRotation(video.trackedPose.q, displayPose.q, videoRotation);
      pose.compose(pose.inverse(displayPose), video.trackedPose, displayFromVideo);
    }

    const litStart = refreshStart + Math.round(profile.display.scanoutLatencyMs * NS_PER_MS);
    this.back = {
      composeNs: nowNs,
      litStartNs: litStart,
      litEndNs: litStart + this.litDurationNs(),
      displayPose,
      app,
      video,
      appRotation,
      videoRotation,
      reprojection: sw.reprojection,
      videoReprojection,
      videoDepth,
      displayFromVideo,
      lensCorrection: sw.lensCorrection,
      chromaCorrection: sw.chromaCorrection,
      measured: false,
    };
    this.finalPoseAgeMs = (photonNs - nowNs) / NS_PER_MS;
  }

  /** A display refresh: the composed image goes to the panel, and the app is woken. */
  private refresh(nowNs: number): void {
    if (this.front && !this.front.measured) this.measure(this.front);
    if (this.back) {
      this.front = this.back;
      this.back = null;
    }
    if (!this.appBusy) this.beginAppFrame(nowNs);
    // Forget app finish times older than a second.
    while (this.appFinishTimes.length && this.appFinishTimes[0] < nowNs - NS_PER_S) {
      this.appFinishTimes.shift();
    }
  }

  // ---------------------------------------------------------------------- frames

  /** The app frame most recently finished. */
  get latestApp(): AppFrame | null {
    return this.newestApp;
  }

  /** The image the panel is showing now. */
  get frontPanel(): PanelFrame | null {
    return this.front;
  }

  /** The image composed for the next refresh, if the compositor has run. */
  get backPanel(): PanelFrame | null {
    return this.back;
  }

  // ----------------------------------------------------------------- measurement

  /**
   * Work out where a point drawn by the app ended up for the eye, in the head
   * frame at the time the panel was lit, and compare it with where the real
   * point was. Uses ground truth, so it is the simulator's measurement, not
   * something the headset could know.
   */
  private measure(panel: PanelFrame): void {
    panel.measured = true;
    if (!panel.app) return;
    const midNs = Math.round((panel.litStartNs + panel.litEndNs) / 2);
    const trueHead = this.wearer.poseAt(midNs);
    const eyeOffset = this.eyes[0].headFromEye;
    // The eye, as it truly is when the light reaches it.
    const trueEye = pose.compose(trueHead, eyeOffset);
    let measured = this.pointInView(trueEye);
    if (measured && panel.video) {
      // A point the camera could not see has no place in the video to be compared with.
      const camera = pose.compose(panel.video.truePose, this.eyes[0].headFromCamera);
      if (!this.raycaster.visible(camera.p, measured, SURFACE_SLACK)) measured = null;
    }
    this.measuredPoint = measured;
    const probe = measured ?? this.probe;
    const lens = this.profile.display.lens;

    // Through the lens: a direction the compositor aimed at becomes the direction the eye sees.
    const throughLens = (d: Float64Array) => {
      if (!panel.lensCorrection && d[2] < 0) {
        // The compositor assumed an ideal lens; the real one stretches the image radially.
        const tx = d[0] / -d[2],
          ty = d[1] / -d[2];
        const r = Math.hypot(tx, ty);
        const k = r > 1e-9 ? lensDistort(lens, GREEN, r) / r : 1;
        return v3.normalize([tx * k, ty * k, -1]);
      }
      return d;
    };
    // Through the compositor and the lens: a direction in a layer's own render
    // frame becomes a direction in the head frame when lit.
    const shown = (dirInLayer: Float64Array, layerQ: ArrayLike<number>, reprojected: boolean) => {
      let d = dirInLayer;
      if (reprojected) {
        // display frame ← layer frame
        const R = relativeRotation(panel.displayPose.q, layerQ, m3.mat3());
        d = m3.mulVec(R, d);
      }
      return throughLens(d);
    };

    // The virtual point, as the app drew it.
    // The app places its content with the tracker's idea of where the world is.
    const appHead = pose.compose(this.tracker.worldFromLocal, panel.app.renderPose);
    const appEye = pose.compose(appHead, eyeOffset);
    const inApp = v3.normalize(pose.inverseTransformPoint(appEye, probe));
    const hologram = shown(inApp, panel.app.renderPose.q, panel.reprojection);

    // The real point, as it truly is when the light reaches the eye.
    const toProbe = pose.inverseTransformPoint(trueEye, probe);
    const distance = v3.length(toProbe);
    const reality = v3.normalize(toProbe);
    const inView = measured !== null;

    // What the hologram should line up with: the real point seen directly, or
    // the real point as the passthrough video shows it.
    let reference = reality;
    let lag = 0;
    let videoAge = 0;
    if (panel.video) {
      const headFromCamera = this.eyes[0].headFromCamera;
      const camera = pose.compose(panel.video.truePose, headFromCamera);
      const inVideo = pose.inverseTransformPoint(camera, probe);
      const depth = panel.videoDepth ? panel.video.depth?.[0] : null;
      if (depth && inVideo[2] < 0) {
        // The compositor puts this part of the video at the distance its depth image
        // gives, where it believed the camera was, and shows it from where it believes
        // the eye will be.
        const tx = inVideo[0] / -inVideo[2],
          ty = inVideo[1] / -inVideo[2];
        const z = depth.sample(tx, ty, NO_DEPTH_DISTANCE);
        const inHeadThen = pose.transformPoint(headFromCamera, [tx * z, ty * z, -z]);
        const inHeadNow = pose.transformPoint(panel.displayFromVideo, inHeadThen);
        reference = throughLens(v3.normalize(pose.inverseTransformPoint(eyeOffset, inHeadNow)));
      } else {
        // Without depth the video is taken for what the eye saw, turned at most.
        reference = shown(
          v3.normalize(inVideo),
          panel.video.trackedPose.q,
          panel.videoReprojection,
        );
      }
      lag = angleBetween(reference, reality);
      videoAge = (midNs - panel.video.captureNs) / NS_PER_MS;
    }
    const error = angleBetween(hologram, reference);

    const i = this.statCount % HISTORY;
    const arcmin = (180 * 60) / Math.PI;
    this.regSamples[i] = inView ? error * arcmin : NaN;
    this.regMm[i] = inView ? error * distance * 1000 : NaN;
    this.lagSamples[i] = inView ? lag * arcmin : NaN;
    this.ageSamples[i] = (midNs - panel.app.beginNs) / NS_PER_MS;
    this.videoAgeSamples[i] = videoAge;
    this.repeatSamples[i] = panel.app.id === this.lastShownAppId ? 1 : 0;
    this.lastShownAppId = panel.app.id;
    this.statCount++;
  }

  /**
   * The point to measure registration at, for an eye at `eye`: the probe if the
   * eye can see it through the lens, and otherwise the point of the room in
   * the middle of the eye's view. Null if there is neither.
   */
  private pointInView(eye: Pose): Vec3 | null {
    const fov = this.eyes[0].lensFov;
    const p = pose.inverseTransformPoint(eye, this.probe);
    const through =
      p[2] < 0 &&
      p[0] > fov.left * p[2] &&
      p[0] < -fov.right * p[2] &&
      p[1] > fov.down * p[2] &&
      p[1] < -fov.up * p[2];
    if (through && this.raycaster.visible(eye.p, this.probe, SURFACE_SLACK)) return this.probe;
    const forward = quat.rotate(eye.q, [0, 0, -1]);
    if (!this.raycaster.cast(eye.p, forward, MEASURE_RANGE, this.hit)) return null;
    return v3.vec3(
      eye.p[0] + forward[0] * this.hit.distance,
      eye.p[1] + forward[1] * this.hit.distance,
      eye.p[2] + forward[2] * this.hit.distance,
    );
  }

  /**
   * How far along a ray the nearest surface of the room is, metres, or null if there is none
   * within `maxDistance`. This is the truth, from the room's own geometry, not what a sensor
   * of the headset measured. `direction` is a unit vector; both are in world coordinates.
   */
  roomDistance(
    origin: ArrayLike<number>,
    direction: ArrayLike<number>,
    maxDistance = 100,
  ): number | null {
    return this.raycaster.cast(origin, direction, maxDistance, this.rayHit)
      ? this.rayHit.distance
      : null;
  }

  /**
   * The point of the room at which registration was measured in the newest
   * frame, in world coordinates: `probe` while the eye can see it, and
   * otherwise the point in the middle of the view. Null if nothing could be
   * measured.
   */
  get registrationPoint(): Vec3 | null {
    return this.measuredPoint;
  }

  private window(): number {
    return Math.min(this.statCount, HISTORY, Math.round(this.profile.display.refreshHz));
  }

  /** The mean of the window's samples, leaving out those that are not numbers. */
  private mean(samples: Float64Array): number {
    const n = this.window();
    let s = 0,
      count = 0;
    for (let k = 1; k <= n; k++) {
      const value = samples[(this.statCount - k + HISTORY * 2) % HISTORY];
      if (value === value) {
        s += value;
        count++;
      }
    }
    return count ? s / count : 0;
  }

  /**
   * How far the tracker's idea of where the head is lies from the truth, now.
   * The simulator's measurement: the headset cannot know it.
   */
  get trackingError(): { tracking: boolean; positionMm: number; orientationDeg: number } {
    const tracking = this.tracker.tracking !== false;
    if (!tracking) return { tracking, positionMm: 0, orientationDeg: 0 };
    const believed = pose.compose(
      this.tracker.worldFromLocal,
      this.tracker.poseAt(this.nowNs, false),
    );
    const truth = this.wearer.kinematics.worldFromHead;
    return {
      tracking,
      positionMm: v3.distance(believed.p, truth.p) * 1000,
      orientationDeg: (quat.angleBetween(believed.q, truth.q) * 180) / Math.PI,
    };
  }

  /** How well virtual content has stayed in place over about the last second. */
  get registration(): RegistrationStats {
    const n = this.window();
    let peak = 0,
      samples = 0;
    for (let k = 1; k <= n; k++) {
      const value = this.regSamples[(this.statCount - k + HISTORY * 2) % HISTORY];
      if (value === value) {
        peak = Math.max(peak, value);
        samples++;
      }
    }
    const latest = n ? this.regSamples[(this.statCount - 1) % HISTORY] : 0;
    return {
      arcmin: latest === latest ? latest : 0,
      meanArcmin: this.mean(this.regSamples),
      peakArcmin: peak,
      meanMm: this.mean(this.regMm),
      worldLagArcmin: this.mean(this.lagSamples),
      samples,
    };
  }

  get timing(): TimingStats {
    return {
      displayHz: this.profile.display.refreshHz,
      appFps: this.appFinishTimes.length,
      repeatedFraction: this.mean(this.repeatSamples),
      appFrameAgeMs: this.mean(this.ageSamples),
      finalPoseAgeMs: this.finalPoseAgeMs,
      videoAgeMs: this.mean(this.videoAgeSamples),
    };
  }

  // ------------------------------------------------------------------ simulation

  /** Current simulated time, ns. */
  get nowNs(): number {
    return this.scheduler.nowNs;
  }

  /** Advance the whole simulation by a duration of simulated time. */
  advance(durationNs: number): void {
    this.scheduler.advanceBy(durationNs);
  }
}

function angleBetween(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const c = v3.cross(a, b);
  return Math.atan2(v3.length(c), v3.dot(a, b));
}
