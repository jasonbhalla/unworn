/**
 * WebXR Depth Sensing Module: how far away the real world is, for each view of a frame.
 *
 * This file holds what the module's two ways of reading depth share, and the first of them:
 *
 * - choosing a session's depth configuration from the page's preferences and the device's offer
 *   ("find supported configuration combination");
 * - asking the device for a view's depth image, once per frame, and lining it up with the view
 *   when the page wants that;
 * - `XRDepthInformation`, and `XRCPUDepthInformation` for pages that read depth in script.
 *
 * The other way, a texture for shaders, is in webgl-binding.ts. Written from the Editor's Draft of
 * 25 August 2026.
 */

import { m4, pose } from '../math/index.js';
import { reprojectDepth } from './depth-reproject.js';
import { poseOfTransform, rigidTransformFromPose } from './geometry.js';
import type { XRRigidTransform } from './geometry.js';
import {
  CONSTRUCT,
  STATE,
  defineInterface,
  domError,
  guardConstructor,
  requireArguments,
  toDictionary,
  toFiniteNumber,
} from './internal.js';
import type { ConstructKey } from './internal.js';
import type { XRView } from './pose.js';
import type {
  RuntimeDepthSupport,
  RuntimeDepthTextureEncoding,
  XRDepthDataFormat,
  XRDepthType,
  XRDepthUsage,
} from './runtime.js';
import type { DepthState, FrameState, PreparedDepth } from './state.js';

/** The `XRDepthStateInit` dictionary: a page's wishes for depth sensing, in `XRSessionInit`. */
export interface XRDepthStateInit {
  /** How the page wants to read depth, most wanted first. Empty: the device chooses. */
  usagePreference: XRDepthUsage[];
  /** The data formats the page can read, most wanted first. Empty: the device chooses. */
  dataFormatPreference: XRDepthDataFormat[];
  /** The kind of depth the page would like. A device may ignore it. */
  depthTypeRequest?: XRDepthType[];
  /**
   * Whether depth must line up with each view (default true). False lets the device hand over
   * depth as its sensor saw it, with the sensor's own projection and pose to reproject from.
   */
  matchDepthView?: boolean;
}

/** An `XRDepthStateInit` after Web IDL conversion: every member present and valid. */
export interface DepthRequest {
  usagePreference: XRDepthUsage[];
  dataFormatPreference: XRDepthDataFormat[];
  depthTypeRequest: XRDepthType[];
  matchDepthView: boolean;
}

const DEPTH_USAGES: readonly XRDepthUsage[] = ['cpu-optimized', 'gpu-optimized'];
const DEPTH_DATA_FORMATS: readonly XRDepthDataFormat[] = [
  'luminance-alpha',
  'float32',
  'unsigned-short',
];
const DEPTH_TYPES: readonly XRDepthType[] = ['raw', 'smooth'];

/** One millimetre in metres: the unit 16-bit depth is given in when we choose the unit. */
const MILLIMETRE = 0.001;

function readEnumSequence<T extends string>(
  value: unknown,
  allowed: readonly T[],
  member: string,
  required: boolean,
): T[] {
  if (value === undefined) {
    if (required) throw new TypeError(`XRDepthStateInit.${member} is required.`);
    return [];
  }
  const iterable = value as Iterable<unknown> | null;
  if (
    (typeof value !== 'object' && typeof value !== 'function') ||
    iterable === null ||
    typeof iterable[Symbol.iterator] !== 'function'
  ) {
    throw new TypeError(`XRDepthStateInit.${member} must be a sequence.`);
  }
  return [...iterable].map((entry) => {
    const name = String(entry) as T;
    if (!allowed.includes(name)) {
      throw new TypeError(`XRDepthStateInit.${member}: '${name}' is not a valid value.`);
    }
    return name;
  });
}

/**
 * Convert the `depthSensing` member of `XRSessionInit` as Web IDL does: the two preference lists
 * are required, and a value outside an enumeration is a `TypeError`.
 */
