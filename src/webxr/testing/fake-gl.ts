/**
 * A stand-in for a WebGL context that remembers its state, for tests of code that borrows a page's
 * context (to upload a texture, to clear the drawing buffer) and must leave it as it found it.
 *
 * It models only what such code touches: the active texture unit, the textures bound to it, the
 * pixel-store parameters, the pixel unpack buffer and the contents of textures; for clearing,
 * the bound framebuffer, the clear values, the write masks, the scissor test and rasterizer
 * discard; and for code that keeps a framebuffer of its own in the page's context, framebuffer
 * objects with their renderbuffers and textures, what each of them holds, blits, and draws that
 * copy a texture. Where a real context would raise an error, or read or write the pixels
 * differently from how the code meant, it adds a line to `errors` or alters the stored values
 * the same way, so that a test sees the mistake.
 *
 * No shader runs here. What a buffer holds is a label: whatever a test painted into it with
 * `paint()`, `'transparent black'` or the values after a clear, a note of the draw that wrote it.
 *
 * Three things Chrome was measured to do with an antialiased canvas whose draw or read buffer a
 * page has set to `NONE` (version 159, with a graphics card and without) are modelled as errors,
 * because code that borrows a context has to keep clear of them: see `show()`,
 * `canvasPicture()` and the canvas's size.
 *
 * The constants are written out here, not taken from the code under test, and checked against
 * the declarations in TypeScript's DOM library when the file is compiled.
 */

import { createFakeGL } from './fake-runtime.js';
import type { FakeGL } from './fake-runtime.js';

/** The WebGL constants the fake understands. */
export const GL = {
  TEXTURE_2D: 0x0de1,
  TEXTURE_2D_ARRAY: 0x8c1a,
  TEXTURE_BINDING_2D: 0x8069,
  TEXTURE_BINDING_2D_ARRAY: 0x8c1d,
  ACTIVE_TEXTURE: 0x84e0,
  TEXTURE0: 0x84c0,
  TEXTURE_MAG_FILTER: 0x2800,
  TEXTURE_MIN_FILTER: 0x2801,
  TEXTURE_WRAP_S: 0x2802,
  TEXTURE_WRAP_T: 0x2803,
  NEAREST: 0x2600,
  LINEAR: 0x2601,
  NEAREST_MIPMAP_LINEAR: 0x2702,
  REPEAT: 0x2901,
  CLAMP_TO_EDGE: 0x812f,
  LUMINANCE_ALPHA: 0x190a,
  RED: 0x1903,
  RED_INTEGER: 0x8d94,
  R32F: 0x822e,
  R16UI: 0x8234,
  UNSIGNED_BYTE: 0x1401,
  UNSIGNED_SHORT: 0x1403,
  FLOAT: 0x1406,
  UNPACK_ALIGNMENT: 0x0cf5,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_ROW_LENGTH: 0x0cf2,
  UNPACK_SKIP_ROWS: 0x0cf3,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_SKIP_IMAGES: 0x806d,
  UNPACK_IMAGE_HEIGHT: 0x806e,
  PIXEL_UNPACK_BUFFER: 0x88ec,
  PIXEL_UNPACK_BUFFER_BINDING: 0x88ef,
  FRAMEBUFFER: 0x8d40,
  DRAW_FRAMEBUFFER: 0x8ca9,
  READ_FRAMEBUFFER: 0x8ca8,
  FRAMEBUFFER_BINDING: 0x8ca6,
  READ_FRAMEBUFFER_BINDING: 0x8caa,
  SCISSOR_TEST: 0x0c11,
  RASTERIZER_DISCARD: 0x8c89,
  COLOR_CLEAR_VALUE: 0x0c22,
  DEPTH_CLEAR_VALUE: 0x0b73,
  STENCIL_CLEAR_VALUE: 0x0b91,
  COLOR_WRITEMASK: 0x0c23,
  DEPTH_WRITEMASK: 0x0b72,
  STENCIL_WRITEMASK: 0x0b98,
  STENCIL_BACK_WRITEMASK: 0x8ca5,
  COLOR_BUFFER_BIT: 0x4000,
  DEPTH_BUFFER_BIT: 0x0100,
  STENCIL_BUFFER_BIT: 0x0400,
  FRONT: 0x0404,
  BACK: 0x0405,
  FRONT_AND_BACK: 0x0408,
  NONE: 0,
  FRAMEBUFFER_COMPLETE: 0x8cd5,
  FRAMEBUFFER_INCOMPLETE_ATTACHMENT: 0x8cd6,
  FRAMEBUFFER_INCOMPLETE_MISSING_ATTACHMENT: 0x8cd7,
  FRAMEBUFFER_INCOMPLETE_DIMENSIONS: 0x8cd9,
  FRAMEBUFFER_INCOMPLETE_MULTISAMPLE: 0x8d56,
  RENDERBUFFER: 0x8d41,
  RENDERBUFFER_BINDING: 0x8ca7,
  COLOR_ATTACHMENT0: 0x8ce0,
  DEPTH_ATTACHMENT: 0x8d00,
  STENCIL_ATTACHMENT: 0x8d20,
  DEPTH_STENCIL_ATTACHMENT: 0x821a,
  RGBA8: 0x8058,
  RGB8: 0x8051,
  DEPTH_COMPONENT24: 0x81a6,
  DEPTH24_STENCIL8: 0x88f0,
  STENCIL_INDEX8: 0x8d48,
  MAX_SAMPLES: 0x8d57,
  MAX_RENDERBUFFER_SIZE: 0x84e8,
  MAX_TEXTURE_SIZE: 0x0d33,
  MAX_DRAW_BUFFERS: 0x8824,
  DRAW_BUFFER0: 0x8825,
  READ_BUFFER: 0x0c02,
  SAMPLER_BINDING: 0x8919,
  CURRENT_PROGRAM: 0x8b8d,
  VERTEX_ARRAY_BINDING: 0x85b5,
  VIEWPORT: 0x0ba2,
  BLEND: 0x0be2,
  DEPTH_TEST: 0x0b71,
  STENCIL_TEST: 0x0b90,
  CULL_FACE: 0x0b44,
  DITHER: 0x0bd0,
  SAMPLE_COVERAGE: 0x80a0,
  SAMPLE_ALPHA_TO_COVERAGE: 0x809e,
  COLOR: 0x1800,
  DEPTH: 0x1801,
  STENCIL: 0x1802,
  DEPTH_STENCIL: 0x84f9,
  TRIANGLES: 0x0004,
  VERTEX_SHADER: 0x8b31,
  FRAGMENT_SHADER: 0x8b30,
  LINK_STATUS: 0x8b82,
} as const satisfies Partial<WebGL2RenderingContext>;

type Pixels = Uint8Array | Uint16Array | Float32Array;

/** A write mask with every bit set. */
const ALL = 0xffffffff;

/** A texture of the fake context. */
export interface FakeTexture {
  /** `TEXTURE_2D` or `TEXTURE_2D_ARRAY` once it has been bound; a texture keeps its first target. */
  target: number | null;
  /** Parameters set with `texParameteri`, by name. */
  parameters: Map<number, number>;
  internalFormat: number | null;
  format: number | null;
  type: number | null;
  width: number;
  height: number;
  /** Number of layers; 1 for a 2D texture. */
  layers: number;
  /** The pixels of level 0 as the context read them: layer by layer, row 0 first. */
  pixels: Pixels | null;
  deleted: boolean;
  /** What was drawn, blitted or cleared into it as a framebuffer's colour; null: nothing yet. */
  content?: unknown;
  /** True once `texStorage2D` gave it storage, which can be given only once. */
  immutable?: boolean;
}

/** A renderbuffer of the fake context. */
export interface FakeRenderbuffer {
  /** The format of its storage; null until it has storage. */
  format: number | null;
  width: number;
  height: number;
  /** Samples per pixel; 0 when it is not multisampled. */
  samples: number;
  /** As a colour buffer: what was drawn, blitted or cleared into it; null: nothing yet. */
  content: unknown;
  /** As a depth buffer: the depth it was last cleared to; null: never cleared. */
  depth: number | null;
  /** As a stencil buffer: the value it was last cleared to; null: never cleared. */
  stencil: number | null;
  deleted: boolean;
}

/** A framebuffer object of the fake context. */
export interface FakeFramebuffer {
  /** What is attached, by attachment point. A depth-stencil attachment is on both points. */
  attachments: Map<number, FakeRenderbuffer | FakeTexture>;
  /** Set with `drawBuffers` while this framebuffer is bound for drawing. */
  drawBuffers: number[];
  /** Set with `readBuffer` while this framebuffer is bound for reading. */
  readBuffer: number;
  deleted: boolean;
}

/** A program of the fake context. Its shaders are kept as text. */
export interface FakeProgram {
  shaders: { type: number; source: string; compiled: boolean }[];
  linked: boolean;
  /** The values given to its integer uniforms, by name. */
  uniforms: Map<string, number>;
  deleted: boolean;
}

