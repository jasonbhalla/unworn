/**
 * A textured plane and a renderer for it: synthetic camera images whose
 * geometry is known exactly.
 *
 * The scene is one infinite plane carrying a `ProceduralTexture`. `renderPlane`
 * images it through any `CameraModel` at any pose, and `mapPixel` says where a
 * pixel of one such image appears in another. Together they give tests of
 * feature detection, tracking and stereo matching a ground truth that is exact
 * rather than estimated.
 */

import { pose, quat, v3, type Pose, type Rng, type Vec3 } from '../../../math/index.js';
import type { CameraModel, GrayImage } from '../../types.js';
import type { ProceduralTexture } from './texture.js';

/** A plane with a repeating texture on it. */
export interface TexturedPlane {
  texture: ProceduralTexture;
  /**
   * Places the plane in the world: the surface is the plane's local z = 0, and
   * the texture's (u, v) axes run along local +X and +Y.
   */
  worldFromPlane: Pose;
  /** Side of one repeat of the texture, metres. */
  tileSize: number;
}

export interface RenderOptions {
  /** Rays per pixel side; each pixel averages supersample² rays. Default 2. */
  supersample?: number;
  /** Standard deviation of a Gaussian blur applied to the image (lens blur), pixels. Default 0. */
  blurSigma?: number;
  /**
   * Vignetting: the fraction of brightness lost at the image corners, falling
   * off with the square of the distance from the image centre. Default 0.
   */
  vignetting?: number;
  /** Brightness is multiplied by `gain` and then `offset` is added. Defaults 1 and 0. */
  gain?: number;
  offset?: number;
  /** Standard deviation of Gaussian pixel noise, grey levels. Needs `rng`. Default 0. */
  noiseSigma?: number;
  rng?: Rng;
  /** Grey level of pixels whose rays miss the plane. Default 0. */
  background?: number;
  /** Image to render into (must have the camera's size); a new one is made otherwise. */
  out?: GrayImage;
}

/** Unit ray directions of every sub-pixel sample of a camera, cached per model. */
const rayCache = new WeakMap<CameraModel, Map<number, Float32Array>>();

function raysFor(model: CameraModel, supersample: number): Float32Array {
  let perModel = rayCache.get(model);
  if (!perModel) {
    perModel = new Map();
    rayCache.set(model, perModel);
  }
  let rays = perModel.get(supersample);
  if (!rays) {
    const gw = model.width * supersample;
    const gh = model.height * supersample;
    rays = new Float32Array(gw * gh * 3);
    const d = v3.vec3();
    for (let gy = 0; gy < gh; gy++) {
      for (let gx = 0; gx < gw; gx++) {
        model.unproject((gx + 0.5) / supersample, (gy + 0.5) / supersample, d);
        const i = 3 * (gy * gw + gx);
        rays[i] = d[0];
        rays[i + 1] = d[1];
        rays[i + 2] = d[2];
      }
    }
    perModel.set(supersample, rays);
  }
  return rays;
}

/**
 * Render the plane as seen by a camera.
 *
 * Each pixel is the average of the texture over the pixel's footprint on the
 * plane: `supersample²` rays per pixel, each reading the texture through
 * trilinear mip-mapping at the scale of the ray spacing, so the image is free
 * of aliasing whether the plane is near or far. Lens blur, vignetting, gain,
 * offset and noise are applied in that order, and the result is rounded to 8
 * bits.
 */
