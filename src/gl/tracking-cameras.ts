/**
 * The tracking cameras' pictures: what each camera on the headset sees of the
 * room at one exposure, as the 8-bit grey image its sensor would deliver.
 *
 * This is the simulator's side: the pictures are drawn from where the cameras
 * truly are. The head tracker gets the pictures and nothing else, and has to
 * find out from them where it is.
 *
 * A picture is made in two steps.
 *
 * 1. The room is drawn as the lens images it, at several samples per pixel.
 *    For an ideal pinhole lens that is one perspective drawing with the
 *    camera's own focal lengths and principal point. For any other lens (a
 *    pinhole with distortion, a fisheye) the room is drawn onto the faces of a
 *    cube around the camera, and each sample looks up the cube along the
 *    direction that the lens model itself gives for that place in the image
 *    (`CameraModel.unproject`, tabulated at the corners of the pixels). Of
 *    each face only the part the lens looks at is drawn, fine enough that the
 *    smallest pixel on it spans as many texels as it has samples; a pixel
 *    that spans more takes more samples, so that none is passed over. Either
 *    way the picture follows the model the tracker is calibrated with, so a
 *    point of the room appears where `CameraModel.project` says it does.
 * 2. The sensor: the samples of a pixel are averaged (the pixel's area), the
 *    result is given shot noise and read noise, clipped at full well, and
 *    encoded into 8 bits with the camera's response curve.
 *
 * What the pictures leave out, so that it is not mistaken for something
 * modelled: motion blur (the exposure is an instant), rolling shutter (every
 * row is exposed at the same moment), exposure control (the exposure is
 * fixed), vignetting, the blur of the lens, defective pixels, and fixed-pattern
 * noise.
 *
 * The noise of a pixel is a hash of its place in the image and of the
 * exposure's key, computed with whole numbers, so it is the same on every
 * machine. The drawing underneath is done by the graphics card, and two
 * graphics cards may round a pixel differently in the last bit. A run that
 * uses these pictures is therefore repeatable exactly on one machine (same
 * browser, same graphics card and driver), and only closely on another.
 */

import { m4, pose, quat } from '../math/index.js';
import type { Pose } from '../math/index.js';
import { PinholeCamera } from '../sim/camera-model.js';
import { DEPTH_SENSOR_GLSL, depthNoise } from '../sim/depth-camera.js';
import type { TrackingExposure, TrackingImageSource } from '../sim/tracking-sensors.js';
import type { World } from '../sim/world.js';
import type { CameraModel, GrayImage } from '../tracking/types.js';
import { FULLSCREEN_VS, FullscreenPass, Program, RenderTarget, type GL } from './gl.js';
import { WearerFigure } from './wearer-figure.js';
import { WorldRenderer } from './world-renderer.js';

const NEAR = 0.05;
const FAR = 60;

/** The noise of a camera's sensor, in electrons. */
export interface SensorNoise {
  /** Electrons a pixel holds at full scale (the brightest value, 255). */
  fullWell: number;
  /** Standard deviation of the read noise, electrons. */
  readNoise: number;
}

/**
 * A small global-shutter sensor at the gain a short indoor exposure needs:
 * about two grey levels of noise over most of the range.
 */
export const DEFAULT_SENSOR_NOISE: SensorNoise = { fullWell: 4000, readNoise: 5 };

/** The exponent of the cameras' response curve: value = signal^(1/2.2), as the world renderer's monochrome output. */
const RESPONSE = 2.2;

export interface TrackingCameraOptions {
  /** The renderer of the room to draw with. Default: one of its own (which uploads the room again). */
  worldRenderer?: WorldRenderer;
  /** Samples along each side of a pixel: 2 gives 4 samples per pixel. Default 3. */
  supersample?: number;
  /** Brightness of the scene that fills the sensor: the room's light is multiplied by this. Default 1. */
  exposure?: number;
  /** The sensor's noise; `null` for none. Default `DEFAULT_SENSOR_NOISE`. */
  noise?: SensorNoise | null;
  /** Draw the wearer's body, arms, hands and controllers, which the cameras can see. Default true. */
  wearer?: boolean;
  /** A clock in milliseconds for `timings`. Default `performance.now()`. */
  clock?: () => number;
}

