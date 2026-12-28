/**
 * The scene from outside: the room as a doll's house with the wearer in it.
 *
 * Walls that face away from the camera are not drawn, so the camera can stand
 * outside the room and look in. On top of the room it draws the wearer, the
 * field of view of the headset, the path the head has taken, and the virtual
 * content where the headset believes it is.
 *
 * Everything here uses the simulator's truth: it is a view for people, not
 * something the headset could draw of itself.
 */

import { m4, pose, quat } from '../math/index.js';
import type { Pose } from '../math/index.js';
import type { FovTangents } from '../display/profile.js';
import { createAvatar } from '../sim/avatar.js';
import type { World } from '../sim/world.js';
import { RenderTarget, type GL } from './gl.js';
import type { Holograms } from './holograms.js';
import { LineBatch, type Rgba } from './lines.js';
import { MeshGL, type WorldRenderer } from './world-renderer.js';

/** A camera that circles a point. Angles in radians, distance in metres. */
export interface OrbitCamera {
  /** Heading around the vertical axis; 0 looks along −Z. */
  azimuth: number;
  /** Height above the horizon. */
  elevation: number;
  distance: number;
  target: [number, number, number];
  /** Full vertical field of view. */
  fovY: number;
}

export function defaultOrbit(world: World): OrbitCamera {
  const b = world.bounds;
  return {
    azimuth: -0.62,
    elevation: 0.62,
    distance: 8.4,
    target: [(b.minX + b.maxX) / 2, world.height * 0.38, (b.minZ + b.maxZ) / 2],
    fovY: 0.62,
  };
}

/** What the outside view shows of the headset at one instant. */
export interface OutsideScene {
  timeNs: number;
  /** Where the head truly is. */
  worldFromHead: Pose;
  /** Where the headset believes the head is, if that is worth drawing as well. */
  estimatedWorldFromHead?: Pose;
  /** The left eye's pose in the head, and what it sees through the lens. */
  headFromEye: Pose;
  fov: FovTangents;
  /** Time for the virtual content's animation, s. */
  contentTime: number;
}

const TRAIL_STEP_NS = 40_000_000;
const TRAIL_LENGTH = 120;

const FRUSTUM: Rgba = [0.35, 0.88, 0.83, 0.9];
const FRUSTUM_FAR: Rgba = [0.35, 0.88, 0.83, 0.0];
const TRAIL: Rgba = [1.0, 0.78, 0.3, 0.9];

export class OutsideView {
  private readonly lines: LineBatch;
  private readonly head: MeshGL;
  private readonly body: MeshGL;
  private readonly eyeHeight: number;
  private target: RenderTarget | null = null;
  private readonly trail: [number, number, number][] = [];
  private lastTrailNs = -Infinity;

  constructor(
    private readonly gl: GL,
    private readonly world: World,
    private readonly worldRenderer: WorldRenderer,
    private readonly holograms: Holograms,
  ) {
    this.lines = new LineBatch(gl);
    const avatar = createAvatar();
    this.head = new MeshGL(gl, avatar.head);
    this.body = new MeshGL(gl, avatar.body);
    this.eyeHeight = avatar.eyeHeight;
  }

  /** Remember where the head has been, for the path drawn behind it. Call as time advances. */
  track(timeNs: number, worldFromHead: Pose): void {
    if (timeNs - this.lastTrailNs < TRAIL_STEP_NS) return;
    this.lastTrailNs = timeNs;
    this.trail.push([worldFromHead.p[0], worldFromHead.p[1], worldFromHead.p[2]]);
    if (this.trail.length > TRAIL_LENGTH) this.trail.shift();
  }

  /**
   * Draw the scene at `width` × `height` pixels and return the texture holding
   * it (linear colour in an sRGB texture, like every other view).
   */
  render(scene: OutsideScene, camera: OrbitCamera, width: number, height: number): WebGLTexture {
    const gl = this.gl;
    if (!this.target || this.target.width !== width || this.target.height !== height) {
      this.target?.dispose();
      this.target = new RenderTarget(gl, width, height, 'srgb8', true);
    }
    this.track(scene.timeNs, scene.worldFromHead);

    const ce = Math.cos(camera.elevation),
      se = Math.sin(camera.elevation);
    const eye: [number, number, number] = [
      camera.target[0] + camera.distance * ce * Math.sin(camera.azimuth),
      camera.target[1] + camera.distance * se,
      camera.target[2] + camera.distance * ce * Math.cos(camera.azimuth),
    ];
    const view = m4.lookAt(eye, camera.target, [0, 1, 0]);
    const projection = m4.perspective(camera.fovY, width / height, 0.2, 60);
    const viewProj = m4.mul(projection, view);

    // The wearer: the head at its true pose, the body upright beneath it and turned the same way.
    const head = scene.worldFromHead;
    const forward = quat.rotate(head.q, [0, 0, -1]);
    const yaw = Math.atan2(-forward[0], -forward[2]);
    const bodyScale = Math.max(0.5, head.p[1] / this.eyeHeight);
    const bodyModel = m4.fromRotationTranslationScale(
      quat.fromAxisAngle([0, 1, 0], yaw),
      [head.p[0], 0, head.p[2]],
      [1, bodyScale, 1],
    );

    this.target.bind();
    gl.depthMask(true);
    gl.clearColor(0.012, 0.016, 0.022, 1);
    gl.clearDepth(1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    this.worldRenderer.render(view, projection, {
      props: [
        { mesh: this.head, model: pose.toMat4(head) },
        { mesh: this.body, model: bodyModel },
      ],
    });
    this.holograms.render(view, projection, eye, scene.contentTime);

    // What the headset shows of the world: the edges of the left eye's field of view.
    const lines = this.lines.clear();
    const worldFromEye = pose.compose(head, scene.headFromEye);
    const reach = 1.1;
    const f = scene.fov;
    const corners = (
      [
        [-f.left, f.up],
        [f.right, f.up],
        [f.right, -f.down],
        [-f.left, -f.down],
      ] as [number, number][]
    ).map(([x, y]) => {
      const n = Math.hypot(x, y, 1);
      return pose.transformPoint(worldFromEye, [(x / n) * reach, (y / n) * reach, -reach / n]);
    });
    for (const c of corners) lines.segment(worldFromEye.p, c, FRUSTUM, FRUSTUM_FAR);
    if (this.trail.length > 1) {
      for (let i = 0; i + 1 < this.trail.length; i++) {
        const a = (i + 1) / this.trail.length;
        lines.segment(this.trail[i], this.trail[i + 1], [
          TRAIL[0],
          TRAIL[1],
          TRAIL[2],
          a * a * 0.9,
        ]);
      }
    }
    lines.draw(viewProj);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return this.target.color;
  }

  dispose(): void {
    this.target?.dispose();
    this.head.dispose();
    this.body.dispose();
  }
}