export function renderPlane(
  plane: TexturedPlane,
  model: CameraModel,
  worldFromCamera: Pose,
  options: RenderOptions = {},
): GrayImage {
  const width = model.width;
  const height = model.height;
  const ss = Math.max(1, Math.round(options.supersample ?? 2));
  const background = options.background ?? 0;
  const out = options.out ?? { width, height, data: new Uint8Array(width * height) };
  if (out.width !== width || out.height !== height) {
    throw new Error('renderPlane: the output image does not have the size of the camera');
  }

  // Camera pose in the plane's frame: origin o and rotation matrix R (plane ← camera).
  const planeFromCamera = pose.compose(pose.inverse(plane.worldFromPlane), worldFromCamera);
  const o = planeFromCamera.p;
  const q = planeFromCamera.q;
  const ex = quat.rotate(q, [1, 0, 0]);
  const ey = quat.rotate(q, [0, 1, 0]);
  const ez = quat.rotate(q, [0, 0, 1]);
  const r00 = ex[0],
    r10 = ex[1],
    r20 = ex[2];
  const r01 = ey[0],
    r11 = ey[1],
    r21 = ey[2];
  const r02 = ez[0],
    r12 = ez[1],
    r22 = ez[2];

  const texture = plane.texture;
  const texelsPerMetre = texture.size / plane.tileSize;
  const invSize = 1 / texture.size;
  const rays = raysFor(model, ss);
  const gw = width * ss;
  const image = new Float32Array(width * height);

  // Texel coordinates where each ray of the current pixel meets the plane.
  const samples = ss * ss;
  const hitX = new Float64Array(samples);
  const hitY = new Float64Array(samples);
  const hitOk = new Uint8Array(samples);
  const base = texture.mips[0];
  const mask = texture.size - 1;
  const size = texture.size;

  for (let py = 0; py < height; py++) {
    for (let px = 0; px < width; px++) {
      let k = 0;
      for (let j = 0; j < ss; j++) {
        let i3 = 3 * ((py * ss + j) * gw + px * ss);
        for (let i = 0; i < ss; i++, k++, i3 += 3) {
          const dx = rays[i3],
            dy = rays[i3 + 1],
            dz = rays[i3 + 2];
          const t = -o[2] / (r20 * dx + r21 * dy + r22 * dz);
          if (t > 0 && t < Infinity) {
            hitX[k] = (o[0] + t * (r00 * dx + r01 * dy + r02 * dz)) * texelsPerMetre;
            hitY[k] = (o[1] + t * (r10 * dx + r11 * dy + r12 * dz)) * texelsPerMetre;
            hitOk[k] = 1;
          } else {
            hitOk[k] = 0;
          }
        }
      }
      // Level of detail from the spacing of neighbouring rays on the plane, in texels.
      // (With one ray per pixel there is no neighbour inside the pixel: the finest level is used.)
      let lod = 0;
      if (ss > 1 && hitOk[0] === 1) {
        let spacing = 0;
        if (hitOk[1] === 1) spacing = Math.hypot(hitX[1] - hitX[0], hitY[1] - hitY[0]);
        if (hitOk[ss] === 1) {
          spacing = Math.max(spacing, Math.hypot(hitX[ss] - hitX[0], hitY[ss] - hitY[0]));
        }
        if (spacing > 1) lod = Math.log2(spacing);
      }
      let sum = 0;
      for (k = 0; k < samples; k++) {
        if (hitOk[k] === 0) {
          sum += background;
        } else if (lod === 0) {
          // Bilinear read of the finest level, written out: this is the common case.
          const fx = hitX[k] - 0.5;
          const fy = hitY[k] - 0.5;
          const ix = Math.floor(fx);
          const iy = Math.floor(fy);
          const wx = fx - ix;
          const wy = fy - iy;
          const x0 = ix & mask;
          const x1 = (ix + 1) & mask;
          const row0 = (iy & mask) * size;
          const row1 = ((iy + 1) & mask) * size;
          const top = base[row0 + x0] + wx * (base[row0 + x1] - base[row0 + x0]);
          const bottom = base[row1 + x0] + wx * (base[row1 + x1] - base[row1 + x0]);
          sum += top + wy * (bottom - top);
        } else {
          sum += texture.sampleLod(hitX[k] * invSize, hitY[k] * invSize, lod);
        }
      }
      image[py * width + px] = sum / samples;
    }
  }

  if (options.blurSigma && options.blurSigma > 0)
    gaussianBlur(image, width, height, options.blurSigma);

  const vignetting = options.vignetting ?? 0;
  const gain = options.gain ?? 1;
  const offset = options.offset ?? 0;
  const noiseSigma = options.noiseSigma ?? 0;
  const rng = options.rng;
  if (noiseSigma > 0 && !rng) throw new Error('renderPlane: noiseSigma needs an rng');
  const cx = width / 2;
  const cy = height / 2;
  const cornerDistance2 = cx * cx + cy * cy;
  for (let py = 0; py < height; py++) {
    for (let px = 0; px < width; px++) {
      const i = py * width + px;
      let value = image[i];
      if (vignetting !== 0) {
        const dx = px + 0.5 - cx;
        const dy = py + 0.5 - cy;
        value *= 1 - (vignetting * (dx * dx + dy * dy)) / cornerDistance2;
      }
      value = gain * value + offset;
      if (noiseSigma > 0) value += rng!.normal(0, noiseSigma);
      out.data[i] = value <= 0 ? 0 : value >= 255 ? 255 : Math.round(value);
    }
  }
  return out;
}

