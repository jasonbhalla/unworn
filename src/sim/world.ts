/**
 * The simulated physical world: the room the wearer is standing in.
 *
 * A world is plain data: one triangle mesh with textured, lit surfaces, a sun,
 * a few lamps, and the floor plan the wearer walks on. The renderer draws it
 * for every eye and camera in the simulation; nothing in the headset's own
 * software is given access to it.
 */

import type { FloorObstacle } from './wearer.js';
import { textureLayer, type TextureName, type TextureSet } from './textures.js';

/** Floats per vertex: position 3, normal 3, uv 2, texture layer 1, tint 3, emissive 1. */
export const VERTEX_STRIDE = 13;

export interface WorldMesh {
  /** Interleaved vertex data, VERTEX_STRIDE floats per vertex. */
  vertices: Float32Array;
  indices: Uint32Array;
}

export interface Material {
  texture: TextureName;
  /** Linear RGB multiplier on the texture. */
  tint?: [number, number, number];
  /**
   * Size in metres of one repeat of the texture. Omit to stretch the texture
   * exactly once over each face.
   */
  repeat?: number;
  /** Light the surface gives off, as a multiple of its colour. 0 for ordinary surfaces. */
  emissive?: number;
}

export interface PointLamp {
  position: [number, number, number];
  /** Linear RGB intensity at one metre. */
  color: [number, number, number];
}

/** A flat rectangular surface of the world, for placing things and checking mapping. */
export interface WorldPlane {
  name: string;
  center: [number, number, number];
  normal: [number, number, number];
  /** Half-extent vectors along the plane. */
  right: [number, number, number];
  up: [number, number, number];
}

export interface World {
  name: string;
  mesh: WorldMesh;
  /** The images for the mesh's surfaces. May be painted on first use: read it only to draw. */
  readonly textures: TextureSet;
  /** Sunlight: the direction the light travels (unit vector) and its linear RGB intensity. */
  sun: { direction: [number, number, number]; color: [number, number, number] };
  /** Ambient light from above and from below (bounce off the floor). */
  ambient: { sky: [number, number, number]; ground: [number, number, number] };
  lamps: PointLamp[];
  /** Interior limits of the room on the floor, and the furniture footprints. */
  bounds: FloorObstacle;
  obstacles: FloorObstacle[];
  /** Height of the ceiling, m. */
  height: number;
  /** Named points of interest, for example where a demo puts its content. */
  anchors: Record<string, [number, number, number]>;
  planes: WorldPlane[];
  /** A good place and heading for the wearer to start. */
  start: { position: [number, number]; yaw: number };
}

type V3 = [number, number, number];

const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);

export interface BoxOptions {
  /** Rotation about the vertical axis, radians. */
  yaw?: number;
  /** Materials for individual faces, overriding the box's material. */
  faces?: Partial<Record<'px' | 'nx' | 'py' | 'ny' | 'pz' | 'nz', Material>>;
  /** Faces to leave out (for example the bottom of something on the floor). */
  skip?: ('px' | 'nx' | 'py' | 'ny' | 'pz' | 'nz')[];
  /** Whether the wearer must walk around it. */
  solid?: boolean;
  /** For a solid box: what it is, as one would say it in a sentence ("the sofa"). */
  name?: string;
}

/** Accumulates quads and boxes into one mesh. */
export class MeshBuilder {
  private vertices: number[] = [];
  private indices: number[] = [];
  readonly obstacles: FloorObstacle[] = [];

  /**
   * A rectangle centred at `center`, spanned by the half-extent vectors
   * `right` and `up`. It faces along right × up and is one-sided.
   */
  quad(center: V3, right: V3, up: V3, material: Material): this {
    const n = cross(right, up);
    const nl = len(n) || 1;
    const normal: V3 = [n[0] / nl, n[1] / nl, n[2] / nl];
    const hw = len(right),
      hh = len(up);
    const layer = textureLayer(material.texture);
    const tint = material.tint ?? [1, 1, 1];
    const emissive = material.emissive ?? 0;
    // Texture coordinates: u along `right`, v down (against `up`).
    const su = material.repeat ? hw / material.repeat : 0.5;
    const sv = material.repeat ? hh / material.repeat : 0.5;
    const corners: [V3, number, number][] = [
      [sub(sub(center, right), up), 0.5 - su, 0.5 + sv],
      [sub(add(center, right), up), 0.5 + su, 0.5 + sv],
      [add(add(center, right), up), 0.5 + su, 0.5 - sv],
      [add(sub(center, right), up), 0.5 - su, 0.5 - sv],
    ];
    const base = this.vertices.length / VERTEX_STRIDE;
    for (const [p, u, v] of corners) {
      this.vertices.push(p[0], p[1], p[2], normal[0], normal[1], normal[2], u, v, layer);
      this.vertices.push(tint[0], tint[1], tint[2], emissive);
    }
    this.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    return this;
  }