export function readDepthStateInit(value: unknown): DepthRequest {
  const init = toDictionary(value, 'XRSessionInit.depthSensing');
  return {
    usagePreference: readEnumSequence(init.usagePreference, DEPTH_USAGES, 'usagePreference', true),
    dataFormatPreference: readEnumSequence(
      init.dataFormatPreference,
      DEPTH_DATA_FORMATS,
      'dataFormatPreference',
      true,
    ),
    depthTypeRequest: readEnumSequence(
      init.depthTypeRequest,
      DEPTH_TYPES,
      'depthTypeRequest',
      false,
    ),
    matchDepthView: init.matchDepthView === undefined ? true : Boolean(init.matchDepthView),
  };
}

/** One combination a device can deliver. `type` is null for a device that names no types. */
interface Configuration {
  type: XRDepthType | null;
  usage: XRDepthUsage;
  format: XRDepthDataFormat;
}

/** A configuration being chosen: null marks a part that has not been selected yet. */
interface Selection {
  type: XRDepthType | null;
  usage: XRDepthUsage | null;
  format: XRDepthDataFormat | null;
}

function known<T extends string>(values: readonly T[] | undefined, allowed: readonly T[]): T[] {
  return [...new Set(values ?? [])].filter((value) => allowed.includes(value));
}

function encodingOf(support: RuntimeDepthSupport): RuntimeDepthTextureEncoding {
  return support.textureEncoding === 'depth-buffer' ? 'depth-buffer' : 'raw';
}

/** Every configuration a device supports, its most preferred first. */
function configurationsOf(support: RuntimeDepthSupport): Configuration[] {
  const formats = known(support.dataFormats, DEPTH_DATA_FORMATS);
  const types: (XRDepthType | null)[] = known(support.types, DEPTH_TYPES);
  if (types.length === 0) types.push(null);
  const depthBuffer = encodingOf(support) === 'depth-buffer';
  const list: Configuration[] = [];
  for (const usage of known(support.usages, DEPTH_USAGES)) {
    // A depth-buffer texture is 32-bit float whatever the session's data format is, so 'float32'
    // is the name that fits: a page gets it unless it insists on another format the device lists,
    // which is then granted in name only, so that the page gets depth at all.
    const usable: readonly XRDepthDataFormat[] =
      depthBuffer && usage === 'gpu-optimized'
        ? ['float32', ...formats.filter((format) => format !== 'float32')]
        : formats;
    for (const format of usable) for (const type of types) list.push({ type, usage, format });
  }
  return list;
}

function matches(configuration: Configuration, selection: Selection): boolean {
  return (
    (selection.type === null || configuration.type === selection.type) &&
    (selection.usage === null || configuration.usage === selection.usage) &&
    (selection.format === null || configuration.format === selection.format)
  );
}

/**
 * Depth Sensing Module, "find supported configuration combination": choose the kind of depth, the
 * usage and the data format a session gets, or return null when the page's preferences cannot be
 * met (the feature is then not granted).
 *
 * A list with one entry is taken as it stands; a longer list gives its first entry that the device
 * can combine with what is already chosen; an empty list leaves the choice to the device. When the
 * result is not something the device supports and the page asked for a kind of depth, the search
 * is repeated without that request, because a device may ignore it.
 */
