/**
 * Landmarks: points on the room's surfaces that a camera could pick out and
 * follow, such as the corner of a book or a knot in the floor.
 *
 * They are what a feature tracker would find in the cameras' images, placed
 * without rendering any: scattered over the surfaces, more densely where the
 * surface has detail and sparsely where it is plain. They belong to the
 * simulator; the headset is given only what its cameras would see of them.
 */

import { Rng } from '../math/index.js';
import { TEXTURE_NAMES, type TextureName } from './textures.js';
import { VERTEX_STRIDE, type World } from './world.js';

export interface Landmarks {
  count: number;
  /** World positions, three numbers each. */
  positions: Float64Array;
  /** Unit normals of the surfaces they lie on, three numbers each. */
  normals: Float64Array;
}

/**
 * How many corners a square metre of each surface offers, relative to the
 * floorboards. Plain plaster gives a tracker little to hold on to; a shelf of
 * books or a printed pattern gives a great deal.
 */
export const LANDMARK_DENSITY: Readonly<Record<TextureName, number>> = {
  planks: 1,
  plaster: 0.12,
  ceiling: 0.08,
  rug: 4,
  fabric: 0.6,
  walnut: 0.8,
  oak: 0.8,
  books: 6,
  posterShapes: 6,
  posterMap: 6,
  checkerboard: 12,
  windowView: 2,
  metal: 0.3,
  leaves: 3,
  screen: 0.5,
  ceramic: 0.3,
};

/** Scatter `count` landmarks over a world's surfaces. The same seed gives the same landmarks. */
export function sampleLandmarks(world: World, count: number, seed = 1): Landmarks {
  const { vertices, indices } = world.mesh;
  const triangles = indices.length / 3;
  const rng = new Rng(seed).fork('landmarks');
  // Each triangle's share: its area times the density of its surface.
  const cumulative = new Float64Array(triangles);
  let total = 0;
  for (let t = 0; t < triangles; t++) {
    const a = indices[t * 3] * VERTEX_STRIDE,
      b = indices[t * 3 + 1] * VERTEX_STRIDE,
      c = indices[t * 3 + 2] * VERTEX_STRIDE;
    const e1x = vertices[b] - vertices[a],
      e1y = vertices[b + 1] - vertices[a + 1],
      e1z = vertices[b + 2] - vertices[a + 2];
    const e2x = vertices[c] - vertices[a],
      e2y = vertices[c + 1] - vertices[a + 1],
      e2z = vertices[c + 2] - vertices[a + 2];
    const area =
      0.5 * Math.hypot(e1y * e2z - e1z * e2y, e1z * e2x - e1x * e2z, e1x * e2y - e1y * e2x);
    const texture = TEXTURE_NAMES[Math.round(vertices[a + 8])];
    // A surface that gives off light (a lamp, the ceiling light) is burnt out in a camera.
    const lit = vertices[a + 12] > 0.5;
    total += lit ? 0 : area * (LANDMARK_DENSITY[texture] ?? 1);
    cumulative[t] = total;
  }
  const positions = new Float64Array(count * 3);
  const normals = new Float64Array(count * 3);
  if (total <= 0) return { count: 0, positions: positions.subarray(0, 0), normals };
  for (let i = 0; i < count; i++) {
    // Pick a triangle by its share (binary search), then a point uniformly within it.
    const pick = rng.float() * total;
    let lo = 0,
      hi = triangles - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cumulative[mid] > pick) hi = mid;
      else lo = mid + 1;
    }
    const a = indices[lo * 3] * VERTEX_STRIDE,
      b = indices[lo * 3 + 1] * VERTEX_STRIDE,
      c = indices[lo * 3 + 2] * VERTEX_STRIDE;
    let u = rng.float(),
      v = rng.float();
    if (u + v > 1) {
      u = 1 - u;
      v = 1 - v;
    }
    for (let k = 0; k < 3; k++) {
      positions[i * 3 + k] =
        vertices[a + k] +
        u * (vertices[b + k] - vertices[a + k]) +
        v * (vertices[c + k] - vertices[a + k]);
      normals[i * 3 + k] = vertices[a + 3 + k];
    }
  }
  return { count, positions, normals };
}
