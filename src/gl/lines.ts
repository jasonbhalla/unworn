/** Draws coloured line segments in the world: outlines, paths and view frustums. */

import type { Mat4Like } from '../math/index.js';
import { Program, type GL } from './gl.js';

const VS = `#version 300 es
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec4 aColor;
uniform mat4 uViewProj;
out vec4 vColor;
void main() {
  vColor = aColor;
  gl_Position = uViewProj * vec4(aPosition, 1.0);
}`;

const FS = `#version 300 es
precision highp float;
in vec4 vColor;
out vec4 outColor;
void main() {
  // Premultiplied alpha, linear colour.
  outColor = vec4(vColor.rgb * vColor.a, vColor.a);
}`;

export type Rgba = [number, number, number, number];

/** Collects segments, then draws them all in one call. Reused from frame to frame. */
export class LineBatch {
  private readonly program: Program;
  private readonly vao: WebGLVertexArrayObject;
  private readonly buffer: WebGLBuffer;
  private data = new Float32Array(7 * 512);
  private count = 0;

  constructor(private readonly gl: GL) {
    this.program = new Program(gl, VS, FS, 'lines');
    const vao = gl.createVertexArray();
    const buffer = gl.createBuffer();
    if (!vao || !buffer) throw new Error('WebGL: could not create line buffers');
    this.vao = vao;
    this.buffer = buffer;
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 28, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 28, 12);
    gl.bindVertexArray(null);
  }

  clear(): this {
    this.count = 0;
    return this;
  }

  private vertex(p: ArrayLike<number>, c: Rgba): void {
    if ((this.count + 1) * 7 > this.data.length) {
      const grown = new Float32Array(this.data.length * 2);
      grown.set(this.data);
      this.data = grown;
    }
    const o = this.count * 7;
    this.data[o] = p[0];
    this.data[o + 1] = p[1];
    this.data[o + 2] = p[2];
    this.data[o + 3] = c[0];
    this.data[o + 4] = c[1];
    this.data[o + 5] = c[2];
    this.data[o + 6] = c[3];
    this.count++;
  }

  /** One segment from `a` to `b`; `colorB` fades the far end if given. */
  segment(a: ArrayLike<number>, b: ArrayLike<number>, color: Rgba, colorB: Rgba = color): this {
    this.vertex(a, color);
    this.vertex(b, colorB);
    return this;
  }

  /** A path through the points in order. */
  path(points: ArrayLike<number>[], color: Rgba, closed = false): this {
    for (let i = 0; i + 1 < points.length; i++) this.segment(points[i], points[i + 1], color);
    if (closed && points.length > 2) this.segment(points[points.length - 1], points[0], color);
    return this;
  }

  /** Draw into the bound target, hidden behind nearer surfaces already drawn there. */
  draw(viewProj: Mat4Like): void {
    if (this.count === 0) return;
    const gl = this.gl;
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(false);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    this.program.use().mat4('uViewProj', viewProj);
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, this.data.subarray(0, this.count * 7), gl.DYNAMIC_DRAW);
    gl.drawArrays(gl.LINES, 0, this.count);
    gl.bindVertexArray(null);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
  }
}
