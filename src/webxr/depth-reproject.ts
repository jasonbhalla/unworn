/**
 * Moving a depth image from where a sensor took it to where an eye is.
 *
 * A depth sensor rarely sits at the eye, and its image may be a few frames old. A page that asks
 * for depth lined up with its views (the default, `matchDepthView`) must still get an image it can
 * index with view coordinates, so the image is reprojected: every reading becomes a point in
 * space, the point is seen from the eye, and the nearest point that lands in each cell of the new
 * image wins.
 *
 * This is a forward splat, not a rendering of a surface. A reading covers as many cells as its
 * own cell spans in the new image (more when the eye is nearer, or sees a narrower angle). Cells
 * that nothing lands in stay empty: they are parts of the scene the sensor could not see. The
 * exception is a crack one cell wide between two filled neighbours, left by rounding, which takes
 * the farther of the two.
 */

import type { PoseLike } from '../math/index.js';
import type { RuntimeFov } from './runtime.js';

/** A grid of depth readings: row 0 at the bottom, each row left to right. */
export interface DepthGrid {
  width: number;
  height: number;
  /** Distances from the camera plane; a value that is not positive and finite is no reading. */
  readings: Uint16Array | Float32Array;
  /** Factor from a reading to metres. */
  rawValueToMeters: number;
}

/** The largest number of cells one reading may cover along each axis. */
const MAX_FOOTPRINT = 8;

/** Points nearer to the target's camera plane than this, in metres, are dropped. */
const MIN_DEPTH = 1e-6;

/** How many cells a reading covers along one axis, given how many cells its own cell spans. */
function footprint(span: number): number {
  if (!(span > 1)) return 1;
  return Math.min(MAX_FOOTPRINT, Math.round(span));
}

/**
 * Reproject `source`, taken with field of view `sourceFov`, into a grid of the same size and
 * number type that covers `targetFov`, as seen from a camera at `targetFromSource` (the pose of
 * the source camera in the target camera's frame; both look along −Z with +Y up).
 */