export function resolveDepthConfiguration(
  request: DepthRequest,
  support: RuntimeDepthSupport | null,
): DepthState | null {
  if (support === null || typeof support !== 'object') return null;
  const configurations = configurationsOf(support);
  if (configurations.length === 0) return null;
  // A device that names no types ignores the request; its configurations all have a null type.
  const typed = configurations[0].type !== null;

  const search = (typeRequest: readonly XRDepthType[]): Configuration | null => {
    const selected: Selection = { type: null, usage: null, format: null };
    const { usagePreference: usages, dataFormatPreference: formats } = request;
    if (typeRequest.length === 1) selected.type = typeRequest[0];
    if (usages.length === 1) selected.usage = usages[0];
    if (formats.length === 1) selected.format = formats[0];

    const supported = (candidate: Selection) => configurations.some((c) => matches(c, candidate));
    if (selected.type === null) {
      selected.type = typeRequest.find((type) => supported({ ...selected, type })) ?? null;
    }
    if (selected.usage === null) {
      selected.usage = usages.find((usage) => supported({ ...selected, usage })) ?? null;
    }
    if (selected.format === null) {
      selected.format = formats.find((format) => supported({ ...selected, format })) ?? null;
    }

    // What is still open goes to the device's preference, given what is already chosen.
    if (selected.type === null) {
      selected.type = configurations.find((c) => matches(c, selected))?.type ?? null;
    }
    if (selected.usage === null) {
      selected.usage = configurations.find((c) => matches(c, selected))?.usage ?? null;
    }
    if (selected.format === null) {
      selected.format = configurations.find((c) => matches(c, selected))?.format ?? null;
    }

    if (selected.usage === null || selected.format === null) return null;
    if (typed && selected.type === null) return null;
    return (
      configurations.find(
        (c) =>
          c.type === selected.type && c.usage === selected.usage && c.format === selected.format,
      ) ?? null
    );
  };

  const typeRequest = typed ? request.depthTypeRequest : [];
  let chosen = search(typeRequest);
  if (chosen === null && typeRequest.length > 0) chosen = search([]);
  if (chosen === null) return null;
  return {
    usage: chosen.usage,
    dataFormat: chosen.format,
    type: chosen.type,
    matchDepthView: request.matchDepthView,
    textureEncoding: encodingOf(support),
    active: true,
  };
}

/**
 * The depth of one view in this frame, asked of the device on first use: the device's image as it
 * came when it is lined up with the view (or the page wants it as the sensor saw it), else
 * reprojected into the view. Null when depth sensing is paused or the device has no image.
 */
export function prepareDepth(frame: FrameState, index: number): PreparedDepth | null {
  const session = frame.session;
  const depth = session.depth;
  if (depth === null || !depth.active) return null;
  const cache = (frame.depth ??= new Map<number, PreparedDepth | null>());
  const cached = cache.get(index);
  if (cached !== undefined) return cached;
  const prepared = askDevice(frame, index, depth.matchDepthView);
  cache.set(index, prepared);
  return prepared;
}

function askDevice(frame: FrameState, index: number, matchView: boolean): PreparedDepth | null {
  const view = frame.data.views[index];
  if (view === undefined) return null;
  const image = frame.session.runtime.depthImage?.(frame.data.runtimeFrame, index) ?? null;
  if (image === null) return null;
  const { width, height, data, rawValueToMeters } = image;
  const wellFormed =
    Number.isInteger(width) &&
    Number.isInteger(height) &&
    width > 0 &&
    height > 0 &&
    (data instanceof Uint16Array || data instanceof Float32Array) &&
    data.length >= width * height &&
    Number.isFinite(rawValueToMeters) &&
    rawValueToMeters > 0;
  if (!wellFormed) {
    // A fault in the device, not in the page: say so plainly instead of showing no depth.
    throw new Error(
      'XRRuntime.depthImage() returned an image that is not well formed: width and height must ' +
        'be positive integers, data a Uint16Array or Float32Array of at least width × height ' +
        'readings, and rawValueToMeters a positive number.',
    );
  }
  if (image.sensor === undefined) {
    return { width, height, readings: data, rawValueToMeters, sensor: null, cpu: null };
  }
  // An image from somewhere else can be placed only while the head is tracked. (A frame without
  // a tracked head has no viewer pose and so no views to ask with; this is for safety.)
  const originFromViewer = frame.data.originFromViewer;
  if (originFromViewer === null) return null;
  const sensor = {
    fov: { ...image.sensor.fov },
    originFromSensor: pose.clone(image.sensor.originFromSensor),
  };
  if (!matchView) return { width, height, readings: data, rawValueToMeters, sensor, cpu: null };
  const originFromEye = pose.compose(originFromViewer, view.viewerFromEye);
  const eyeFromSensor = pose.compose(pose.inverse(originFromEye), sensor.originFromSensor);
  const lined = reprojectDepth(
    { width, height, readings: data, rawValueToMeters },
    sensor.fov,
    view.fov,
    eyeFromSensor,
  );
  return { ...lined, sensor: null, cpu: null };
}

