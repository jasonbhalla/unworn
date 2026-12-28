/**
 * A thin layer over WebGL2: shader programs, textures, render targets and a
 * full-screen pass. The renderer is written directly against WebGL2, with no
 * engine, so that every pass of the headset's pipeline can be read from top to
 * bottom.
 */

export type GL = WebGL2RenderingContext;

export class Program {
  readonly gl: GL;
  readonly handle: WebGLProgram;
  private readonly locations = new Map<string, WebGLUniformLocation | null>();

  constructor(gl: GL, vertexSource: string, fragmentSource: string, name = 'program') {
    this.gl = gl;
    const vs = compile(gl, gl.VERTEX_SHADER, vertexSource, `${name} (vertex)`);
    const fs = compile(gl, gl.FRAGMENT_SHADER, fragmentSource, `${name} (fragment)`);
    const program = gl.createProgram();
    if (!program) throw new Error('WebGL: could not create a program');
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(program);
      throw new Error(`WebGL: linking ${name} failed: ${log}`);
    }
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    this.handle = program;
  }

  use(): this {
    this.gl.useProgram(this.handle);
    return this;
  }

  private loc(name: string): WebGLUniformLocation | null {
    let l = this.locations.get(name);
    if (l === undefined) {
      l = this.gl.getUniformLocation(this.handle, name);
      this.locations.set(name, l);
    }
    return l;
  }

  int(name: string, v: number): this {
    this.gl.uniform1i(this.loc(name), v);
    return this;
  }

  float(name: string, v: number): this {
    this.gl.uniform1f(this.loc(name), v);
    return this;
  }

  vec2(name: string, x: number, y: number): this {
    this.gl.uniform2f(this.loc(name), x, y);
    return this;
  }

  vec3(name: string, v: ArrayLike<number>): this {
    this.gl.uniform3f(this.loc(name), v[0], v[1], v[2]);
    return this;
  }

  vec4(name: string, x: number, y: number, z: number, w: number): this {
    this.gl.uniform4f(this.loc(name), x, y, z, w);
    return this;
  }

  floats(name: string, v: Float32Array | number[]): this {
    this.gl.uniform1fv(this.loc(name), v);
    return this;
  }

  vec3s(name: string, v: Float32Array | number[]): this {
    this.gl.uniform3fv(this.loc(name), v);
    return this;
  }

  /** A 4×4 matrix in column-major order (any array-like of 16 numbers). */
  mat4(name: string, m: ArrayLike<number>): this {
    scratch16.set(m as ArrayLike<number>);
    this.gl.uniformMatrix4fv(this.loc(name), false, scratch16);
    return this;
  }

  /** A 3×3 matrix given row-major (the project's Mat3 layout). */
  mat3RowMajor(name: string, m: ArrayLike<number>): this {
    // WebGL wants column-major: transpose on the way in.
    scratch9[0] = m[0];
    scratch9[1] = m[3];
    scratch9[2] = m[6];
    scratch9[3] = m[1];
    scratch9[4] = m[4];
    scratch9[5] = m[7];
    scratch9[6] = m[2];
    scratch9[7] = m[5];
    scratch9[8] = m[8];
    this.gl.uniformMatrix3fv(this.loc(name), false, scratch9);
    return this;
  }

  /** Several 3×3 matrices given row-major, concatenated. */
  mat3sRowMajor(name: string, m: ArrayLike<number>, count: number): this {
    const out = new Float32Array(9 * count);
    for (let k = 0; k < count; k++) {
      for (let r = 0; r < 3; r++)
        for (let c = 0; c < 3; c++) out[9 * k + 3 * c + r] = m[9 * k + 3 * r + c];
    }
    this.gl.uniformMatrix3fv(this.loc(name), false, out);
    return this;
  }

  /** Bind a texture to a unit and point a sampler uniform at it. */
  texture(name: string, unit: number, target: number, texture: WebGLTexture | null): this {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(target, texture);
    gl.uniform1i(this.loc(name), unit);
    return this;
  }
}

const scratch16 = new Float32Array(16);
const scratch9 = new Float32Array(9);

function compile(gl: GL, type: number, source: string, name: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('WebGL: could not create a shader');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    throw new Error(`WebGL: compiling ${name} failed: ${log}`);
  }
  return shader;
}

