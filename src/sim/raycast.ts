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
    const { boxes, nodes, stack } = this;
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
        const d = this.triangleDistance(t * 9, ox, oy, oz, dx, dy, dz);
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
   * Where a ray meets the plane of the triangle stored at `p`, as a distance
   * along the ray in units of its direction's length, if that point is inside
   * the triangle; otherwise −1 (Möller–Trumbore). Used by `cast` and
   * `castImage`, so that the two agree to the last bit.
   */
  private triangleDistance(
    p: number,
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
  ): number {
    const corners = this.corners;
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
    if (det > -EPSILON && det < EPSILON) return -1;
    const inv = 1 / det;
    const sx = ox - corners[p],
      sy = oy - corners[p + 1],
      sz = oz - corners[p + 2];
    const u = (sx * px + sy * py + sz * pz) * inv;
    if (u < 0 || u > 1) return -1;
    const qx = sy * e1z - sz * e1y,
      qy = sz * e1x - sx * e1z,
      qz = sx * e1y - sy * e1x;
    const v = (dx * qx + dy * qy + dz * qz) * inv;
    if (v < 0 || u + v > 1) return -1;
    return (e2x * qx + e2y * qy + e2z * qz) * inv;
  }

  /**
   * `cast` for every ray of a pinhole image at once, far faster than a call
   * for each. Cell (i, j) of the image looks from `origin` along
   * `xs[i]`·right + `ys[j]`·up + forward, where `right`, `up` and `forward`
   * are the camera's axes (unit vectors at right angles) and `xs`, `ys` rise
   * in even steps. `directions` holds that direction for each cell, three
   * numbers a cell, row by row: these are the rays that are cast.
   *
   * `out[i + j * xs.length]` becomes the distance of the nearest surface along
   * the cell's ray, in units of the direction's length, or `maxDistance` where
   * nothing is nearer than that: exactly what `cast` gives for the same ray.
   *
   * How: each triangle is drawn into the image, generously. Seen from the
   * origin it covers the cells whose rays pass on the inner side of all three
   * of its edges, which is three multiplications a cell to find out, over only
   * the cells around the triangle. Cells that pass, with a margin for rounding,
   * are candidates, and a candidate that could be nearer than what the cell has
   * already is put through the very test `cast` uses, which decides. So the
   * image only ever narrows down which triangles `cast` would have had to
   * look at.
   */
  castImage(
    origin: ArrayLike<number>,
    right: ArrayLike<number>,
    up: ArrayLike<number>,
    forward: ArrayLike<number>,
    xs: Float64Array,
    ys: Float64Array,
    directions: Float64Array,
    maxDistance: number,
    out: Float64Array,
  ): void {
    const w = xs.length,
      h = ys.length;
    out.fill(maxDistance, 0, w * h);
    if (this.triangleCount === 0 || w === 0 || h === 0) return;
    const ox = origin[0],
      oy = origin[1],
      oz = origin[2];
    const x0 = xs[0],
      y0 = ys[0];
    const stepX = w > 1 ? (xs[w - 1] - x0) / (w - 1) : 1,
      stepY = h > 1 ? (ys[h - 1] - y0) / (h - 1) : 1;
    // The longest a ray of the image is across (x, y), plus one for its part along `forward`.
    const reach =
      1 + Math.max(Math.abs(x0), Math.abs(xs[w - 1])) + Math.max(Math.abs(y0), Math.abs(ys[h - 1]));
    const corners = this.corners;
    // The corners of one triangle in the camera's frame: across, up, and distance ahead.
    const cx = [0, 0, 0],
      cy = [0, 0, 0],
      cd = [0, 0, 0];
    // For each edge: the normal of the plane through the origin and the edge, and its margin.
    const nx = [0, 0, 0],
      ny = [0, 0, 0],
      nd = [0, 0, 0],
      margin = [0, 0, 0];
    for (let t = 0; t < this.triangleCount; t++) {
      const p = t * 9;
      let ahead = 0;
      for (let k = 0; k < 3; k++) {
        const vx = corners[p + 3 * k] - ox,
          vy = corners[p + 3 * k + 1] - oy,
          vz = corners[p + 3 * k + 2] - oz;
        cx[k] = vx * right[0] + vy * right[1] + vz * right[2];
        cy[k] = vx * up[0] + vy * up[1] + vz * up[2];
        cd[k] = vx * forward[0] + vy * forward[1] + vz * forward[2];
        if (cd[k] >= EPSILON) ahead++;
      }
      // A hit is at least EPSILON ahead, and no point of a triangle is further ahead than its
      // corners are.
      if (ahead === 0) continue;

      // The part of the image the triangle can be in: around its corners as the camera sees
      // them, and, where it reaches behind the camera, around the points where its edges come
      // through the plane just ahead of the camera.
      let minU = Infinity,
        maxU = -Infinity,
        minV = Infinity,
        maxV = -Infinity;
      for (let k = 0; k < 3; k++) {
        const b = (k + 1) % 3;
        let u: number, v: number;
        if (cd[k] >= EPSILON) {
          u = cx[k] / cd[k];
          v = cy[k] / cd[k];
        } else if (cd[b] >= EPSILON) {
          const along = (EPSILON - cd[k]) / (cd[b] - cd[k]);
          u = (cx[k] + along * (cx[b] - cx[k])) / EPSILON;
          v = (cy[k] + along * (cy[b] - cy[k])) / EPSILON;
        } else {
          continue;
        }
        if (u < minU) minU = u;
        if (u > maxU) maxU = u;
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
        // An edge that goes from ahead to behind comes through the plane as well.
        if (cd[k] >= EPSILON && cd[b] < EPSILON) {
          const along = (EPSILON - cd[k]) / (cd[b] - cd[k]);
          u = (cx[k] + along * (cx[b] - cx[k])) / EPSILON;
          v = (cy[k] + along * (cy[b] - cy[k])) / EPSILON;
          if (u < minU) minU = u;
          if (u > maxU) maxU = u;
          if (v < minV) minV = v;
          if (v > maxV) maxV = v;
        }
      }
      // One cell more on every side, against rounding.
      const i0 = Math.max(0, Math.ceil((minU - x0) / stepX) - 1),
        i1 = Math.min(w - 1, Math.floor((maxU - x0) / stepX) + 1),
        j0 = Math.max(0, Math.ceil((minV - y0) / stepY) - 1),
        j1 = Math.min(h - 1, Math.floor((maxV - y0) / stepY) + 1);
      if (!(i0 <= i1 && j0 <= j1)) continue;

      // A ray (x, y, 1) passes an edge from a to b on the side given by the sign of its product
      // with a × b.
      for (let k = 0; k < 3; k++) {
        const b = (k + 1) % 3;
        nx[k] = cy[k] * cd[b] - cd[k] * cy[b];
        ny[k] = cd[k] * cx[b] - cx[k] * cd[b];
        nd[k] = cx[k] * cy[b] - cy[k] * cx[b];
        // Far above what rounding can do to the product, far below a cell.
        margin[k] =
          1e-9 * reach * Math.hypot(cx[k], cy[k], cd[k]) * Math.hypot(cx[b], cy[b], cd[b]);
      }
      // The triangle's plane: n · point = offset. A ray meets it `offset / (n · ray)` ahead.
      const ax = cx[1] - cx[0],
        ay = cy[1] - cy[0],
        ad = cd[1] - cd[0],
        bx = cx[2] - cx[0],
        by = cy[2] - cy[0],
        bd = cd[2] - cd[0];
      const px = ay * bd - ad * by,
        py = ad * bx - ax * bd,
        pd = ax * by - ay * bx;
      const offset = px * cx[0] + py * cy[0] + pd * cd[0];
      const steep = 1e-7 * reach * Math.hypot(px, py, pd);

      for (let j = j0; j <= j1; j++) {
        const y = ys[j];
        const base0 = ny[0] * y + nd[0],
          base1 = ny[1] * y + nd[1],
          base2 = ny[2] * y + nd[2],
          baseP = py * y + pd;
        const row = j * w;
        for (let i = i0; i <= i1; i++) {
          const x = xs[i];
          const s0 = nx[0] * x + base0,
            s1 = nx[1] * x + base1,
            s2 = nx[2] * x + base2;
          const inside =
            (s0 >= -margin[0] && s1 >= -margin[1] && s2 >= -margin[2]) ||
            (s0 <= margin[0] && s1 <= margin[1] && s2 <= margin[2]);
          if (!inside) continue;
          const cell = row + i;
          const best = out[cell];
          // Not worth the test if the plane is plainly further off than what the cell has, or
          // behind the camera. A ray nearly along the plane gets the test regardless.
          const slope = px * x + baseP;
          if (slope > steep || slope < -steep) {
            const distance = offset / slope;
            if (distance > best * (1 + 1e-6) + 1e-5 || distance < -1e-5) continue;
          }
          const d = this.triangleDistance(
            p,
            ox,
            oy,
            oz,
            directions[3 * cell],
            directions[3 * cell + 1],
            directions[3 * cell + 2],
          );
          if (d > EPSILON && d < best) out[cell] = d;
        }
      }
    }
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