/** What one `clearBufferfv`, `clearBufferiv` or `clearBufferfi` did. */
export interface FakeBufferClear {
  /** The framebuffer that was bound for drawing; null: the canvas. */
  framebuffer: object | null;
  buffer: 'color' | 'depth' | 'stencil' | 'depth and stencil';
  /** False when a write mask or rasterizer discard kept the clear from writing in full. */
  written: boolean;
  /** True when no scissor rectangle limited the clear. */
  everywhere: boolean;
}

/** What one `blitFramebuffer` copied. */
export interface FakeBlit {
  from: object | null;
  to: object | null;
  source: number[];
  destination: number[];
}

/** What one `drawArrays` drew. */
export interface FakeDraw {
  /** The framebuffer that was drawn to; null: the canvas. */
  framebuffer: object | null;
  viewport: number[];
  count: number;
  /** The values of the program's integer uniforms, by name. */
  uniforms: Record<string, number>;
  /** For each `sampler2D` of the fragment shader, by name: what the texture it reads holds. */
  textures: Record<string, unknown>;
}

/** What one call to `clear` did. */
export interface FakeClear {
  /** True when the canvas's own drawing buffer was cleared: no framebuffer was bound to draw to. */
  canvas: boolean;
  /** The colour written to every channel, or null when colour was not cleared in full. */
  color: number[] | null;
  /** The depth written, or null when depth was not cleared. */
  depth: number | null;
  /** The stencil value written, or null when stencil was not cleared in full. */
  stencil: number | null;
  /** True when no scissor rectangle limited the clear. */
  everywhere: boolean;
}

/**
 * A fake WebGL context with texture, clear and framebuffer state. `version` 1 has no 3D texture
 * calls, no separate framebuffer for reading and no rasterizer discard, and what it is asked of
 * the other calls that only WebGL 2 has (multisampled renderbuffers, `texStorage2D`, vertex array
 * and sampler objects, `drawBuffers`, `readBuffer`, `clearBuffer`, blits) goes to `errors`.
 */
export interface FakeTextureGL extends FakeGL {
  version: 1 | 2;
  /** The framebuffer drawn to (`FRAMEBUFFER`, or `DRAW_FRAMEBUFFER` in WebGL 2); null: the canvas. */
  drawFramebuffer: object | null;
  /** WebGL 2: the framebuffer read from. */
  readFramebuffer: object | null;
  /** The capabilities that are enabled, by name. Those that affect a clear or a draw are modelled. */
  enabled: Set<number>;
  /** What `clear` writes. */
  clearValues: { color: number[]; depth: number; stencil: number };
  /** What may be written. */
  masks: { color: boolean[]; depth: boolean; stencilFront: number; stencilBack: number };
  /** Every call to `clear`, in order. */
  clears: FakeClear[];
  bindFramebuffer(target: number, framebuffer: object | null): void;
  enable(capability: number): void;
  disable(capability: number): void;
  isEnabled(capability: number): boolean;
  clearColor(red: number, green: number, blue: number, alpha: number): void;
  clearDepth(depth: number): void;
  clearStencil(stencil: number): void;
  colorMask(red: boolean, green: boolean, blue: boolean, alpha: boolean): void;
  depthMask(flag: boolean): void;
  stencilMask(mask: number): void;
  stencilMaskSeparate(face: number, mask: number): void;
  clear(bits: number): void;
  /** The active texture unit, counted from 0. */
  activeUnit: number;
  /** What is bound to each target of each unit. */
  units: { texture2D: FakeTexture | null; texture2DArray: FakeTexture | null }[];
  /** The pixel-store parameters, by name. */
  pixelStore: Map<number, number | boolean>;
  /** The buffer bound to `PIXEL_UNPACK_BUFFER`. */
  unpackBuffer: object | null;
  /** Every texture ever created. */
  textures: FakeTexture[];
  /** Every framebuffer object ever created. */
  framebuffers: FakeFramebuffer[];
  /** Every renderbuffer ever created. */
  renderbuffers: FakeRenderbuffer[];
  /** The renderbuffer bound to `RENDERBUFFER`. */
  renderbuffer: FakeRenderbuffer | null;
  /** The program in use. */
  program: FakeProgram | null;
  /** The vertex array object that is bound. */
  vertexArray: object | null;
  /** The sampler object bound to each texture unit. */
  samplers: (object | null)[];
  /** The viewport: x, y, width, height. */
  viewportBox: number[];
  /**
   * The canvas's own drawing buffer: where it draws and reads, what its colour holds, and whether
   * the browser has shown it since anything was last drawn in the context.
   */
  canvasBuffer: { drawBuffer: number; readBuffer: number; content: unknown; shown: boolean };
  /** The most samples a renderbuffer can have, and the largest side of one. Tests may change them. */
  limits: { samples: number; size: number };
  /** Set to make the context refuse to create framebuffers, as one that is out of memory does. */
  outOfMemory: boolean;
  /** Every `clearBuffer` call, in order. */
  bufferClears: FakeBufferClear[];
  /** Every `blitFramebuffer`, in order. */
  blits: FakeBlit[];
  /** Every `drawArrays`, in order. */
  draws: FakeDraw[];
  /**
   * Stand in for the page's own drawing: put `what` into the colour buffer that is drawn to now.
   * A framebuffer that is not complete takes nothing, and that is an error, as in WebGL.
   */
  paint(what: unknown): void;
  /**
   * Stand in for the browser showing the canvas, as it does between two frames. In Chrome, the
   * next draw, `clearBuffer` call or read of pixels on another framebuffer must not find the
   * draw buffer of an antialiased canvas at `NONE`: nothing can be drawn to the canvas after that.
   */
  show(): void;
  /**
   * What a copy of the canvas gives, as the browser makes one for `drawImage` or `texImage2D` in
   * another context: its colour. In Chrome an antialiased canvas whose read buffer is `NONE`
   * gives nothing, and an error is left in the page's context.
   */
  canvasPicture(): unknown;
  /** Lose the context: every object dies, and every call does nothing from here on. */
  lose(): void;
  /** Give the context back, with the state of a new one. The old objects stay dead. */
  restore(): void;
  createFramebuffer(): FakeFramebuffer | null;
  deleteFramebuffer(framebuffer: FakeFramebuffer | null): void;
  framebufferRenderbuffer(
    target: number,
    attachment: number,
    renderbufferTarget: number,
    renderbuffer: FakeRenderbuffer | null,
  ): void;
  framebufferTexture2D(
    target: number,
    attachment: number,
    textureTarget: number,
    texture: FakeTexture | null,
    level: number,
  ): void;
  checkFramebufferStatus(target: number): number;
  drawBuffers(buffers: number[]): void;
  readBuffer(source: number): void;
  createRenderbuffer(): FakeRenderbuffer | null;
  deleteRenderbuffer(renderbuffer: FakeRenderbuffer | null): void;
  bindRenderbuffer(target: number, renderbuffer: FakeRenderbuffer | null): void;
  renderbufferStorage(target: number, format: number, width: number, height: number): void;
  renderbufferStorageMultisample(
    target: number,
    samples: number,
    format: number,
    width: number,
    height: number,
  ): void;
  texStorage2D(target: number, levels: number, format: number, width: number, height: number): void;
  createShader(type: number): { type: number; source: string; compiled: boolean } | null;
  shaderSource(shader: { source: string }, source: string): void;
  compileShader(shader: { source: string; compiled: boolean }): void;
  deleteShader(shader: object | null): void;
  createProgram(): FakeProgram | null;
  attachShader(
    program: FakeProgram,
    shader: { type: number; source: string; compiled: boolean },
  ): void;
  linkProgram(program: FakeProgram): void;
  getProgramParameter(program: FakeProgram, name: number): unknown;
  getProgramInfoLog(program: FakeProgram): string;
  getUniformLocation(program: FakeProgram, name: string): object | null;
  useProgram(program: FakeProgram | null): void;
  deleteProgram(program: FakeProgram | null): void;
  uniform1i(location: object | null, value: number): void;
  createVertexArray(): object | null;
  bindVertexArray(vertexArray: object | null): void;
  deleteVertexArray(vertexArray: object | null): void;
  bindSampler(unit: number, sampler: object | null): void;
  viewport(x: number, y: number, width: number, height: number): void;
  clearBufferfv(buffer: number, drawBuffer: number, values: ArrayLike<number>): void;
  clearBufferiv(buffer: number, drawBuffer: number, values: ArrayLike<number>): void;
  clearBufferfi(buffer: number, drawBuffer: number, depth: number, stencil: number): void;
  blitFramebuffer(
    sourceX0: number,
    sourceY0: number,
    sourceX1: number,
    sourceY1: number,
    destinationX0: number,
    destinationY0: number,
    destinationX1: number,
    destinationY1: number,
    mask: number,
    filter: number,
  ): void;
  drawArrays(mode: number, first: number, count: number): void;
  /** What a real context would have refused, in words. Empty when all went well. */
  errors: string[];
  /** The name of every call that created, deleted or wrote a texture, in order. */
  calls: string[];
  createTexture(): FakeTexture | null;
  deleteTexture(texture: FakeTexture | null): void;
  isTexture(texture: unknown): boolean;
  activeTexture(unit: number): void;
  bindTexture(target: number, texture: FakeTexture | null): void;
  texParameteri(target: number, name: number, value: number): void;
  pixelStorei(name: number, value: number | boolean): void;
  getParameter(name: number): unknown;
  bindBuffer(target: number, buffer: object | null): void;
  texImage2D(
    target: number,
    level: number,
    internalFormat: number,
    width: number,
    height: number,
    border: number,
    format: number,
    type: number,
    pixels: ArrayBufferView | null,
  ): void;
  texSubImage2D(
    target: number,
    level: number,
    x: number,
    y: number,
    width: number,
    height: number,
    format: number,
    type: number,
    pixels: ArrayBufferView,
  ): void;
  texImage3D?(
    target: number,
    level: number,
    internalFormat: number,
    width: number,
    height: number,
    depth: number,
    border: number,
    format: number,
    type: number,
    pixels: ArrayBufferView | null,
  ): void;
  texSubImage3D?(
    target: number,
    level: number,
    x: number,
    y: number,
    z: number,
    width: number,
    height: number,
    depth: number,
    format: number,
    type: number,
    pixels: ArrayBufferView,
  ): void;
}

