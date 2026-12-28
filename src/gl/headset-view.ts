/**
 * Draws what a `Headset` is doing: the wearer's view through the lens, and the
 * images at each stage on the way there.
 *
 * The headset itself only keeps track of which frames exist, what pose each
 * was made for and when it is shown. Nothing is drawn until something is
 * looked at: asking for the wearer's view draws the one panel image being
 * shown, and the app frame and video frame it was made from. Simulated time
 * can therefore run much faster than real time when nothing is watching.
 */

import { m3, m4, pose, quat } from '../math/index.js';
import { GREEN, lensUndistort } from '../display/lens.js';
import type { FovTangents } from '../display/profile.js';
import {
  NO_DEPTH_DISTANCE,
  relativeRotation,
  type AppFrame,
  type EyeGeometry,
  type EyeName,
  type Headset,
  type PanelFrame,
  type VideoFrame,
} from '../headset/headset.js';
import { VioHeadTracker } from '../headset/vio-tracker.js';
import { CapturePass, type CaptureRect, type ImageSource } from './capture.js';
import { ComposePass, EyePass, MAX_EYE_SAMPLES, PresentPass } from './compositor.js';
import { DepthSensorPass, VideoWarpPass } from './depth.js';
import { FullscreenPass, RenderTarget, type GL } from './gl.js';
import { Holograms } from './holograms.js';
import { OutsideView, defaultOrbit, type OrbitCamera } from './outside-view.js';
import { WorldRenderer } from './world-renderer.js';

/** A rectangle of the canvas in pixels, origin at the bottom left. */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Viewport extends Rect {
  /** Draw only inside this rectangle (for a view partly scrolled out of sight). */
  clip?: Rect;
}

interface EyeResources {
  geometry: EyeGeometry;
  eyeBuffers: RenderTarget[];
  video: RenderTarget[];
  /** The depth image taken with each video frame, packed into a colour. */
  depth: RenderTarget[];
  /** The video as the compositor corrected it with that depth, for each panel image. */
  warped: RenderTarget[];
  panels: RenderTarget[];
  direct: RenderTarget | null;
}

const NEAR = 0.05;
const FAR = 60;
/** Buffers per kind of image: enough for every frame that can be in use at once. */
const APP_SLOTS = 4;
const VIDEO_SLOTS = 4;
const PANEL_SLOTS = 2;
const IDENTITY3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];

function projectionFor(fov: FovTangents) {
  return m4.perspectiveFromTangents(fov.left, fov.right, fov.up, fov.down, NEAR, FAR);
}

/** Which buffer holds each frame's image. Frames that are no longer in use give their buffer up. */
class Slots<Frame extends object> {
  private map = new WeakMap<Frame, number>();

  constructor(private readonly count: number) {}

  get(frame: Frame): number | undefined {
    return this.map.get(frame);
  }

  /** Give `frame` a buffer that none of the frames still `inUse` occupies. */
  assign(frame: Frame, inUse: (Frame | null | undefined)[]): number {
    const taken = new Set<number>();
    for (const f of inUse) {
      const slot = f ? this.map.get(f) : undefined;
      if (slot !== undefined) taken.add(slot);
    }
    for (let slot = 0; slot < this.count; slot++) {
      if (!taken.has(slot)) {
        this.map.set(frame, slot);
        return slot;
      }
    }
    throw new Error('No free image buffer');
  }

  /** Forget which buffer holds which frame, except for the frames in `keep`. */
  clear(keep: (Frame | null | undefined)[] = []): void {
    const map = new WeakMap<Frame, number>();
    for (const frame of keep) {
      const slot = frame ? this.map.get(frame) : undefined;
      if (frame && slot !== undefined) map.set(frame, slot);
    }
    this.map = map;
  }
}

