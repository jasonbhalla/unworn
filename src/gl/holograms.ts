/**
 * The built-in demo content: the virtual objects an app places in the room.
 *
 * A small planet with two moons floats above the table on a glowing base, a
 * panel hangs on the far wall, and a marker sits on the floor. Each is pinned
 * to a real surface, so that any error in the headset's tracking or display
 * shows up as the virtual thing sliding against the real one.
 *
 * This is the app's side of the pipeline: it is given a view and projection
 * for an eye and draws into the eye buffer with premultiplied alpha. It knows
 * nothing about lenses or reprojection.
 */

import { m4, quat } from '../math/index.js';
import type { Mat4Like } from '../math/index.js';
import { Program, type GL } from './gl.js';

type V3 = [number, number, number];

const SOLID_VS = `#version 300 es
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec3 aColor;
uniform mat4 uViewProj;
uniform mat4 uModel;
out vec3 vWorld;
out vec3 vNormal;
out vec3 vColor;
void main() {
  vec4 world = uModel * vec4(aPosition, 1.0);
  vWorld = world.xyz;
  vNormal = mat3(uModel) * aNormal;
  vColor = aColor;
  gl_Position = uViewProj * world;
}`;

const SOLID_FS = `#version 300 es
precision highp float;
in vec3 vWorld;
in vec3 vNormal;
in vec3 vColor;
uniform vec3 uEye;
uniform vec3 uRim;
uniform float uAlpha;
out vec4 outColor;
void main() {
  vec3 n = normalize(vNormal);
  vec3 v = normalize(uEye - vWorld);
  float diffuse = max(dot(n, normalize(vec3(0.45, 0.8, 0.4))), 0.0);
  float rim = pow(1.0 - max(dot(n, v), 0.0), 2.5);
  vec3 color = vColor * (0.42 + 0.75 * diffuse) + uRim * rim;
  outColor = vec4(color * uAlpha, uAlpha);
}`;

const PATTERN_VS = `#version 300 es
layout(location = 0) in vec2 aCorner;
uniform mat4 uViewProj;
uniform mat4 uModel;
out vec2 vUv;
void main() {
  vUv = aCorner;
  gl_Position = uViewProj * uModel * vec4(aCorner, 0.0, 1.0);
}`;