interface FormatInfo {
  internalFormat: number;
  format: number;
  type: number;
  /** Values per pixel, and the array type that holds them. */
  components: number;
  array: 'Uint8Array' | 'Uint16Array' | 'Float32Array';
  webgl2: boolean;
}

const FORMATS: readonly FormatInfo[] = [
  {
    internalFormat: GL.LUMINANCE_ALPHA,
    format: GL.LUMINANCE_ALPHA,
    type: GL.UNSIGNED_BYTE,
    components: 2,
    array: 'Uint8Array',
    webgl2: false,
  },
  {
    internalFormat: GL.R32F,
    format: GL.RED,
    type: GL.FLOAT,
    components: 1,
    array: 'Float32Array',
    webgl2: true,
  },
  {
    internalFormat: GL.R16UI,
    format: GL.RED_INTEGER,
    type: GL.UNSIGNED_SHORT,
    components: 1,
    array: 'Uint16Array',
    webgl2: true,
  },
];

/** How many draw buffers a framebuffer of the fake context has. */
const MAX_DRAW_BUFFERS = 8;

const allDrawBuffers = (named: readonly number[]): number[] =>
  Array.from({ length: MAX_DRAW_BUFFERS }, (_, index) => named[index] ?? GL.NONE);

const WEBGL2_PIXEL_STORE: readonly number[] = [
  GL.UNPACK_ROW_LENGTH,
  GL.UNPACK_SKIP_ROWS,
  GL.UNPACK_SKIP_PIXELS,
  GL.UNPACK_SKIP_IMAGES,
  GL.UNPACK_IMAGE_HEIGHT,
];

/** The capabilities that keep a draw from writing every pixel of the viewport as its shader says. */
const IN_THE_WAY_OF_A_DRAW: readonly number[] = [
  GL.BLEND,
  GL.DEPTH_TEST,
  GL.STENCIL_TEST,
  GL.CULL_FACE,
  GL.SAMPLE_COVERAGE,
  GL.SAMPLE_ALPHA_TO_COVERAGE,
];

