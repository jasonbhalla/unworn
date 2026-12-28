/**
 * The two ends of the display path, as GPU passes.
 *
 * `ComposePass` is the headset's compositor: for every pixel of the panel it
 * works out where that pixel will appear to the eye through the lens (lens
 * correction, per colour), turns that direction from where the head is
 * predicted to be when the panel lights up back to where the head was when
 * each layer was rendered (reprojection), and samples the layers there.
 *
 * `EyePass` is the physics the compositor is correcting for, run forwards: the
 * lit panel, seen through the lens, by an eye that keeps looking at the world
 * while the head moves. It is not part of the headset; it is how the simulator
 * shows what the wearer would see.
 */

import { LENS_GLSL, type LensModel } from '../display/lens.js';
import type { FovTangents, PanelExtent } from '../display/profile.js';
import { FULLSCREEN_VS, Program, type FullscreenPass, type GL } from './gl.js';

const COMPOSE_FS = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
${LENS_GLSL}
uniform vec4 uExtent;          // panel extent in rho: left, right, up, down
uniform int uCorrectDistortion;
uniform int uCorrectChroma;

uniform sampler2D uApp;        // the app's frame, premultiplied alpha
uniform vec4 uAppFov;          // left, right, up, down tangents
uniform mat3 uAppRotation;     // direction at display time -> direction in the app frame's render pose
uniform int uHasApp;

uniform sampler2D uVideo;      // passthrough video
uniform vec4 uVideoFov;
uniform mat3 uVideoRotation;
uniform int uHasVideo;

vec4 sampleLayer(sampler2D tex, vec4 fov, mat3 rotation, vec2 t) {
  vec3 d = rotation * vec3(t, -1.0);
  if (d.z > -1e-4) return vec4(0.0);
  vec2 s = d.xy / -d.z;
  vec2 uv = vec2((s.x + fov.x) / (fov.x + fov.y), (s.y + fov.w) / (fov.z + fov.w));
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return vec4(0.0);
  return texture(tex, uv);
}

void main() {
  vec2 rho = vec2(mix(-uExtent.x, uExtent.y, vUv.x), mix(-uExtent.w, uExtent.z, vUv.y));
  float r = length(rho);
  vec3 color = vec3(0.0);
  for (int c = 0; c < 3; c++) {
    // Where will this colour of this pixel appear to the eye? With correction
    // on, the compositor uses the lens model; off, it assumes an ideal lens.
    float a = uCorrectChroma == 1 ? uLensChromaA[c] : 0.0;
    float b = uCorrectChroma == 1 ? uLensChromaB[c] : 0.0;
    float scale;
    if (uCorrectDistortion == 1) {
      scale = r > 0.0 ? lensDistort(r, a, b) / r : 1.0;
    } else {
      scale = 1.0 + a + b * r * r;
    }
    vec2 t = rho * scale;
    vec4 app = uHasApp == 1 ? sampleLayer(uApp, uAppFov, uAppRotation, t) : vec4(0.0);
    vec4 video = uHasVideo == 1 ? sampleLayer(uVideo, uVideoFov, uVideoRotation, t) : vec4(0.0);
    color[c] = app[c] + video[c] * (1.0 - app.a);
  }
  // Nothing is drawn where the lens cannot show it.
  float seen = uCorrectDistortion == 1 ? lensDistort(r, 0.0, 0.0) : r;
  outColor = vec4(color * lensAperture(seen), 1.0);
}`;

export const MAX_EYE_SAMPLES = 8;

const EYE_FS = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
${LENS_GLSL}
uniform vec4 uExtent;
uniform sampler2D uPanel;
uniform sampler2D uWorld;      // the world seen directly (see-through optics)
uniform int uOptical;          // 1: world is seen directly and display light is added
uniform float uTransmittance;
uniform vec4 uViewFov;         // field of view of this picture: left, right, up, down tangents
uniform vec4 uWorldFov;        // field of view the direct world image was rendered with
uniform int uSampleCount;
uniform mat3 uSampleRotation[${MAX_EYE_SAMPLES}]; // direction now -> direction in the head frame when lit
uniform float uSampleWeight[${MAX_EYE_SAMPLES}];
uniform float uGamma;          // 1: encode for an sRGB screen
uniform float uBlackLevel;     // light given off by a black pixel, as a fraction of white

vec3 encode(vec3 c) {
  return mix(c * 12.92, 1.055 * pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

void main() {
  vec2 t0 = vec2(mix(-uViewFov.x, uViewFov.y, vUv.x), mix(-uViewFov.w, uViewFov.z, vUv.y));
  vec3 light = vec3(0.0);
  for (int i = 0; i < uSampleCount; i++) {
    vec3 d = uSampleRotation[i] * vec3(t0, -1.0);
    if (d.z > -1e-4) continue;
    vec2 t = d.xy / -d.z;
    float tr = length(t);
    float clear = lensAperture(tr);
    if (clear <= 0.0) continue;
    for (int c = 0; c < 3; c++) {
      // Which point of the panel does the lens bring to this direction, for this colour?
      float rr = tr > 0.0 ? lensUndistort(tr, uLensChromaA[c], uLensChromaB[c]) / tr : 1.0;
      vec2 rho = t * rr;
      vec2 uv = vec2((rho.x + uExtent.x) / (uExtent.x + uExtent.y), (rho.y + uExtent.w) / (uExtent.z + uExtent.w));
      if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) continue;
      // Soften the last pixels so that the panel edge is not a hard line.
      vec2 e = min(uv, 1.0 - uv);
      float edge = smoothstep(0.0, 0.004, min(e.x, e.y));
      light[c] += uSampleWeight[i] * edge * clear * (uBlackLevel + (1.0 - uBlackLevel) * texture(uPanel, uv)[c]);
    }
  }
  vec3 color = light;
  if (uOptical == 1) {
    vec2 wuv = vec2((t0.x + uWorldFov.x) / (uWorldFov.x + uWorldFov.y), (t0.y + uWorldFov.w) / (uWorldFov.z + uWorldFov.w));
    color = texture(uWorld, wuv).rgb * uTransmittance + light;
  }
  outColor = vec4(uGamma > 0.5 ? encode(clamp(color, 0.0, 1.0)) : color, 1.0);
}`;