const PATTERN_FS = `#version 300 es
precision highp float;
in vec2 vUv;              // −1..1 across the quad
uniform int uPattern;     // 0: base disc, 1: wall panel, 2: floor marker
uniform float uTime;
uniform float uAspect;    // width / height of the quad
out vec4 outColor;

float ring(float r, float radius, float width) {
  return 1.0 - smoothstep(width * 0.5, width * 0.5 + 0.012, abs(r - radius));
}

float box(vec2 p, vec2 centre, vec2 half_) {
  vec2 d = abs(p - centre) - half_;
  return 1.0 - smoothstep(0.0, 0.006, max(d.x, d.y));
}

float roundedBox(vec2 p, vec2 half_, float radius) {
  vec2 d = abs(p) - half_ + radius;
  return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0) - radius;
}

vec4 baseDisc(vec2 p, vec3 tone) {
  float r = length(p);
  float angle = atan(p.y, p.x);
  float a = 0.0;
  a += 0.9 * ring(r, 0.93, 0.03);
  a += 0.55 * ring(r, 0.62, 0.012);
  a += 0.4 * ring(r, 0.32, 0.012);
  // Tick marks every 10 degrees between the two outer rings, longer every 90.
  float ticks = abs(fract(angle * 36.0 / 6.2831853 + 0.5) - 0.5);
  float major = abs(fract(angle * 4.0 / 6.2831853 + 0.5) - 0.5);
  float tick = (1.0 - smoothstep(0.03, 0.06, ticks)) * step(0.72, r) * step(r, 0.9);
  float long_ = (1.0 - smoothstep(0.004, 0.008, major)) * step(0.64, r) * step(r, 0.92);
  a += 0.7 * max(tick, long_);
  // A sweeping beam.
  float sweep = fract((angle + uTime * 1.2) / 6.2831853);
  a += 0.35 * smoothstep(0.75, 1.0, sweep) * step(r, 0.92);
  a += 0.10 * step(r, 0.92);
  a *= 1.0 - smoothstep(0.96, 1.0, r);
  a = clamp(a, 0.0, 1.0);
  return vec4(tone * a, a * 0.9);
}

vec4 wallPanel(vec2 p) {
  // p: x in ±aspect, y in ±1
  vec2 half_ = vec2(uAspect, 1.0);
  float d = roundedBox(p, half_ - 0.02, 0.14);
  float inside = 1.0 - smoothstep(-0.01, 0.01, d);
  if (inside <= 0.0) return vec4(0.0);
  vec3 color = vec3(0.045, 0.06, 0.09);
  float alpha = 0.9;
  // Title bar with three dots and a title.
  float bar = step(0.72, p.y);
  color = mix(color, vec3(0.09, 0.12, 0.17), bar);
  for (int i = 0; i < 3; i++) {
    vec2 c = vec2(-uAspect + 0.16 + float(i) * 0.11, 0.86);
    float dot_ = 1.0 - smoothstep(0.03, 0.04, length(p - c));
    vec3 tint = i == 0 ? vec3(1.0, 0.37, 0.34) : i == 1 ? vec3(1.0, 0.74, 0.18) : vec3(0.16, 0.8, 0.25);
    color = mix(color, tint, dot_);
  }
  color = mix(color, vec3(0.85, 0.9, 0.96), box(p, vec2(0.0, 0.86), vec2(0.36, 0.03)));
  // A chart: grid lines and a moving line.
  vec2 q = vec2((p.x + uAspect - 0.16) / (2.0 * uAspect - 0.32), (p.y + 0.82) / 1.36);
  if (q.x > 0.0 && q.x < 0.62 && q.y > 0.0 && q.y < 1.0) {
    float gx = 1.0 - smoothstep(0.0, 0.012, abs(fract(q.x * 8.0 + 0.5) - 0.5) / 8.0);
    float gy = 1.0 - smoothstep(0.0, 0.012, abs(fract(q.y * 5.0 + 0.5) - 0.5) / 5.0);
    color += vec3(0.05, 0.07, 0.1) * max(gx, gy);
    float x = q.x / 0.62;
    float y = 0.5 + 0.22 * sin(x * 7.0 + uTime * 0.9) + 0.12 * sin(x * 17.0 - uTime * 1.7);
    float line = 1.0 - smoothstep(0.012, 0.03, abs(q.y - y));
    color = mix(color, vec3(0.2, 0.9, 0.95), line);
    color += vec3(0.05, 0.3, 0.33) * smoothstep(0.0, 1.0, (y - q.y) * 3.0) * step(q.y, y) * 0.5;
  }
  // A column of bars with labels on the right.
  for (int i = 0; i < 5; i++) {
    float y = 0.52 - float(i) * 0.26;
    float w = 0.12 + 0.2 * (0.5 + 0.5 * sin(float(i) * 2.1 + uTime * 0.6));
    float x0 = uAspect * 0.36;
    color = mix(color, vec3(0.75, 0.8, 0.88), box(p, vec2(x0 + 0.09, y + 0.07), vec2(0.09, 0.022)));
    color = mix(color, vec3(0.16, 0.2, 0.27), box(p, vec2(x0 + 0.32, y - 0.03), vec2(0.32, 0.035)));
    vec3 tint = i == 1 ? vec3(1.0, 0.45, 0.32) : vec3(0.25, 0.85, 0.9);
    color = mix(color, tint, box(p, vec2(x0 + w, y - 0.03), vec2(w, 0.035)));
  }
  // A bright hairline border makes the panel's edges easy to judge against the wall.
  float border = 1.0 - smoothstep(0.0, 0.016, abs(d + 0.012));
  color = mix(color, vec3(0.55, 0.9, 1.0), border * 0.9);
  alpha = max(alpha, border);
  return vec4(color * alpha * inside, alpha * inside);
}

void main() {
  if (uPattern == 0) outColor = baseDisc(vUv, vec3(0.25, 0.9, 1.0));
  else if (uPattern == 2) outColor = baseDisc(vUv, vec3(1.0, 0.55, 0.3));
  else outColor = wallPanel(vec2(vUv.x * uAspect, vUv.y));
}`;

interface SolidMesh {
  vao: WebGLVertexArrayObject;
  count: number;
}