/**
 * The readings as 16-bit values, for the `'luminance-alpha'` and `'unsigned-short'` formats, with
 * the factor that turns them into metres. 16-bit readings are passed on in the device's own unit;
 * others are converted to whole millimetres. `flipRows` puts the top row first.
 */
export function readingsAsUint16(
  prepared: PreparedDepth,
  flipRows: boolean,
): { values: Uint16Array; rawValueToMeters: number } {
  const { width, height, readings } = prepared;
  const count = width * height;
  const sameUnit = readings instanceof Uint16Array;
  if (sameUnit && !flipRows && readings.length === count) {
    return { values: readings, rawValueToMeters: prepared.rawValueToMeters };
  }
  const values = new Uint16Array(count);
  const scale = prepared.rawValueToMeters / MILLIMETRE;
  for (let row = 0; row < height; row++) {
    const from = (flipRows ? height - 1 - row : row) * width;
    const to = row * width;
    for (let column = 0; column < width; column++) {
      const reading = readings[from + column];
      if (sameUnit) {
        values[to + column] = reading;
      } else if (reading > 0 && reading !== Infinity) {
        // Never round a reading down to 0, which would read as "no reading".
        values[to + column] = Math.min(65535, Math.max(1, Math.round(reading * scale)));
      }
    }
  }
  return { values, rawValueToMeters: sameUnit ? prepared.rawValueToMeters : MILLIMETRE };
}

/**
 * The readings as 32-bit floats, for the `'float32'` format, in the device's own unit; anything
 * that is not a positive finite number becomes 0. `flipRows` puts the top row first.
 */
export function readingsAsFloat32(
  prepared: PreparedDepth,
  flipRows: boolean,
): { values: Float32Array; rawValueToMeters: number } {
  const { width, height, readings } = prepared;
  const values = new Float32Array(width * height);
  for (let row = 0; row < height; row++) {
    const from = (flipRows ? height - 1 - row : row) * width;
    const to = row * width;
    for (let column = 0; column < width; column++) {
      const reading = readings[from + column];
      if (reading > 0 && reading !== Infinity) values[to + column] = reading;
    }
  }
  return { values, rawValueToMeters: prepared.rawValueToMeters };
}

/** The projection and pose of the camera a depth image is seen from, and its clip distances. */
export interface DepthGeometry {
  projectionMatrix: Float32Array;
  transform: XRRigidTransform;
  depthNear: number;
  depthFar: number;
}

/**
 * The `XRViewGeometry` of a depth image: the view's own when the image is lined up with it, else
 * the sensor's, with its pose expressed in the reference space the view was asked in.
 */
export function depthGeometry(view: XRView, prepared: PreparedDepth): DepthGeometry | null {
  const viewState = view[STATE];
  const frame = viewState.frame;
  const render = viewState.session.activeRenderState[STATE];
  const { depthNear, depthFar } = render;
  const sensor = prepared.sensor;
  if (sensor === null) {
    return {
      projectionMatrix: viewState.projectionMatrix,
      transform: viewState.transform,
      depthNear,
      depthFar,
    };
  }
  const originFromViewer = frame.data.originFromViewer;
  const runtimeView = frame.data.views[viewState.index];
  if (originFromViewer === null || runtimeView === undefined) return null;
  const { fov } = sensor;
  const originFromEye = pose.compose(originFromViewer, runtimeView.viewerFromEye);
  const eyeFromSensor = pose.compose(pose.inverse(originFromEye), sensor.originFromSensor);
  const referenceFromEye = poseOfTransform(viewState.transform);
  return {
    projectionMatrix: new Float32Array(
      m4.perspectiveFromTangents(fov.left, fov.right, fov.up, fov.down, depthNear, depthFar),
    ),
    transform: rigidTransformFromPose(pose.compose(referenceFromEye, eyeFromSensor)),
    depthNear,
    depthFar,
  };
}

