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
import { FOREARM, UPPER_ARM, createAvatar, solveElbow } from '../sim/avatar.js';
import { shoulderInTorso, type Handedness } from '../sim/hands.js';
import type { World } from '../sim/world.js';
import { RenderTarget, type GL } from './gl.js';
import type { Holograms } from './holograms.js';
import { LineBatch, type Rgba } from './lines.js';
import { MeshGL, type Prop, type WorldRenderer } from './world-renderer.js';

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
  /** Where the body stands, which way the torso faces, and the height of the eyes. */
  torso: { x: number; z: number; yaw: number; eyeHeight: number };
  /** Where the hands truly are, and whether to draw the ray each controller points along. */
  hands: { name: Handedness; worldFromGrip: Pose; worldFromRay: Pose; ray: boolean }[];
  /** Where the headset believes the head is, if that is worth drawing as well. */
  estimatedWorldFromHead?: Pose;
  /** Points in the room that the head tracker is following: world positions, three numbers each. */
  followed?: { positions: ArrayLike<number>; indices: Iterable<number> };
  /** The left eye's pose in the head, and what it sees through the lens. */
  headFromEye: Pose;
  fov: FovTangents;
  /**
   * Time for the animation of the built-in virtual content, s. Left out, that
   * content is not drawn: a real application is running, and what it draws
   * exists only in the pictures it hands over.
   */
  contentTime?: number;
}

const TRAIL_STEP_NS = 40_000_000;
const TRAIL_LENGTH = 120;

const FRUSTUM: Rgba = [0.35, 0.88, 0.83, 0.9];
const FRUSTUM_FAR: Rgba = [0.35, 0.88, 0.83, 0.0];
const TRAIL: Rgba = [1.0, 0.78, 0.3, 0.9];
const BELIEVED: Rgba = [1.0, 0.45, 0.75, 0.95];
const BELIEVED_FAR: Rgba = [1.0, 0.45, 0.75, 0.0];
const FOLLOWED: Rgba = [0.55, 1.0, 0.45, 0.95];
const FOLLOWED_SIZE = 0.04;
const RAY: Rgba = [1.0, 1.0, 1.0, 0.85];
const RAY_FAR: Rgba = [1.0, 1.0, 1.0, 0.0];
const Y_AXIS = [0, 1, 0];

export class OutsideView {
  private readonly lines: LineBatch;
  private readonly head: MeshGL;
  private readonly body: MeshGL;
  private readonly limb: MeshGL;
  private readonly hand: MeshGL;
  private readonly controllerHandle: MeshGL;
  private readonly controllerFront: MeshGL;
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
    this.limb = new MeshGL(gl, avatar.limb);
    this.hand = new MeshGL(gl, avatar.hand);
    this.controllerHandle = new MeshGL(gl, avatar.controllerHandle);
    this.controllerFront = new MeshGL(gl, avatar.controllerFront);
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

    // The wearer: the head at its true pose, the body upright beneath it facing the way
    // the torso faces, and each arm from its shoulder to where the hand is.
    const head = scene.worldFromHead;
    const torso = scene.torso;
    const worldFromTorso = pose.pose(
      [torso.x, 0, torso.z],
      quat.fromAxisAngle([0, 1, 0], torso.yaw),
    );
    const bodyModel = m4.fromRotationTranslationScale(worldFromTorso.q, worldFromTorso.p, [
      1,
      Math.max(0.5, torso.eyeHeight / this.eyeHeight),
      1,
    ]);
    const props: Prop[] = [
      { mesh: this.head, model: pose.toMat4(head) },
      { mesh: this.body, model: bodyModel },
    ];
    const segment = (from: ArrayLike<number>, to: ArrayLike<number>, radius: number): Prop => {
      const d = [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
      const length = Math.hypot(d[0], d[1], d[2]) || 1e-6;
      return {
        mesh: this.limb,
        model: m4.fromRotationTranslationScale(
          quat.fromTo(Y_AXIS, [d[0] / length, d[1] / length, d[2] / length]),
          from,
          [radius, length, radius],
        ),
      };
    };
    for (const hand of scene.hands) {
      const side = hand.name === 'left' ? -1 : 1;
      const shoulder = pose.transformPoint(
        worldFromTorso,
        shoulderInTorso(hand.name, torso.eyeHeight),
      );
      // A relaxed elbow hangs down, a little out and back.
      const pole = quat.rotate(worldFromTorso.q, [side * 0.5, -1, 0.35]);
      const reach = [
        hand.worldFromGrip.p[0] - shoulder[0],
        hand.worldFromGrip.p[1] - shoulder[1],
        hand.worldFromGrip.p[2] - shoulder[2],
      ];
      const far = Math.hypot(reach[0], reach[1], reach[2]);
      // A hand further away than the arm is long is drawn where the arm ends.
      const k = Math.min(1, (UPPER_ARM + FOREARM - 1e-3) / (far || 1));
      const palm = [
        shoulder[0] + reach[0] * k,
        shoulder[1] + reach[1] * k,
        shoulder[2] + reach[2] * k,
      ];
      const elbow = solveElbow(shoulder, palm, pole);
      props.push(
        segment(shoulder, elbow, 0.046),
        segment(elbow, palm, 0.038),
        { mesh: this.hand, model: pose.toMat4(hand.worldFromGrip) },
        { mesh: this.controllerHandle, model: pose.toMat4(hand.worldFromGrip) },
        { mesh: this.controllerFront, model: pose.toMat4(hand.worldFromRay) },
      );
    }

    this.target.bind();
    gl.depthMask(true);
    gl.clearColor(0.012, 0.016, 0.022, 1);
    gl.clearDepth(1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    this.worldRenderer.render(view, projection, { props });
    if (scene.contentTime !== undefined) {
      this.holograms.render(view, projection, eye, scene.contentTime);
    }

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
    if (scene.estimatedWorldFromHead) {
      // The same field of view from where the headset believes the head is.
      const believedFromEye = pose.compose(scene.estimatedWorldFromHead, scene.headFromEye);
      for (const c of corners) {
        const inEye = pose.inverseTransformPoint(worldFromEye, c);
        const far = pose.transformPoint(believedFromEye, inEye);
        lines.segment(believedFromEye.p, far, BELIEVED, BELIEVED_FAR);
      }
    }
    if (scene.followed) {
      // A small cross at each point the tracker follows.
      const p = scene.followed.positions;
      const s = FOLLOWED_SIZE;
      for (const i of scene.followed.indices) {
        const x = p[i * 3],
          y = p[i * 3 + 1],
          z = p[i * 3 + 2];
        lines.segment([x - s, y, z], [x + s, y, z], FOLLOWED);
        lines.segment([x, y - s, z], [x, y + s, z], FOLLOWED);
        lines.segment([x, y, z - s], [x, y, z + s], FOLLOWED);
      }
    }
    for (const hand of scene.hands) {
      if (!hand.ray) continue;
      const origin = hand.worldFromRay.p;
      lines.segment(origin, pose.transformPoint(hand.worldFromRay, [0, 0, -1.6]), RAY, RAY_FAR);
    }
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
    for (const mesh of [
      this.head,
      this.body,
      this.limb,
      this.hand,
      this.controllerHandle,
      this.controllerFront,
    ]) {
      mesh.dispose();
    }
  }
}
