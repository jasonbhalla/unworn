/**
 * Pictures for the tracking cameras that need no graphics card: every point
 * of a list appears as a small bright dot where the camera's lens model puts
 * it, on a dark ground. Not a picture of the room (nothing hides a dot, and a
 * dot is the same size from any distance), but enough for a feature tracker to
 * find and follow points whose true positions are known exactly, so that the
 * path from pictures to head pose can be tested where there is no WebGL.
 */

import { pose } from '../../math/index.js';
import type { GrayImage } from '../../tracking/types.js';
import { sampleLandmarks } from '../landmarks.js';
import type { TrackingExposure, TrackingImageSource } from '../tracking-sensors.js';
import type { World } from '../world.js';

export interface DotImageOptions {
  /** Grey level of the ground. Default 40. */
  background?: number;
  /** How much brighter the middle of a dot is. Default 150. */
  contrast?: number;
  /** Standard deviation of a dot's Gaussian profile, pixels. Default 1.6. */
  sigma?: number;
}

export class DotImageSource implements TrackingImageSource {
  /** Every exposure taken so far: its time, key and where the head was, copied. */
  readonly exposures: { index: number; tNs: number; key: number; head: number[] }[] = [];

  private readonly background: number;
  private readonly contrast: number;
  private readonly sigma: number;
  private readonly inCamera = new Float64Array(3);
  private readonly uv = new Float64Array(2);

  /** `points`: world positions, three numbers each. */
  constructor(
    readonly points: ArrayLike<number>,
    options: DotImageOptions = {},
  ) {
    this.background = options.background ?? 40;
    this.contrast = options.contrast ?? 150;
    this.sigma = options.sigma ?? 1.6;
  }

  /** Dots scattered over the surfaces of a room. */
  static inRoom(world: World, count = 500, seed = 1, options?: DotImageOptions): DotImageSource {
    return new DotImageSource(sampleLandmarks(world, count, seed).positions, options);
  }

  capture(exposure: TrackingExposure, images: GrayImage[]): void {
    const { p, q } = exposure.worldFromHead;
    this.exposures.push({
      index: exposure.index,
      tNs: exposure.tNs,
      key: exposure.key,
      head: [p[0], p[1], p[2], q[0], q[1], q[2], q[3]],
    });
    const reach = Math.ceil(3.5 * this.sigma);
    const falloff = -0.5 / (this.sigma * this.sigma);
    exposure.cameras.forEach(({ model, worldFromCamera }, c) => {
      const { width, height, data } = images[c];
      data.fill(this.background);
      for (let i = 0; i + 2 < this.points.length; i += 3) {
        const point = [this.points[i], this.points[i + 1], this.points[i + 2]];
        if (
          !model.project(pose.inverseTransformPoint(worldFromCamera, point, this.inCamera), this.uv)
        )
          continue;
        const [u, v] = this.uv;
        if (!(u > -reach && v > -reach && u < width + reach && v < height + reach)) continue;
        // The centre of pixel (x, y) is at (x + 0.5, y + 0.5).
        const x0 = Math.max(0, Math.floor(u - reach)),
          x1 = Math.min(width - 1, Math.floor(u + reach));
        const y0 = Math.max(0, Math.floor(v - reach)),
          y1 = Math.min(height - 1, Math.floor(v + reach));
        for (let y = y0; y <= y1; y++) {
          const dy = y + 0.5 - v;
          for (let x = x0; x <= x1; x++) {
            const dx = x + 0.5 - u;
            const value =
              data[y * width + x] + this.contrast * Math.exp(falloff * (dx * dx + dy * dy));
            data[y * width + x] = value > 255 ? 255 : Math.round(value);
          }
        }
      }
    });
  }
}