function hash3(x: number, y: number, z: number): number {
  let h = Math.imul(x, 0x27d4eb2d) ^ Math.imul(y, 0x165667b1) ^ Math.imul(z, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function noise3(x: number, y: number, z: number): number {
  const x0 = Math.floor(x),
    y0 = Math.floor(y),
    z0 = Math.floor(z);
  const fx = x - x0,
    fy = y - y0,
    fz = z - z0;
  const s = (t: number) => t * t * (3 - 2 * t);
  const ux = s(fx),
    uy = s(fy),
    uz = s(fz);
  const l = (a: number, b: number, t: number) => a + (b - a) * t;
  const c = (dx: number, dy: number, dz: number) => hash3(x0 + dx, y0 + dy, z0 + dz);
  return l(
    l(l(c(0, 0, 0), c(1, 0, 0), ux), l(c(0, 1, 0), c(1, 1, 0), ux), uy),
    l(l(c(0, 0, 1), c(1, 0, 1), ux), l(c(0, 1, 1), c(1, 1, 1), ux), uy),
    uz,
  );
}

function fbm3(p: V3, scale: number): number {
  let sum = 0,
    amp = 0.5,
    f = scale;
  for (let o = 0; o < 4; o++) {
    sum += amp * noise3(p[0] * f + 17, p[1] * f + 31, p[2] * f + 5);
    amp *= 0.5;
    f *= 2;
  }
  return sum / 0.9375;
}

/** Unit icosphere as a triangle list of positions. */
function icosphere(level: number): V3[][] {
  const t = (1 + Math.sqrt(5)) / 2;
  const n = (v: V3): V3 => {
    const l = Math.hypot(v[0], v[1], v[2]);
    return [v[0] / l, v[1] / l, v[2] / l];
  };
  const v: V3[] = (
    [
      [-1, t, 0],
      [1, t, 0],
      [-1, -t, 0],
      [1, -t, 0],
      [0, -1, t],
      [0, 1, t],
      [0, -1, -t],
      [0, 1, -t],
      [t, 0, -1],
      [t, 0, 1],
      [-t, 0, -1],
      [-t, 0, 1],
    ] as V3[]
  ).map(n);
  const f = [
    [0, 11, 5],
    [0, 5, 1],
    [0, 1, 7],
    [0, 7, 10],
    [0, 10, 11],
    [1, 5, 9],
    [5, 11, 4],
    [11, 10, 2],
    [10, 7, 6],
    [7, 1, 8],
    [3, 9, 4],
    [3, 4, 2],
    [3, 2, 6],
    [3, 6, 8],
    [3, 8, 9],
    [4, 9, 5],
    [2, 4, 11],
    [6, 2, 10],
    [8, 6, 7],
    [9, 8, 1],
  ];
  let tris: V3[][] = f.map(([a, b, c]) => [v[a], v[b], v[c]]);
  for (let i = 0; i < level; i++) {
    const next: V3[][] = [];
    for (const [a, b, c] of tris) {
      const ab = n([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2]);
      const bc = n([(b[0] + c[0]) / 2, (b[1] + c[1]) / 2, (b[2] + c[2]) / 2]);
      const ca = n([(c[0] + a[0]) / 2, (c[1] + a[1]) / 2, (c[2] + a[2]) / 2]);
      next.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]);
    }
    tris = next;
  }
  return tris;
}

export interface HologramAnchors {
  /** Centre of the table top. */
  tableTop: V3;
  /** A free spot on the far wall, and the wall's outward normal. */
  wallPanel: V3;
  wallNormal: V3;
  /** A spot on the floor. */
  floor: V3;
}

export class Holograms {
  private readonly solid: Program;
  private readonly pattern: Program;
  private readonly planet: SolidMesh;
  private readonly moon: SolidMesh;
  private readonly orbit: SolidMesh;
  private readonly quad: WebGLVertexArrayObject;

