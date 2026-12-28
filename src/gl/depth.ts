/**
 * The depth sensor and the compositor's use of it, as GPU passes.
 *
 * `DepthSensorPass` is the simulator's depth camera drawn from the rendered
 * camera frame: it reads the frame's depth buffer on the sensor's coarse grid
 * and gives each reading the sensor's noise and range. The result is the same
 * image that `DepthFrame` works out by casting rays.
 *
 * `VideoWarpPass` is part of the headset's compositor. It lays the camera
 * video over a mesh with one corner at each depth reading, standing where the
 * camera stood, and draws that mesh from where the eye is predicted to be when
 * the panel lights up. Each part of the video moves by an amount that depends
 * on how far away it is: the correction that turning the picture cannot make.
 * Where a near thing hides a far one the mesh stretches between them, which
 * shows as a smear at the near thing's edge.
 */

import type { DepthSensorModel, FovTangents } from '../display/profile.js';
import { m4 } from '../math/index.js';
import { DEPTH_SENSOR_GLSL } from '../sim/depth-camera.js';
import { FULLSCREEN_VS, Program, type FullscreenPass, type GL } from './gl.js';

const SENSOR_FS = `#version 300 es
precision highp float;
precision highp int;
in vec2 vUv;
out vec4 outColor;
${DEPTH_SENSOR_GLSL}
uniform sampler2D uSceneDepth;  // the depth buffer the camera frame was rendered with
uniform vec2 uNearFar;
uniform int uWidth;
uniform int uKey;
uniform vec4 uModel;            // least range, greatest range, noise at zero, growth with distance squared
void main() {
  ivec2 ij = ivec2(gl_FragCoord.xy);
  // The reading is taken along the line through the middle of its patch, which
  // falls between pixels of the camera frame: weigh the four around it. Across a
  // flat surface the stored depth varies evenly over the image, so this is exact there.
  ivec2 size = textureSize(uSceneDepth, 0);
  vec2 p = vUv * vec2(size) - 0.5;
  ivec2 base = ivec2(floor(p));
  vec2 w = p - vec2(base);
  ivec2 last = size - 1;
  float d00 = texelFetch(uSceneDepth, clamp(base, ivec2(0), last), 0).r;
  float d10 = texelFetch(uSceneDepth, clamp(base + ivec2(1, 0), ivec2(0), last), 0).r;
  float d01 = texelFetch(uSceneDepth, clamp(base + ivec2(0, 1), ivec2(0), last), 0).r;
  float d11 = texelFetch(uSceneDepth, clamp(base + ivec2(1, 1), ivec2(0), last), 0).r;
  float d = mix(mix(d00, d10, w.x), mix(d01, d11, w.x), w.y);
  float mm = 0.0;
  if (d < 1.0) {
    float n = uNearFar.x, f = uNearFar.y;
    float z = 2.0 * n * f / (f + n - (2.0 * d - 1.0) * (f - n));
    mm = depthReading(z, ij, uWidth, uint(uKey), uModel);
  }
  outColor = depthPack(mm);
}`;

const WARP_VS = `#version 300 es
precision highp float;
precision highp int;
${DEPTH_SENSOR_GLSL}
uniform sampler2D uDepth;       // the depth image, packed
uniform ivec2 uSize;            // its size in readings
uniform vec4 uFov;              // the camera's field of view: left, right, up, down tangents
uniform mat3 uRotation;         // camera frame -> eye frame at display
uniform vec3 uTranslation;
uniform mat4 uProjection;
uniform float uFar;             // the distance given to a place with no reading
out vec2 vUv;
const ivec2 CORNERS[6] = ivec2[6](
  ivec2(0, 0), ivec2(1, 0), ivec2(1, 1),
  ivec2(0, 0), ivec2(1, 1), ivec2(0, 1));
float corner(int index, int count) {
  return index <= 0 ? 0.0 : index >= count - 1 ? 1.0 : (float(index) + 0.5) / float(count);
}
void main() {
  int cell = gl_VertexID / 6;
  ivec2 ij = ivec2(cell % (uSize.x - 1), cell / (uSize.x - 1)) + CORNERS[gl_VertexID % 6];
  float mm = depthUnpack(texelFetch(uDepth, ij, 0));
  float z = mm > 0.0 ? mm / 1000.0 : uFar;
  vUv = vec2(corner(ij.x, uSize.x), corner(ij.y, uSize.y));
  vec2 t = vec2(mix(-uFov.x, uFov.y, vUv.x), mix(-uFov.w, uFov.z, vUv.y));
  vec3 p = uRotation * vec3(t * z, -z) + uTranslation;
  gl_Position = uProjection * vec4(p, 1.0);
}`;