/** Where the time of the exposures so far went, milliseconds. */
export interface TrackingCameraTimings {
  /** Exposures taken. */
  exposures: number;
  /** Issuing the drawing commands. The graphics card may not have carried them out yet. */
  draw: number;
  /** Reading the pictures back, which waits for the graphics card to finish drawing them. */
  read: number;
}

/**
 * The value a pixel of the sensor reports for a signal of `linear` (0 to 1 of
 * full scale): noise, clipping, response curve and rounding to 8 bits. This is
 * what the sensor pass computes on the graphics card, written out for the
 * processor, where it can be tested without one.
 */
export function sensorValue(
  linear: number,
  i: number,
  j: number,
  width: number,
  key: number,
  noise: SensorNoise | null,
): number {
  let signal = linear;
  if (noise) {
    const read = noise.readNoise / noise.fullWell;
    signal +=
      Math.sqrt(Math.max(linear, 0) / noise.fullWell + read * read) * depthNoise(i, j, width, key);
  }
  return Math.floor(255 * Math.pow(Math.min(Math.max(signal, 0), 1), 1 / RESPONSE) + 0.5);
}

const SENSOR_GLSL = `
${DEPTH_SENSOR_GLSL}
uniform ivec2 uSize;      // the image, pixels
uniform int uOffsetY;     // the first row of this camera's image in the target
uniform int uSamples;     // samples along each side of a pixel
uniform int uKey;         // seeds the noise of this exposure and camera
uniform vec2 uNoise;      // 1 / full well, and read noise / full well; both 0 for no noise
// The pixel being drawn: column, and row counted from the top of the image. The target
// holds the image with its top row first, so that it is read back in that order.
ivec2 sensorPixel() {
  return ivec2(int(gl_FragCoord.x), int(gl_FragCoord.y) - uOffsetY);
}
// From the signal of a pixel (0 to 1 of full scale) to the value the sensor reports.
vec4 sensorOutput(float linear, ivec2 ij) {
  float sigma = sqrt(max(linear, 0.0) * uNoise.x + uNoise.y * uNoise.y);
  float signal = linear;
  if (uNoise.x > 0.0 || uNoise.y > 0.0) signal += sigma * depthNoise(ij, uSize.x, uint(uKey));
  float value = floor(255.0 * pow(clamp(signal, 0.0, 1.0), 1.0 / ${RESPONSE.toFixed(1)}) + 0.5);
  return vec4(value / 255.0, 0.0, 0.0, 1.0);
}
`;

/** The sensor behind an ideal pinhole lens: the room was drawn with the camera's own projection. */
const PINHOLE_FS = `#version 300 es
precision highp float;
precision highp int;
out vec4 outColor;
${SENSOR_GLSL}
uniform sampler2D uScene; // the room through the lens, uSamples times the image's size, bottom row first
void main() {
  ivec2 ij = sensorPixel();
  ivec2 base = ivec2(ij.x, uSize.y - 1 - ij.y) * uSamples;
  float sum = 0.0;
  for (int sy = 0; sy < uSamples; sy++) {
    for (int sx = 0; sx < uSamples; sx++) {
      sum += pow(texelFetch(uScene, base + ivec2(sx, sy), 0).r, ${RESPONSE.toFixed(1)});
    }
  }
  outColor = sensorOutput(sum / float(uSamples * uSamples), ij);
}`;

/** The most samples along each side of a pixel that the lens pass takes. */
const MAX_LENS_SAMPLES = 8;

