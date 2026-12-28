/**
 * Draws the simulated world. Every view of the physical room goes through
 * here: what the wearer's eye would see directly, what each camera on the
 * headset sees, and the outside view of the whole scene.
 *
 * Lighting is deliberately simple and fixed: sunlight through the window with
 * a shadow map, a sky/ground ambient term, a few lamps without shadows, and a
 * darkening toward the corners of the room. Output is tone-mapped linear
 * colour (write it to an sRGB target), or luminance for a monochrome camera.
 */

import { m4 } from '../math/index.js';
import type { Mat4Like } from '../math/index.js';
import { VERTEX_STRIDE, type World, type WorldMesh } from '../sim/world.js';
import { Program, createTexture, type GL } from './gl.js';

const SHADOW_SIZE = 2048;
const MAX_LAMPS = 4;

const VS = `#version 300 es
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec2 aUv;
layout(location = 3) in float aLayer;
layout(location = 4) in vec3 aTint;
layout(location = 5) in float aEmissive;
uniform mat4 uViewProj;
uniform mat4 uModel;
uniform mat4 uShadowMatrix;
out vec3 vWorld;
out vec3 vNormal;
out vec2 vUv;
flat out float vLayer;
out vec3 vTint;
out float vEmissive;
out vec4 vShadow;
void main() {
  vec4 world = uModel * vec4(aPosition, 1.0);
  vWorld = world.xyz;
  vNormal = mat3(uModel) * aNormal;
  vUv = aUv;
  vLayer = aLayer;
  vTint = aTint;
  vEmissive = aEmissive;
  vShadow = uShadowMatrix * world;
  gl_Position = uViewProj * world;
}`;

const FS = `#version 300 es
precision highp float;
precision highp sampler2DArray;
precision highp sampler2DShadow;
in vec3 vWorld;
in vec3 vNormal;
in vec2 vUv;
flat in float vLayer;
in vec3 vTint;
in float vEmissive;
in vec4 vShadow;
uniform sampler2DArray uTextures;
uniform sampler2DShadow uShadowMap;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uSky;
uniform vec3 uGround;
uniform int uLampCount;
uniform vec3 uLampPos[${MAX_LAMPS}];
uniform vec3 uLampColor[${MAX_LAMPS}];
uniform vec3 uRoomMin;
uniform vec3 uRoomMax;
uniform float uExposure;
uniform int uMode; // 0: colour, 1: luminance (monochrome camera)
uniform vec3 uTintOverride; // multiplies the vertex tint (for moving props)
out vec4 outColor;

float sunVisibility(float ndl) {
  vec3 p = vShadow.xyz / vShadow.w * 0.5 + 0.5;
  if (p.x < 0.0 || p.x > 1.0 || p.y < 0.0 || p.y > 1.0 || p.z > 1.0) return 1.0;
  float bias = mix(0.0030, 0.0008, ndl);
  float texel = 1.0 / float(${SHADOW_SIZE});
  float sum = 0.0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      sum += texture(uShadowMap, vec3(p.xy + vec2(float(x), float(y)) * texel * 1.5, p.z - bias));
    }
  }
  return sum / 9.0;
}

// The shell of the room has no thickness. Where two of its surfaces meet, a point on one
// is within the shadow map's depth bias of the other, and the map cannot tell that it is
// in shadow: sunlight would leak in along the junction as a thin bright line. No sunlight
// reaches a junction of the shell (it comes in through the window), so it is faded out
// within a few centimetres of one.
float awayFromJunctions() {
  vec3 d = min(vWorld - uRoomMin, uRoomMax - vWorld);
  // The middle one of the three distances to the shell: small only where two surfaces meet.
  float middle = max(min(d.x, d.y), min(max(d.x, d.y), d.z));
  return smoothstep(0.035, 0.07, middle);
}

// Darkening toward the corners of the room: a stand-in for ambient occlusion.
float cornerOcclusion(vec3 n) {
  vec3 d = min(vWorld - uRoomMin, uRoomMax - vWorld);
  vec3 k = mix(vec3(0.62), vec3(1.0), smoothstep(vec3(0.0), vec3(0.45), d));
  vec3 w = 1.0 - abs(n);
  vec3 a = mix(vec3(1.0), k, w);
  return a.x * a.y * a.z;
}

// Filmic tone curve (the fit by K. Narkowicz to the ACES reference).
vec3 toneMap(vec3 x) {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}

void main() {
  vec3 n = normalize(vNormal);
  vec3 albedo = texture(uTextures, vec3(vUv, vLayer)).rgb * vTint * uTintOverride;
  float ndl = max(dot(n, -uSunDir), 0.0);
  vec3 light = mix(uGround, uSky, n.y * 0.5 + 0.5) * cornerOcclusion(n);
  light += uSunColor * ndl * sunVisibility(ndl) * awayFromJunctions();
  for (int i = 0; i < uLampCount; i++) {
    vec3 toLamp = uLampPos[i] - vWorld;
    float d2 = dot(toLamp, toLamp);
    light += uLampColor[i] * max(dot(n, toLamp * inversesqrt(d2)), 0.0) / (0.6 + d2);
  }
  vec3 color = albedo * light + albedo * vEmissive;
  color *= uExposure;
  if (uMode == 1) {
    float lum = dot(color, vec3(0.2126, 0.7152, 0.0722));
    // Sensor response: clip, then a square-root-like encoding into 8 bits.
    outColor = vec4(vec3(pow(clamp(lum, 0.0, 1.0), 1.0 / 2.2)), 1.0);
  } else {
    outColor = vec4(toneMap(color), 1.0);
  }
}`;

