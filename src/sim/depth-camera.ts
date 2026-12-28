/**
 * A simulated depth camera: how far away the room is along each line of sight
 * of a camera, as a time-of-flight sensor reports it.
 *
 * A depth image is a coarse grid of readings in whole millimetres along the
 * camera's optical axis, the common format of such sensors, with 0 where there
 * is no reading. A reading is the true distance plus noise that grows with the
 * square of the distance, and is lost outside the sensor's range.
 *
 * The image is registered to a colour camera: it shares that camera's place
 * and field of view. A real device has one depth sensor somewhere else on the
 * headset, or matches two cameras, and re-registers the result to each colour
 * camera; that step is not modelled.
 *
 * The same image is produced two ways that agree: on the CPU by casting rays
 * (`DepthFrame`, which works out only the readings it is asked for, so that
 * simulated time can run fast), and on the GPU from the depth buffer of the
 * rendered camera frame (`DEPTH_SENSOR_GLSL`), for drawing. The noise of a
 * reading is a hash of its place in the image and of which exposure it
 * belongs to, computed with whole numbers so that both give the same value.
 */

import type { DepthSensorModel, FovTangents } from '../display/profile.js';
import { quat, v3 } from '../math/index.js';
import type { Pose } from '../math/index.js';
import type { RayHit, WorldRaycaster } from './raycast.js';

/** What a depth sensor delivers for one exposure. */
export interface DepthImage {
  readonly width: number;
  readonly height: number;
  /** The field of view: that of the camera the image is registered to. */
  readonly fov: FovTangents;
  /** Which exposure this is: a whole number that also seeds the noise. */
  readonly key: number;
  /**
   * The reading at column `i`, row `j` (row 0 at the bottom): millimetres
   * along the optical axis, or 0 for no reading.
   */
  texel(i: number, j: number): number;
  /**
   * The distance along the optical axis, in metres, at a point of the image
   * given as tangents of the angles from the axis. Between readings it follows
   * the flat triangles that join neighbouring readings, as a compositor's mesh
   * does. A place with no reading counts as `far`.
   */
  sample(tx: number, ty: number, far: number): number;
  /** Every reading, row by row from the bottom. */
  image(): Uint16Array;
}

/** A hash of a 32-bit whole number (PCG's output function). */
export function hash32(x: number): number {
  const state = (Math.imul(x, 747796405) + 2891336453) >>> 0;
  const word = Math.imul((state >>> ((state >>> 28) + 4)) ^ state, 277803737) >>> 0;
  return ((word >>> 22) ^ word) >>> 0;
}

/**
 * The noise of the reading at (`i`, `j`) of exposure `key`, in standard
 * deviations: the sum of four uniform numbers, which is close to normal and
 * never beyond 3.5.
 */
export function depthNoise(i: number, j: number, width: number, key: number): number {
  let h = hash32((i + width * j + hash32(key)) >>> 0);
  let sum = 0;
  for (let k = 0; k < 4; k++) {
    h = hash32(h);
    sum += (h >>> 16) / 65536;
  }
  return (sum - 2) * Math.sqrt(3);
}

/** What the sensor reports for a true distance `z` (metres): millimetres, or 0 for no reading. */
export function depthReading(
  model: DepthSensorModel,
  z: number,
  i: number,
  j: number,
  key: number,
): number {
  if (!(z > 0) || !Number.isFinite(z)) return 0;
  const sigma = model.noiseBase + model.noiseQuadratic * z * z;
  const read = z + sigma * depthNoise(i, j, model.width, key);
  if (!(read >= model.minRange && read <= model.maxRange)) return 0;
  return Math.floor(read * 1000 + 0.5);
}

/**
 * The same functions for a shader. `depthReading` takes the sensor model as
 * (least range, greatest range, noise at zero distance, growth of the noise
 * with distance squared).
 */
export const DEPTH_SENSOR_GLSL = `
uint depthHash(uint x) {
  uint state = x * 747796405u + 2891336453u;
  uint word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}
float depthNoise(ivec2 ij, int width, uint key) {
  uint h = depthHash(uint(ij.x + width * ij.y) + depthHash(key));
  float sum = 0.0;
  for (int k = 0; k < 4; k++) {
    h = depthHash(h);
    sum += float(h >> 16u) / 65536.0;
  }
  return (sum - 2.0) * 1.7320508075688772;
}
float depthReading(float z, ivec2 ij, int width, uint key, vec4 model) {
  float sigma = model.z + model.w * z * z;
  float read = z + sigma * depthNoise(ij, width, key);
  if (!(read >= model.x && read <= model.y)) return 0.0;
  return floor(read * 1000.0 + 0.5);
}
// A reading in millimetres packed into the red (high byte) and green (low byte) of a colour.
vec4 depthPack(float mm) {
  return vec4(floor(mm / 256.0) / 255.0, mod(mm, 256.0) / 255.0, 0.0, 1.0);
}
float depthUnpack(vec4 c) {
  return floor(c.r * 255.0 + 0.5) * 256.0 + floor(c.g * 255.0 + 0.5);
}
`;

/**
 * Where the mesh that joins the readings has its corners: at the middle of
 * each reading, except that the outermost ones reach the edge of the image.
 * Positions run from 0 to 1 across the image.
 */
function corner(index: number, count: number): number {
  return index <= 0 ? 0 : index >= count - 1 ? 1 : (index + 0.5) / count;
}

/** One exposure of a `DepthCamera`. Readings are worked out when asked for, and kept. */
export class DepthFrame implements DepthImage {
  readonly width: number;
  readonly height: number;
  private readonly known = new Map<number, number>();
  private whole: Uint16Array | null = null;