/** Separable Gaussian blur in place, edge pixels repeated. */
function gaussianBlur(image: Float32Array, width: number, height: number, sigma: number): void {
  const radius = Math.max(1, Math.ceil(3 * sigma));
  const kernel = new Float32Array(2 * radius + 1);
  let total = 0;
  for (let i = -radius; i <= radius; i++) {
    kernel[i + radius] = Math.exp((-0.5 * i * i) / (sigma * sigma));
    total += kernel[i + radius];
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= total;
  const line = new Float32Array(Math.max(width, height));
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      let s = 0;
      for (let k = -radius; k <= radius; k++) {
        const xx = x + k < 0 ? 0 : x + k >= width ? width - 1 : x + k;
        s += kernel[k + radius] * image[row + xx];
      }
      line[x] = s;
    }
    for (let x = 0; x < width; x++) image[row + x] = line[x];
  }
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) {
      let s = 0;
      for (let k = -radius; k <= radius; k++) {
        const yy = y + k < 0 ? 0 : y + k >= height ? height - 1 : y + k;
        s += kernel[k + radius] * image[yy * width + x];
      }
      line[y] = s;
    }
    for (let y = 0; y < height; y++) image[y * width + x] = line[y];
  }
}

const scratchRay = v3.vec3();
const scratchUv = new Float64Array(2);

/**
 * The point of the plane, in world coordinates, that a pixel of a camera looks
 * at; null when the pixel's ray does not meet the plane in front of the
 * camera.
 */
export function planePointForPixel(
  plane: TexturedPlane,
  model: CameraModel,
  worldFromCamera: Pose,
  u: number,
  v: number,
  out: Vec3 = v3.vec3(),
): Vec3 | null {
  model.unproject(u, v, scratchRay);
  const direction = quat.rotate(worldFromCamera.q, scratchRay);
  // Work in the plane's frame, where the surface is z = 0.
  const origin = pose.inverseTransformPoint(plane.worldFromPlane, worldFromCamera.p);
  const d = quat.rotateInverse(plane.worldFromPlane.q, direction);
  const t = -origin[2] / d[2];
  if (!(t > 0) || !Number.isFinite(t)) return null;
  v3.addScaled(worldFromCamera.p, direction, t, out);
  return out;
}

/** Project a world point into a camera. False when the camera cannot image it. */
export function projectWorldPoint(
  model: CameraModel,
  worldFromCamera: Pose,
  point: ArrayLike<number>,
  outUv: Float64Array,
): boolean {
  const inCamera = pose.inverseTransformPoint(worldFromCamera, point);
  return model.project(inCamera, outUv);
}

/**
 * Ground truth for matching: where the piece of the plane seen at pixel (u, v)
 * of camera A appears in camera B. Returns false when A's pixel misses the
 * plane or B cannot image the point (the result may still lie outside B's
 * image rectangle).
 */
export function mapPixel(
  plane: TexturedPlane,
  modelA: CameraModel,
  worldFromCameraA: Pose,
  u: number,
  v: number,
  modelB: CameraModel,
  worldFromCameraB: Pose,
  outUv: Float64Array = scratchUv,
): boolean {
  const point = planePointForPixel(plane, modelA, worldFromCameraA, u, v);
  if (!point) return false;
  return projectWorldPoint(modelB, worldFromCameraB, point, outUv);
}