const SHADOW_VS = `#version 300 es
layout(location = 0) in vec3 aPosition;
layout(location = 5) in float aEmissive;
uniform mat4 uViewProj;
uniform mat4 uModel;
void main() {
  // Surfaces that give off light (the view through the window, lamp shades) cast no shadow.
  gl_Position = aEmissive > 0.0 ? vec4(2.0, 2.0, 2.0, 1.0) : uViewProj * uModel * vec4(aPosition, 1.0);
}`;

const SHADOW_FS = `#version 300 es
precision highp float;
void main() {}`;

/** A mesh uploaded to the GPU in the world's vertex layout. */
export class MeshGL {
  readonly vao: WebGLVertexArrayObject;
  readonly indexCount: number;
  private readonly buffers: WebGLBuffer[] = [];

  constructor(
    private readonly gl: GL,
    mesh: WorldMesh,
  ) {
    const vao = gl.createVertexArray();
    const vbo = gl.createBuffer();
    const ibo = gl.createBuffer();
    if (!vao || !vbo || !ibo) throw new Error('WebGL: could not create mesh buffers');
    this.vao = vao;
    this.buffers.push(vbo, ibo);
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.vertices, gl.STATIC_DRAW);
    const stride = VERTEX_STRIDE * 4;
    const attribute = (index: number, size: number, offset: number) => {
      gl.enableVertexAttribArray(index);
      gl.vertexAttribPointer(index, size, gl.FLOAT, false, stride, offset * 4);
    };
    attribute(0, 3, 0);
    attribute(1, 3, 3);
    attribute(2, 2, 6);
    attribute(3, 1, 8);
    attribute(4, 3, 9);
    attribute(5, 1, 12);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    this.indexCount = mesh.indices.length;
  }

  draw(): void {
    const gl = this.gl;
    gl.bindVertexArray(this.vao);
    gl.drawElements(gl.TRIANGLES, this.indexCount, gl.UNSIGNED_INT, 0);
    gl.bindVertexArray(null);
  }

  dispose(): void {
    for (const b of this.buffers) this.gl.deleteBuffer(b);
    this.gl.deleteVertexArray(this.vao);
  }
}

/** Something that moves, drawn with the world's lighting: a mesh and where it is. */
export interface Prop {
  mesh: MeshGL;
  /** Column-major model matrix. */
  model: Mat4Like;
  tint?: [number, number, number];
  castsShadow?: boolean;
}

export interface WorldViewOptions {
  /** Brightness multiplier before tone mapping. */
  exposure?: number;
  /** Render luminance as a monochrome camera would. */
  luminance?: boolean;
  /** Moving things to draw with the world. */
  props?: Prop[];
  /** Draw surfaces that face away from the viewer too. */
  doubleSided?: boolean;
}

const IDENTITY = m4.identity();

export class WorldRenderer {
  private readonly program: Program;
  private readonly shadowProgram: Program;
  private readonly staticMesh: MeshGL;
  private readonly textures: WebGLTexture;
  private readonly shadowMap: WebGLTexture;
  private readonly shadowFramebuffer: WebGLFramebuffer;
  private readonly shadowMatrix = m4.mat4();
  private shadowDirty = true;

