/**
 * A stand-in for a WebGL context that remembers its state, for tests of code that borrows a page's
 * context (to upload a texture, to clear the drawing buffer) and must leave it as it found it.
 *
 * It models only what such code touches: the active texture unit, the textures bound to it, the
 * pixel-store parameters, the pixel unpack buffer and the contents of textures; and for clearing,
 * the bound framebuffer, the clear values, the write masks, the scissor test and rasterizer
 * discard. Where a real context would raise an error or read the pixels differently from how they
 * were written, it adds a line to `errors` or alters the stored values the same way, so that a
 * test sees the mistake.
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
 * A fake WebGL context with texture and clear state. `version` 1 has no 3D texture calls, no
 * separate framebuffer for reading and no rasterizer discard.
 */
export interface FakeTextureGL extends FakeGL {
  version: 1 | 2;
  /** The framebuffer drawn to (`FRAMEBUFFER`, or `DRAW_FRAMEBUFFER` in WebGL 2); null: the canvas. */
  drawFramebuffer: object | null;
  /** WebGL 2: the framebuffer read from. */
  readFramebuffer: object | null;
  /** The capabilities that are enabled, by name. Only those that affect a clear are modelled. */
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

const WEBGL2_PIXEL_STORE: readonly number[] = [
  GL.UNPACK_ROW_LENGTH,
  GL.UNPACK_SKIP_ROWS,
  GL.UNPACK_SKIP_PIXELS,
  GL.UNPACK_SKIP_IMAGES,
  GL.UNPACK_IMAGE_HEIGHT,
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
    if (name === GL.SCISSOR_TEST) return true;
    if (name === GL.RASTERIZER_DISCARD && gl.version === 2) return true;
    gl.errors.push(`capability 0x${name.toString(16)} is not modelled`);
    return false;
  };

  const gl: FakeTextureGL = Object.assign(base, {
    version,
    drawFramebuffer: null as object | null,
    readFramebuffer: null as object | null,
    enabled: new Set<number>(),
    clearValues: { color: [0, 0, 0, 0], depth: 1, stencil: 0 },
    masks: { color: [true, true, true, true], depth: true, stencilFront: ALL, stencilBack: ALL },
    clears: [] as FakeClear[],
    bindFramebuffer(this: FakeTextureGL, target: number, framebuffer: object | null): void {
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
      this.calls.push('clear');
      // With rasterizer discard on, a clear does nothing at all.
      const discarded = this.enabled.has(GL.RASTERIZER_DISCARD);
      const { color, depth, stencil } = this.clearValues;
      const masks = this.masks;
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
      const texture: FakeTexture = {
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
      };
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