/** Make a fake context of WebGL `version` on a canvas of the given size. */
export function createFakeTextureGL(version: 1 | 2 = 2, width = 300, height = 150): FakeTextureGL {
  const base = createFakeGL(width, height);
  const units = Array.from({ length: 8 }, () => ({
    texture2D: null as FakeTexture | null,
    texture2DArray: null as FakeTexture | null,
  }));
  const pixelStore = new Map<number, number | boolean>([
    [GL.UNPACK_ALIGNMENT, 4],
    [GL.UNPACK_FLIP_Y_WEBGL, false],
    [GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false],
  ]);
  if (version === 2) for (const name of WEBGL2_PIXEL_STORE) pixelStore.set(name, 0);

  const bound = (gl: FakeTextureGL, target: number): FakeTexture | null => {
    const unit = gl.units[gl.activeUnit];
    if (target === GL.TEXTURE_2D) return unit.texture2D;
    if (target === GL.TEXTURE_2D_ARRAY && gl.version === 2) return unit.texture2DArray;
    gl.errors.push(`INVALID_ENUM: texture target 0x${target.toString(16)}`);
    return null;
  };

  /**
   * Read `pixels` the way the context would with the current pixel-store state, or record why it
   * could not. Returns the values layer by layer, row 0 first.
   */
  const unpack = (
    gl: FakeTextureGL,
    call: string,
    info: FormatInfo,
    width: number,
    height: number,
    layers: number,
    pixels: ArrayBufferView,
    threeD: boolean,
  ): Pixels | null => {
    if (pixels.constructor.name !== info.array) {
      gl.errors.push(`INVALID_OPERATION: ${call} needs a ${info.array} for this type`);
      return null;
    }
    if (gl.unpackBuffer !== null) {
      gl.errors.push(
        `INVALID_OPERATION: ${call} from an array while a PIXEL_UNPACK_BUFFER is bound`,
      );
      return null;
    }
    for (const name of WEBGL2_PIXEL_STORE) {
      if (gl.version === 2 && gl.pixelStore.get(name) !== 0) {
        gl.errors.push(
          `${call} with pixel-store parameter 0x${name.toString(16)} set: wrong pixels read`,
        );
        return null;
      }
    }
    const flip = gl.pixelStore.get(GL.UNPACK_FLIP_Y_WEBGL) === true;
    const premultiply = gl.pixelStore.get(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL) === true;
    if (threeD && (flip || premultiply)) {
      gl.errors.push(`INVALID_OPERATION: ${call} with FLIP_Y or PREMULTIPLY_ALPHA set`);
      return null;
    }
    const source = pixels as Pixels;
    const alignment = gl.pixelStore.get(GL.UNPACK_ALIGNMENT) as number;
    const rowValues = width * info.components;
    const rowBytes = rowValues * source.BYTES_PER_ELEMENT;
    const stride = Math.ceil(rowBytes / alignment) * alignment;
    const rows = height * layers;
    if (source.byteLength < stride * (rows - 1) + rowBytes) {
      gl.errors.push(
        `INVALID_OPERATION: ${call} with too little data for UNPACK_ALIGNMENT ${alignment}`,
      );
      return null;
    }
    if (stride % source.BYTES_PER_ELEMENT !== 0) {
      gl.errors.push(`${call}: rows padded to ${stride} bytes cannot be read as ${info.array}`);
      return null;
    }
    const out = new (source.constructor as new (length: number) => Pixels)(rowValues * rows);
    const strideValues = stride / source.BYTES_PER_ELEMENT;
    for (let layer = 0; layer < layers; layer++) {
      for (let row = 0; row < height; row++) {
        const from = (layer * height + row) * strideValues;
        const to = (layer * height + (flip ? height - 1 - row : row)) * rowValues;
        for (let i = 0; i < rowValues; i++) out[to + i] = source[from + i];
      }
    }
    if (premultiply && info.format === GL.LUMINANCE_ALPHA) {
      for (let i = 0; i < out.length; i += 2) out[i] = Math.round((out[i] * out[i + 1]) / 255);
    }
    return out;
  };

  const formatOf = (
    gl: FakeTextureGL,
    call: string,
    internalFormat: number | null,
    format: number,
    type: number,
  ): FormatInfo | null => {
    const info = FORMATS.find(
      (entry) =>
        (internalFormat === null || entry.internalFormat === internalFormat) &&
        entry.format === format &&
        entry.type === type,
    );
    if (info === undefined || (info.webgl2 && gl.version === 1)) {
      gl.errors.push(`INVALID_OPERATION: ${call} with a format combination that is not valid`);
      return null;
    }
    return info;
  };

  const image = (
    gl: FakeTextureGL,
    call: string,
    target: number,
    level: number,
    internalFormat: number,
    width: number,
    height: number,
    layers: number,
    format: number,
    type: number,
    pixels: ArrayBufferView | null,
  ): void => {
    gl.calls.push(call);
    const texture = bound(gl, target);
    if (texture === null) {
      gl.errors.push(`INVALID_OPERATION: ${call} with no texture bound`);
      return;
    }
    const info = formatOf(gl, call, internalFormat, format, type);
    if (info === null || level !== 0) return;
    const values =
      pixels === null
        ? null
        : unpack(
            gl,
            call,
            info,
            width,
            height,
            layers,
            pixels,
            layers > 0 && target === GL.TEXTURE_2D_ARRAY,
          );
    if (pixels !== null && values === null) return;
    Object.assign(texture, { internalFormat, format, type, width, height, layers, pixels: values });
  };

  const subImage = (
    gl: FakeTextureGL,
    call: string,
    target: number,
    level: number,
    x: number,
    y: number,
    z: number,
    width: number,
    height: number,
    layers: number,
    format: number,
    type: number,
    pixels: ArrayBufferView,
  ): void => {
    gl.calls.push(call);
    const texture = bound(gl, target);
    if (texture === null || texture.internalFormat === null) {
      gl.errors.push(`INVALID_OPERATION: ${call} on a texture that has no image`);
      return;
    }
    const info = formatOf(gl, call, texture.internalFormat, format, type);
    if (info === null || level !== 0) return;
    if (
      x < 0 ||
      y < 0 ||
      z < 0 ||
      x + width > texture.width ||
      y + height > texture.height ||
      z + layers > texture.layers
    ) {
      gl.errors.push(`INVALID_VALUE: ${call} outside the texture`);
      return;
    }
    const values = unpack(
      gl,
      call,
      info,
      width,
      height,
      layers,
      pixels,
      target === GL.TEXTURE_2D_ARRAY,
    );
    if (values === null) return;
    const rowValues = texture.width * info.components;
    if (texture.pixels === null) {
      const Kind = values.constructor as new (length: number) => Pixels;
      texture.pixels = new Kind(rowValues * texture.height * texture.layers);
    }
    for (let layer = 0; layer < layers; layer++) {
      for (let row = 0; row < height; row++) {
        const from = (layer * height + row) * width * info.components;
        const to = ((z + layer) * texture.height + y + row) * rowValues + x * info.components;
        for (let i = 0; i < width * info.components; i++) texture.pixels[to + i] = values[from + i];
      }
    }
  };

  const capability = (gl: FakeTextureGL, name: number): boolean => {
    if (name === GL.SCISSOR_TEST || IN_THE_WAY_OF_A_DRAW.includes(name) || name === GL.DITHER) {
      return true;
    }
    if (name === GL.RASTERIZER_DISCARD && gl.version === 2) return true;
    gl.errors.push(`capability 0x${name.toString(16)} is not modelled`);
    return false;
  };

  // Objects die with the context they were made in: each is remembered with its context's number.
  let generation = 0;
  const born = new WeakMap<object, number>();
  const make = <T extends object>(object: T): T => {
    born.set(object, generation);
    return object;
  };
  /** True when `object` can be used: null, a page's stand-in, or an object of this context. */
  const usable = (gl: FakeTextureGL, call: string, object: object | null): boolean => {
    if (object === null || !born.has(object) || born.get(object) === generation) return true;
    gl.errors.push(`INVALID_OPERATION: ${call} with an object of the context that was lost`);
    return false;
  };
  const onlyWebGL2 = (gl: FakeTextureGL, call: string): boolean => {
    if (gl.version === 2) return true;
    gl.errors.push(`${call} is not in WebGL 1`);
    return false;
  };

  /** The framebuffer object bound to `target`, null for the canvas or a page's stand-in. */
  const framebufferAt = (gl: FakeTextureGL, target: number): FakeFramebuffer | null => {
    const bound = target === GL.READ_FRAMEBUFFER ? gl.readFramebuffer : gl.drawFramebuffer;
    return gl.framebuffers.find((framebuffer) => framebuffer === bound) ?? null;
  };
  const storageOf = (
    buffer: FakeRenderbuffer | FakeTexture,
  ): { width: number; height: number; samples: number } | null => {
    if ('samples' in buffer) return buffer.format === null ? null : buffer;
    return buffer.internalFormat === null ? null : { ...buffer, samples: 0 };
  };
  const statusOf = (framebuffer: FakeFramebuffer): number => {
    const buffers = [...framebuffer.attachments.values()];
    if (buffers.length === 0) return GL.FRAMEBUFFER_INCOMPLETE_MISSING_ATTACHMENT;
    const storages = buffers.map(storageOf);
    const first = storages[0];
    if (first === null || storages.includes(null) || buffers.some((buffer) => buffer.deleted)) {
      return GL.FRAMEBUFFER_INCOMPLETE_ATTACHMENT;
    }
    if (storages.some((s) => s!.width !== first.width || s!.height !== first.height)) {
      return GL.FRAMEBUFFER_INCOMPLETE_DIMENSIONS;
    }
    if (storages.some((s) => s!.samples !== first.samples)) {
      return GL.FRAMEBUFFER_INCOMPLETE_MULTISAMPLE;
    }
    return GL.FRAMEBUFFER_COMPLETE;
  };
  /** False, with an error, when the framebuffer bound to `target` cannot be drawn to or read. */
  const complete = (gl: FakeTextureGL, call: string, target: number): boolean => {
    const framebuffer = framebufferAt(gl, target);
    if (framebuffer === null || statusOf(framebuffer) === GL.FRAMEBUFFER_COMPLETE) return true;
    gl.errors.push(
      `INVALID_FRAMEBUFFER_OPERATION: ${call} with a framebuffer that is not complete`,
    );
    return false;
  };
  /** A canvas of WebGL 2 that is antialiased: the kind the three faults of Chrome's are about. */
  const antialiasedCanvas = (gl: FakeTextureGL): boolean =>
    gl.version === 2 && gl.attributes?.antialias !== false;
  /** Something is drawn, cleared with `clearBuffer` or read: the first since the canvas was shown? */
  const drawsOrReads = (gl: FakeTextureGL, call: string): void => {
    if (!gl.canvasBuffer.shown) return;
    if (gl.canvasBuffer.drawBuffer === GL.NONE && antialiasedCanvas(gl)) {
      if (gl.drawFramebuffer !== null) {
        gl.errors.push(
          `${call} on a framebuffer, first thing after the canvas was shown, with the draw buffer ` +
            'of the canvas at NONE: Chrome can never draw to the canvas again',
        );
      }
      return;
    }
    gl.canvasBuffer.shown = false;
  };
  /** Put `what` into the colour buffer that is drawn to, if there is one. */
  const writeColor = (gl: FakeTextureGL, what: unknown): void => {
    const framebuffer = framebufferAt(gl, GL.DRAW_FRAMEBUFFER);
    if (framebuffer !== null) {
      const color = framebuffer.attachments.get(GL.COLOR_ATTACHMENT0);
      if (color && framebuffer.drawBuffers[0] === GL.COLOR_ATTACHMENT0) color.content = what;
    } else if (gl.drawFramebuffer === null && gl.canvasBuffer.drawBuffer === GL.BACK) {
      gl.canvasBuffer.content = what;
    }
  };
  const depthStencilOf = (gl: FakeTextureGL, point: number): FakeRenderbuffer | null => {
    const buffer = framebufferAt(gl, GL.DRAW_FRAMEBUFFER)?.attachments.get(point);
    return buffer && 'samples' in buffer ? buffer : null;
  };
  /** One `clearBuffer` call: note it, and say whether it wrote everywhere. */
  const bufferClear = (
    gl: FakeTextureGL,
    call: string,
    buffer: FakeBufferClear['buffer'],
    open: boolean,
  ): boolean => {
    if (!onlyWebGL2(gl, call) || !complete(gl, call, GL.DRAW_FRAMEBUFFER)) return false;
    drawsOrReads(gl, call);
    gl.calls.push(call);
    const written = open && !gl.enabled.has(GL.RASTERIZER_DISCARD);
    const everywhere = !gl.enabled.has(GL.SCISSOR_TEST);
    gl.bufferClears.push({ framebuffer: gl.drawFramebuffer, buffer, written, everywhere });
    return written && everywhere;
  };
  const attach = (
    gl: FakeTextureGL,
    call: string,
    target: number,
    point: number,
    buffer: FakeRenderbuffer | FakeTexture | null,
  ): void => {
    const framebuffer = framebufferAt(gl, target);
    if (framebuffer === null) {
      gl.errors.push(`INVALID_OPERATION: ${call} with no framebuffer object bound`);
      return;
    }
    if (!usable(gl, call, buffer)) return;
    const points =
      point === GL.DEPTH_STENCIL_ATTACHMENT
        ? [GL.DEPTH_ATTACHMENT, GL.STENCIL_ATTACHMENT]
        : [point];
    for (const each of points) {
      if (buffer === null) framebuffer.attachments.delete(each);
      else framebuffer.attachments.set(each, buffer);
    }
  };
  /** The state a new context has, for what the context keeps apart from textures and clears. */
  const fresh = (gl: FakeTextureGL): void => {
    gl.renderbuffer = null;
    gl.program = null;
    gl.vertexArray = null;
    gl.samplers = gl.units.map(() => null);
    gl.viewportBox = [0, 0, gl.canvas.width, gl.canvas.height];
    gl.canvasBuffer = { drawBuffer: GL.BACK, readBuffer: GL.BACK, content: null, shown: false };
  };

  // The canvas tells when its size changes, and takes listeners for the two context events. The
  // listener calls cannot be listed, so that a canvas still compares equal to its size alone.
  const listeners = new Map<string, Set<() => void>>();
  const fire = (type: string): void => {
    for (const listener of [...(listeners.get(type) ?? [])]) listener();
  };
  const size = { width: base.canvas.width, height: base.canvas.height };
  for (const side of ['width', 'height'] as const) {
    Object.defineProperty(base.canvas, side, {
      enumerable: true,
      get: () => size[side],
      set: (value: number) => {
        if (value === size[side]) return;
        size[side] = value;
        // A canvas that changes size loses its picture.
        gl.canvasBuffer.content = null;
        if (gl.canvasBuffer.drawBuffer === GL.NONE && antialiasedCanvas(gl) && !gl.lost) {
          gl.errors.push(
            'the canvas changed size with its draw buffer at NONE: Chrome can never draw to it again',
          );
        }
      },
    });
  }
  Object.defineProperties(base.canvas, {
    addEventListener: {
      value: (type: string, listener: () => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(listener);
      },
    },
    removeEventListener: {
      value: (type: string, listener: () => void) => listeners.get(type)?.delete(listener),
    },
  });

  const gl: FakeTextureGL = Object.assign(base, {
    version,
    drawFramebuffer: null as object | null,
    readFramebuffer: null as object | null,
    // Dithering is the one capability that is on in a new context.
    enabled: new Set<number>([GL.DITHER]),
    clearValues: { color: [0, 0, 0, 0], depth: 1, stencil: 0 },
    masks: { color: [true, true, true, true], depth: true, stencilFront: ALL, stencilBack: ALL },
    clears: [] as FakeClear[],
    bindFramebuffer(this: FakeTextureGL, target: number, framebuffer: object | null): void {
      if (this.lost || !usable(this, 'bindFramebuffer', framebuffer)) return;
      if (target === GL.FRAMEBUFFER) {
        this.drawFramebuffer = framebuffer;
        this.readFramebuffer = framebuffer;
      } else if (target === GL.DRAW_FRAMEBUFFER && this.version === 2) {
        this.drawFramebuffer = framebuffer;
      } else if (target === GL.READ_FRAMEBUFFER && this.version === 2) {
        this.readFramebuffer = framebuffer;
      } else {
        this.errors.push(`INVALID_ENUM: bindFramebuffer target 0x${target.toString(16)}`);
      }
    },
    enable(this: FakeTextureGL, name: number): void {
      if (capability(this, name)) this.enabled.add(name);
    },
    disable(this: FakeTextureGL, name: number): void {
      if (capability(this, name)) this.enabled.delete(name);
    },
    isEnabled(this: FakeTextureGL, name: number): boolean {
      return capability(this, name) && this.enabled.has(name);
    },
    clearColor(this: FakeTextureGL, red: number, green: number, blue: number, alpha: number): void {
      this.clearValues.color = [red, green, blue, alpha];
    },
    clearDepth(this: FakeTextureGL, depth: number): void {
      this.clearValues.depth = depth;
    },
    clearStencil(this: FakeTextureGL, stencil: number): void {
      this.clearValues.stencil = stencil;
    },
    colorMask(this: FakeTextureGL, red: boolean, green: boolean, blue: boolean, alpha: boolean) {
      this.masks.color = [red, green, blue, alpha];
    },
    depthMask(this: FakeTextureGL, flag: boolean): void {
      this.masks.depth = flag;
    },
    stencilMask(this: FakeTextureGL, mask: number): void {
      this.masks.stencilFront = mask >>> 0;
      this.masks.stencilBack = mask >>> 0;
    },
    stencilMaskSeparate(this: FakeTextureGL, face: number, mask: number): void {
      if (face !== GL.FRONT && face !== GL.BACK && face !== GL.FRONT_AND_BACK) {
        this.errors.push(`INVALID_ENUM: stencilMaskSeparate face 0x${face.toString(16)}`);
        return;
      }
      if (face !== GL.BACK) this.masks.stencilFront = mask >>> 0;
      if (face !== GL.FRONT) this.masks.stencilBack = mask >>> 0;
    },
    clear(this: FakeTextureGL, bits: number): void {
      if (this.lost || !complete(this, 'clear', GL.DRAW_FRAMEBUFFER)) return;
      this.calls.push('clear');
      // With rasterizer discard on, a clear does nothing at all.
      const discarded = this.enabled.has(GL.RASTERIZER_DISCARD);
      const { color, depth, stencil } = this.clearValues;
      const masks = this.masks;
      if (
        !discarded &&
        (bits & GL.COLOR_BUFFER_BIT) !== 0 &&
        masks.color.every(Boolean) &&
        !this.enabled.has(GL.SCISSOR_TEST)
      ) {
        writeColor(this, color.every((value) => value === 0) ? 'transparent black' : [...color]);
      }
      this.clears.push({
        canvas: this.drawFramebuffer === null,
        color:
          !discarded && (bits & GL.COLOR_BUFFER_BIT) !== 0 && masks.color.every(Boolean)
            ? [...color]
            : null,
        depth: !discarded && (bits & GL.DEPTH_BUFFER_BIT) !== 0 && masks.depth ? depth : null,
        // A clear writes stencil through the front mask; the buffer has eight bits.
        stencil:
          !discarded && (bits & GL.STENCIL_BUFFER_BIT) !== 0 && (masks.stencilFront & 0xff) === 0xff
            ? stencil
            : null,
        everywhere: !this.enabled.has(GL.SCISSOR_TEST),
      });
    },
    framebuffers: [] as FakeFramebuffer[],
    renderbuffers: [] as FakeRenderbuffer[],
    renderbuffer: null as FakeRenderbuffer | null,
    program: null as FakeProgram | null,
    vertexArray: null as object | null,
    samplers: units.map(() => null) as (object | null)[],
    viewportBox: [0, 0, width, height],
    canvasBuffer: {
      drawBuffer: GL.BACK as number,
      readBuffer: GL.BACK as number,
      content: null as unknown,
      shown: false,
    },
    limits: { samples: 4, size: 8192 },
    outOfMemory: false,
    bufferClears: [] as FakeBufferClear[],
    blits: [] as FakeBlit[],
    draws: [] as FakeDraw[],
    paint(this: FakeTextureGL, what: unknown): void {
      if (this.lost || !complete(this, 'a draw', GL.DRAW_FRAMEBUFFER)) return;
      drawsOrReads(this, 'a draw');
      if (!this.enabled.has(GL.RASTERIZER_DISCARD)) writeColor(this, what);
    },
    show(this: FakeTextureGL): void {
      this.canvasBuffer.shown = true;
    },
    canvasPicture(this: FakeTextureGL): unknown {
      if (this.lost) return null;
      if (this.canvasBuffer.readBuffer === GL.NONE && antialiasedCanvas(this)) {
        this.errors.push(
          'INVALID_OPERATION: the browser copies a canvas whose read buffer is NONE: nothing is copied',
        );
        return null;
      }
      return this.canvasBuffer.content;
    },
    lose(this: FakeTextureGL): void {
      this.lost = true;
      fire('webglcontextlost');
    },
    restore(this: FakeTextureGL): void {
      this.lost = false;
      generation++;
      this.drawFramebuffer = null;
      this.readFramebuffer = null;
      this.enabled = new Set([GL.DITHER]);
      this.clearValues = { color: [0, 0, 0, 0], depth: 1, stencil: 0 };
      this.masks = {
        color: [true, true, true, true],
        depth: true,
        stencilFront: ALL,
        stencilBack: ALL,
      };
      this.activeUnit = 0;
      for (const unit of this.units) Object.assign(unit, { texture2D: null, texture2DArray: null });
      this.unpackBuffer = null;
      fresh(this);
      fire('webglcontextrestored');
    },
    createFramebuffer(this: FakeTextureGL): FakeFramebuffer | null {
      if (this.lost || this.outOfMemory) return null;
      const framebuffer: FakeFramebuffer = make({
        attachments: new Map(),
        drawBuffers: allDrawBuffers([GL.COLOR_ATTACHMENT0]),
        readBuffer: GL.COLOR_ATTACHMENT0,
        deleted: false,
      });
      this.framebuffers.push(framebuffer);
      return framebuffer;
    },
    deleteFramebuffer(this: FakeTextureGL, framebuffer: FakeFramebuffer | null): void {
      if (this.lost || framebuffer === null) return;
      framebuffer.deleted = true;
      if (this.drawFramebuffer === framebuffer) this.drawFramebuffer = null;
      if (this.readFramebuffer === framebuffer) this.readFramebuffer = null;
    },
    framebufferRenderbuffer(
      this: FakeTextureGL,
      target: number,
      attachment: number,
      _renderbufferTarget: number,
      renderbuffer: FakeRenderbuffer | null,
    ): void {
      if (!this.lost) attach(this, 'framebufferRenderbuffer', target, attachment, renderbuffer);
    },
    framebufferTexture2D(
      this: FakeTextureGL,
      target: number,
      attachment: number,
      _textureTarget: number,
      texture: FakeTexture | null,
      _level: number,
    ): void {
      if (!this.lost) attach(this, 'framebufferTexture2D', target, attachment, texture);
    },
    checkFramebufferStatus(this: FakeTextureGL, target: number): number {
      if (this.lost) return 0;
      const framebuffer = framebufferAt(this, target);
      return framebuffer === null ? GL.FRAMEBUFFER_COMPLETE : statusOf(framebuffer);
    },
    drawBuffers(this: FakeTextureGL, buffers: number[]): void {
      if (this.lost || !onlyWebGL2(this, 'drawBuffers')) return;
      const framebuffer = framebufferAt(this, GL.DRAW_FRAMEBUFFER);
      if (framebuffer !== null) {
        // Buffers that are not named draw nowhere.
        framebuffer.drawBuffers = allDrawBuffers(buffers);
      } else if (this.drawFramebuffer === null) {
        if (buffers.length !== 1 || (buffers[0] !== GL.BACK && buffers[0] !== GL.NONE)) {
          this.errors.push('INVALID_OPERATION: drawBuffers of the canvas takes BACK or NONE');
        } else {
          this.canvasBuffer.drawBuffer = buffers[0];
        }
      }
    },
    readBuffer(this: FakeTextureGL, source: number): void {
      if (this.lost || !onlyWebGL2(this, 'readBuffer')) return;
      const framebuffer = framebufferAt(this, GL.READ_FRAMEBUFFER);
      if (framebuffer !== null) framebuffer.readBuffer = source;
      else if (this.readFramebuffer === null) this.canvasBuffer.readBuffer = source;
    },
    createRenderbuffer(this: FakeTextureGL): FakeRenderbuffer | null {
      if (this.lost || this.outOfMemory) return null;
      const renderbuffer: FakeRenderbuffer = make({
        format: null,
        width: 0,
        height: 0,
        samples: 0,
        content: null,
        depth: null,
        stencil: null,
        deleted: false,
      });
      this.renderbuffers.push(renderbuffer);
      return renderbuffer;
    },
    deleteRenderbuffer(this: FakeTextureGL, renderbuffer: FakeRenderbuffer | null): void {
      if (this.lost || renderbuffer === null) return;
      renderbuffer.deleted = true;
      if (this.renderbuffer === renderbuffer) this.renderbuffer = null;
    },
    bindRenderbuffer(this: FakeTextureGL, _target: number, renderbuffer: FakeRenderbuffer | null) {
      if (this.lost || !usable(this, 'bindRenderbuffer', renderbuffer)) return;
      if (renderbuffer?.deleted) {
        this.errors.push('INVALID_OPERATION: bindRenderbuffer with a deleted renderbuffer');
        return;
      }
      this.renderbuffer = renderbuffer;
    },
    renderbufferStorage(
      this: FakeTextureGL,
      _target: number,
      format: number,
      w: number,
      h: number,
    ) {
      if (this.lost) return;
      if (this.renderbuffer === null) {
        this.errors.push('INVALID_OPERATION: renderbufferStorage with no renderbuffer bound');
      } else if (w > this.limits.size || h > this.limits.size) {
        this.errors.push('INVALID_VALUE: renderbufferStorage larger than MAX_RENDERBUFFER_SIZE');
      } else {
        // New storage holds nothing that can be counted on.
        Object.assign(this.renderbuffer, { format, width: w, height: h, samples: 0 });
        Object.assign(this.renderbuffer, { content: null, depth: null, stencil: null });
      }
    },
    renderbufferStorageMultisample(
      this: FakeTextureGL,
      target: number,
      samples: number,
      format: number,
      w: number,
      h: number,
    ): void {
      if (this.lost || !onlyWebGL2(this, 'renderbufferStorageMultisample')) return;
      if (samples > this.limits.samples) {
        this.errors.push('INVALID_OPERATION: more samples than MAX_SAMPLES');
        return;
      }
      this.renderbufferStorage(target, format, w, h);
      if (this.renderbuffer !== null && this.renderbuffer.format === format) {
        this.renderbuffer.samples = samples;
      }
    },
    texStorage2D(
      this: FakeTextureGL,
      target: number,
      _levels: number,
      format: number,
      w: number,
      h: number,
    ) {
      if (this.lost || !onlyWebGL2(this, 'texStorage2D')) return;
      this.calls.push('texStorage2D');
      const texture = bound(this, target);
      if (texture === null) {
        this.errors.push('INVALID_OPERATION: texStorage2D with no texture bound');
      } else if (texture.immutable) {
        this.errors.push('INVALID_OPERATION: texStorage2D on a texture that has storage already');
      } else if (w > this.limits.size || h > this.limits.size) {
        this.errors.push('INVALID_VALUE: texStorage2D larger than MAX_TEXTURE_SIZE');
      } else {
        Object.assign(texture, { internalFormat: format, width: w, height: h, layers: 1 });
        Object.assign(texture, { immutable: true, content: null });
      }
    },
    createShader(this: FakeTextureGL, type: number) {
      return this.lost ? null : { type, source: '', compiled: false };
    },
    shaderSource(this: FakeTextureGL, shader: { source: string }, source: string): void {
      shader.source = source;
    },
    compileShader(this: FakeTextureGL, shader: { source: string; compiled: boolean }): void {
      shader.compiled = /void\s+main\s*\(/.test(shader.source);
    },
    deleteShader(): void {},
    createProgram(this: FakeTextureGL): FakeProgram | null {
      if (this.lost || this.outOfMemory) return null;
      return make({
        shaders: [],
        linked: false,
        uniforms: new Map<string, number>(),
        deleted: false,
      });
    },
    attachShader(
      this: FakeTextureGL,
      program: FakeProgram,
      shader: { type: number; source: string; compiled: boolean },
    ): void {
      program.shaders.push(shader);
    },
    linkProgram(this: FakeTextureGL, program: FakeProgram): void {
      if (this.lost) return;
      const compiled = (type: number) =>
        program.shaders.some((shader) => shader.type === type && shader.compiled);
      program.linked = compiled(GL.VERTEX_SHADER) && compiled(GL.FRAGMENT_SHADER);
    },
    getProgramParameter(this: FakeTextureGL, program: FakeProgram, name: number): unknown {
      if (this.lost) return null;
      return name === GL.LINK_STATUS ? program.linked : null;
    },
    getProgramInfoLog(): string {
      return '';
    },
    getUniformLocation(this: FakeTextureGL, program: FakeProgram, name: string): object | null {
      if (this.lost || !program.linked) return null;
      const declared = new RegExp(`uniform\\s[^;]*\\b${name}\\s*;`);
      return program.shaders.some((shader) => declared.test(shader.source))
        ? { program, name }
        : null;
    },
    useProgram(this: FakeTextureGL, program: FakeProgram | null): void {
      if (this.lost || !usable(this, 'useProgram', program)) return;
      if (program !== null && (!program.linked || program.deleted)) {
        this.errors.push('INVALID_OPERATION: useProgram with a program that is not linked');
        return;
      }
      this.program = program;
    },
    deleteProgram(this: FakeTextureGL, program: FakeProgram | null): void {
      if (this.lost || program === null) return;
      program.deleted = true;
      if (this.program === program) this.program = null;
    },
    uniform1i(this: FakeTextureGL, location: object | null, value: number): void {
      if (this.lost || location === null) return;
      const { program, name } = location as { program: FakeProgram; name: string };
      if (program !== this.program) {
        this.errors.push('INVALID_OPERATION: uniform1i for a program that is not in use');
        return;
      }
      program.uniforms.set(name, value);
    },
    createVertexArray(this: FakeTextureGL): object | null {
      if (this.lost || this.outOfMemory || !onlyWebGL2(this, 'createVertexArray')) return null;
      return make({ vertexArray: true });
    },
    bindVertexArray(this: FakeTextureGL, vertexArray: object | null): void {
      if (this.lost || !onlyWebGL2(this, 'bindVertexArray')) return;
      if (usable(this, 'bindVertexArray', vertexArray)) this.vertexArray = vertexArray;
    },
    deleteVertexArray(this: FakeTextureGL, vertexArray: object | null): void {
      if (!this.lost && this.vertexArray === vertexArray) this.vertexArray = null;
    },
    bindSampler(this: FakeTextureGL, unit: number, sampler: object | null): void {
      if (this.lost || !onlyWebGL2(this, 'bindSampler')) return;
      this.samplers[unit] = sampler;
    },
    viewport(this: FakeTextureGL, x: number, y: number, w: number, h: number): void {
      if (!this.lost) this.viewportBox = [x, y, w, h];
    },
    clearBufferfv(this: FakeTextureGL, buffer: number, _index: number, values: ArrayLike<number>) {
      if (this.lost) return;
      if (buffer === GL.COLOR) {
        const open = this.masks.color.every(Boolean);
        if (bufferClear(this, 'clearBufferfv', 'color', open)) {
          const color = Array.from(values);
          writeColor(this, color.every((value) => value === 0) ? 'transparent black' : color);
        }
      } else if (buffer === GL.DEPTH) {
        if (bufferClear(this, 'clearBufferfv', 'depth', this.masks.depth)) {
          const depth = depthStencilOf(this, GL.DEPTH_ATTACHMENT);
          if (depth) depth.depth = values[0];
        }
      } else {
        this.errors.push(`INVALID_ENUM: clearBufferfv buffer 0x${buffer.toString(16)}`);
      }
    },
    clearBufferiv(this: FakeTextureGL, buffer: number, _index: number, values: ArrayLike<number>) {
      if (this.lost) return;
      if (buffer !== GL.STENCIL) {
        this.errors.push(`clearBufferiv buffer 0x${buffer.toString(16)} is not modelled`);
        return;
      }
      // A clear writes stencil through the front mask; the buffer has eight bits.
      const open = (this.masks.stencilFront & 0xff) === 0xff;
      if (bufferClear(this, 'clearBufferiv', 'stencil', open)) {
        const stencil = depthStencilOf(this, GL.STENCIL_ATTACHMENT);
        if (stencil) stencil.stencil = values[0];
      }
    },
    clearBufferfi(
      this: FakeTextureGL,
      buffer: number,
      _index: number,
      depth: number,
      stencil: number,
    ) {
      if (this.lost) return;
      if (buffer !== GL.DEPTH_STENCIL) {
        this.errors.push(`INVALID_ENUM: clearBufferfi buffer 0x${buffer.toString(16)}`);
        return;
      }
      const open = this.masks.depth && (this.masks.stencilFront & 0xff) === 0xff;
      if (bufferClear(this, 'clearBufferfi', 'depth and stencil', open)) {
        const depthBuffer = depthStencilOf(this, GL.DEPTH_ATTACHMENT);
        const stencilBuffer = depthStencilOf(this, GL.STENCIL_ATTACHMENT);
        if (depthBuffer) depthBuffer.depth = depth;
        if (stencilBuffer) stencilBuffer.stencil = stencil;
      }
    },
    blitFramebuffer(
      this: FakeTextureGL,
      sx0: number,
      sy0: number,
      sx1: number,
      sy1: number,
      dx0: number,
      dy0: number,
      dx1: number,
      dy1: number,
      mask: number,
      _filter: number,
    ): void {
      if (this.lost || !onlyWebGL2(this, 'blitFramebuffer')) return;
      if (
        !complete(this, 'blitFramebuffer', GL.READ_FRAMEBUFFER) ||
        !complete(this, 'blitFramebuffer', GL.DRAW_FRAMEBUFFER)
      ) {
        return;
      }
      this.calls.push('blitFramebuffer');
      const from = framebufferAt(this, GL.READ_FRAMEBUFFER);
      const to = framebufferAt(this, GL.DRAW_FRAMEBUFFER);
      const source = from?.attachments.get(GL.COLOR_ATTACHMENT0);
      const target = to?.attachments.get(GL.COLOR_ATTACHMENT0);
      if ((mask & GL.COLOR_BUFFER_BIT) === 0 || !source) return;
      if (from!.readBuffer === GL.NONE) {
        this.errors.push('INVALID_OPERATION: blitFramebuffer from a framebuffer that reads NONE');
        return;
      }
      // A canvas that is antialiased has a multisampled drawing buffer.
      const intoSamples =
        this.drawFramebuffer === null
          ? this.attributes?.antialias !== false
          : target !== undefined && (storageOf(target)?.samples ?? 0) > 0;
      if (intoSamples) {
        this.errors.push('INVALID_OPERATION: blitFramebuffer into a multisampled buffer');
        return;
      }
      const samples = storageOf(source)?.samples ?? 0;
      if (samples > 0 && (sx1 - sx0 !== dx1 - dx0 || sy1 - sy0 !== dy1 - dy0)) {
        this.errors.push('INVALID_OPERATION: blitFramebuffer scales a multisampled buffer');
        return;
      }
      if (this.enabled.has(GL.SCISSOR_TEST)) {
        this.errors.push('blitFramebuffer with the scissor test on: not every pixel is copied');
      }
      this.blits.push({
        from: this.readFramebuffer,
        to: this.drawFramebuffer,
        source: [sx0, sy0, sx1, sy1],
        destination: [dx0, dy0, dx1, dy1],
      });
      writeColor(this, source.content);
    },
    drawArrays(this: FakeTextureGL, _mode: number, _first: number, count: number): void {
      if (this.lost || !complete(this, 'drawArrays', GL.DRAW_FRAMEBUFFER)) return;
      const program = this.program;
      if (program === null) {
        this.errors.push('INVALID_OPERATION: drawArrays with no program in use');
        return;
      }
      drawsOrReads(this, 'drawArrays');
      this.calls.push('drawArrays');
      // This is a draw that means to write every pixel of the viewport as its shader says, as
      // code does that copies a picture: whatever would keep it from that is a mistake.
      for (const capability of [...IN_THE_WAY_OF_A_DRAW, GL.SCISSOR_TEST, GL.RASTERIZER_DISCARD]) {
        if (this.enabled.has(capability)) {
          this.errors.push(
            `drawArrays with capability 0x${capability.toString(16)} on: not every pixel is written`,
          );
        }
      }
      if (!this.masks.color.every(Boolean)) {
        this.errors.push('drawArrays with a colour channel masked: not every channel is written');
      }
      const textures: Record<string, unknown> = {};
      const fragment = program.shaders.find((shader) => shader.type === GL.FRAGMENT_SHADER);
      for (const match of fragment?.source.matchAll(/uniform\s[^;]*\bsampler2D\s+(\w+)\s*;/g) ??
        []) {
        const name = match[1];
        const unit = program.uniforms.get(name) ?? 0;
        const texture = this.units[unit]?.texture2D ?? null;
        if (this.samplers[unit] !== null) {
          this.errors.push(`drawArrays reads texture unit ${unit} through a sampler object`);
        }
        const filter = texture?.parameters.get(GL.TEXTURE_MIN_FILTER) ?? GL.NEAREST_MIPMAP_LINEAR;
        if (texture === null || texture.internalFormat === null) {
          this.errors.push(
            `drawArrays reads texture unit ${unit}, which has no texture with an image`,
          );
        } else if (filter !== GL.NEAREST && filter !== GL.LINEAR) {
          this.errors.push(
            'drawArrays reads a texture that needs mipmaps it has not got: black is read',
          );
        }
        textures[name] = texture?.content ?? null;
      }
      const draw: FakeDraw = {
        framebuffer: this.drawFramebuffer,
        viewport: [...this.viewportBox],
        count,
        uniforms: Object.fromEntries(program.uniforms),
        textures,
      };
      this.draws.push(draw);
      if (!this.enabled.has(GL.RASTERIZER_DISCARD)) {
        writeColor(this, { viewport: draw.viewport, uniforms: draw.uniforms, textures });
      }
    },
    activeUnit: 0,
    units,
    pixelStore,
    unpackBuffer: null as object | null,
    textures: [] as FakeTexture[],
    errors: [] as string[],
    calls: [] as string[],
    createTexture(this: FakeTextureGL): FakeTexture | null {
      if (this.lost) return null;
      this.calls.push('createTexture');
      const texture: FakeTexture = make({
        target: null,
        parameters: new Map(),
        internalFormat: null,
        format: null,
        type: null,
        width: 0,
        height: 0,
        layers: 0,
        pixels: null,
        deleted: false,
      });
      this.textures.push(texture);
      return texture;
    },
    deleteTexture(this: FakeTextureGL, texture: FakeTexture | null): void {
      if (texture === null) return;
      this.calls.push('deleteTexture');
      texture.deleted = true;
      for (const unit of this.units) {
        if (unit.texture2D === texture) unit.texture2D = null;
        if (unit.texture2DArray === texture) unit.texture2DArray = null;
      }
    },
    isTexture(this: FakeTextureGL, texture: unknown): boolean {
      const known = this.textures.find((entry) => entry === texture);
      return known !== undefined && !known.deleted && known.target !== null && !this.lost;
    },
    activeTexture(this: FakeTextureGL, unit: number): void {
      this.activeUnit = unit - GL.TEXTURE0;
    },
    bindTexture(this: FakeTextureGL, target: number, texture: FakeTexture | null): void {
      if (this.lost || !usable(this, 'bindTexture', texture)) return;
      if (texture !== null) {
        if (texture.deleted) {
          this.errors.push('INVALID_OPERATION: bindTexture with a deleted texture');
          return;
        }
        if (texture.target !== null && texture.target !== target) {
          this.errors.push('INVALID_OPERATION: bindTexture to a different target than before');
          return;
        }
      }
      const unit = this.units[this.activeUnit];
      if (target === GL.TEXTURE_2D) unit.texture2D = texture;
      else if (target === GL.TEXTURE_2D_ARRAY && this.version === 2) unit.texture2DArray = texture;
      else {
        this.errors.push(`INVALID_ENUM: bindTexture target 0x${target.toString(16)}`);
        return;
      }
      if (texture !== null) texture.target = target;
    },
    texParameteri(this: FakeTextureGL, target: number, name: number, value: number): void {
      const texture = bound(this, target);
      if (texture === null)
        this.errors.push('INVALID_OPERATION: texParameteri with no texture bound');
      else texture.parameters.set(name, value);
    },
    pixelStorei(this: FakeTextureGL, name: number, value: number | boolean): void {
      if (!this.pixelStore.has(name)) {
        this.errors.push(`INVALID_ENUM: pixelStorei 0x${name.toString(16)}`);
        return;
      }
      this.pixelStore.set(name, value);
    },
    getParameter(this: FakeTextureGL, name: number): unknown {
      if (this.lost) return null;
      const unit = this.units[this.activeUnit];
      if (name === GL.TEXTURE_BINDING_2D) return unit.texture2D;
      if (name === GL.ACTIVE_TEXTURE) return GL.TEXTURE0 + this.activeUnit;
      if (this.version === 2) {
        if (name === GL.TEXTURE_BINDING_2D_ARRAY) return unit.texture2DArray;
        if (name === GL.PIXEL_UNPACK_BUFFER_BINDING) return this.unpackBuffer;
      }
      if (this.pixelStore.has(name)) return this.pixelStore.get(name);
      // FRAMEBUFFER_BINDING is also the name of WebGL 2's DRAW_FRAMEBUFFER_BINDING.
      if (name === GL.FRAMEBUFFER_BINDING) return this.drawFramebuffer;
      if (name === GL.READ_FRAMEBUFFER_BINDING && this.version === 2) return this.readFramebuffer;
      if (name === GL.COLOR_CLEAR_VALUE) return new Float32Array(this.clearValues.color);
      if (name === GL.DEPTH_CLEAR_VALUE) return this.clearValues.depth;
      if (name === GL.STENCIL_CLEAR_VALUE) return this.clearValues.stencil;
      if (name === GL.COLOR_WRITEMASK) return [...this.masks.color];
      if (name === GL.DEPTH_WRITEMASK) return this.masks.depth;
      if (name === GL.STENCIL_WRITEMASK) return this.masks.stencilFront;
      if (name === GL.STENCIL_BACK_WRITEMASK) return this.masks.stencilBack;
      if (name === GL.VIEWPORT) return new Int32Array(this.viewportBox);
      if (name === GL.CURRENT_PROGRAM) return this.program;
      if (name === GL.RENDERBUFFER_BINDING) return this.renderbuffer;
      if (name === GL.MAX_RENDERBUFFER_SIZE || name === GL.MAX_TEXTURE_SIZE)
        return this.limits.size;
      if (this.version === 2) {
        if (name === GL.VERTEX_ARRAY_BINDING) return this.vertexArray;
        if (name === GL.SAMPLER_BINDING) return this.samplers[this.activeUnit];
        if (name === GL.MAX_SAMPLES) return this.limits.samples;
        if (name === GL.MAX_DRAW_BUFFERS) return MAX_DRAW_BUFFERS;
        if (name >= GL.DRAW_BUFFER0 && name < GL.DRAW_BUFFER0 + MAX_DRAW_BUFFERS) {
          const index = name - GL.DRAW_BUFFER0;
          const framebuffer = framebufferAt(this, GL.DRAW_FRAMEBUFFER);
          if (framebuffer !== null) return framebuffer.drawBuffers[index] ?? GL.NONE;
          if (this.drawFramebuffer !== null) return index === 0 ? GL.COLOR_ATTACHMENT0 : GL.NONE;
          return index === 0 ? this.canvasBuffer.drawBuffer : GL.NONE;
        }
        if (name === GL.READ_BUFFER) {
          const framebuffer = framebufferAt(this, GL.READ_FRAMEBUFFER);
          if (framebuffer !== null) return framebuffer.readBuffer;
          return this.readFramebuffer !== null
            ? GL.COLOR_ATTACHMENT0
            : this.canvasBuffer.readBuffer;
        }
      }
      this.errors.push(`INVALID_ENUM: getParameter 0x${name.toString(16)}`);
      return null;
    },
    bindBuffer(this: FakeTextureGL, target: number, buffer: object | null): void {
      if (target === GL.PIXEL_UNPACK_BUFFER && this.version === 2) this.unpackBuffer = buffer;
      else this.errors.push(`bindBuffer target 0x${target.toString(16)} is not modelled`);
    },
    texImage2D(
      this: FakeTextureGL,
      target: number,
      level: number,
      internalFormat: number,
      width: number,
      height: number,
      _border: number,
      format: number,
      type: number,
      pixels: ArrayBufferView | null,
    ): void {
      image(
        this,
        'texImage2D',
        target,
        level,
        internalFormat,
        width,
        height,
        1,
        format,
        type,
        pixels,
      );
    },
    texSubImage2D(
      this: FakeTextureGL,
      target: number,
      level: number,
      x: number,
      y: number,
      width: number,
      height: number,
      format: number,
      type: number,
      pixels: ArrayBufferView,
    ): void {
      subImage(
        this,
        'texSubImage2D',
        target,
        level,
        x,
        y,
        0,
        width,
        height,
        1,
        format,
        type,
        pixels,
      );
    },
  });

  if (version === 2) {
    gl.texImage3D = function (
      this: FakeTextureGL,
      target,
      level,
      internalFormat,
      width,
      height,
      depth,
      _border,
      format,
      type,
      pixels,
    ): void {
      image(
        this,
        'texImage3D',
        target,
        level,
        internalFormat,
        width,
        height,
        depth,
        format,
        type,
        pixels,
      );
    };
    gl.texSubImage3D = function (
      this: FakeTextureGL,
      target,
      level,
      x,
      y,
      z,
      width,
      height,
      depth,
      format,
      type,
      pixels,
    ): void {
      subImage(
        this,
        'texSubImage3D',
        target,
        level,
        x,
        y,
        z,
        width,
        height,
        depth,
        format,
        type,
        pixels,
      );
    };
  }
  return gl;
}

/**
 * Everything about a fake context that code borrowing it must put back: the active unit, what is
 * bound to every unit, the pixel-store parameters and the unpack buffer. Compare two of these
 * with `toEqual`.
 */
export function textureState(gl: FakeTextureGL): unknown {
  return {
    activeUnit: gl.activeUnit,
    units: gl.units.map((unit) => ({
      texture2D: unit.texture2D === null ? -1 : gl.textures.indexOf(unit.texture2D),
      texture2DArray: unit.texture2DArray === null ? -1 : gl.textures.indexOf(unit.texture2DArray),
    })),
    pixelStore: [...gl.pixelStore.entries()],
    unpackBuffer: gl.unpackBuffer,
  };
}

/**
 * Everything about a fake context that decides what a clear does, which code that clears on the
 * page's behalf must put back. Compare two of these with `toEqual`.
 */
export function clearState(gl: FakeTextureGL): unknown {
  return {
    drawFramebuffer: gl.drawFramebuffer,
    readFramebuffer: gl.readFramebuffer,
    enabled: [...gl.enabled].sort(),
    clearValues: { ...gl.clearValues, color: [...gl.clearValues.color] },
    masks: { ...gl.masks, color: [...gl.masks.color] },
  };
}

/**
 * Everything about a fake context that code keeping a framebuffer of its own in it can disturb,
 * and must put back: what `textureState` and `clearState` hold, the program, the vertex array,
 * the renderbuffer and the samplers that are bound, the viewport, and what the canvas and each
 * framebuffer object draw to and read from. Compare two of these with `toEqual`.
 */
export function drawState(gl: FakeTextureGL): unknown {
  return {
    textures: textureState(gl),
    clear: clearState(gl),
    program: gl.program,
    vertexArray: gl.vertexArray,
    renderbuffer: gl.renderbuffer,
    samplers: [...gl.samplers],
    viewport: [...gl.viewportBox],
    canvas: { drawBuffer: gl.canvasBuffer.drawBuffer, readBuffer: gl.canvasBuffer.readBuffer },
    framebuffers: gl.framebuffers.map((framebuffer) => ({
      drawBuffers: [...framebuffer.drawBuffers],
      readBuffer: framebuffer.readBuffer,
    })),
  };
}