export function reprojectDepth(
  source: DepthGrid,
  sourceFov: RuntimeFov,
  targetFov: RuntimeFov,
  targetFromSource: PoseLike,
): DepthGrid {
  const { width, height, readings, rawValueToMeters } = source;
  const count = width * height;
  // The new image with a margin of one cell all round, so that a crack at the edge can be told
  // from the end of what the sensor saw. Metres from the target's camera plane; 0 is empty.
  const paddedWidth = width + 2;
  const paddedHeight = height + 2;
  let nearest = new Float32Array(paddedWidth * paddedHeight);

  // The rotation as a matrix, from a quaternion normalised here so that a sloppy one cannot scale.
  const q = targetFromSource.q;
  const norm = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  const x = q[0] / norm;
  const y = q[1] / norm;
  const z = q[2] / norm;
  const s = q[3] / norm;
  const r00 = 1 - 2 * (y * y + z * z);
  const r01 = 2 * (x * y - z * s);
  const r02 = 2 * (x * z + y * s);
  const r10 = 2 * (x * y + z * s);
  const r11 = 1 - 2 * (x * x + z * z);
  const r12 = 2 * (y * z - x * s);
  const r20 = 2 * (x * z - y * s);
  const r21 = 2 * (y * z + x * s);
  const r22 = 1 - 2 * (x * x + y * y);
  const tx = targetFromSource.p[0];
  const ty = targetFromSource.p[1];
  const tz = targetFromSource.p[2];

  const sourceWidth = sourceFov.left + sourceFov.right;
  const sourceHeight = sourceFov.up + sourceFov.down;
  const targetWidth = targetFov.left + targetFov.right;
  const targetHeight = targetFov.up + targetFov.down;
  const stepX = sourceWidth / width;
  const stepY = sourceHeight / height;
  // Cells of the new image per cell of the old one, for a point that keeps its distance.
  const spanX = sourceWidth / targetWidth;
  const spanY = sourceHeight / targetHeight;

  for (let row = 0; row < height; row++) {
    const tanY = -sourceFov.down + (row + 0.5) * stepY;
    for (let column = 0; column < width; column++) {
      const depth = readings[row * width + column] * rawValueToMeters;
      if (!(depth > 0) || depth === Infinity) continue;
      // The reading as a point in the source camera's frame, then in the target's.
      const px = (-sourceFov.left + (column + 0.5) * stepX) * depth;
      const py = tanY * depth;
      const pz = -depth;
      const qz = r20 * px + r21 * py + r22 * pz + tz;
      const seen = -qz;
      if (seen <= MIN_DEPTH) continue;
      const qx = r00 * px + r01 * py + r02 * pz + tx;
      const qy = r10 * px + r11 * py + r12 * pz + ty;
      const u = ((qx / seen + targetFov.left) / targetWidth) * width;
      const v = ((qy / seen + targetFov.down) / targetHeight) * height;
      // A point that has come nearer looks bigger by the ratio of the two distances.
      const closer = depth / seen;
      const coverX = footprint(spanX * closer);
      const coverY = footprint(spanY * closer);
      const firstColumn = Math.floor(u - (coverX - 1) / 2);
      const firstRow = Math.floor(v - (coverY - 1) / 2);
      for (let dy = 0; dy < coverY; dy++) {
        const targetRow = firstRow + dy;
        if (targetRow < -1 || targetRow > height) continue;
        for (let dx = 0; dx < coverX; dx++) {
          const targetColumn = firstColumn + dx;
          if (targetColumn < -1 || targetColumn > width) continue;
          const index = (targetRow + 1) * paddedWidth + targetColumn + 1;
          const current = nearest[index];
          if (current === 0 || seen < current) nearest[index] = seen;
        }
      }
    }
  }

  // Close one-cell cracks: an empty cell between two filled ones takes the farther neighbour, so
  // that a crack along the edge of a near object shows what is behind it, not the object. Twice,
  // because where an empty row crosses an empty column the cell has no filled neighbour until
  // the first pass has closed the row and the column around it.
  for (let pass = 0; pass < 2; pass++) {
    const filled = nearest.slice();
    // The margin is closed too, since a cell at the edge may need it as a neighbour.
    for (let row = 0; row < paddedHeight; row++) {
      for (let column = 0; column < paddedWidth; column++) {
        const index = row * paddedWidth + column;
        if (nearest[index] !== 0) continue;
        const left = column > 0 ? nearest[index - 1] : 0;
        const right = column < paddedWidth - 1 ? nearest[index + 1] : 0;
        if (left > 0 && right > 0) {
          filled[index] = Math.max(left, right);
          continue;
        }
        const below = row > 0 ? nearest[index - paddedWidth] : 0;
        const above = row < paddedHeight - 1 ? nearest[index + paddedWidth] : 0;
        if (below > 0 && above > 0) filled[index] = Math.max(below, above);
      }
    }
    nearest = filled;
  }

  if (readings instanceof Uint16Array) {
    const out = new Uint16Array(count);
    for (let row = 0; row < height; row++) {
      for (let column = 0; column < width; column++) {
        const depth = nearest[(row + 1) * paddedWidth + column + 1];
        // A filled cell never rounds down to 0, which would read as "no reading".
        if (depth > 0) {
          out[row * width + column] = Math.min(
            65535,
            Math.max(1, Math.round(depth / rawValueToMeters)),
          );
        }
      }
    }
    return { width, height, readings: out, rawValueToMeters };
  }
  const out = new Float32Array(count);
  for (let row = 0; row < height; row++) {
    for (let column = 0; column < width; column++) {
      out[row * width + column] = nearest[(row + 1) * paddedWidth + column + 1] / rawValueToMeters;
    }
  }
  return { width, height, readings: out, rawValueToMeters };
}