  constructor(
    private readonly gl: GL,
    readonly anchors: HologramAnchors,
  ) {
    this.solid = new Program(gl, SOLID_VS, SOLID_FS, 'hologram solid');
    this.pattern = new Program(gl, PATTERN_VS, PATTERN_FS, 'hologram pattern');
    this.planet = this.buildPlanet();
    this.moon = this.buildMoon();
    this.orbit = this.buildOrbit();

    const vao = gl.createVertexArray();
    const vbo = gl.createBuffer();
    if (!vao || !vbo) throw new Error('WebGL: could not create hologram buffers');
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1]),
      gl.STATIC_DRAW,
    );
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    this.quad = vao;
  }

  /** The point on the planet's base that should stay glued to the table: used to measure registration. */
  get probe(): V3 {
    const t = this.anchors.tableTop;
    return [t[0], t[1] + 0.2, t[2]];
  }

  private upload(data: number[]): SolidMesh {
    const gl = this.gl;
    const vao = gl.createVertexArray();
    const vbo = gl.createBuffer();
    if (!vao || !vbo) throw new Error('WebGL: could not create hologram buffers');
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW);
    for (let i = 0; i < 3; i++) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, 3, gl.FLOAT, false, 36, i * 12);
    }
    gl.bindVertexArray(null);
    return { vao, count: data.length / 9 };
  }

  private buildPlanet(): SolidMesh {
    // A low-polygon planet: displaced icosphere, flat sea, coloured by height.
    const data: number[] = [];
    const mixc = (a: V3, b: V3, t: number): V3 => [
      a[0] + (b[0] - a[0]) * t,
      a[1] + (b[1] - a[1]) * t,
      a[2] + (b[2] - a[2]) * t,
    ];
    const heightAt = (p: V3) => fbm3(p, 1.7) - 0.5;
    for (const tri of icosphere(3)) {
      const hs = tri.map(heightAt);
      const ps = tri.map((p, i): V3 => {
        const r = 1 + Math.max(hs[i], 0) * 0.42;
        return [p[0] * r, p[1] * r, p[2] * r];
      });
      const h = (hs[0] + hs[1] + hs[2]) / 3;
      let color: V3;
      if (h < 0) color = mixc([0.05, 0.3, 0.75], [0.1, 0.65, 0.95], Math.min(1, 1 + h * 6));
      else if (h < 0.04) color = [0.93, 0.85, 0.55];
      else if (h < 0.16) color = mixc([0.3, 0.75, 0.3], [0.18, 0.5, 0.22], (h - 0.04) / 0.12);
      else color = mixc([0.55, 0.5, 0.45], [1, 1, 1], Math.min(1, (h - 0.16) / 0.08));
      const e1: V3 = [ps[1][0] - ps[0][0], ps[1][1] - ps[0][1], ps[1][2] - ps[0][2]];
      const e2: V3 = [ps[2][0] - ps[0][0], ps[2][1] - ps[0][1], ps[2][2] - ps[0][2]];
      const nx = e1[1] * e2[2] - e1[2] * e2[1],
        ny = e1[2] * e2[0] - e1[0] * e2[2],
        nz = e1[0] * e2[1] - e1[1] * e2[0];
      const nl = Math.hypot(nx, ny, nz) || 1;
      for (const p of ps)
        data.push(p[0], p[1], p[2], nx / nl, ny / nl, nz / nl, color[0], color[1], color[2]);
    }
    return this.upload(data);
  }

  private buildMoon(): SolidMesh {
    const data: number[] = [];
    for (const tri of icosphere(1)) {
      const [a, b, c] = tri;
      const nx = (a[0] + b[0] + c[0]) / 3,
        ny = (a[1] + b[1] + c[1]) / 3,
        nz = (a[2] + b[2] + c[2]) / 3;
      const nl = Math.hypot(nx, ny, nz);
      const shade =
        0.8 + 0.2 * hash3(Math.round(nx * 50), Math.round(ny * 50), Math.round(nz * 50));
      for (const p of tri)
        data.push(p[0], p[1], p[2], nx / nl, ny / nl, nz / nl, shade, shade, shade);
    }
    return this.upload(data);
  }

  private buildOrbit(): SolidMesh {
    // A thin flat ring in the XZ plane, both faces.
    const data: number[] = [];
    const seg = 96,
      r0 = 1.0,
      r1 = 1.035;
    for (let i = 0; i < seg; i++) {
      const a0 = (i / seg) * 2 * Math.PI,
        a1 = ((i + 1) / seg) * 2 * Math.PI;
      const p = (r: number, a: number): V3 => [r * Math.cos(a), 0, r * Math.sin(a)];
      const quad = [p(r0, a0), p(r1, a0), p(r1, a1), p(r0, a0), p(r1, a1), p(r0, a1)];
      for (const side of [1, -1]) {
        const verts = side === 1 ? quad : [quad[0], quad[2], quad[1], quad[3], quad[5], quad[4]];
        for (const q of verts) data.push(q[0], q[1], q[2], 0, side, 0, 0.6, 0.95, 1.0);
      }
    }
    return this.upload(data);
  }

  /**
   * Draw the content for one eye into the bound target (colour cleared to
   * transparent, depth cleared). `eye` is the eye's position in the app's
   * world, `time` is in seconds.
   */
  render(view: Mat4Like, projection: Mat4Like, eye: ArrayLike<number>, time: number): void {
    const gl = this.gl;
    const viewProj = m4.mul(projection, view);
    const a = this.anchors;

    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.depthMask(true);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.BLEND);

    // ---- solids
    const s = this.solid.use();
    s.mat4('uViewProj', viewProj).vec3('uEye', eye);
    const centre: V3 = [a.tableTop[0], a.tableTop[1] + 0.2, a.tableTop[2]];
    const tilt = quat.fromAxisAngle([0, 0, 1], 0.41);
    const spin = quat.mul(tilt, quat.fromAxisAngle([0, 1, 0], time * 0.35));
    const drawSolid = (mesh: SolidMesh, model: Mat4Like, rim: V3, alpha: number) => {
      s.mat4('uModel', model).vec3('uRim', rim).float('uAlpha', alpha);
      gl.bindVertexArray(mesh.vao);
      gl.drawArrays(gl.TRIANGLES, 0, mesh.count);
    };
    const R = 0.095;
    drawSolid(
      this.planet,
      m4.fromRotationTranslationScale(spin, centre, [R, R, R]),
      [0.25, 0.75, 1.0],
      1,
    );
    // Two moons on tilted orbits, with their orbit rings.
    const moons: [number, number, number, number, V3][] = [
      [0.185, 0.9, 0.35, 0.02, [0.95, 0.95, 1.0]],
      [0.25, -0.55, -0.5, 0.027, [1.0, 0.6, 0.45]],
    ];
    for (const [radius, speed, inclination, size, rim] of moons) {
      const plane = quat.fromAxisAngle([1, 0, 0.3], inclination);
      const angle = time * speed;
      const local: V3 = [radius * Math.cos(angle), 0, radius * Math.sin(angle)];
      const p = quat.rotate(plane, local);
      drawSolid(
        this.moon,
        m4.fromRotationTranslationScale(
          quat.fromAxisAngle([0, 1, 0], time * 0.8),
          [centre[0] + p[0], centre[1] + p[1], centre[2] + p[2]],
          [size, size, size],
        ),
        rim,
        1,
      );
      drawSolid(
        this.orbit,
        m4.fromRotationTranslationScale(plane, centre, [radius, radius, radius]),
        [0, 0, 0],
        1,
      );
    }
    gl.bindVertexArray(null);

    // ---- flat patterns, blended
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    const p = this.pattern.use();
    p.mat4('uViewProj', viewProj).float('uTime', time);
    gl.bindVertexArray(this.quad);
    const flat = quat.fromAxisAngle([1, 0, 0], -Math.PI / 2); // quad's +Z up, lying on a surface
    // Base disc on the table.
    p.int('uPattern', 0)
      .float('uAspect', 1)
      .mat4(
        'uModel',
        m4.fromRotationTranslationScale(
          flat,
          [a.tableTop[0], a.tableTop[1] + 0.003, a.tableTop[2]],
          [0.3, 0.3, 1],
        ),
      );
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    // Marker on the floor.
    p.int('uPattern', 2).mat4(
      'uModel',
      m4.fromRotationTranslationScale(
        flat,
        [a.floor[0], a.floor[1] + 0.004, a.floor[2]],
        [0.34, 0.34, 1],
      ),
    );
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    // Panel on the wall, 3 cm proud of it.
    const pw = 0.46,
      ph = 0.29;
    const facing = quat.fromTo([0, 0, 1], a.wallNormal);
    p.int('uPattern', 1)
      .float('uAspect', pw / ph)
      .mat4(
        'uModel',
        m4.fromRotationTranslationScale(
          facing,
          [
            a.wallPanel[0] + a.wallNormal[0] * 0.03,
            a.wallPanel[1] + a.wallNormal[1] * 0.03,
            a.wallPanel[2] + a.wallNormal[2] * 0.03,
          ],
          [pw, ph, 1],
        ),
      );
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    gl.bindVertexArray(null);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
  }
}