export interface TextureOptions {
  internalFormat?: number;
  format?: number;
  type?: number;
  /** Linear filtering (default) or nearest. */
  linear?: boolean;
  /** Repeat instead of clamping to the edge. */
  repeat?: boolean;
  data?: ArrayBufferView | null;
}

export function createTexture(
  gl: GL,
  width: number,
  height: number,
  o: TextureOptions = {},
): WebGLTexture {
  const texture = gl.createTexture();
  if (!texture) throw new Error('WebGL: could not create a texture');
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    o.internalFormat ?? gl.RGBA8,
    width,
    height,
    0,
    o.format ?? gl.RGBA,
    o.type ?? gl.UNSIGNED_BYTE,
    o.data ?? null,
  );
  const filter = o.linear === false ? gl.NEAREST : gl.LINEAR;
  const wrap = o.repeat ? gl.REPEAT : gl.CLAMP_TO_EDGE;
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
  return texture;
}

export type ColorFormat = 'srgb8' | 'rgba8' | 'r8';

/** A texture to draw into, with an optional depth buffer. */
export class RenderTarget {
  readonly gl: GL;
  readonly width: number;
  readonly height: number;
  readonly framebuffer: WebGLFramebuffer;
  readonly color: WebGLTexture;
  readonly depth: WebGLTexture | null;

  constructor(
    gl: GL,
    width: number,
    height: number,
    format: ColorFormat = 'srgb8',
    withDepth = false,
  ) {
    this.gl = gl;
    this.width = width;
    this.height = height;
    const internal = format === 'srgb8' ? gl.SRGB8_ALPHA8 : format === 'rgba8' ? gl.RGBA8 : gl.R8;
    this.color = createTexture(gl, width, height, {
      internalFormat: internal,
      format: format === 'r8' ? gl.RED : gl.RGBA,
    });
    const fb = gl.createFramebuffer();
    if (!fb) throw new Error('WebGL: could not create a framebuffer');
    this.framebuffer = fb;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.color, 0);
    if (withDepth) {
      this.depth = createTexture(gl, width, height, {
        internalFormat: gl.DEPTH_COMPONENT24,
        format: gl.DEPTH_COMPONENT,
        type: gl.UNSIGNED_INT,
        linear: false,
      });
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this.depth, 0);
    } else {
      this.depth = null;
    }
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error(`WebGL: framebuffer incomplete (0x${status.toString(16)})`);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  /** Bind for drawing and set the viewport to cover it. */
  bind(): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
    gl.viewport(0, 0, this.width, this.height);
  }

  dispose(): void {
    const gl = this.gl;
    gl.deleteFramebuffer(this.framebuffer);
    gl.deleteTexture(this.color);
    if (this.depth) gl.deleteTexture(this.depth);
  }
}

/**
 * Vertex shader for a pass that covers the whole target with one triangle.
 * `vUv` runs from (0, 0) at the bottom-left to (1, 1) at the top-right.
 */
export const FULLSCREEN_VS = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

/** Draws full-screen passes. Needs no vertex data: the shader builds the triangle. */
export class FullscreenPass {
  private readonly vao: WebGLVertexArrayObject;

  constructor(private readonly gl: GL) {
    const vao = gl.createVertexArray();
    if (!vao) throw new Error('WebGL: could not create a vertex array');
    this.vao = vao;
  }

  /** Draw with the currently bound program into the currently bound target. */
  draw(): void {
    const gl = this.gl;
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
  }
}

/** Create a WebGL2 context suited to the simulator, or throw with a clear message. */
export interface ContextOptions {
  /** Let the page show through where nothing is drawn (the canvas is cleared to transparent). */
  transparent?: boolean;
  /** Keep the picture after it is shown, so that the canvas can be read back at any time. */
  preserve?: boolean;
}

export function createContext(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  options: ContextOptions = {},
): GL {
  const gl = canvas.getContext('webgl2', {
    antialias: false,
    alpha: options.transparent ?? false,
    depth: false,
    stencil: false,
    premultipliedAlpha: true,
    preserveDrawingBuffer: options.preserve ?? false,
    powerPreference: 'high-performance',
  }) as GL | null;
  if (!gl) throw new Error('Unworn needs WebGL2, which this browser did not provide.');
  return gl;
}