/**
 * `normDepthBufferFromNormView` for a buffer whose first row is the top of the image: normalised
 * view coordinates (origin top left, y down) are already buffer coordinates.
 */
export function topDownBufferTransform(): XRRigidTransform {
  return rigidTransformFromPose({ p: [0, 0, 0], q: [0, 0, 0, 1] });
}

/**
 * `normDepthBufferFromNormView` for a buffer whose first row is the bottom of the image, as in a
 * WebGL texture: (x, y) goes to (x, 1 − y). As a rigid transform that is half a turn about the x
 * axis, then one unit up.
 */
export function bottomUpBufferTransform(): XRRigidTransform {
  return rigidTransformFromPose({ p: [0, 1, 0], q: [1, 0, 0, 0] });
}

/** The state every depth information object has. */
export interface DepthInformationState {
  frame: FrameState;
  width: number;
  height: number;
  normDepthBufferFromNormView: XRRigidTransform;
  rawValueToMeters: number;
  geometry: DepthGeometry;
}

/**
 * Depth Sensing Module, "access the depth buffer": the depth values themselves (`data`,
 * `getDepthInMeters()`, `texture`) can be read only while the frame is active and is an animation
 * frame, that is, inside the `requestAnimationFrame` callback the object was made in. The
 * specification attaches the rule to those three members; the size, the factor and the mapping
 * stay readable afterwards.
 */
export function checkDepthAccess(state: DepthInformationState): void {
  if (!state.frame.active || !state.frame.animationFrame) {
    throw domError(
      'InvalidStateError',
      'Depth information can only be read inside the requestAnimationFrame callback of the ' +
        'frame it was obtained in.',
    );
  }
}

/**
 * What both kinds of depth information share (Depth Sensing Module, "XRDepthInformation"): the
 * size of the depth buffer, how view coordinates map into it, and the unit of its values. Pages
 * cannot construct it.
 */
export class XRDepthInformation {
  /** @internal */
  readonly [STATE]: DepthInformationState;

  /** @internal Not constructible by pages. */
  constructor(key: ConstructKey, state: DepthInformationState) {
    guardConstructor(key);
    this[STATE] = state;
  }

  /** Number of columns of the depth buffer. */
  get width(): number {
    return this[STATE].width;
  }

  /** Number of rows of the depth buffer. */
  get height(): number {
    return this[STATE].height;
  }

  /**
   * Maps normalised view coordinates (origin at the top left of the view, x to the right, y
   * down, each 0 to 1) to normalised depth buffer coordinates; times `width` and `height` those
   * give a column and a row. Use its `matrix` on (x, y, 0, 1).
   */
  get normDepthBufferFromNormView(): XRRigidTransform {
    return this[STATE].normDepthBufferFromNormView;
  }

  /** The factor that turns a value of the depth buffer into metres. */
  get rawValueToMeters(): number {
    return this[STATE].rawValueToMeters;
  }

  /**
   * The projection the depth was taken with (`XRViewGeometry`): the view's own unless the session
   * asked for depth that need not match the view, when it is the sensor's.
   */
  get projectionMatrix(): Float32Array {
    return this[STATE].geometry.projectionMatrix;
  }

  /**
   * Where the depth was taken from, in the reference space the view was asked in
   * (`XRViewGeometry`): the view's own transform unless depth need not match the view.
   */
  get transform(): XRRigidTransform {
    return this[STATE].geometry.transform;
  }
}
defineInterface(XRDepthInformation, 'XRDepthInformation');