const WARP_FS = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uVideo;
void main() {
  outColor = vec4(texture(uVideo, vUv).rgb, 1.0);
}`;

export class DepthSensorPass {
  private readonly program: Program;

  constructor(
    private readonly gl: GL,
    private readonly pass: FullscreenPass,
  ) {
    this.program = new Program(gl, FULLSCREEN_VS, SENSOR_FS, 'depth sensor');
  }

  /**
   * Draw one exposure's depth image into the bound target, which must have the
   * sensor's size. `sceneDepth` is the depth buffer of the camera frame,
   * rendered with the planes `near` and `far`; `key` is the exposure's.
   */
  draw(
    sceneDepth: WebGLTexture,
    near: number,
    far: number,
    model: DepthSensorModel,
    key: number,
  ): void {
    const gl = this.gl;
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    this.program
      .use()
      .vec2('uNearFar', near, far)
      .int('uWidth', model.width)
      .int('uKey', key)
      .vec4('uModel', model.minRange, model.maxRange, model.noiseBase, model.noiseQuadratic)
      .texture('uSceneDepth', 0, gl.TEXTURE_2D, sceneDepth);
    this.pass.draw();
  }
}

export interface VideoWarpInput {
  video: WebGLTexture;
  /** The packed depth image and its size in readings. */
  depth: WebGLTexture;
  width: number;
  height: number;
  /** The field of view of the camera, and so of the depth image. */
  cameraFov: FovTangents;
  /** The field of view to draw: the picture is the room as seen from the eye. */
  outputFov: FovTangents;
  /** Row-major 3×3 and a vector: a point in the camera's frame → the eye's frame at display. */
  rotation: ArrayLike<number>;
  translation: ArrayLike<number>;
  /** The distance given to a place with no reading, metres. */
  far: number;
}

export class VideoWarpPass {
  private readonly program: Program;
  private readonly vao: WebGLVertexArrayObject;

  constructor(private readonly gl: GL) {
    this.program = new Program(gl, WARP_VS, WARP_FS, 'video warp');
    const vao = gl.createVertexArray();
    if (!vao) throw new Error('WebGL: could not create a vertex array');
    this.vao = vao;
  }

  /** Draw into the bound target, which must have a depth buffer. Clears it first. */
  draw(input: VideoWarpInput): void {
    const gl = this.gl;
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    gl.clearColor(0, 0, 0, 1);
    gl.clearDepth(1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    const c = input.cameraFov,
      o = input.outputFov;
    const p = this.program.use();
    p.vec4('uFov', c.left, c.right, c.up, c.down)
      .mat3RowMajor('uRotation', input.rotation)
      .vec3('uTranslation', input.translation)
      .mat4(
        'uProjection',
        m4.perspectiveFromTangents(o.left, o.right, o.up, o.down, 0.05, Infinity),
      )
      .float('uFar', input.far)
      .texture('uVideo', 0, gl.TEXTURE_2D, input.video)
      .texture('uDepth', 1, gl.TEXTURE_2D, input.depth);
    gl.uniform2i(gl.getUniformLocation(this.program.handle, 'uSize'), input.width, input.height);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, (input.width - 1) * (input.height - 1) * 6);
    gl.bindVertexArray(null);
  }

  dispose(): void {
    this.gl.deleteVertexArray(this.vao);
  }
}
