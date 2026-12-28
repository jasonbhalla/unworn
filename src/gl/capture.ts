/**
 * Takes a picture drawn by someone else's code (the canvas of a web page) into
 * the simulator's own colour convention.
 *
 * A page's canvas holds sRGB-encoded colour, premultiplied by alpha unless the
 * page asked otherwise. The simulator's images are linear colour premultiplied
 * by alpha, stored in sRGB textures. The conversion undoes the premultiplication,
 * decodes, and multiplies again, so that half-transparent pixels keep their colour.
 */

import { FullscreenPass, Program, type GL } from './gl.js';

const VS = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const FS = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uSource;   // sRGB-encoded, premultiplied alpha
uniform vec4 uRect;          // x0, y0, x1, y1 of the part to take, in texture coordinates
uniform int uOpaque;         // 1: ignore the source's alpha
out vec4 outColor;

vec3 decode(vec3 c) {
  return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(vec3(0.04045), c));
}

void main() {
  vec4 s = texture(uSource, mix(uRect.xy, uRect.zw, vUv));
  if (uOpaque == 1) {
    outColor = vec4(decode(s.rgb), 1.0);
  } else {
    vec3 straight = s.a > 0.0 ? min(s.rgb / s.a, vec3(1.0)) : vec3(0.0);
    outColor = vec4(decode(straight) * s.a, s.a);
  }
}`;

/** Anything WebGL can read pixels from: a canvas, a video frame, an image. */
export type ImageSource = TexImageSource;

export interface CaptureRect {
  /** In pixels of the source, origin at the bottom left (as WebGL viewports are). */
  x: number;
  y: number;
  width: number;
  height: number;
}

export class CapturePass {
  private readonly program: Program;
  private readonly texture: WebGLTexture;
  private width = 0;
  private height = 0;

  constructor(
    private readonly gl: GL,
    private readonly pass: FullscreenPass,
  ) {
    this.program = new Program(gl, VS, FS, 'capture');
    const texture = gl.createTexture();
    if (!texture) throw new Error('WebGL: could not create a texture');
    this.texture = texture;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  /** Copy the source's pixels to the GPU. `width` and `height` are the source's size in pixels. */
  load(source: ImageSource, width: number, height: number): void {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    // Bottom row first, as WebGL addresses its own images; colour exactly as stored.
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.BROWSER_DEFAULT_WEBGL);
    gl.bindTexture(gl.TEXTURE_2D, null);
    this.width = width;
    this.height = height;
  }

  /** Draw one rectangle of the loaded picture into the bound target, filling its viewport. */
  draw(rect: CaptureRect, opaque: boolean): void {
    const gl = this.gl;
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    this.program
      .use()
      .vec4(
        'uRect',
        rect.x / this.width,
        rect.y / this.height,
        (rect.x + rect.width) / this.width,
        (rect.y + rect.height) / this.height,
      )
      .int('uOpaque', opaque ? 1 : 0)
      .texture('uSource', 0, gl.TEXTURE_2D, this.texture);
    this.pass.draw();
  }

  dispose(): void {
    this.gl.deleteTexture(this.texture);
  }
}
