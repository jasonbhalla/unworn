/**
 * `XRWebGLBinding` and `XRWebGLDepthInformation`: depth as a texture, for pages that read it in a
 * shader (WebXR Depth Sensing Module, usage `'gpu-optimized'`).
 *
 * `XRWebGLBinding` is defined by the WebXR Layers API, which is not implemented here: this class
 * has that API's constructor and, of its methods, only the one the depth module adds to it. It has
 * no `createProjectionLayer`, which is how libraries tell that layers cannot be used.
 *
 * A browser hands the page a texture that lives in the compositor. The emulated device has only
 * numbers, so the binding creates an ordinary texture in the page's own WebGL context and fills
 * it once per frame. Filling a texture means binding it and setting pixel-store parameters; all
 * of that is put back before the call returns, so a renderer that caches WebGL state is not
 * misled.
 */

import { m4 } from '../math/index.js';
import {
  XRDepthInformation,
  bottomUpBufferTransform,
  checkDepthAccess,
  depthGeometry,
  prepareDepth,
  readingsAsFloat32,
  readingsAsUint16,
  topDownBufferTransform,
} from './depth.js';
import type { DepthInformationState } from './depth.js';
import { CONSTRUCT, STATE, defineInterface, domError, requireArguments } from './internal.js';
import type { ConstructKey } from './internal.js';
import { isWebGL2, isXRCompatible, sessionStateOf } from './layer.js';
import type { XRWebGLContextLike } from './layer.js';
import { XRView } from './pose.js';
import type { XRSession } from './session.js';
import type { FrameState, PreparedDepth, SessionState } from './state.js';

// WebGL constants, by the names the WebGL 1 and 2 specifications give them. Each is typed by its
// declaration in TypeScript's DOM library, so that a wrong number does not compile.
type GL = WebGL2RenderingContext;
const TEXTURE_2D: GL['TEXTURE_2D'] = 0x0de1;
const TEXTURE_2D_ARRAY: GL['TEXTURE_2D_ARRAY'] = 0x8c1a;
const TEXTURE_BINDING_2D: GL['TEXTURE_BINDING_2D'] = 0x8069;
const TEXTURE_BINDING_2D_ARRAY: GL['TEXTURE_BINDING_2D_ARRAY'] = 0x8c1d;
const TEXTURE_MAG_FILTER: GL['TEXTURE_MAG_FILTER'] = 0x2800;
const TEXTURE_MIN_FILTER: GL['TEXTURE_MIN_FILTER'] = 0x2801;
const TEXTURE_WRAP_S: GL['TEXTURE_WRAP_S'] = 0x2802;
const TEXTURE_WRAP_T: GL['TEXTURE_WRAP_T'] = 0x2803;
const NEAREST: GL['NEAREST'] = 0x2600;
const CLAMP_TO_EDGE: GL['CLAMP_TO_EDGE'] = 0x812f;
const LUMINANCE_ALPHA: GL['LUMINANCE_ALPHA'] = 0x190a;
const RED: GL['RED'] = 0x1903;
const RED_INTEGER: GL['RED_INTEGER'] = 0x8d94;
const R32F: GL['R32F'] = 0x822e;
const R16UI: GL['R16UI'] = 0x8234;
const UNSIGNED_BYTE: GL['UNSIGNED_BYTE'] = 0x1401;
const UNSIGNED_SHORT: GL['UNSIGNED_SHORT'] = 0x1403;
const FLOAT: GL['FLOAT'] = 0x1406;
const UNPACK_ALIGNMENT: GL['UNPACK_ALIGNMENT'] = 0x0cf5;
const UNPACK_FLIP_Y_WEBGL: GL['UNPACK_FLIP_Y_WEBGL'] = 0x9240;
const UNPACK_PREMULTIPLY_ALPHA_WEBGL: GL['UNPACK_PREMULTIPLY_ALPHA_WEBGL'] = 0x9241;
const UNPACK_ROW_LENGTH: GL['UNPACK_ROW_LENGTH'] = 0x0cf2;
const UNPACK_SKIP_ROWS: GL['UNPACK_SKIP_ROWS'] = 0x0cf3;
const UNPACK_SKIP_PIXELS: GL['UNPACK_SKIP_PIXELS'] = 0x0cf4;
const UNPACK_SKIP_IMAGES: GL['UNPACK_SKIP_IMAGES'] = 0x806d;
const UNPACK_IMAGE_HEIGHT: GL['UNPACK_IMAGE_HEIGHT'] = 0x806e;
const PIXEL_UNPACK_BUFFER: GL['PIXEL_UNPACK_BUFFER'] = 0x88ec;
const PIXEL_UNPACK_BUFFER_BINDING: GL['PIXEL_UNPACK_BUFFER_BINDING'] = 0x88ef;