  /** A box with outward faces, `size` being its full width, height and depth. */
  box(center: V3, size: V3, material: Material, options: BoxOptions = {}): this {
    const yaw = options.yaw ?? 0;
    const c = Math.cos(yaw),
      s = Math.sin(yaw);
    // Local axes of the box in the world.
    const X: V3 = [c, 0, -s];
    const Y: V3 = [0, 1, 0];
    const Z: V3 = [s, 0, c];
    const hx = size[0] / 2,
      hy = size[1] / 2,
      hz = size[2] / 2;
    const scale = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];
    const faces: [string, V3, V3, V3][] = [
      ['pz', scale(Z, hz), scale(X, hx), scale(Y, hy)],
      ['nz', scale(Z, -hz), scale(X, -hx), scale(Y, hy)],
      ['px', scale(X, hx), scale(Z, -hz), scale(Y, hy)],
      ['nx', scale(X, -hx), scale(Z, hz), scale(Y, hy)],
      ['py', scale(Y, hy), scale(X, hx), scale(Z, -hz)],
      ['ny', scale(Y, -hy), scale(X, hx), scale(Z, hz)],
    ];
    for (const [name, offset, right, up] of faces) {
      const key = name as 'px';
      if (options.skip?.includes(key)) continue;
      this.quad(add(center, offset), right, up, options.faces?.[key] ?? material);
    }
    if (options.solid) {
      // Footprint of the rotated box on the floor, as an axis-aligned rectangle.
      const ex = Math.abs(c) * hx + Math.abs(s) * hz;
      const ez = Math.abs(s) * hx + Math.abs(c) * hz;
      this.obstacles.push({
        minX: center[0] - ex,
        maxX: center[0] + ex,
        minZ: center[2] - ez,
        maxZ: center[2] + ez,
        ...(options.name ? { name: options.name } : {}),
      });
    }
    return this;
  }

  /**
   * A closed surface of revolution about the vertical axis through `center`:
   * `profile` lists (radius, height) pairs from bottom to top, heights relative
   * to `center`. `squash` scales the depth (Z) relative to the width. Normals
   * follow the slope of the profile, so the surface is shaded smoothly. Used
   * for bodies, heads and other rounded things.
   */
  revolve(
    center: V3,
    profile: [number, number][],
    material: Material,
    options: { segments?: number; squash?: number } = {},
  ): this {
    const segments = options.segments ?? 20;
    const squash = options.squash ?? 1;
    const layer = textureLayer(material.texture);
    const tint = material.tint ?? [1, 1, 1];
    const emissive = material.emissive ?? 0;
    const base = this.vertices.length / VERTEX_STRIDE;
    const rows = profile.length;
    for (let r = 0; r < rows; r++) {
      const [radius, y] = profile[r];
      // Slope of the profile here, for the normal.
      const [r0, y0] = profile[Math.max(r - 1, 0)];
      const [r1, y1] = profile[Math.min(r + 1, rows - 1)];
      const dr = r1 - r0,
        dy = y1 - y0;
      const sl = Math.hypot(dr, dy) || 1;
      const nr = dy / sl,
        ny = -dr / sl;
      for (let i = 0; i <= segments; i++) {
        const a = (i / segments) * 2 * Math.PI;
        const cx = Math.cos(a),
          cz = Math.sin(a);
        let nx = cx * nr,
          nz = (cz * nr) / squash;
        const nl = Math.hypot(nx, ny, nz) || 1;
        nx /= nl;
        nz /= nl;
        this.vertices.push(
          center[0] + cx * radius,
          center[1] + y,
          center[2] + cz * radius * squash,
          nx,
          ny / nl,
          nz,
          i / segments,
          1 - r / (rows - 1),
          layer,
        );
        this.vertices.push(tint[0], tint[1], tint[2], emissive);
      }
    }
    const stride = segments + 1;
    for (let r = 0; r < rows - 1; r++) {
      for (let i = 0; i < segments; i++) {
        const a = base + r * stride + i,
          b = a + 1,
          c = a + stride,
          d = c + 1;
        // Counter-clockwise seen from outside.
        this.indices.push(a, c, b, b, c, d);
      }
    }
    return this;
  }

  /** An ellipsoid: a ball stretched to the given radii along X, Y and Z. */
  ellipsoid(center: V3, radii: V3, material: Material, segments = 20): this {
    const rows = Math.max(6, Math.round(segments * 0.6));
    const profile: [number, number][] = [];
    for (let r = 0; r <= rows; r++) {
      const t = -Math.PI / 2 + (r / rows) * Math.PI;
      profile.push([Math.max(Math.cos(t), 0) * radii[0], Math.sin(t) * radii[1]]);
    }
    return this.revolve(center, profile, material, { segments, squash: radii[2] / radii[0] });
  }

  build(): WorldMesh {
    return {
      vertices: new Float32Array(this.vertices),
      indices: new Uint32Array(this.indices),
    };
  }
}