export class HeadsetView {
  private readonly worldRenderer: WorldRenderer;
  private readonly holograms: Holograms;
  private readonly composePass: ComposePass;
  private readonly eyePass: EyePass;
  private readonly presentPass: PresentPass;
  private readonly capturePass: CapturePass;
  private readonly depthSensorPass: DepthSensorPass;
  private readonly videoWarpPass: VideoWarpPass;
  private readonly eyes: EyeResources[];
  private readonly appSlots = new Slots<AppFrame>(APP_SLOTS);
  private readonly videoSlots = new Slots<VideoFrame>(VIDEO_SLOTS);
  private readonly panelSlots = new Slots<PanelFrame>(PANEL_SLOTS);
  private readonly outside: OutsideView;
  private bothEyes = false;

  /** The camera of the outside view. Change its fields to move it. */
  readonly orbit: OrbitCamera;

  /**
   * `shared.worldRenderer`: a renderer of the headset's room that already
   * exists on this context (the tracking cameras' pictures are drawn with one
   * before the headset is made), to use in place of a second copy.
   */
  constructor(
    private readonly gl: GL,
    readonly headset: Headset,
    shared: { worldRenderer?: WorldRenderer } = {},
  ) {
    const { profile, world } = headset;
    const pass = new FullscreenPass(gl);
    this.worldRenderer = shared.worldRenderer ?? new WorldRenderer(gl, world);
    this.composePass = new ComposePass(gl, pass);
    this.eyePass = new EyePass(gl, pass);
    this.presentPass = new PresentPass(gl, pass);
    this.capturePass = new CapturePass(gl, pass);
    this.depthSensorPass = new DepthSensorPass(gl, pass);
    this.videoWarpPass = new VideoWarpPass(gl);
    const a = world.anchors;
    this.holograms = new Holograms(gl, {
      tableTop: a.tableTop,
      wallPanel: a.wallPanel,
      wallNormal: [0, 0, 1],
      floor: a.floor,
    });

    this.outside = new OutsideView(gl, world, this.worldRenderer, this.holograms);
    this.orbit = defaultOrbit(world);

    const target = (width: number, height: number, depth: boolean) =>
      new RenderTarget(gl, width, height, 'srgb8', depth);
    const passthrough = profile.seeThrough === 'passthrough';
    const sensor = passthrough ? profile.passthrough.depth : null;
    this.eyes = headset.eyes.map((geometry) => ({
      geometry,
      eyeBuffers: Array.from({ length: APP_SLOTS }, () =>
        target(profile.eyeBuffer.width, profile.eyeBuffer.height, true),
      ),
      video:
        profile.seeThrough === 'passthrough'
          ? Array.from({ length: VIDEO_SLOTS }, () =>
              target(profile.passthrough.width, profile.passthrough.height, true),
            )
          : [],
      depth: sensor
        ? Array.from(
            { length: VIDEO_SLOTS },
            () => new RenderTarget(gl, sensor.width, sensor.height, 'rgba8', false),
          )
        : [],
      warped: sensor
        ? Array.from({ length: PANEL_SLOTS }, () =>
            target(profile.passthrough.width, profile.passthrough.height, true),
          )
        : [],
      panels: Array.from({ length: PANEL_SLOTS }, () =>
        target(profile.display.width, profile.display.height, false),
      ),
      direct: null,
    }));
  }

  /** Draw both eyes (true) or only the left (false, half the work). */
  get stereo(): boolean {
    return this.bothEyes;
  }

  set stereo(value: boolean) {
    if (value === this.bothEyes) return;
    this.bothEyes = value;
    // Images drawn so far exist for one eye only: draw them again when next looked at.
    // A real application's pictures were kept for both eyes, and cannot be drawn again.
    const h = this.headset;
    this.appSlots.clear(
      [h.latestApp, h.frontPanel?.app, h.backPanel?.app].filter((frame) => frame?.external),
    );
    this.videoSlots.clear();
    this.panelSlots.clear();
  }

  private activeEyes(): EyeResources[] {
    return this.bothEyes ? this.eyes : [this.eyes[0]];
  }

  private eye(name: EyeName): EyeResources {
    return this.eyes[name === 'left' ? 0 : 1];
  }