/**
 * The WebGL calls the binding makes. A `WebGLRenderingContext` has all but the last two, which
 * are WebGL 2's.
 */
interface DepthGL {
  isContextLost?(): boolean;
  createTexture(): WebGLTexture | null;
  isTexture(texture: WebGLTexture | null): boolean;
  bindTexture(target: number, texture: WebGLTexture | null): void;
  texParameteri(target: number, name: number, value: number): void;
  pixelStorei(name: number, value: number | boolean): void;
  getParameter(name: number): unknown;
  bindBuffer(target: number, buffer: unknown): void;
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

/** How a depth texture is laid out (WebXR Layers API, "XRTextureType"). */
export type XRTextureType = 'texture' | 'texture-array';

interface WebGLDepthState extends DepthInformationState {
  texture: WebGLTexture;
  textureType: XRTextureType;
  imageIndex: number | null;
}

/**
 * Depth for reading in a shader (Depth Sensing Module, "XRWebGLDepthInformation"), from
 * `XRWebGLBinding.getDepthInformation()`.
 */
export class XRWebGLDepthInformation extends XRDepthInformation {
  /** @internal */
  declare readonly [STATE]: WebGLDepthState;

  /**
   * The depth buffer as a texture of the WebGL context the binding was made with. Sample it at
   * `normDepthBufferFromNormView` applied to a normalised view coordinate, without filtering.
   *
   * It is an ordinary texture that the binding refills each frame, not the opaque texture of the
   * specification: nothing stops a page from changing it, and it should not. `InvalidStateError`
   * outside the animation frame the object was obtained in.
   */
  get texture(): WebGLTexture {
    const state = this[STATE];
    checkDepthAccess(state);
    return state.texture;
  }

  /** `'texture'` for a 2D texture, `'texture-array'` for an array texture with a layer per view. */
  get textureType(): XRTextureType {
    return this[STATE].textureType;
  }

  /** The layer of an array texture that holds this view's depth; null for a 2D texture. */
  get imageIndex(): number | null {
    return this[STATE].imageIndex;
  }

  /**
   * Not in the specification; three.js reads it. True while `texture` can be read, that is,
   * inside the animation frame the object was obtained in.
   */
  get isValid(): boolean {
    const frame = this[STATE].frame;
    return frame.active && frame.animationFrame;
  }

  /**
   * Not in the specification; three.js reads it. The near clip distance of `projectionMatrix`, in
   * metres: the session's `depthNear` for this frame. With the `'depth-buffer'` texture encoding
   * the texels are depth-buffer values between this distance (0) and `depthFar` (1).
   */
  get depthNear(): number {
    return this[STATE].geometry.depthNear;
  }