  constructor(
    private readonly camera: DepthCamera,
    /** Where the camera truly was. The simulator's knowledge, not part of the sensor's output. */
    private readonly worldFromCamera: Pose,
    readonly fov: FovTangents,
    readonly key: number,
  ) {
    this.width = camera.model.width;
    this.height = camera.model.height;
  }

  texel(i: number, j: number): number {
    const k = i + j * this.width;
    if (this.whole) return this.whole[k];
    let mm = this.known.get(k);
    if (mm === undefined) {
      mm = this.camera.read(this.worldFromCamera, this.fov, i, j, this.key);
      this.known.set(k, mm);
    }
    return mm;
  }

  sample(tx: number, ty: number, far: number): number {
    const f = this.fov;
    const u = (tx + f.left) / (f.left + f.right),
      v = (ty + f.down) / (f.up + f.down);
    if (!(u >= 0 && u <= 1 && v >= 0 && v <= 1)) return far;
    const w = this.width,
      h = this.height;
    // The cell of the mesh that holds the point.
    const i = Math.min(w - 2, Math.max(0, Math.floor(u * w - 0.5))),
      j = Math.min(h - 2, Math.max(0, Math.floor(v * h - 0.5)));
    const u0 = corner(i, w),
      v0 = corner(j, h);
    const a = Math.min(1, Math.max(0, (u - u0) / (corner(i + 1, w) - u0))),
      b = Math.min(1, Math.max(0, (v - v0) / (corner(j + 1, h) - v0)));
    const metres = (ii: number, jj: number) => {
      const mm = this.texel(ii, jj);
      return mm > 0 ? mm / 1000 : far;
    };
    // Each cell is two flat triangles. Across a flat surface it is the inverse of
    // the distance that varies evenly over the image.
    const z00 = metres(i, j),
      z11 = metres(i + 1, j + 1);
    const inverse =
      a >= b
        ? (1 - a) / z00 + (a - b) / metres(i + 1, j) + b / z11
        : (1 - b) / z00 + (b - a) / metres(i, j + 1) + a / z11;
    return 1 / inverse;
  }

  image(): Uint16Array {
    if (!this.whole) {
      this.whole = this.camera.readAll(this.worldFromCamera, this.fov, this.key);
      this.known.clear();
    }
    return this.whole;
  }
}

/** A depth sensor looking at the world. */
export class DepthCamera {
  private readonly hit: RayHit = { distance: 0, triangle: 0 };
  private readonly direction = v3.vec3();

  constructor(
    private readonly raycaster: WorldRaycaster,
    readonly model: DepthSensorModel,
  ) {
    this.xs = new Float64Array(model.width);
    this.ys = new Float64Array(model.height);
    this.directions = new Float64Array(3 * model.width * model.height);
    this.distances = new Float64Array(model.width * model.height);
  }

  /** An exposure taken from `worldFromCamera` with the given field of view. */
  capture(worldFromCamera: Pose, fov: FovTangents, key: number): DepthFrame {
    return new DepthFrame(this, worldFromCamera, fov, key);
  }

  // Kept between calls of `readAll`: the rays of an image, and how far each one goes.
  private readonly xs: Float64Array;
  private readonly ys: Float64Array;
  private readonly directions: Float64Array;
  private readonly distances: Float64Array;

  /**
   * Every reading of an exposure, row by row from the bottom: the same numbers
   * as `read` gives one at a time, worked out together, which is much faster.
   */
  readAll(worldFromCamera: Pose, fov: FovTangents, key: number): Uint16Array {
    const m = this.model;
    const { xs, ys, directions, distances } = this;
    for (let i = 0; i < m.width; i++)
      xs[i] = -fov.left + ((i + 0.5) / m.width) * (fov.left + fov.right);
    for (let j = 0; j < m.height; j++)
      ys[j] = -fov.down + ((j + 0.5) / m.height) * (fov.up + fov.down);
    // The rays themselves are made as `read` makes them.
    const d = this.direction;
    for (let j = 0, k = 0; j < m.height; j++) {
      for (let i = 0; i < m.width; i++, k += 3) {
        quat.rotate(worldFromCamera.q, [xs[i], ys[j], -1], d);
        directions[k] = d[0];
        directions[k + 1] = d[1];
        directions[k + 2] = d[2];
      }
    }
    const q = worldFromCamera.q;
    const far = m.maxRange * 2;
    this.raycaster.castImage(
      worldFromCamera.p,
      quat.rotate(q, [1, 0, 0]),
      quat.rotate(q, [0, 1, 0]),
      quat.rotate(q, [0, 0, -1]),
      xs,
      ys,
      directions,
      far,
      distances,
    );
    const out = new Uint16Array(m.width * m.height);
    for (let j = 0, k = 0; j < m.height; j++) {
      for (let i = 0; i < m.width; i++, k++) {
        if (distances[k] < far) out[k] = depthReading(m, distances[k], i, j, key);
      }
    }
    return out;
  }

  /** One reading: cast a ray through the middle of the reading's patch of the image. */
  read(worldFromCamera: Pose, fov: FovTangents, i: number, j: number, key: number): number {
    const m = this.model;
    const tx = -fov.left + ((i + 0.5) / m.width) * (fov.left + fov.right),
      ty = -fov.down + ((j + 0.5) / m.height) * (fov.up + fov.down);
    // With the direction's component along the axis equal to one, the distance
    // along the ray in units of its length is the distance along the axis.
    const d = quat.rotate(worldFromCamera.q, [tx, ty, -1], this.direction);
    const found = this.raycaster.cast(worldFromCamera.p, d, m.maxRange * 2, this.hit);
    return found ? depthReading(m, this.hit.distance, i, j, key) : 0;
  }
}