  // ------------------------------------------------------- drawing frames on demand

  /**
   * Keep the picture a real application drew for one of the headset's app
   * frames. Call it from `AppClient.drawFrame`, once the application has drawn:
   * the picture is copied at once, so the source can be drawn over afterwards.
   *
   * `rects` says where each eye's image is in the source, in pixels with the
   * origin at the bottom left. Each must have been drawn with the eye's
   * `renderFov`. With `opaque`, the source's alpha is ignored (a virtual-reality
   * app covers the whole view). With `alphaOffset`, the source is opaque and
   * holds the picture's alpha as grey in a second copy of the picture, that
   * many pixels from the first.
   */
  setAppImage(
    frame: AppFrame,
    source: ImageSource,
    size: { width: number; height: number },
    rects: Record<EyeName, CaptureRect>,
    opaque: boolean,
    alphaOffset: { x: number; y: number } | null = null,
  ): void {
    const h = this.headset;
    const gl = this.gl;
    const slot =
      this.appSlots.get(frame) ??
      this.appSlots.assign(frame, [h.latestApp, h.frontPanel?.app, h.backPanel?.app]);
    this.capturePass.load(source, size.width, size.height);
    // Both eyes, whichever are being shown: the picture cannot be asked for again later.
    for (const eye of this.eyes) {
      eye.eyeBuffers[slot].bind();
      this.capturePass.draw(rects[eye.geometry.name], opaque, alphaOffset);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  private appSlot(frame: AppFrame): number {
    const existing = this.appSlots.get(frame);
    if (existing !== undefined) return existing;
    const h = this.headset;
    const slot = this.appSlots.assign(frame, [h.latestApp, h.frontPanel?.app, h.backPanel?.app]);
    const gl = this.gl;
    if (frame.external) {
      // A real application's frame whose picture was not kept: show nothing.
      for (const eye of this.eyes) {
        eye.eyeBuffers[slot].bind();
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return slot;
    }
    // The app draws with the tracker's idea of where the head is in the world.
    const worldFromHead = pose.compose(h.tracker.worldFromLocal, frame.renderPose);
    for (const eye of this.activeEyes()) {
      eye.eyeBuffers[slot].bind();
      gl.depthMask(true);
      gl.clearColor(0, 0, 0, 0);
      gl.clearDepth(1);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      const worldFromEye = pose.compose(worldFromHead, eye.geometry.headFromEye);
      const view = pose.toInverseMat4(worldFromEye);
      const projection = projectionFor(eye.geometry.renderFov);
      if (h.profile.seeThrough === 'none') {
        // Virtual reality: the app draws a whole virtual room (here, a copy of the real one).
        this.worldRenderer.render(view, projection);
      }
      this.holograms.render(view, projection, worldFromEye.p, frame.contentTime);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return slot;
  }

  private videoSlot(frame: VideoFrame): number {
    const existing = this.videoSlots.get(frame);
    if (existing !== undefined) return existing;
    const h = this.headset;
    const slot = this.videoSlots.assign(frame, [
      h.frontPanel?.video,
      h.backPanel?.video,
      h.newestVideo(h.nowNs),
    ]);
    const gl = this.gl;
    const sensor = h.profile.passthrough.depth;
    for (const eye of this.activeEyes()) {
      eye.video[slot].bind();
      gl.depthMask(true);
      gl.clearColor(0, 0, 0, 1);
      gl.clearDepth(1);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      // Each camera films from where it is mounted, which is not where the eye is.
      const worldFromCamera = pose.compose(frame.truePose, eye.geometry.headFromCamera);
      this.worldRenderer.render(
        pose.toInverseMat4(worldFromCamera),
        projectionFor(eye.geometry.renderFov),
      );
      // The depth sensor's image of the same exposure.
      const depth = frame.depth?.[this.eyes.indexOf(eye)];
      const sceneDepth = eye.video[slot].depth;
      if (sensor && depth && sceneDepth) {
        eye.depth[slot].bind();
        this.depthSensorPass.draw(sceneDepth, NEAR, FAR, sensor, depth.key);
      }
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return slot;
  }

  private panelSlot(panel: PanelFrame): number {
    const existing = this.panelSlots.get(panel);
    if (existing !== undefined) return existing;
    const h = this.headset;
    const appSlot = panel.app ? this.appSlot(panel.app) : -1;
    const videoSlot = panel.video ? this.videoSlot(panel.video) : -1;
    const slot = this.panelSlots.assign(panel, [h.frontPanel, h.backPanel]);
    const sensor = h.profile.passthrough.depth;
    const corrected = panel.video !== null && panel.videoDepth && sensor !== null;
    for (const eye of this.activeEyes()) {
      if (corrected && sensor) {
        // The video, each part moved by its distance to where the eye will see it.
        const eyeFromCamera = pose.compose(
          pose.inverse(eye.geometry.headFromEye),
          pose.compose(panel.displayFromVideo, eye.geometry.headFromCamera),
        );
        eye.warped[slot].bind();
        this.videoWarpPass.draw({
          video: eye.video[videoSlot].color,
          depth: eye.depth[videoSlot].color,
          width: sensor.width,
          height: sensor.height,
          cameraFov: eye.geometry.renderFov,
          outputFov: eye.geometry.renderFov,
          rotation: m3.fromQuat(eyeFromCamera.q, m3.mat3()),
          translation: eyeFromCamera.p,
          far: NO_DEPTH_DISTANCE,
        });
      }
      eye.panels[slot].bind();
      this.composePass.draw({
        lens: h.profile.display.lens,
        extent: eye.geometry.panelExtent,
        correctDistortion: panel.lensCorrection,
        correctChroma: panel.chromaCorrection,
        app: panel.app
          ? {
              texture: eye.eyeBuffers[appSlot].color,
              fov: eye.geometry.renderFov,
              rotation: panel.appRotation,
            }
          : null,
        video: panel.video
          ? corrected
            ? { texture: eye.warped[slot].color, fov: eye.geometry.renderFov, rotation: IDENTITY3 }
            : {
                texture: eye.video[videoSlot].color,
                fov: eye.geometry.renderFov,
                rotation: panel.videoRotation,
              }
          : null,
      });
    }
    this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
    return slot;
  }

  // ----------------------------------------------------------------------- views

  /**
   * The shape (width over height) of what one eye sees through the lens. For
   * see-through optics the eye sees the whole world, so any shape will do: 0.
   */
  viewAspect(eyeName: EyeName): number {
    if (this.headset.profile.seeThrough === 'optical') return 0;
    const f = this.eye(eyeName).geometry.lensFov;
    return (f.left + f.right) / (f.up + f.down);
  }

  /** Free the GPU memory this view holds. */
  dispose(): void {
    for (const eye of this.eyes) {
      for (const t of [
        ...eye.eyeBuffers,
        ...eye.video,
        ...eye.depth,
        ...eye.warped,
        ...eye.panels,
      ]) {
        t.dispose();
      }
      eye.direct?.dispose();
    }
    this.capturePass.dispose();
    this.videoWarpPass.dispose();
    this.outside.dispose();
  }

  /** The field of view to draw the wearer's view with, widened to fill a viewport's shape. */
  private viewFov(eye: EyeResources, aspect: number): FovTangents {
    const optical = this.headset.profile.seeThrough === 'optical';
    // See-through glasses: show a natural field of view, much wider than the display.
    const base: FovTangents = optical
      ? { left: 1.0, right: 1.0, up: 0.75, down: 0.75 }
      : eye.geometry.lensFov;
    const k = optical ? 1 : 1.04;
    let w = (base.left + base.right) * k,
      h = (base.up + base.down) * k;
    const cx = (base.right - base.left) / 2,
      cy = (base.up - base.down) / 2;
    if (w / h < aspect) w = h * aspect;
    else h = w / aspect;
    return { left: w / 2 - cx, right: w / 2 + cx, up: h / 2 + cy, down: h / 2 - cy };
  }

  /**
   * The line of sight through a point of the wearer's view, in the world: for a
   * pixel of a viewport that `drawEyeView` drew into (canvas pixels, origin at
   * the bottom left), where the eye truly is and the direction it looks along.
   * This is the simulator's truth, for letting a person point at what they see.
   */
  viewRay(
    eyeName: EyeName,
    viewport: Rect,
    x: number,
    y: number,
  ): { origin: [number, number, number]; direction: [number, number, number] } {
    const eye = this.eye(eyeName);
    const fov = this.viewFov(eye, viewport.width / viewport.height);
    const u = (x - viewport.x) / viewport.width,
      v = (y - viewport.y) / viewport.height;
    const tx = -fov.left + u * (fov.left + fov.right),
      ty = -fov.down + v * (fov.up + fov.down);
    const n = Math.hypot(tx, ty, 1);
    const worldFromEye = pose.compose(
      this.headset.wearer.kinematics.worldFromHead,
      eye.geometry.headFromEye,
    );
    const d = quat.rotate(worldFromEye.q, [tx / n, ty / n, -1 / n]);
    const p = worldFromEye.p;
    return { origin: [p[0], p[1], p[2]], direction: [d[0], d[1], d[2]] };
  }

  /**
   * The other way round from `viewRay`: where in a viewport that `drawEyeView`
   * drew into a point of the world is seen by that eye now (canvas pixels,
   * origin at the bottom left; it may lie outside the viewport), and how far
   * from the eye the point is. Null for a point that is not in front of the
   * eye. The simulator's truth.
   */
  viewPoint(
    eyeName: EyeName,
    viewport: Rect,
    point: ArrayLike<number>,
  ): { x: number; y: number; distance: number } | null {
    const eye = this.eye(eyeName);
    const fov = this.viewFov(eye, viewport.width / viewport.height);
    const worldFromEye = pose.compose(
      this.headset.wearer.kinematics.worldFromHead,
      eye.geometry.headFromEye,
    );
    const p = pose.inverseTransformPoint(worldFromEye, point);
    if (!(p[2] < -1e-6)) return null;
    const u = (p[0] / -p[2] + fov.left) / (fov.left + fov.right),
      v = (p[1] / -p[2] + fov.down) / (fov.up + fov.down);
    return {
      x: viewport.x + u * viewport.width,
      y: viewport.y + v * viewport.height,
      distance: Math.hypot(p[0], p[1], p[2]),
    };
  }

  /**
   * Whether the wearer sees anything at a point of the view that `drawEyeView`
   * draws: false where the picture is black because the lens shows nothing
   * there (past its edge, or past the edge of the panel behind it). Glasses
   * that are seen through show the room everywhere.
   */
  viewShows(eyeName: EyeName, viewport: Rect, x: number, y: number): boolean {
    const profile = this.headset.profile;
    if (profile.seeThrough === 'optical') return true;
    const eye = this.eye(eyeName);
    const fov = this.viewFov(eye, viewport.width / viewport.height);
    const tx = -fov.left + ((x - viewport.x) / viewport.width) * (fov.left + fov.right),
      ty = -fov.down + ((y - viewport.y) / viewport.height) * (fov.up + fov.down);
    const lens = profile.display.lens;
    const t = Math.hypot(tx, ty);
    if (lens.aperture > 0 && t >= lens.aperture) return false;
    // The point of the panel that the lens brings to this direction (in green).
    const k = t > 0 ? lensUndistort(lens, GREEN, t) / t : 1;
    const extent = eye.geometry.panelExtent;
    const px = tx * k,
      py = ty * k;
    return px >= -extent.left && px <= extent.right && py >= -extent.down && py <= extent.up;
  }

  /**
   * Draw what the wearer sees right now through one eye into a viewport of the
   * default framebuffer: the lit panel through the lens (and, for see-through
   * optics, the world behind it), as seen by an eye that stays fixed on the
   * world while the head moves.
   */
  drawEyeView(eyeName: EyeName, viewport: Viewport): void {
    const gl = this.gl;
    const h = this.headset;
    const eye = this.eye(eyeName);
    const profile = h.profile;
    const panel = h.frontPanel;
    const slot = panel ? this.panelSlot(panel) : 0;
    const now = h.nowNs;
    const fov = this.viewFov(eye, viewport.width / viewport.height);
    const trueNow = h.wearer.kinematics.worldFromHead;

    // The moments at which the panel gave off the light being seen.
    const rotations = new Float32Array(9 * MAX_EYE_SAMPLES);
    const weights = new Float32Array(MAX_EYE_SAMPLES);
    let count = 0;
    if (panel) {
      const start = Math.min(panel.litStartNs, now);
      const end = Math.max(start, Math.min(panel.litEndNs, now));
      count = panel.litEndNs - panel.litStartNs > 3_000_000 ? MAX_EYE_SAMPLES : 2;
      const R = m3.mat3();
      const p = pose.identity();
      for (let i = 0; i < count; i++) {
        const t = start + ((end - start) * (i + 0.5)) / count;
        h.wearer.poseAt(t, p);
        relativeRotation(p.q, trueNow.q, R);
        rotations.set(R, 9 * i);
        weights[i] = 1 / count;
      }
    }

    let worldLayer: { texture: WebGLTexture; fov: FovTangents; transmittance: number } | null =
      null;
    if (profile.seeThrough === 'optical') {
      const width = Math.max(2, Math.round(viewport.width)),
        height = Math.max(2, Math.round(viewport.height));
      if (!eye.direct || eye.direct.width !== width || eye.direct.height !== height) {
        eye.direct?.dispose();
        eye.direct = new RenderTarget(gl, width, height, 'srgb8', true);
      }
      eye.direct.bind();
      gl.depthMask(true);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      const worldFromEye = pose.compose(trueNow, eye.geometry.headFromEye);
      this.worldRenderer.render(pose.toInverseMat4(worldFromEye), projectionFor(fov));
      worldLayer = { texture: eye.direct.color, fov, transmittance: profile.display.transmittance };
    }

    this.toScreen(viewport);
    this.eyePass.draw({
      lens: profile.display.lens,
      extent: eye.geometry.panelExtent,
      panel: eye.panels[slot].color,
      viewFov: fov,
      rotations,
      weights,
      sampleCount: count,
      world: worldLayer,
      encode: true,
      blackLevel: profile.display.blackLevel,
    });
    gl.disable(gl.SCISSOR_TEST);
  }

  /**
   * Draw the scene from outside: the room, the wearer in it, the headset's field
   * of view and the path of the head. This is the simulator's view, not the headset's.
   */
  drawOutside(viewport: Viewport): void {
    const h = this.headset;
    const eye = this.eyes[0].geometry;
    const stance = h.wearer.stance;
    const texture = this.outside.render(
      {
        timeNs: h.nowNs,
        worldFromHead: h.wearer.kinematics.worldFromHead,
        torso: { x: stance.x, z: stance.z, yaw: stance.torsoYaw, eyeHeight: stance.eyeHeight },
        hands: (['left', 'right'] as const).map((name) => {
          const state = h.hands.state(name);
          return {
            name,
            worldFromGrip: state.worldFromGrip,
            worldFromRay: state.worldFromRay,
            // A ray is worth drawing when the controller is held up, not hanging by the side;
            // and not at all on a device that aims with the eyes.
            ray:
              h.input !== 'gaze-pinch' && quat.rotate(state.worldFromRay.q, [0, 0, -1])[1] > -0.7,
            joints: state.holding === 'nothing' ? h.hands.joints(name) : undefined,
          };
        }),
        worldFromGaze:
          h.input === 'gaze-pinch'
            ? pose.compose(h.wearer.kinematics.worldFromHead, h.wearer.headFromEyeGaze())
            : undefined,
        headFromEye: eye.headFromEye,
        fov: eye.lensFov,
        // The built-in content, unless a real application is drawing its own.
        contentTime: h.app ? undefined : h.nowNs / 1e9,
        // With a real tracker: where it believes the head is, and the points it follows.
        estimatedWorldFromHead:
          !h.tracker.standIn && h.tracker.tracking !== false
            ? pose.compose(h.tracker.worldFromLocal, h.tracker.poseAt(h.nowNs, false))
            : undefined,
        followed: this.followed(),
      },
      this.orbit,
      Math.max(2, Math.round(viewport.width)),
      Math.max(2, Math.round(viewport.height)),
    );
    this.present(texture, viewport, 'color');
  }

  /**
   * The points of the room the head tracker is following, for the outside
   * view. The tracker does not know where they are; the simulator does.
   */
  private followed(): { positions: ArrayLike<number>; indices: Iterable<number> } | undefined {
    const h = this.headset;
    const sensors = h.sensors;
    if (!sensors) return undefined;
    if (sensors.frontEnd) {
      // Emulated features: each is a landmark of the room.
      return {
        positions: sensors.frontEnd.landmarks.positions,
        indices: sensors.frontEnd.followed.keys(),
      };
    }
    // Features found in pictures: the point of the room each was first seen at.
    const truth = sensors.featureTruth;
    if (h.tracker instanceof VioHeadTracker) truth.observe(h.tracker.lastFeatures);
    const positions = truth.positions();
    return { positions, indices: Array.from({ length: positions.length / 3 }, (_, i) => i) };
  }

  /** Draw the raw image on one eye's panel: what the lens will then bend. */
  drawPanel(eyeName: EyeName, viewport: Viewport): void {
    const panel = this.headset.frontPanel;
    if (!panel) return;
    this.present(this.eye(eyeName).panels[this.panelSlot(panel)].color, viewport, 'color');
  }

  /** Draw the app's latest frame for one eye, before the compositor touches it. */
  drawEyeBuffer(eyeName: EyeName, viewport: Viewport): void {
    const app = this.headset.latestApp;
    if (!app) return;
    this.present(this.eye(eyeName).eyeBuffers[this.appSlot(app)].color, viewport, 'alpha');
  }

  /** Draw the newest passthrough video frame for one eye. */
  drawVideo(eyeName: EyeName, viewport: Viewport): void {
    const video = this.headset.newestVideo(this.headset.nowNs);
    if (!video) return;
    this.present(this.eye(eyeName).video[this.videoSlot(video)].color, viewport, 'color');
  }

  /**
   * Draw the depth image that came with the newest passthrough video frame,
   * for one eye's camera: near is warm, far is cool, black is no reading.
   */
  drawDepth(eyeName: EyeName, viewport: Viewport): void {
    const video = this.headset.newestVideo(this.headset.nowNs);
    const sensor = this.headset.profile.passthrough.depth;
    const eye = this.eye(eyeName);
    if (!video || !sensor || eye.depth.length === 0) return;
    this.toScreen(viewport);
    this.presentPass.draw(
      eye.depth[this.videoSlot(video)].color,
      'depth',
      true,
      [0, 0, 1, 1],
      [0.5, Math.min(sensor.maxRange, 5)],
    );
    this.gl.disable(this.gl.SCISSOR_TEST);
  }

  private present(
    texture: WebGLTexture,
    viewport: Viewport,
    mode: 'color' | 'alpha' | 'grey',
  ): void {
    this.toScreen(viewport);
    this.presentPass.draw(texture, mode, true);
    this.gl.disable(this.gl.SCISSOR_TEST);
  }

  /** Aim drawing at a rectangle of the canvas. The caller switches the scissor test off again. */
  private toScreen(viewport: Viewport): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(viewport.x, viewport.y, viewport.width, viewport.height);
    const clip = viewport.clip;
    if (clip) {
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(clip.x, clip.y, clip.width, clip.height);
    }
  }
}