  /** Not in the specification; see `depthNear`. The far clip distance of `projectionMatrix`. */
  get depthFar(): number {
    return this[STATE].geometry.depthFar;
  }
}
defineInterface(XRWebGLDepthInformation, 'XRWebGLDepthInformation');

/** A 2D texture the binding made for one view. */
interface ViewTexture {
  texture: WebGLTexture;
  width: number;
  height: number;
  rawValueToMeters: number;
}

/** The array texture the binding made for all views, in the `'depth-buffer'` encoding. */
interface ArrayTexture {
  texture: WebGLTexture;
  width: number;
  height: number;
  layers: number;
  /** True while every texel says "nothing here". */
  blank: boolean;
}

interface BindingState {
  session: SessionState;
  gl: DepthGL;
  webgl2: boolean;
  /** `'raw'` encoding: one texture per view index. */
  viewTextures: Map<number, ViewTexture>;
  /** `'depth-buffer'` encoding: one texture for all views. */
  arrayTexture: ArrayTexture | null;
  /** The frame the textures were last filled for, and which of them were. */
  filledFrame: FrameState | null;
  filledViews: Set<number>;
  arrayFilled: boolean;
  /** Reused for the values of the array texture. */
  scratch: Float32Array | null;
}

/**
 * Run `upload` with `texture` bound to `target` on the active texture unit and with pixel-store
 * state that makes an array of pixels mean what it says, then put back the texture binding, the
 * pixel-store parameters and the pixel unpack buffer exactly as they were.
 */
function withUploadState(
  gl: DepthGL,
  webgl2: boolean,
  target: number,
  texture: WebGLTexture,
  upload: () => void,
): void {
  const bindingName = target === TEXTURE_2D ? TEXTURE_BINDING_2D : TEXTURE_BINDING_2D_ARRAY;
  const boundTexture = gl.getParameter(bindingName) as WebGLTexture | null;
  const changed: [number, number | boolean][] = [];
  const neutral = (name: number, value: number | boolean) => {
    const before = gl.getParameter(name) as number | boolean;
    if (before === value) return;
    gl.pixelStorei(name, value);
    changed.push([name, before]);
  };
  neutral(UNPACK_ALIGNMENT, 1);
  // Flipping and premultiplying would alter the values; WebGL 2 refuses them for 3D uploads.
  neutral(UNPACK_FLIP_Y_WEBGL, false);
  neutral(UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  let unpackBuffer: unknown = null;
  if (webgl2) {
    neutral(UNPACK_ROW_LENGTH, 0);
    neutral(UNPACK_SKIP_ROWS, 0);
    neutral(UNPACK_SKIP_PIXELS, 0);
    neutral(UNPACK_IMAGE_HEIGHT, 0);
    neutral(UNPACK_SKIP_IMAGES, 0);
    // With a buffer bound here, an upload from an array is an error.
    unpackBuffer = gl.getParameter(PIXEL_UNPACK_BUFFER_BINDING) ?? null;
    if (unpackBuffer !== null) gl.bindBuffer(PIXEL_UNPACK_BUFFER, null);
  }
  gl.bindTexture(target, texture);
  try {
    upload();
  } finally {
    gl.bindTexture(target, boundTexture);
    if (unpackBuffer !== null) gl.bindBuffer(PIXEL_UNPACK_BUFFER, unpackBuffer);
    for (const [name, before] of changed) gl.pixelStorei(name, before);
  }
}

/** Depth values are not blended between neighbours, and never wrap around the edge. */
function setSamplingParameters(gl: DepthGL, target: number): void {
  gl.texParameteri(target, TEXTURE_MIN_FILTER, NEAREST);
  gl.texParameteri(target, TEXTURE_MAG_FILTER, NEAREST);
  gl.texParameteri(target, TEXTURE_WRAP_S, CLAMP_TO_EDGE);
  gl.texParameteri(target, TEXTURE_WRAP_T, CLAMP_TO_EDGE);
}

/**
 * Write one view's depth into `out` as the values a depth buffer would hold under a projection
 * with these clip distances: 0 at `near`, 1 at `far` and beyond, and 1 where there is no reading,
 * so that nothing is hidden there. `out` covers `width` × `height` cells from `offset`; a source
 * of another size is sampled at the nearest cell.
 */
function writeDepthBufferValues(
  prepared: PreparedDepth | null,
  out: Float32Array,
  offset: number,
  width: number,
  height: number,
  near: number,
  far: number,
): void {
  if (prepared === null) {
    out.fill(1, offset, offset + width * height);
    return;
  }
  // The third row of the projection matrix the views are given: clip z = a·z + b, clip w = −z.
  const projection = m4.perspectiveFromTangents(1, 1, 1, 1, near, far);
  const a = projection[10];
  const b = projection[14];
  const { readings, rawValueToMeters } = prepared;
  const sameSize = prepared.width === width && prepared.height === height;
  for (let row = 0; row < height; row++) {
    const sourceRow = sameSize
      ? row
      : Math.min(prepared.height - 1, Math.floor(((row + 0.5) * prepared.height) / height));
    for (let column = 0; column < width; column++) {
      const sourceColumn = sameSize
        ? column
        : Math.min(prepared.width - 1, Math.floor(((column + 0.5) * prepared.width) / width));
      const distance = readings[sourceRow * prepared.width + sourceColumn] * rawValueToMeters;
      let value = 1;
      if (distance > 0 && distance !== Infinity) {
        // A point at −distance on the view's z axis, taken to normalised device depth, then to
        // the 0 to 1 range of a depth buffer.
        const ndc = b / distance - a;
        value = Math.min(1, Math.max(0, 0.5 * ndc + 0.5));
      }
      out[offset + row * width + column] = value;
    }
  }
}

/**
 * The page's handle for depth textures (WebXR Layers API, "XRWebGLBinding", with the Depth
 * Sensing Module's addition). Construct it with an immersive session and the WebGL context the
 * textures should belong to.
 */
export class XRWebGLBinding {
  /** @internal */
  readonly [STATE]: BindingState;

  /**
   * WebXR Layers API, "XRWebGLBinding constructor": `InvalidStateError` when the session has
   * ended or is not immersive, or the context is lost.
   */
  constructor(session: XRSession, context: XRWebGLContextLike) {
    requireArguments(arguments.length, 2, 'XRWebGLBinding constructor');
    const sessionState = sessionStateOf(session);
    if (sessionState === null) {
      throw new TypeError('XRWebGLBinding: the first argument must be an XRSession.');
    }
    if (typeof context !== 'object' || context === null || !('canvas' in context)) {
      throw new TypeError('XRWebGLBinding: the second argument must be a WebGL rendering context.');
    }
    if (sessionState.ended) {
      throw domError('InvalidStateError', 'XRWebGLBinding: the session has ended.');
    }
    if (context.isContextLost?.() === true) {
      throw domError('InvalidStateError', 'XRWebGLBinding: the WebGL context is lost.');
    }
    if (!sessionState.immersive) {
      throw domError('InvalidStateError', 'XRWebGLBinding: the session is not immersive.');
    }
    if (sessionState.options.requireXRCompatible && !isXRCompatible(context)) {
      throw domError(
        'InvalidStateError',
        'XRWebGLBinding: the WebGL context is not XR compatible. Call makeXRCompatible() or create it with { xrCompatible: true }.',
      );
    }
    const gl = context as unknown as DepthGL;
    this[STATE] = {
      session: sessionState,
      gl,
      webgl2: isWebGL2(gl),
      viewTextures: new Map(),
      arrayTexture: null,
      filledFrame: null,
      filledViews: new Set(),
      arrayFilled: false,
      scratch: null,
    };
  }

  /**
   * The depth of `view` as a texture (Depth Sensing Module, "getDepthInformation" on
   * `XRWebGLBinding`). Null when depth sensing is paused, the device has no depth for this frame,
   * the context is lost, or the texture needs WebGL 2 and the context is WebGL 1.
   *
   * Throws `NotSupportedError` when the session was not granted `'depth-sensing'`, and
   * `InvalidStateError` when the view is of another session, the session's usage is not
   * `'gpu-optimized'`, or this is not the animation frame the view came from.
   */
  getDepthInformation(view: XRView): XRWebGLDepthInformation | null {
    requireArguments(arguments.length, 1, 'XRWebGLBinding.getDepthInformation');
    if (!(view instanceof XRView)) {
      throw new TypeError('XRWebGLBinding.getDepthInformation: the argument must be an XRView.');
    }
    const state = this[STATE];
    const session = state.session;
    const frame = view[STATE].frame;
    if (frame.session !== session) {
      throw domError(
        'InvalidStateError',
        'The view belongs to a different XRSession than the binding.',
      );
    }
    const depth = session.depth;
    if (depth === null) {
      throw domError('NotSupportedError', "The session was not granted 'depth-sensing'.");
    }
    if (depth.usage !== 'gpu-optimized') {
      throw domError(
        'InvalidStateError',
        "The session's depth usage is 'cpu-optimized': use XRFrame.getDepthInformation().",
      );
    }
    if (!frame.active || !frame.animationFrame) {
      throw domError(
        'InvalidStateError',
        'getDepthInformation can only be called inside the requestAnimationFrame callback the ' +
          'view was obtained in.',
      );
    }
    if (state.gl.isContextLost?.() === true) return null;
    if (state.filledFrame !== frame) {
      state.filledFrame = frame;
      state.filledViews.clear();
      state.arrayFilled = false;
    }
    return depth.textureEncoding === 'depth-buffer'
      ? arrayDepthInformation(state, frame, view)
      : viewDepthInformation(state, frame, view, depth.dataFormat);
  }
}
defineInterface(XRWebGLBinding, 'XRWebGLBinding');

function makeInformation(state: WebGLDepthState): XRWebGLDepthInformation {
  const Internal = XRWebGLDepthInformation as unknown as new (
    key: ConstructKey,
    state: WebGLDepthState,
  ) => XRWebGLDepthInformation;
  return new Internal(CONSTRUCT, state);
}

/**
 * The `'raw'` encoding: a 2D texture per view holding the device's values in the session's data
 * format, as the Depth Sensing Module describes.
 */
function viewDepthInformation(
  state: BindingState,
  frame: FrameState,
  view: XRView,
  format: 'luminance-alpha' | 'float32' | 'unsigned-short',
): XRWebGLDepthInformation | null {
  const { gl, webgl2 } = state;
  const index = view[STATE].index;
  const prepared = prepareDepth(frame, index);
  if (prepared === null) return null;
  const geometry = depthGeometry(view, prepared);
  if (geometry === null) return null;
  // R32F and R16UI are WebGL 2 formats.
  if (format !== 'luminance-alpha' && !webgl2) return null;

  let record = state.viewTextures.get(index);
  const usable = record !== undefined && gl.isTexture(record.texture);
  if (!usable || !state.filledViews.has(index)) {
    const { width, height } = prepared;
    let pixels: ArrayBufferView;
    let internalFormat: number;
    let pixelFormat: number;
    let pixelType: number;
    let rawValueToMeters: number;
    if (format === 'float32') {
      const converted = readingsAsFloat32(prepared, false);
      pixels = converted.values;
      rawValueToMeters = converted.rawValueToMeters;
      internalFormat = R32F;
      pixelFormat = RED;
      pixelType = FLOAT;
    } else {
      const converted = readingsAsUint16(prepared, false);
      rawValueToMeters = converted.rawValueToMeters;
      if (format === 'unsigned-short') {
        pixels = converted.values;
        internalFormat = R16UI;
        pixelFormat = RED_INTEGER;
        pixelType = UNSIGNED_SHORT;
      } else {
        // Two bytes per value: luminance is the low byte and alpha the high byte.
        const bytes = new Uint8Array(width * height * 2);
        for (let i = 0; i < width * height; i++) {
          bytes[2 * i] = converted.values[i] & 0xff;
          bytes[2 * i + 1] = converted.values[i] >> 8;
        }
        pixels = bytes;
        internalFormat = LUMINANCE_ALPHA;
        pixelFormat = LUMINANCE_ALPHA;
        pixelType = UNSIGNED_BYTE;
      }
    }
    const texture = usable && record !== undefined ? record.texture : gl.createTexture();
    if (texture === null) return null;
    const sameSize =
      usable && record !== undefined && record.width === width && record.height === height;
    withUploadState(gl, webgl2, TEXTURE_2D, texture, () => {
      if (!usable) setSamplingParameters(gl, TEXTURE_2D);
      if (sameSize) {
        gl.texSubImage2D(TEXTURE_2D, 0, 0, 0, width, height, pixelFormat, pixelType, pixels);
      } else {
        gl.texImage2D(
          TEXTURE_2D,
          0,
          internalFormat,
          width,
          height,
          0,
          pixelFormat,
          pixelType,
          pixels,
        );
      }
    });
    record = { texture, width, height, rawValueToMeters };
    state.viewTextures.set(index, record);
    state.filledViews.add(index);
  }
  if (record === undefined) return null;
  return makeInformation({
    frame,
    width: record.width,
    height: record.height,
    normDepthBufferFromNormView: bottomUpBufferTransform(),
    rawValueToMeters: record.rawValueToMeters,
    geometry,
    texture: record.texture,
    textureType: 'texture',
    imageIndex: null,
  });
}

/**
 * The `'depth-buffer'` encoding: one `R32F` array texture with a layer per view, holding
 * depth-buffer values. The texture object stays the same for the life of the binding and every
 * layer is refilled when any view is asked for, because a renderer may ask once and keep it.
 */
function arrayDepthInformation(
  state: BindingState,
  frame: FrameState,
  view: XRView,
): XRWebGLDepthInformation | null {
  const { gl, webgl2 } = state;
  if (!webgl2) return null;
  const index = view[STATE].index;
  const layers = frame.data.views.length;
  const prepared: (PreparedDepth | null)[] = [];
  for (let i = 0; i < layers; i++) prepared.push(prepareDepth(frame, i));
  const first = prepared.find((entry) => entry !== null) ?? null;

  let record = state.arrayTexture;
  if (record !== null && !gl.isTexture(record.texture)) record = state.arrayTexture = null;

  if (first === null) {
    // No depth for any view. A renderer that kept the texture goes on sampling it, so stop it
    // hiding things behind what was there a moment ago.
    if (record !== null && !record.blank) {
      const { texture, width, height, layers: depth } = record;
      const blank = new Float32Array(width * height * depth).fill(1);
      withUploadState(gl, webgl2, TEXTURE_2D_ARRAY, texture, () => {
        gl.texSubImage3D?.(TEXTURE_2D_ARRAY, 0, 0, 0, 0, width, height, depth, RED, FLOAT, blank);
      });
      record.blank = true;
    }
    return null;
  }

  if (record === null || !state.arrayFilled) {
    const { width, height } = first;
    const count = width * height * layers;
    if (state.scratch === null || state.scratch.length !== count) {
      state.scratch = new Float32Array(count);
    }
    const values = state.scratch;
    // The clip distances this frame's projection matrices were built with.
    const { depthNear, depthFar } = state.session.activeRenderState[STATE];
    for (let i = 0; i < layers; i++) {
      writeDepthBufferValues(
        prepared[i],
        values,
        i * width * height,
        width,
        height,
        depthNear,
        depthFar,
      );
    }
    const created = record === null;
    const texture = record === null ? gl.createTexture() : record.texture;
    if (texture === null) return null;
    const sameSize =
      record !== null &&
      record.width === width &&
      record.height === height &&
      record.layers === layers;
    withUploadState(gl, webgl2, TEXTURE_2D_ARRAY, texture, () => {
      if (created) setSamplingParameters(gl, TEXTURE_2D_ARRAY);
      if (sameSize) {
        gl.texSubImage3D?.(TEXTURE_2D_ARRAY, 0, 0, 0, 0, width, height, layers, RED, FLOAT, values);
      } else {
        // Not texStorage3D: the texture must be able to change size and stay the same object.
        gl.texImage3D?.(TEXTURE_2D_ARRAY, 0, R32F, width, height, layers, 0, RED, FLOAT, values);
      }
    });
    record = state.arrayTexture = { texture, width, height, layers, blank: false };
    state.arrayFilled = true;
  }

  // The layers are filled for every view; this view may still have none of its own.
  const own = prepared[index] ?? null;
  const geometry = own === null ? null : depthGeometry(view, own);
  if (geometry === null) return null;
  return makeInformation({
    frame,
    width: record.width,
    height: record.height,
    // The identity, although the rows are bottom-up: renderers that read an array texture give
    // this transform the fragment's position in the view counted from the bottom, as WebGL
    // counts it, and not the module's normalised view coordinate (Babylon.js, and the shader
    // in PlayCanvas's guide), or use no transform at all (three.js).
    normDepthBufferFromNormView: topDownBufferTransform(),
    // No factor turns a depth-buffer value into metres (see depthNear and depthFar), so the
    // factor is one that leaves the value alone. PlayCanvas's engine notes that Quest Browser
    // gives 1 with its depth-buffer values, and a renderer that multiplies every texel by the
    // factor before comparing it with a fragment's own depth (Babylon.js does) hides everything
    // if it is 0.
    rawValueToMeters: 1,
    geometry,
    texture: record.texture,
    textureType: 'texture-array',
    imageIndex: index,
  });
}