interface CPUDepthState extends DepthInformationState {
  data: ArrayBuffer;
  /** The values of `data`, typed as the session's data format calls for. */
  values: Uint16Array | Float32Array;
}

/**
 * Depth for reading in script (Depth Sensing Module, "XRCPUDepthInformation"), from
 * `XRFrame.getDepthInformation()`.
 */
export class XRCPUDepthInformation extends XRDepthInformation {
  /** @internal */
  declare readonly [STATE]: CPUDepthState;

  /**
   * The depth buffer: `width * height` values, row by row without padding, the top row of the
   * image first. Read it as a `Uint16Array` when the session's data format is `'luminance-alpha'`
   * or `'unsigned-short'` and as a `Float32Array` when it is `'float32'`. 0 means no reading.
   */
  get data(): ArrayBuffer {
    const state = this[STATE];
    checkDepthAccess(state);
    return state.data;
  }

  /**
   * The depth in metres at a point of the view given in normalised view coordinates (Depth
   * Sensing Module, "getDepthInMeters"). `RangeError` when x or y is outside 0 to 1.
   */
  getDepthInMeters(x: number, y: number): number {
    requireArguments(arguments.length, 2, 'XRCPUDepthInformation.getDepthInMeters');
    const viewX = toFiniteNumber(x, 'x');
    const viewY = toFiniteNumber(y, 'y');
    const state = this[STATE];
    checkDepthAccess(state);
    if (viewX > 1 || viewX < 0) throw new RangeError('getDepthInMeters: x must be from 0 to 1.');
    if (viewY > 1 || viewY < 0) throw new RangeError('getDepthInMeters: y must be from 0 to 1.');
    // normDepthBufferFromNormView applied to (x, y, 0, 1).
    const m = state.normDepthBufferFromNormView.matrix;
    const bufferX = (m[0] * viewX + m[4] * viewY + m[12]) * state.width;
    const bufferY = (m[1] * viewX + m[5] * viewY + m[13]) * state.height;
    const column = Math.min(state.width - 1, Math.max(0, Math.trunc(bufferX)));
    const row = Math.min(state.height - 1, Math.max(0, Math.trunc(bufferY)));
    return state.values[row * state.width + column] * state.rawValueToMeters;
  }
}
defineInterface(XRCPUDepthInformation, 'XRCPUDepthInformation');

/**
 * Depth Sensing Module, "create a CPU depth information instance": null when depth sensing is
 * paused or the device has no depth for this view in this frame.
 */
export function createCPUDepthInformation(
  frame: FrameState,
  view: XRView,
  depth: DepthState,
): XRCPUDepthInformation | null {
  const prepared = prepareDepth(frame, view[STATE].index);
  if (prepared === null) return null;
  const geometry = depthGeometry(view, prepared);
  if (geometry === null) return null;
  const float = depth.dataFormat === 'float32';
  if (prepared.cpu === null) {
    // The buffer handed to the page is a copy with the top row first, made once per frame.
    const converted = float ? readingsAsFloat32(prepared, true) : readingsAsUint16(prepared, true);
    prepared.cpu = {
      data: converted.values.buffer as ArrayBuffer,
      rawValueToMeters: converted.rawValueToMeters,
    };
  }
  const data = prepared.cpu.data;
  const Internal = XRCPUDepthInformation as unknown as new (
    key: ConstructKey,
    state: CPUDepthState,
  ) => XRCPUDepthInformation;
  return new Internal(CONSTRUCT, {
    frame,
    width: prepared.width,
    height: prepared.height,
    normDepthBufferFromNormView: topDownBufferTransform(),
    rawValueToMeters: prepared.cpu.rawValueToMeters,
    geometry,
    data,
    values: float ? new Float32Array(data) : new Uint16Array(data),
  });
}