  constructor(
    private readonly gl: GL,
    readonly world: World,
  ) {
    this.program = new Program(gl, VS, FS, 'world');
    this.shadowProgram = new Program(gl, SHADOW_VS, SHADOW_FS, 'shadow');
    this.staticMesh = new MeshGL(gl, world.mesh);

    // All surface textures in one array texture, with mipmaps.
    const tex = gl.createTexture();
    if (!tex) throw new Error('WebGL: could not create the texture array');
    this.textures = tex;
    const { size, layers } = world.textures;
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, tex);
    gl.texStorage3D(
      gl.TEXTURE_2D_ARRAY,
      Math.floor(Math.log2(size)) + 1,
      gl.SRGB8_ALPHA8,
      size,
      size,
      layers.length,
    );
    layers.forEach((pixels, i) => {
      gl.texSubImage3D(
        gl.TEXTURE_2D_ARRAY,
        0,
        0,
        0,
        i,
        size,
        size,
        1,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        pixels,
      );
    });
    gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT);
    const aniso = gl.getExtension('EXT_texture_filter_anisotropic');
    if (aniso) {
      const max = gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT) as number;
      gl.texParameterf(gl.TEXTURE_2D_ARRAY, aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, max));
    }

    // Shadow map: a depth texture sampled with hardware comparison.
    this.shadowMap = createTexture(gl, SHADOW_SIZE, SHADOW_SIZE, {
      internalFormat: gl.DEPTH_COMPONENT24,
      format: gl.DEPTH_COMPONENT,
      type: gl.UNSIGNED_INT,
    });
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL);
    const fb = gl.createFramebuffer();
    if (!fb) throw new Error('WebGL: could not create the shadow framebuffer');
    this.shadowFramebuffer = fb;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this.shadowMap, 0);
    gl.drawBuffers([gl.NONE]);
    gl.readBuffer(gl.NONE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    // The sun's view of the room: an orthographic box around it, looking along the light.
    const s = world.sun.direction;
    const b = world.bounds;
    const centre: [number, number, number] = [
      (b.minX + b.maxX) / 2,
      world.height / 2,
      (b.minZ + b.maxZ) / 2,
    ];
    const radius = 0.5 * Math.hypot(b.maxX - b.minX, world.height, b.maxZ - b.minZ) + 0.3;
    const eye: [number, number, number] = [
      centre[0] - s[0] * radius * 2,
      centre[1] - s[1] * radius * 2,
      centre[2] - s[2] * radius * 2,
    ];
    const view = m4.lookAt(eye, centre, Math.abs(s[1]) > 0.95 ? [1, 0, 0] : [0, 1, 0]);
    const proj = m4.orthographic(-radius, radius, -radius, radius, radius * 0.5, radius * 3.5);
    m4.mul(proj, view, this.shadowMatrix);
  }

  /** Mark the shadow map as stale (call when shadow-casting props have moved). */
  invalidateShadows(): void {
    this.shadowDirty = true;
  }

  private renderShadows(props: Prop[]): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFramebuffer);
    gl.viewport(0, 0, SHADOW_SIZE, SHADOW_SIZE);
    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    gl.depthFunc(gl.LESS);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.BLEND);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(1.5, 2.0);
    this.shadowProgram.use().mat4('uViewProj', this.shadowMatrix).mat4('uModel', IDENTITY);
    this.staticMesh.draw();
    for (const p of props) {
      if (!p.castsShadow) continue;
      this.shadowProgram.mat4('uModel', p.model);
      p.mesh.draw();
    }
    gl.disable(gl.POLYGON_OFFSET_FILL);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.shadowDirty = false;
  }

  /**
   * Draw the world into the currently bound target and viewport, which must
   * have a depth buffer. `view` and `projection` are column-major 4×4.
   */
  render(view: Mat4Like, projection: Mat4Like, options: WorldViewOptions = {}): void {
    const gl = this.gl;
    const props = options.props ?? [];
    if (this.shadowDirty || props.some((p) => p.castsShadow)) {
      // Rendering shadows rebinds the framebuffer; restore the caller's afterwards.
      const fb = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
      const vp = gl.getParameter(gl.VIEWPORT) as Int32Array;
      this.renderShadows(props);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.viewport(vp[0], vp[1], vp[2], vp[3]);
      if (props.some((p) => p.castsShadow)) this.shadowDirty = true;
    }

    const world = this.world;
    const viewProj = m4.mul(projection, view);
    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    gl.depthFunc(gl.LESS);
    gl.disable(gl.BLEND);
    if (options.doubleSided) gl.disable(gl.CULL_FACE);
    else {
      gl.enable(gl.CULL_FACE);
      gl.cullFace(gl.BACK);
    }

    const lampCount = Math.min(world.lamps.length, MAX_LAMPS);
    const lampPos = new Float32Array(MAX_LAMPS * 3);
    const lampColor = new Float32Array(MAX_LAMPS * 3);
    for (let i = 0; i < lampCount; i++) {
      lampPos.set(world.lamps[i].position, i * 3);
      lampColor.set(world.lamps[i].color, i * 3);
    }
    const b = world.bounds;
    const p = this.program.use();
    p.mat4('uViewProj', viewProj)
      .mat4('uModel', IDENTITY)
      .mat4('uShadowMatrix', this.shadowMatrix)
      .vec3('uSunDir', world.sun.direction)
      .vec3('uSunColor', world.sun.color)
      .vec3('uSky', world.ambient.sky)
      .vec3('uGround', world.ambient.ground)
      .int('uLampCount', lampCount)
      .vec3s('uLampPos[0]', lampPos)
      .vec3s('uLampColor[0]', lampColor)
      .vec3('uRoomMin', [b.minX, 0, b.minZ])
      .vec3('uRoomMax', [b.maxX, world.height, b.maxZ])
      .float('uExposure', options.exposure ?? 1)
      .int('uMode', options.luminance ? 1 : 0)
      .vec3('uTintOverride', [1, 1, 1])
      .texture('uTextures', 0, gl.TEXTURE_2D_ARRAY, this.textures)
      .texture('uShadowMap', 1, gl.TEXTURE_2D, this.shadowMap);
    this.staticMesh.draw();
    for (const prop of props) {
      p.mat4('uModel', prop.model).vec3('uTintOverride', prop.tint ?? [1, 1, 1]);
      prop.mesh.draw();
    }
    gl.disable(gl.CULL_FACE);
  }
}