/** The sensor behind any lens: each sample looks along the direction the lens model gives. */
const LENS_FS = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2DArray;
out vec4 outColor;
${SENSOR_GLSL}
uniform sampler2DArray uFaces;   // the room on the faces of a cube around the camera
uniform sampler2D uDirections;   // the direction each corner of each pixel looks along, camera frame
uniform mat3 uFaceFromCamera[6];
// The part of each face that was drawn: the tangents of its lower left corner from the
// face's axis, and texture coordinates per unit of tangent.
uniform vec4 uFaceWindow[6];
uniform vec2 uFaceTexels[6];     // texels per unit of tangent on each face
// The face whose axis a direction is nearest to: −Z, +X, −X, +Y, −Y, +Z.
int faceOf(vec3 d) {
  vec3 a = abs(d);
  if (a.z >= a.x && a.z >= a.y) return d.z < 0.0 ? 0 : 5;
  if (a.x >= a.y) return d.x > 0.0 ? 1 : 2;
  return d.y > 0.0 ? 3 : 4;
}
// Where a direction meets a face, as tangents from the face's axis.
vec2 onFace(int face, vec3 d) {
  vec3 f = uFaceFromCamera[face] * d;
  return f.xy / -f.z;
}
float lookUp(vec3 d) {
  int face = faceOf(d);
  vec4 window = uFaceWindow[face];
  vec2 uv = (onFace(face, d) - window.xy) * window.zw;
  return pow(texture(uFaces, vec3(uv, float(face))).r, ${RESPONSE.toFixed(1)});
}
void main() {
  ivec2 ij = sensorPixel();
  vec3 d00 = texelFetch(uDirections, ij, 0).xyz;
  vec3 d10 = texelFetch(uDirections, ij + ivec2(1, 0), 0).xyz;
  vec3 d01 = texelFetch(uDirections, ij + ivec2(0, 1), 0).xyz;
  vec3 d11 = texelFetch(uDirections, ij + ivec2(1, 1), 0).xyz;
  float linear = 0.0;
  // A corner the lens does not image is stored as the zero vector: the pixel stays dark.
  if (dot(d00, d00) > 0.5 && dot(d10, d10) > 0.5 && dot(d01, d01) > 0.5 && dot(d11, d11) > 0.5) {
    // How many texels of the cube the pixel spans. A lookup blends two texels each way, so
    // samples up to a texel and a half apart leave none out.
    int face = faceOf(d00 + d10 + d01 + d11);
    vec2 corner = onFace(face, d00);
    vec2 texels = uFaceTexels[face];
    float across = max(
      length((onFace(face, d10) - corner) * texels),
      length((onFace(face, d01) - corner) * texels));
    int n = clamp(int(ceil(across / 1.5)), uSamples, ${MAX_LENS_SAMPLES});
    float sum = 0.0;
    for (int sy = 0; sy < n; sy++) {
      for (int sx = 0; sx < n; sx++) {
        vec2 w = (vec2(float(sx), float(sy)) + 0.5) / float(n);
        sum += lookUp(mix(mix(d00, d10, w.x), mix(d01, d11, w.x), w.y));
      }
    }
    linear = sum / float(n * n);
  }
  outColor = sensorOutput(linear, ij);
}`;

/** The cube's faces: the way each looks, in the camera's frame, as a rotation of the camera's own view. */
const FACE_ROTATIONS = [
  quat.identity(), // −Z: straight ahead
  quat.fromAxisAngle([0, 1, 0], -Math.PI / 2), // +X: right
  quat.fromAxisAngle([0, 1, 0], Math.PI / 2), // −X: left
  quat.fromAxisAngle([1, 0, 0], Math.PI / 2), // +Y: up
  quat.fromAxisAngle([1, 0, 0], -Math.PI / 2), // −Y: down
  quat.fromAxisAngle([0, 1, 0], Math.PI), // +Z: behind
];

/** The face a direction falls on, by the same rule as the shader. */
function faceOf(d: ArrayLike<number>): number {
  const ax = Math.abs(d[0]),
    ay = Math.abs(d[1]),
    az = Math.abs(d[2]);
  if (az >= ax && az >= ay) return d[2] < 0 ? 0 : 5;
  if (ax >= ay) return d[0] > 0 ? 1 : 2;
  return d[1] > 0 ? 3 : 4;
}

/** Each face's axes in the camera frame: right, up and back (the face looks along −back). */
const FACE_AXES = FACE_ROTATIONS.map((q) => [
  quat.rotate(q, [1, 0, 0]),
  quat.rotate(q, [0, 1, 0]),
  quat.rotate(q, [0, 0, 1]),
]);

/** One face of a camera's cube: the part of it that the lens looks at. */
interface CubeFace {
  /** Which of the six. */
  face: number;
  /** The part drawn, as tangents from the face's axis: left, bottom, right, top. */
  window: [number, number, number, number];
  /** Its size in texels. */
  width: number;
  height: number;
}

/** What is kept on the graphics card for one camera. */
interface CameraResources {
  model: CameraModel;
  /** First row of the camera's image in the output target. */
  offsetY: number;
  /** Ideal pinhole: the target the room is drawn into, and the projection that draws it. */
  scene: RenderTarget | null;
  projection: Float64Array | null;
  /** Any other lens: the cube, the faces of it that the lens sees, and the table of directions. */
  cube: {
    texture: WebGLTexture;
    framebuffer: WebGLFramebuffer;
    depth: WebGLRenderbuffer;
    /** The size of the texture's layers: each face uses the lower left part of its own. */
    width: number;
    height: number;
    faces: CubeFace[];
    directions: WebGLTexture;
  } | null;
}

export class TrackingCameraRenderer implements TrackingImageSource {
  /** Where the time went, added up over the exposures taken so far. */
  readonly timings: TrackingCameraTimings = { exposures: 0, draw: 0, read: 0 };
  exposure: number;
  noise: SensorNoise | null;
  /** Whether the wearer's body and hands are drawn. */
  drawWearer: boolean;

  private samples: number;
  private readonly worldRenderer: WorldRenderer;
  private readonly pass: FullscreenPass;
  private readonly pinholeProgram: Program;
  private lensProgram: Program | null = null;
  private readonly figure: WearerFigure;
  private readonly clock: () => number;
  private cameras: CameraResources[] = [];
  private output: RenderTarget | null = null;
  private packBuffer: WebGLBuffer | null = null;
  private readFormat = 0;
  private fourBytes: Uint8Array | null = null;

  constructor(
    private readonly gl: GL,
    world: World,
    options: TrackingCameraOptions = {},
  ) {
    this.worldRenderer = options.worldRenderer ?? new WorldRenderer(gl, world);
    this.samples = Math.max(1, Math.min(8, Math.round(options.supersample ?? 3)));
    this.exposure = options.exposure ?? 1;
    this.noise = options.noise === undefined ? DEFAULT_SENSOR_NOISE : options.noise;
    this.drawWearer = options.wearer ?? true;
    this.clock = options.clock ?? (() => performance.now());
    this.pass = new FullscreenPass(gl);
    this.pinholeProgram = new Program(gl, FULLSCREEN_VS, PINHOLE_FS, 'tracking camera (pinhole)');
    this.figure = new WearerFigure(gl);
  }

  /** Samples along each side of a pixel, 1 to 8. */
  get supersample(): number {
    return this.samples;
  }

  set supersample(value: number) {
    const samples = Math.max(1, Math.min(8, Math.round(value)));
    if (samples === this.samples) return;
    this.samples = samples;
    // What is kept on the graphics card was sized for the old value: make it again when next needed.
    this.release();
  }

  /** Take one exposure: draw every camera's picture and read it back into `images`. */
  capture(exposure: TrackingExposure, images: GrayImage[]): void {
    const gl = this.gl;
    const start = this.clock();
    // Leave the context as it was found: this runs in the middle of other drawing.
    const framebuffer = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const viewport = gl.getParameter(gl.VIEWPORT) as Int32Array;
    const scissor = gl.isEnabled(gl.SCISSOR_TEST);
    const scissorBox = gl.getParameter(gl.SCISSOR_BOX) as Int32Array;
    gl.disable(gl.SCISSOR_TEST);
    this.prepare(exposure.cameras.map((c) => c.model));
    const output = this.output!;

    const props =
      this.drawWearer && exposure.wearer
        ? this.figure.props({ worldFromHead: exposure.worldFromHead, ...exposure.wearer }, false)
        : [];
    const view = { exposure: this.exposure, luminance: true, props };
    const samples = this.supersample;
    const noise = this.noise;
    exposure.cameras.forEach(({ worldFromCamera }, c) => {
      const camera = this.cameras[c];
      let program: Program;
      if (camera.scene && camera.projection) {
        camera.scene.bind();
        this.clear();
        this.worldRenderer.render(pose.toInverseMat4(worldFromCamera), camera.projection, view);
        program = this.pinholeProgram.use();
        program.texture('uScene', 0, gl.TEXTURE_2D, camera.scene.color);
      } else {
        const cube = camera.cube!;
        this.drawCube(cube, worldFromCamera, view);
        program = this.lensProgram!.use();
        program
          .texture('uFaces', 0, gl.TEXTURE_2D_ARRAY, cube.texture)
          .texture('uDirections', 1, gl.TEXTURE_2D, cube.directions);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, output.framebuffer);
      gl.viewport(0, camera.offsetY, camera.model.width, camera.model.height);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);
      gl.disable(gl.CULL_FACE);
      program.int('uOffsetY', camera.offsetY).int('uSamples', samples);
      // A different stream of noise for each camera of the exposure.
      program.int('uKey', (exposure.key + c * 0x632be5ab) & 0x7fffffff);
      program.vec2(
        'uNoise',
        noise ? 1 / noise.fullWell : 0,
        noise ? noise.readNoise / noise.fullWell : 0,
      );
      gl.uniform2i(
        gl.getUniformLocation(program.handle, 'uSize'),
        camera.model.width,
        camera.model.height,
      );
      this.pass.draw();
    });
    const drawn = this.clock();

    // Read the pictures back, by way of a buffer on the graphics card: the pictures are
    // packed into it there, and fetched from it in one piece each. (Reading a target
    // straight into memory is many times slower in the browsers tried.) Fetching is
    // where the processor waits for the graphics card to finish drawing.
    gl.bindFramebuffer(gl.FRAMEBUFFER, output.framebuffer);
    const alignment = gl.getParameter(gl.PACK_ALIGNMENT) as number;
    gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.packBuffer);
    const bytes = this.readFormat === gl.RED ? 1 : 4;
    let offset = 0;
    for (const camera of this.cameras) {
      const { width, height } = camera.model;
      gl.readPixels(0, camera.offsetY, width, height, this.readFormat, gl.UNSIGNED_BYTE, offset);
      offset += width * height * bytes;
    }
    offset = 0;
    this.cameras.forEach((camera, c) => {
      const { width, height } = camera.model;
      const image = images[c];
      if (!image || image.width !== width || image.height !== height) {
        throw new Error(`Tracking camera ${c}: the image to fill must be ${width}×${height}`);
      }
      const n = width * height;
      if (bytes === 1) {
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, offset, image.data, 0, n);
      } else {
        // This graphics card reads the target back only as four bytes a pixel.
        if (!this.fourBytes || this.fourBytes.length < n * 4)
          this.fourBytes = new Uint8Array(n * 4);
        const rgba = this.fourBytes;
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, offset, rgba, 0, n * 4);
        const data = image.data;
        for (let i = 0; i < n; i++) data[i] = rgba[i * 4];
      }
      offset += n * bytes;
    });
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.pixelStorei(gl.PACK_ALIGNMENT, alignment);

    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.viewport(viewport[0], viewport[1], viewport[2], viewport[3]);
    gl.scissor(scissorBox[0], scissorBox[1], scissorBox[2], scissorBox[3]);
    if (scissor) gl.enable(gl.SCISSOR_TEST);
    const t = this.timings;
    t.exposures++;
    t.draw += drawn - start;
    t.read += this.clock() - drawn;
  }

  /** Free what this holds on the graphics card (not a world renderer it was given). */
  dispose(): void {
    this.release();
    this.figure.dispose();
  }

  private clear(): void {
    const gl = this.gl;
    gl.depthMask(true);
    gl.clearColor(0, 0, 0, 1);
    gl.clearDepth(1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  }

  private release(): void {
    const gl = this.gl;
    for (const camera of this.cameras) {
      camera.scene?.dispose();
      if (camera.cube) {
        gl.deleteTexture(camera.cube.texture);
        gl.deleteTexture(camera.cube.directions);
        gl.deleteFramebuffer(camera.cube.framebuffer);
        gl.deleteRenderbuffer(camera.cube.depth);
      }
    }
    this.output?.dispose();
    gl.deleteBuffer(this.packBuffer);
    this.cameras = [];
    this.output = null;
    this.packBuffer = null;
  }

  /** Make what the cameras need on the graphics card, the first time and if the cameras change. */
  private prepare(models: CameraModel[]): void {
    if (
      this.output &&
      models.length === this.cameras.length &&
      models.every((model, c) => model === this.cameras[c].model)
    ) {
      return;
    }
    this.release();
    const gl = this.gl;
    const samples = this.supersample;
    let offsetY = 0;
    for (const model of models) {
      const { width, height } = model;
      const camera: CameraResources = { model, offsetY, scene: null, projection: null, cube: null };
      if (model instanceof PinholeCamera && model.ideal) {
        camera.scene = new RenderTarget(gl, width * samples, height * samples, 'r8', true);
        // The camera's own frustum: the image's edges as tangents from the optical axis.
        camera.projection = m4.perspectiveFromTangents(
          model.cx / model.fx,
          (width - model.cx) / model.fx,
          model.cy / model.fy,
          (height - model.cy) / model.fy,
          NEAR,
          FAR,
        );
      } else {
        camera.cube = this.createCube(model);
        this.lensProgram ??= new Program(gl, FULLSCREEN_VS, LENS_FS, 'tracking camera (lens)');
      }
      this.cameras.push(camera);
      offsetY += height;
    }
    const width = Math.max(...models.map((m) => m.width));
    this.output = new RenderTarget(gl, width, offsetY, 'r8', false);
    // One byte a pixel if the graphics card reads this target back that way, else four.
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.output.framebuffer);
    const format = gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_FORMAT) as number;
    const type = gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_TYPE) as number;
    this.readFormat = format === gl.RED && type === gl.UNSIGNED_BYTE ? gl.RED : gl.RGBA;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const pixels = models.reduce((sum, m) => sum + m.width * m.height, 0);
    this.packBuffer = gl.createBuffer();
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.packBuffer);
    gl.bufferData(
      gl.PIXEL_PACK_BUFFER,
      pixels * (this.readFormat === gl.RED ? 1 : 4),
      gl.STREAM_READ,
    );
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
  }

  /**
   * The cube for a lens that is not an ideal pinhole: the table of directions,
   * and for each face the lens looks at, which part of it and how finely.
   */
  private createCube(model: CameraModel): NonNullable<CameraResources['cube']> {
    const gl = this.gl;
    const { width, height } = model;
    // The direction each corner of each pixel looks along, from the lens model itself.
    const columns = width + 1,
      rows = height + 1;
    const directions = new Float32Array(columns * rows * 3);
    const imaged = new Uint8Array(columns * rows);
    const d = new Float64Array(3);
    const uv = new Float64Array(2);
    for (let j = 0; j < rows; j++) {
      for (let i = 0; i < columns; i++) {
        model.unproject(i, j, d);
        // Outside what the lens images, the model has no direction: leave zero.
        if (!model.project(d, uv) || Math.hypot(uv[0] - i, uv[1] - j) > 1e-3) continue;
        directions.set(d, (j * columns + i) * 3);
        imaged[j * columns + i] = 1;
      }
    }
    const table = gl.createTexture();
    if (!table) throw new Error('WebGL: could not create a texture');
    gl.bindTexture(gl.TEXTURE_2D, table);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB32F, columns, rows, 0, gl.RGB, gl.FLOAT, directions);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    for (const p of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) {
      gl.texParameteri(gl.TEXTURE_2D, p, gl.NEAREST);
    }
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    // For each face: the part of it the pixels look at, and the smallest step between the
    // corners of a pixel on it. Both in tangents from the face's axis, where a face is flat.
    const windows = FACE_AXES.map(() => [Infinity, Infinity, -Infinity, -Infinity]);
    const finest = FACE_AXES.map(() => Infinity);
    const corners = [0, 0, 0, 0];
    const at = [0, 0, 0, 0, 0, 0, 0, 0];
    for (let j = 0; j < height; j++) {
      for (let i = 0; i < width; i++) {
        corners[0] = j * columns + i;
        corners[1] = corners[0] + 1;
        corners[2] = corners[0] + columns;
        corners[3] = corners[2] + 1;
        if (!corners.every((k) => imaged[k])) continue;
        // The faces this pixel's samples can fall on: those of its corners.
        let faces = 0;
        for (const k of corners) faces |= 1 << faceOf(directions.subarray(k * 3, k * 3 + 3));
        for (let face = 0; face < 6; face++) {
          if (!(faces & (1 << face))) continue;
          const [right, up, back] = FACE_AXES[face];
          const window = windows[face];
          for (let c = 0; c < 4; c++) {
            const k = corners[c] * 3;
            const x = directions[k],
              y = directions[k + 1],
              z = directions[k + 2];
            const depth = -(back[0] * x + back[1] * y + back[2] * z);
            // A corner past the face's edge belongs to the neighbouring face: samples
            // towards it stop at the edge.
            const tx = Math.min(
              1,
              Math.max(-1, (right[0] * x + right[1] * y + right[2] * z) / depth),
            );
            const ty = Math.min(1, Math.max(-1, (up[0] * x + up[1] * y + up[2] * z) / depth));
            at[c * 2] = tx;
            at[c * 2 + 1] = ty;
            window[0] = Math.min(window[0], tx);
            window[1] = Math.min(window[1], ty);
            window[2] = Math.max(window[2], tx);
            window[3] = Math.max(window[3], ty);
          }
          // A pixel wholly on this face: its sides, as steps on the face.
          if (faces === 1 << face) {
            const along = Math.hypot(at[2] - at[0], at[3] - at[1]);
            const down = Math.hypot(at[4] - at[0], at[5] - at[1]);
            if (along > 0 && down > 0) finest[face] = Math.min(finest[face], along, down);
          }
        }
      }
    }
    // A texel of a face is the smallest pixel on it, divided by the samples along a pixel.
    // Round the part drawn outwards to whole texels, with two more all round so that a
    // lookup at its edge has neighbours.
    const limit = Math.min(4096, gl.getParameter(gl.MAX_TEXTURE_SIZE) as number);
    const faces: CubeFace[] = [];
    const finestOfAll = Math.min(2 / 1024, ...finest);
    for (let face = 0; face < 6; face++) {
      const window = windows[face];
      if (!(window[2] >= window[0])) continue;
      // A face that only pixels on its edge look at: as fine as the finest of the others.
      const step = Number.isFinite(finest[face]) ? finest[face] : finestOfAll;
      let texel = step / this.supersample;
      texel = Math.max(
        texel,
        (window[2] - window[0]) / (limit - 4),
        (window[3] - window[1]) / (limit - 4),
      );
      const w = Math.max(1, Math.ceil((window[2] - window[0]) / texel)) + 4;
      const h = Math.max(1, Math.ceil((window[3] - window[1]) / texel)) + 4;
      const left = window[0] - 2 * texel,
        bottom = window[1] - 2 * texel;
      faces.push({
        face,
        window: [left, bottom, left + w * texel, bottom + h * texel],
        width: w,
        height: h,
      });
    }
    if (faces.length === 0) throw new Error('Tracking camera: the lens model images nothing');
    const layerWidth = Math.max(...faces.map((f) => f.width));
    const layerHeight = Math.max(...faces.map((f) => f.height));
    const texture = gl.createTexture();
    const framebuffer = gl.createFramebuffer();
    const depth = gl.createRenderbuffer();
    if (!texture || !framebuffer || !depth) throw new Error('WebGL: could not create the cube');
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.R8, layerWidth, layerHeight, 6);
    for (const p of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) {
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, p, gl.LINEAR);
    }
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, layerWidth, layerHeight);
    return {
      texture,
      framebuffer,
      depth,
      width: layerWidth,
      height: layerHeight,
      faces,
      directions: table,
    };
  }

  /** Draw the room onto the faces of a camera's cube, where its lens looks. */
  private drawCube(
    cube: NonNullable<CameraResources['cube']>,
    worldFromCamera: Pose,
    view: { exposure: number; luminance: boolean },
  ): void {
    const gl = this.gl;
    const faceFromCamera = new Float32Array(54);
    const windows = new Float32Array(24);
    const texels = new Float32Array(12);
    FACE_AXES.forEach(([x, y, z], face) => {
      // Column-major 3×3 whose rows are the face's axes in the camera frame.
      faceFromCamera.set([x[0], y[0], z[0], x[1], y[1], z[1], x[2], y[2], z[2]], face * 9);
    });
    gl.bindFramebuffer(gl.FRAMEBUFFER, cube.framebuffer);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, cube.depth);
    gl.enable(gl.SCISSOR_TEST);
    for (const { face, window, width, height } of cube.faces) {
      const [left, bottom, right, top] = window;
      gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, cube.texture, 0, face);
      gl.viewport(0, 0, width, height);
      gl.scissor(0, 0, width, height);
      this.clear();
      const projection = m4.perspectiveFromTangents(-left, right, top, -bottom, NEAR, FAR);
      const worldFromFace = pose.compose(
        worldFromCamera,
        pose.pose([0, 0, 0], FACE_ROTATIONS[face]),
      );
      this.worldRenderer.render(pose.toInverseMat4(worldFromFace), projection, view);
      const perTangentX = width / (right - left),
        perTangentY = height / (top - bottom);
      windows.set([left, bottom, perTangentX / cube.width, perTangentY / cube.height], face * 4);
      texels.set([perTangentX, perTangentY], face * 2);
    }
    gl.disable(gl.SCISSOR_TEST);
    const program = this.lensProgram!.use();
    const location = (name: string) => gl.getUniformLocation(program.handle, name);
    gl.uniformMatrix3fv(location('uFaceFromCamera[0]'), false, faceFromCamera);
    gl.uniform4fv(location('uFaceWindow[0]'), windows);
    gl.uniform2fv(location('uFaceTexels[0]'), texels);
  }
}