const PRESENT_FS = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uTexture;
uniform int uMode;       // 0: colour, 1: premultiplied alpha over a checkerboard, 2: single channel (grey), 3: a packed depth image
uniform float uGamma;
uniform vec4 uRect;      // sub-rectangle of the texture to show: x, y, width, height
uniform vec2 uDepthRange; // for mode 3: the distances drawn as nearest and farthest, metres
vec3 encode(vec3 c) {
  return mix(c * 12.92, 1.055 * pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}
void main() {
  vec4 s = texture(uTexture, uRect.xy + vUv * uRect.zw);
  vec3 color = s.rgb;
  if (uMode == 1) {
    vec2 g = floor(gl_FragCoord.xy / 8.0);
    float check = mod(g.x + g.y, 2.0) < 1.0 ? 0.035 : 0.06;
    color = s.rgb + vec3(check) * (1.0 - s.a);
  } else if (uMode == 2) {
    color = vec3(s.r);
  } else if (uMode == 3) {
    // Nearest reading, so that each one shows as a square. Near is warm, far is cool.
    ivec2 size = textureSize(uTexture, 0);
    vec4 c = texelFetch(uTexture, ivec2((uRect.xy + vUv * uRect.zw) * vec2(size)), 0);
    float mm = floor(c.r * 255.0 + 0.5) * 256.0 + floor(c.g * 255.0 + 0.5);
    float k = clamp((mm / 1000.0 - uDepthRange.x) / (uDepthRange.y - uDepthRange.x), 0.0, 1.0);
    vec3 ramp[5] = vec3[5](
      vec3(1.0, 0.93, 0.45), vec3(0.98, 0.45, 0.1), vec3(0.72, 0.08, 0.32),
      vec3(0.27, 0.05, 0.5), vec3(0.02, 0.03, 0.2));
    float x = k * 4.0;
    int n = min(int(x), 3);
    color = mix(ramp[n], ramp[n + 1], x - float(n));
    if (mm == 0.0) color = vec3(0.0);
  }
  outColor = vec4(uGamma > 0.5 ? encode(clamp(color, 0.0, 1.0)) : color, 1.0);
}`;

function fov4(f: FovTangents): [number, number, number, number] {
  return [f.left, f.right, f.up, f.down];
}

function setLens(p: Program, lens: LensModel, extent: PanelExtent): void {
  p.vec2('uLensK', lens.k1, lens.k2)
    .vec3('uLensChromaA', lens.chromaA)
    .vec3('uLensChromaB', lens.chromaB)
    .float('uLensAperture', lens.aperture)
    .vec4('uExtent', extent.left, extent.right, extent.up, extent.down);
}

export interface ComposeLayer {
  texture: WebGLTexture;
  fov: FovTangents;
  /** Row-major 3×3: direction in the head frame at display time → head frame at render time. */
  rotation: ArrayLike<number>;
}

export interface ComposeInput {
  lens: LensModel;
  extent: PanelExtent;
  correctDistortion: boolean;
  correctChroma: boolean;
  app: ComposeLayer | null;
  video: ComposeLayer | null;
}

const IDENTITY3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];

export class ComposePass {
  private readonly program: Program;

  constructor(
    private readonly gl: GL,
    private readonly pass: FullscreenPass,
  ) {
    this.program = new Program(gl, FULLSCREEN_VS, COMPOSE_FS, 'compose');
  }

  /** Compose one eye's panel image into the bound target. */
  draw(input: ComposeInput): void {
    const gl = this.gl;
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    const p = this.program.use();
    setLens(p, input.lens, input.extent);
    p.int('uCorrectDistortion', input.correctDistortion ? 1 : 0).int(
      'uCorrectChroma',
      input.correctChroma ? 1 : 0,
    );
    const app = input.app,
      video = input.video;
    p.int('uHasApp', app ? 1 : 0)
      .vec4('uAppFov', ...fov4(app?.fov ?? { left: 1, right: 1, up: 1, down: 1 }))
      .mat3RowMajor('uAppRotation', app?.rotation ?? IDENTITY3)
      .texture('uApp', 0, gl.TEXTURE_2D, app?.texture ?? null);
    p.int('uHasVideo', video ? 1 : 0)
      .vec4('uVideoFov', ...fov4(video?.fov ?? { left: 1, right: 1, up: 1, down: 1 }))
      .mat3RowMajor('uVideoRotation', video?.rotation ?? IDENTITY3)
      .texture('uVideo', 1, gl.TEXTURE_2D, video?.texture ?? null);
    this.pass.draw();
  }
}

export interface EyeInput {
  lens: LensModel;
  extent: PanelExtent;
  panel: WebGLTexture;
  /** Field of view of the picture being drawn. */
  viewFov: FovTangents;
  /**
   * The moments within the current refresh at which the panel was lit, each as
   * a row-major 3×3 taking a direction in the head frame now to the head frame
   * at that moment, with a weight. One sample is a short flash; several spread
   * over time is a panel that stays lit while the head moves.
   */
  rotations: Float32Array | number[];
  weights: Float32Array | number[];
  sampleCount: number;
  /** For see-through optics: the world as seen directly, and its field of view. */
  world: { texture: WebGLTexture; fov: FovTangents; transmittance: number } | null;
  /** Encode for an sRGB screen (when drawing to the canvas). */
  encode: boolean;
  /** Light given off by a black pixel, as a fraction of white. */
  blackLevel: number;
}

export class EyePass {
  private readonly program: Program;

  constructor(
    private readonly gl: GL,
    private readonly pass: FullscreenPass,
  ) {
    this.program = new Program(gl, FULLSCREEN_VS, EYE_FS, 'eye');
  }

  /** Draw what the eye sees into the bound target and viewport. */
  draw(input: EyeInput): void {
    const gl = this.gl;
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    const p = this.program.use();
    setLens(p, input.lens, input.extent);
    const n = Math.min(input.sampleCount, MAX_EYE_SAMPLES);
    const rotations = new Float32Array(9 * MAX_EYE_SAMPLES);
    const weights = new Float32Array(MAX_EYE_SAMPLES);
    for (let i = 0; i < 9 * n; i++) rotations[i] = input.rotations[i];
    for (let i = 0; i < n; i++) weights[i] = input.weights[i];
    p.int('uSampleCount', n)
      .mat3sRowMajor('uSampleRotation[0]', rotations, MAX_EYE_SAMPLES)
      .floats('uSampleWeight[0]', weights)
      .vec4('uViewFov', ...fov4(input.viewFov))
      .float('uGamma', input.encode ? 1 : 0)
      .float('uBlackLevel', input.blackLevel)
      .texture('uPanel', 0, gl.TEXTURE_2D, input.panel);
    if (input.world) {
      p.int('uOptical', 1)
        .float('uTransmittance', input.world.transmittance)
        .vec4('uWorldFov', ...fov4(input.world.fov))
        .texture('uWorld', 1, gl.TEXTURE_2D, input.world.texture);
    } else {
      p.int('uOptical', 0).texture('uWorld', 1, gl.TEXTURE_2D, null);
    }
    this.pass.draw();
  }
}

export type PresentMode = 'color' | 'alpha' | 'grey' | 'depth';

/** Shows a texture in the bound viewport: for the small views of each stage's output. */
export class PresentPass {
  private readonly program: Program;

  constructor(
    private readonly gl: GL,
    private readonly pass: FullscreenPass,
  ) {
    this.program = new Program(gl, FULLSCREEN_VS, PRESENT_FS, 'present');
  }

  draw(
    texture: WebGLTexture,
    mode: PresentMode = 'color',
    encode = true,
    rect: [number, number, number, number] = [0, 0, 1, 1],
    depthRange: [number, number] = [0, 5],
  ): void {
    const gl = this.gl;
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    this.program
      .use()
      .int('uMode', mode === 'color' ? 0 : mode === 'alpha' ? 1 : mode === 'grey' ? 2 : 3)
      .vec2('uDepthRange', depthRange[0], depthRange[1])
      .float('uGamma', encode ? 1 : 0)
      .vec4('uRect', rect[0], rect[1], rect[2], rect[3])
      .texture('uTexture', 0, gl.TEXTURE_2D, texture);
    this.pass.draw();
  }
}
