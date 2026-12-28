/**
 * Ray casting against the world's triangles: what is in the way between two
 * points, and how far off the nearest surface is along a line of sight.
 *
 * The simulator uses it to decide what a camera can see. The triangles are
 * sorted into a bounding-volume hierarchy once, so that a ray is tested
 * against a handful of them instead of all.
 */

import { VERTEX_STRIDE, type WorldMesh } from './world.js';

const LEAF_SIZE = 4;
const EPSILON = 1e-9;

export interface RayHit {
  /** Distance along the ray, in units of the direction's length. */
  distance: number;
  /** Index of the triangle that was hit (three indices of the mesh each). */
  triangle: number;
}

export class WorldRaycaster {
  readonly triangleCount: number;
  /** Nine numbers per triangle: three corners. Triangles are stored in tree order. */
  private readonly corners: Float64Array;
  /** The mesh's own index of each stored triangle. */
  private readonly original: Uint32Array;
  /** Six numbers per node: the box's least and greatest corner. */
  private readonly boxes: Float64Array;
  /** Per node: [left child or −1, right child, first triangle, triangle count]. */
  private readonly nodes: Int32Array;
  private nodeCount = 0;
  private readonly stack = new Int32Array(64);

  constructor(mesh: WorldMesh) {
    const n = mesh.indices.length / 3;
    this.triangleCount = n;
    const corners = new Float64Array(n * 9);
    const centroids = new Float64Array(n * 3);
    for (let t = 0; t < n; t++) {
      for (let c = 0; c < 3; c++) {
        const v = mesh.indices[t * 3 + c] * VERTEX_STRIDE;
        for (let k = 0; k < 3; k++) {
          corners[t * 9 + c * 3 + k] = mesh.vertices[v + k];
          centroids[t * 3 + k] += mesh.vertices[v + k] / 3;
        }
      }
    }
    const order = new Uint32Array(n);
    for (let t = 0; t < n; t++) order[t] = t;
    this.boxes = new Float64Array(Math.max(1, 2 * n) * 6);
    this.nodes = new Int32Array(Math.max(1, 2 * n) * 4);
    if (n > 0) this.build(corners, centroids, order, 0, n);
    // Store the triangles in the order the tree visits them.
    this.corners = new Float64Array(n * 9);
    this.original = order;
    for (let i = 0; i < n; i++) {
      this.corners.set(corners.subarray(order[i] * 9, order[i] * 9 + 9), i * 9);
    }
  }

  private build(
    corners: Float64Array,
    centroids: Float64Array,
    order: Uint32Array,
    first: number,
    count: number,
  ): number {
    const node = this.nodeCount++;
    const box = this.boxes.subarray(node * 6, node * 6 + 6);
    box.fill(Infinity, 0, 3);
    box.fill(-Infinity, 3, 6);
    const lo = [Infinity, Infinity, Infinity],
      hi = [-Infinity, -Infinity, -Infinity];
    for (let i = first; i < first + count; i++) {
      const t = order[i];
      for (let c = 0; c < 9; c++) {
        const k = c % 3,
          x = corners[t * 9 + c];
        if (x < box[k]) box[k] = x;
        if (x > box[3 + k]) box[3 + k] = x;
      }
      for (let k = 0; k < 3; k++) {
        lo[k] = Math.min(lo[k], centroids[t * 3 + k]);
        hi[k] = Math.max(hi[k], centroids[t * 3 + k]);
      }
    }
    const axis =
      hi[0] - lo[0] >= hi[1] - lo[1] && hi[0] - lo[0] >= hi[2] - lo[2]
        ? 0
        : hi[1] - lo[1] >= hi[2] - lo[2]
          ? 1
          : 2;
    if (count <= LEAF_SIZE || hi[axis] - lo[axis] < EPSILON) {
      this.nodes.set([-1, -1, first, count], node * 4);
      return node;
    }
    // Split at the median centroid along the longest axis.
    const slice = Array.from(order.subarray(first, first + count)).sort(
      (a, b) => centroids[a * 3 + axis] - centroids[b * 3 + axis],
    );
    order.set(slice, first);
    const half = count >> 1;
    const left = this.build(corners, centroids, order, first, half);
    const right = this.build(corners, centroids, order, first + half, count - half);
    this.nodes.set([left, right, first, count], node * 4);
    return node;
  }

  /**
   * The nearest surface along a ray from `origin` in `direction`, no further
   * than `maxDistance` (in units of the direction's length). Surfaces are hit
   * from either side. Returns false, leaving `out` alone, when nothing is hit.
   */
  cast(
    origin: ArrayLike<number>,
    direction: ArrayLike<number>,
    maxDistance = Infinity,
    out?: RayHit,
  ): boolean {
    if (this.triangleCount === 0) return false;
    const ox = origin[0],
      oy = origin[1],
      oz = origin[2];
    const dx = direction[0],
      dy = direction[1],
      dz = direction[2];
    const ix = 1 / dx,
      iy = 1 / dy,
      iz = 1 / dz;
    const { boxes, nodes, corners, stack } = this;
    let best = maxDistance;
    let bestTriangle = -1;
    let top = 0;
    stack[top++] = 0;
    while (top > 0) {
      const node = stack[--top];
      const b = node * 6;
      // Slab test against the node's box, clipped to the best hit so far.
      let t0 = 0,
        t1 = best;
      let a = (boxes[b] - ox) * ix,
        c = (boxes[b + 3] - ox) * ix;
      if (a > c) [a, c] = [c, a];
      // A ray lying in a face of the box gives 0 × ∞ = NaN: comparisons with NaN
      // are false, which leaves the limits alone, as they should be.
      if (a > t0) t0 = a;
      if (c < t1) t1 = c;
      a = (boxes[b + 1] - oy) * iy;
      c = (boxes[b + 4] - oy) * iy;
      if (a > c) [a, c] = [c, a];
      if (a > t0) t0 = a;
      if (c < t1) t1 = c;
      a = (boxes[b + 2] - oz) * iz;
      c = (boxes[b + 5] - oz) * iz;
      if (a > c) [a, c] = [c, a];
      if (a > t0) t0 = a;
      if (c < t1) t1 = c;
      if (t0 > t1) continue;

      const left = nodes[node * 4];
      if (left >= 0) {
        stack[top++] = left;
        stack[top++] = nodes[node * 4 + 1];
        continue;
      }
      const first = nodes[node * 4 + 2],
        end = first + nodes[node * 4 + 3];
      for (let t = first; t < end; t++) {
        // Möller–Trumbore.
        const p = t * 9;
        const e1x = corners[p + 3] - corners[p],
          e1y = corners[p + 4] - corners[p + 1],
          e1z = corners[p + 5] - corners[p + 2];
        const e2x = corners[p + 6] - corners[p],
          e2y = corners[p + 7] - corners[p + 1],
          e2z = corners[p + 8] - corners[p + 2];
        const px = dy * e2z - dz * e2y,
          py = dz * e2x - dx * e2z,
          pz = dx * e2y - dy * e2x;
        const det = e1x * px + e1y * py + e1z * pz;
        if (det > -EPSILON && det < EPSILON) continue;
        const inv = 1 / det;
        const sx = ox - corners[p],
          sy = oy - corners[p + 1],
          sz = oz - corners[p + 2];
        const u = (sx * px + sy * py + sz * pz) * inv;
        if (u < 0 || u > 1) continue;
        const qx = sy * e1z - sz * e1y,
          qy = sz * e1x - sx * e1z,
          qz = sx * e1y - sy * e1x;
        const v = (dx * qx + dy * qy + dz * qz) * inv;
        if (v < 0 || u + v > 1) continue;
        const d = (e2x * qx + e2y * qy + e2z * qz) * inv;
        if (d > EPSILON && d < best) {
          best = d;
          bestTriangle = t;
        }
      }
    }
    if (bestTriangle < 0) return false;
    if (out) {
      out.distance = best;
      out.triangle = this.original[bestTriangle];
    }
    return true;
  }

  /**
   * Whether `to` can be seen from `from`: nothing lies between them. A surface
   * within `slack` metres of `to` does not count, so that a point lying on a
   * surface is not hidden by that surface.
   */
  visible(from: ArrayLike<number>, to: ArrayLike<number>, slack = 1e-3): boolean {
    const dx = to[0] - from[0],
      dy = to[1] - from[1],
      dz = to[2] - from[2];
    const length = Math.hypot(dx, dy, dz);
    if (length <= slack) return true;
    this.direction[0] = dx;
    this.direction[1] = dy;
    this.direction[2] = dz;
    return !this.cast(from, this.direction, 1 - slack / length);
  }

  private readonly direction = new Float64Array(3);
}
