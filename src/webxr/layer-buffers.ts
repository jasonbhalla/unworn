/**
 * The framebuffer of an immersive session's `XRWebGLLayer`, and the way each finished frame leaves
 * the page's WebGL context.
 *
 * A device gives the layer a framebuffer of its own (WebXR Device API, "opaque framebuffer"): it
 * has alpha, depth, stencil and antialiasing as the layer asked, whatever the canvas has; it is
 * cleared before every frame; and it can be drawn to only while the frame's callbacks run. This
 * file makes such a framebuffer in the page's WebGL 2 context:
 *
 * - colour is RGBA8, or RGB8 for a layer made with `alpha: false`; depth and stencil are one
 *   renderbuffer of the format that holds what was asked for;
 * - an antialiased layer draws into multisampled renderbuffers, which are resolved into a texture
 *   when the frame ends;
 * - between frames the buffers are taken off the framebuffer, so that drawing to it then fails
 *   with `INVALID_FRAMEBUFFER_OPERATION` as on a device, and nothing drawn outside a frame can
 *   show up in one.
 *
 * The emulated device draws in a WebGL context of its own, and one context can read nothing of
 * another but its canvas. So when a frame ends its colour is copied into the page's canvas with
 * one draw, and the canvas is what the device is handed. `blitFramebuffer` cannot do this copy:
 * WebGL 2 refuses a blit into a multisampled framebuffer, which the drawing buffer of an
 * antialiased canvas is. Where the canvas cannot hold the frame's alpha (its context has no alpha
 * channel, or its colours are not premultiplied), the canvas is made twice as high and the alpha
 * is written above the colour as grey.
 *
 * All of this is done in the page's context, between the page's own calls, so every piece of
 * state it touches is put back exactly as it was found: `Borrowed` below keeps the list. Reading
 * some of that state (the write masks) makes the browser wait for its graphics process, which
 * costs more the more the page has just drawn; it is read once a frame, in one place, and nothing
 * is read that way when a frame starts.
 *
 * A page may have told its canvas to draw nowhere or to be read from nowhere (`drawBuffers` or
 * `readBuffer` with `NONE` while no framebuffer is bound). Chrome 159 was measured to handle an
 * antialiased canvas in that state badly in three ways, each written down where it is kept away:
 * `resizeCanvas()`, `Borrowed.canvas()` and `LayerBuffers.handedOver()`. In short, whenever this
 * file resizes the canvas or draws anything anywhere, the canvas draws to `BACK` for that long,
 * and it can be read from the moment a frame is copied into it until the device has taken it.
 *
 * Not covered: state that belongs to WebGL extensions the page has enabled (a blend state or
 * colour mask for each draw buffer, clip distances, the polygon mode), and a transform feedback or
 * query that the page leaves running when its frame ends.
 */

// WebGL constants, by the names the WebGL 2 specification gives them. Each is typed by its
// declaration in TypeScript's DOM library, so that a wrong number does not compile.
type GL = WebGL2RenderingContext;
const DRAW_FRAMEBUFFER: GL['DRAW_FRAMEBUFFER'] = 0x8ca9;
const READ_FRAMEBUFFER: GL['READ_FRAMEBUFFER'] = 0x8ca8;
const DRAW_FRAMEBUFFER_BINDING: GL['DRAW_FRAMEBUFFER_BINDING'] = 0x8ca6;
const READ_FRAMEBUFFER_BINDING: GL['READ_FRAMEBUFFER_BINDING'] = 0x8caa;
const FRAMEBUFFER_COMPLETE: GL['FRAMEBUFFER_COMPLETE'] = 0x8cd5;
const RENDERBUFFER: GL['RENDERBUFFER'] = 0x8d41;
const RENDERBUFFER_BINDING: GL['RENDERBUFFER_BINDING'] = 0x8ca7;
const COLOR_ATTACHMENT0: GL['COLOR_ATTACHMENT0'] = 0x8ce0;
const DEPTH_ATTACHMENT: GL['DEPTH_ATTACHMENT'] = 0x8d00;
const STENCIL_ATTACHMENT: GL['STENCIL_ATTACHMENT'] = 0x8d20;
const DEPTH_STENCIL_ATTACHMENT: GL['DEPTH_STENCIL_ATTACHMENT'] = 0x821a;
const RGBA8: GL['RGBA8'] = 0x8058;
const RGB8: GL['RGB8'] = 0x8051;
const DEPTH_COMPONENT24: GL['DEPTH_COMPONENT24'] = 0x81a6;
const DEPTH24_STENCIL8: GL['DEPTH24_STENCIL8'] = 0x88f0;
const STENCIL_INDEX8: GL['STENCIL_INDEX8'] = 0x8d48;
const MAX_SAMPLES: GL['MAX_SAMPLES'] = 0x8d57;
const MAX_RENDERBUFFER_SIZE: GL['MAX_RENDERBUFFER_SIZE'] = 0x84e8;
const MAX_TEXTURE_SIZE: GL['MAX_TEXTURE_SIZE'] = 0x0d33;
const MAX_DRAW_BUFFERS: GL['MAX_DRAW_BUFFERS'] = 0x8824;
const DRAW_BUFFER0: GL['DRAW_BUFFER0'] = 0x8825;
const READ_BUFFER: GL['READ_BUFFER'] = 0x0c02;
const BACK: GL['BACK'] = 0x0405;
const FRONT: GL['FRONT'] = 0x0404;
const NONE: GL['NONE'] = 0;
const TEXTURE_2D: GL['TEXTURE_2D'] = 0x0de1;
const TEXTURE_BINDING_2D: GL['TEXTURE_BINDING_2D'] = 0x8069;
const TEXTURE_MIN_FILTER: GL['TEXTURE_MIN_FILTER'] = 0x2801;
const TEXTURE_MAG_FILTER: GL['TEXTURE_MAG_FILTER'] = 0x2800;
const NEAREST: GL['NEAREST'] = 0x2600;
const ACTIVE_TEXTURE: GL['ACTIVE_TEXTURE'] = 0x84e0;
const TEXTURE0: GL['TEXTURE0'] = 0x84c0;
const SAMPLER_BINDING: GL['SAMPLER_BINDING'] = 0x8919;
const CURRENT_PROGRAM: GL['CURRENT_PROGRAM'] = 0x8b8d;
const VERTEX_ARRAY_BINDING: GL['VERTEX_ARRAY_BINDING'] = 0x85b5;
const VIEWPORT: GL['VIEWPORT'] = 0x0ba2;
const SCISSOR_TEST: GL['SCISSOR_TEST'] = 0x0c11;
const RASTERIZER_DISCARD: GL['RASTERIZER_DISCARD'] = 0x8c89;
const BLEND: GL['BLEND'] = 0x0be2;
const DEPTH_TEST: GL['DEPTH_TEST'] = 0x0b71;
const STENCIL_TEST: GL['STENCIL_TEST'] = 0x0b90;
const CULL_FACE: GL['CULL_FACE'] = 0x0b44;
const DITHER: GL['DITHER'] = 0x0bd0;
const SAMPLE_COVERAGE: GL['SAMPLE_COVERAGE'] = 0x80a0;
const SAMPLE_ALPHA_TO_COVERAGE: GL['SAMPLE_ALPHA_TO_COVERAGE'] = 0x809e;
const COLOR_WRITEMASK: GL['COLOR_WRITEMASK'] = 0x0c23;
const DEPTH_WRITEMASK: GL['DEPTH_WRITEMASK'] = 0x0b72;
const STENCIL_WRITEMASK: GL['STENCIL_WRITEMASK'] = 0x0b98;
const COLOR: GL['COLOR'] = 0x1800;
const DEPTH: GL['DEPTH'] = 0x1801;
const STENCIL: GL['STENCIL'] = 0x1802;
const DEPTH_STENCIL: GL['DEPTH_STENCIL'] = 0x84f9;
const COLOR_BUFFER_BIT: GL['COLOR_BUFFER_BIT'] = 0x4000;
const TRIANGLES: GL['TRIANGLES'] = 0x0004;
const VERTEX_SHADER: GL['VERTEX_SHADER'] = 0x8b31;
const FRAGMENT_SHADER: GL['FRAGMENT_SHADER'] = 0x8b30;
const LINK_STATUS: GL['LINK_STATUS'] = 0x8b82;

/** Samples per pixel of an antialiased framebuffer: what a browser gives an antialiased canvas. */
const SAMPLES = 4;

/** The stencil bits the framebuffer can have. */
const STENCIL_BITS = 0xff;

/** What the copy into the canvas must not be changed by. */
const OFF_FOR_THE_COPY: readonly number[] = [
  BLEND,
  DEPTH_TEST,
  STENCIL_TEST,
  CULL_FACE,
  DITHER,
  SAMPLE_COVERAGE,
  SAMPLE_ALPHA_TO_COVERAGE,
];

// One triangle that covers the whole viewport, made from the vertex number alone: no buffers and
// no vertex attributes are involved, so none of the page's have to be set aside.
const COPY_VS = `#version 300 es
void main() {
  gl_Position = vec4(
    float((gl_VertexID << 1) & 2) * 2.0 - 1.0, float(gl_VertexID & 2) * 2.0 - 1.0, 0.0, 1.0);
}`;

// Each pixel of the canvas takes the texel at its own position, so the copy is exact and does not
// depend on which way up the triangle was drawn.
const COPY_FS = `#version 300 es
precision highp float;
uniform highp sampler2D uFrame;
uniform int uAlpha;  // 0: with the frame's alpha. 1: opaque. 2: opaque, the alpha above as grey.
uniform int uRows;   // the frame's height in pixels
out vec4 color;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  if (uAlpha == 2 && p.y >= uRows) {
    color = vec4(vec3(texelFetch(uFrame, ivec2(p.x, p.y - uRows), 0).a), 1.0);
  } else {
    vec4 texel = texelFetch(uFrame, p, 0);
    color = uAlpha == 0 ? texel : vec4(texel.rgb, 1.0);
  }
}`;

/** What a layer asked its framebuffer to have. */
export interface LayerBufferOptions {
  antialias: boolean;
  depth: boolean;
  stencil: boolean;
  alpha: boolean;
}

/**
 * How a frame's alpha travels in the canvas. `'kept'`: in the canvas's own alpha channel.
 * `'opaque'`: not at all; the canvas is written opaque. `'above'`: as grey in a second copy of
 * the frame directly above the first, in a canvas written opaque.
 */
export type FrameAlpha = 'kept' | 'opaque' | 'above';

/**
 * The page's WebGL state that a piece of work has changed, so that it can all be put back. Each
 * method changes one thing if it is not already as wanted and remembers how to undo that;
 * `restore()` undoes everything, last change first.
 */
class Borrowed {
  private readonly undo: (() => void)[] = [];
  private framebuffersSaved = false;
  private colorOpen = false;

  constructor(private readonly gl: GL) {}

  /** Bind `framebuffer` to draw to. */
  drawTo(framebuffer: WebGLFramebuffer | null): void {
    this.saveFramebuffers();
    this.gl.bindFramebuffer(DRAW_FRAMEBUFFER, framebuffer);
  }

  /** Bind `framebuffer` to read from. */
  readFrom(framebuffer: WebGLFramebuffer | null): void {
    this.saveFramebuffers();
    this.gl.bindFramebuffer(READ_FRAMEBUFFER, framebuffer);
  }

  private saveFramebuffers(): void {
    if (this.framebuffersSaved) return;
    this.framebuffersSaved = true;
    const gl = this.gl;
    const draw = gl.getParameter(DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const read = gl.getParameter(READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    this.undo.push(() => {
      gl.bindFramebuffer(DRAW_FRAMEBUFFER, draw);
      gl.bindFramebuffer(READ_FRAMEBUFFER, read);
    });
  }

  /** Turn a capability off. */
  disable(capability: number): void {
    const gl = this.gl;
    if (!gl.isEnabled(capability)) return;
    gl.disable(capability);
    this.undo.push(() => gl.enable(capability));
  }

  /**
   * Make the framebuffer bound for drawing write its colour to `buffer` (`BACK` for the canvas,
   * `COLOR_ATTACHMENT0` for a framebuffer object). A page can have pointed it elsewhere, or
   * nowhere, with `drawBuffers`.
   */
  drawBuffer(framebuffer: WebGLFramebuffer | null, buffer: number): void {
    const gl = this.gl;
    if (gl.getParameter(DRAW_BUFFER0) === buffer) return;
    const count = framebuffer === null ? 1 : (gl.getParameter(MAX_DRAW_BUFFERS) as number);
    const before: number[] = [];
    for (let i = 0; i < count; i++) before.push(gl.getParameter(DRAW_BUFFER0 + i) as number);
    gl.drawBuffers([buffer]);
    this.undo.push(() => {
      gl.bindFramebuffer(DRAW_FRAMEBUFFER, framebuffer);
      gl.drawBuffers(before);
    });
  }

  /**
   * Bind the canvas for drawing with `BACK` as its draw buffer, for as long as the borrowing
   * lasts. A page can have made it `NONE`. Besides making the canvas something that can be drawn
   * to, this keeps a fault of Chrome's away (seen in version 159, with a graphics card and
   * without): when a draw, a `clearBuffer` call or a `readPixels` on another framebuffer is the
   * first thing after the browser has shown an antialiased canvas, and the canvas's draw buffer
   * is `NONE` at that moment, nothing can be drawn to that canvas ever again.
   */
  canvas(): void {
    this.drawTo(null);
    this.drawBuffer(null, BACK);
  }

  /** Make the framebuffer bound for reading give its first colour attachment. */
  readBuffer(framebuffer: WebGLFramebuffer): void {
    const gl = this.gl;
    const before = gl.getParameter(READ_BUFFER) as number;
    if (before === COLOR_ATTACHMENT0) return;
    gl.readBuffer(COLOR_ATTACHMENT0);
    this.undo.push(() => {
      gl.bindFramebuffer(READ_FRAMEBUFFER, framebuffer);
      gl.readBuffer(before);
    });
  }

  /** Let every colour channel be written. */
  colorMask(): void {
    if (this.colorOpen) return;
    this.colorOpen = true;
    const gl = this.gl;
    const mask = gl.getParameter(COLOR_WRITEMASK) as ArrayLike<boolean>;
    if (mask[0] && mask[1] && mask[2] && mask[3]) return;
    gl.colorMask(true, true, true, true);
    this.undo.push(() => gl.colorMask(mask[0], mask[1], mask[2], mask[3]));
  }

  /** Let depth be written. */
  depthMask(): void {
    const gl = this.gl;
    if (gl.getParameter(DEPTH_WRITEMASK) === true) return;
    gl.depthMask(true);
    this.undo.push(() => gl.depthMask(false));
  }

  /** Let every stencil bit be cleared. A clear goes by the mask for front faces. */
  stencilMask(): void {
    const gl = this.gl;
    const mask = gl.getParameter(STENCIL_WRITEMASK) as number;
    if ((mask & STENCIL_BITS) === STENCIL_BITS) return;
    gl.stencilMaskSeparate(FRONT, STENCIL_BITS);
    this.undo.push(() => gl.stencilMaskSeparate(FRONT, mask));
  }

  viewport(width: number, height: number): void {
    const gl = this.gl;
    const box = gl.getParameter(VIEWPORT) as ArrayLike<number>;
    if (box[0] === 0 && box[1] === 0 && box[2] === width && box[3] === height) return;
    const [x, y, w, h] = [box[0], box[1], box[2], box[3]];
    gl.viewport(0, 0, width, height);
    this.undo.push(() => gl.viewport(x, y, w, h));
  }

  /**
   * Make `program` the one that draws. False when the context would not take it, which is what
   * happens while a transform feedback of the page's is running.
   */
  program(program: WebGLProgram): boolean {
    const gl = this.gl;
    const before = gl.getParameter(CURRENT_PROGRAM) as WebGLProgram | null;
    if (before === program) return true;
    gl.useProgram(program);
    if (gl.getParameter(CURRENT_PROGRAM) !== program) return false;
    this.undo.push(() => gl.useProgram(before));
    return true;
  }

  vertexArray(vertexArray: WebGLVertexArrayObject): void {
    const gl = this.gl;
    const before = gl.getParameter(VERTEX_ARRAY_BINDING) as WebGLVertexArrayObject | null;
    gl.bindVertexArray(vertexArray);
    this.undo.push(() => gl.bindVertexArray(before));
  }

  /**
   * Bind `texture` to the texture unit that is active, with no sampler object in its way, and
   * return the unit's number. The active unit itself is left alone.
   */
  texture(texture: WebGLTexture): number {
    const gl = this.gl;
    const unit = (gl.getParameter(ACTIVE_TEXTURE) as number) - TEXTURE0;
    const before = gl.getParameter(TEXTURE_BINDING_2D) as WebGLTexture | null;
    gl.bindTexture(TEXTURE_2D, texture);
    this.undo.push(() => gl.bindTexture(TEXTURE_2D, before));
    const sampler = gl.getParameter(SAMPLER_BINDING) as WebGLSampler | null;
    if (sampler !== null) {
      gl.bindSampler(unit, null);
      this.undo.push(() => gl.bindSampler(unit, sampler));
    }
    return unit;
  }

  renderbuffer(renderbuffer: WebGLRenderbuffer): void {
    const gl = this.gl;
    const before = gl.getParameter(RENDERBUFFER_BINDING) as WebGLRenderbuffer | null;
    gl.bindRenderbuffer(RENDERBUFFER, renderbuffer);
    this.undo.push(() => gl.bindRenderbuffer(RENDERBUFFER, before));
  }

  restore(): void {
    for (let i = this.undo.length - 1; i >= 0; i--) this.undo[i]();
    this.undo.length = 0;
    this.framebuffersSaved = false;
    this.colorOpen = false;
  }
}

/** The WebGL objects of one layer's framebuffer. */
interface Objects {
  framebuffer: WebGLFramebuffer;
  /** Where the multisampled colour is resolved to; null when the framebuffer is not multisampled. */
  resolveFramebuffer: WebGLFramebuffer | null;
  /** The frame's colour, one sample a pixel: what is copied into the canvas. */
  texture: WebGLTexture | null;
  /** The multisampled colour; null when the framebuffer is not multisampled. */
  color: WebGLRenderbuffer | null;
  /** Depth, stencil or both; null when the layer asked for neither. */
  depthStencil: WebGLRenderbuffer | null;
  program: WebGLProgram;
  vertexArray: WebGLVertexArrayObject;
  uFrame: WebGLUniformLocation | null;
  uAlpha: WebGLUniformLocation | null;
  uRows: WebGLUniformLocation | null;
}

/**
 * Give a canvas another size. `gl` is the canvas's WebGL 2 context when it has one.
 *
 * Chrome (seen in version 159, with a graphics card and without) can no longer draw to an
 * antialiased canvas whose size changed while its draw buffer was `NONE`, whatever is asked of it
 * afterwards. So the draw buffer is `BACK` while the size changes, and then what the page made it.
 */
export function resizeCanvas(
  gl: GL | null,
  canvas: { width: number; height: number },
  width: number,
  height: number,
): void {
  if (canvas.width === width && canvas.height === height) return;
  const borrowed = gl !== null && !gl.isContextLost() ? new Borrowed(gl) : null;
  try {
    borrowed?.canvas();
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
  } finally {
    borrowed?.restore();
  }
}

const TRANSPARENT = new Float32Array([0, 0, 0, 0]);
const FARTHEST = new Float32Array([1]);
const NO_STENCIL = new Int32Array([0]);

/**
 * A layer's framebuffer in the page's WebGL 2 context. `open()` before a frame's callbacks and
 * `close()` after them; `release()` when the session ends.
 */
export class LayerBuffers {
  /** Width of the framebuffer, pixels. */
  width = 0;
  /** Height of the framebuffer, pixels. */
  height = 0;
  /** Samples per pixel; 0 when the framebuffer is not multisampled. */
  samples = 0;

  private objects: Objects | null = null;
  /** The framebuffer object, kept after `release()` so that the layer still has one to name. */
  private lastFramebuffer: WebGLFramebuffer | null = null;
  /** The largest width or height the context can give a renderbuffer and a texture. */
  private limit = 0;
  /** True from the moment the context is seen lost until the objects have been made again. */
  private lost = false;
  private released = false;
  /** True while the buffers are attached: between `open()` and `close()`. */
  private attached = false;
  /** The canvas's read buffer as the page left it, while `close()` holds it at `BACK`. */
  private heldReadBuffer: number | null = null;
  private readonly onLost = (): void => {
    this.lost = true;
  };

  /**
   * Make a framebuffer of `width` × `height` pixels, or as near as the context allows. Throws an
   * `Error` that says why when the context cannot give one.
   */
  constructor(
    private readonly gl: GL,
    width: number,
    height: number,
    private readonly options: LayerBufferOptions,
  ) {
    this.build(width, height);
    // Every object of a lost context is gone for good. The event is the one sure sign: a context
    // can be lost and restored between two frames.
    (gl.canvas as Partial<EventTarget>).addEventListener?.('webglcontextlost', this.onLost);
  }

  /**
   * The framebuffer the page draws into. The same object for as long as the context lives; a new
   * one once a lost context has been restored.
   */
  get framebuffer(): WebGLFramebuffer | null {
    return this.objects?.framebuffer ?? this.lastFramebuffer;
  }

  /**
   * Give the framebuffer another size, if it has not got it already. Its contents are cleared.
   * Does nothing while the context is lost: the size is taken up when the framebuffer is rebuilt.
   */
  resize(width: number, height: number): void {
    const w = this.clamp(width);
    const h = this.clamp(height);
    if (w === this.width && h === this.height) return;
    if (this.objects === null || !this.usable()) {
      this.width = w;
      this.height = h;
      return;
    }
    const { width: oldWidth, height: oldHeight } = this;
    try {
      this.allocate(this.objects, w, h);
    } catch {
      try {
        // The context could not give the new size: keep drawing at the old one.
        this.allocate(this.objects, oldWidth, oldHeight);
      } catch {
        // Nor the old one any more. Everything is made again when the next frame starts.
        this.lost = true;
      }
    }
  }

  /**
   * Before a frame's callbacks: make the framebuffer complete, so that the page can draw into it.
   * After a lost context has come back, everything is made again first.
   */
  open(): void {
    if (this.released) return;
    const gl = this.gl;
    this.handedOver();
    if (gl.isContextLost()) {
      this.lost = true;
      return;
    }
    if (this.lost) {
      // The old objects died with the old context; there is nothing to delete.
      this.objects = null;
      try {
        this.build(this.width, this.height);
      } catch {
        return;
      }
      this.lost = false;
    }
    const objects = this.objects;
    if (objects === null || this.attached) return;
    const borrowed = new Borrowed(gl);
    try {
      borrowed.canvas();
      borrowed.drawTo(objects.framebuffer);
      this.attach(objects, true);
      // Chrome clears a canvas it has shown just before the next thing that is drawn anywhere
      // in the context, and that must not happen while the canvas's draw buffer is NONE (see
      // `Borrowed.canvas`). A page may make it NONE in the middle of its frame, so the clear is
      // called for now. Clearing a stencil buffer does that and changes nothing else: every
      // stencil value of this framebuffer, if it has any, is 0 already.
      gl.clearBufferiv(STENCIL, 0, NO_STENCIL);
    } finally {
      borrowed.restore();
    }
  }

  /**
   * After a frame's callbacks. With `copy`, the frame is copied into the canvas, whose drawing
   * buffer must be at least `width` pixels wide and `height` high (twice that for `'above'`).
   * With `drawn` (the page had its turn), the framebuffer is cleared for the next frame: colour
   * to transparent black, depth to 1, stencil to 0. Either way it is then made incomplete until
   * the next `open()`. Returns false when the frame is lost with its context, or could not be
   * copied as asked.
   *
   * Everything of the page's WebGL state is as it was afterwards, but for one thing after a
   * copy: the canvas's read buffer, if the page had made it `NONE`, stays `BACK` until
   * `handedOver()` is called, which must be once the device has taken the frame.
   */
  close(drawn: boolean, copy: FrameAlpha | null): boolean {
    const objects = this.objects;
    if (objects === null || !this.attached || !this.usable()) {
      this.attached = false;
      return false;
    }
    const gl = this.gl;
    const borrowed = new Borrowed(gl);
    let done = true;
    try {
      if (drawn) {
        borrowed.canvas();
        // The scissor rectangle limits a blit and a clear as it does a draw; with rasterizer
        // discard on, a clear does nothing.
        borrowed.disable(SCISSOR_TEST);
        borrowed.disable(RASTERIZER_DISCARD);
        if (copy !== null) {
          this.resolve(objects, borrowed);
          done = this.copyToCanvas(objects, copy, borrowed);
        }
        borrowed.drawTo(objects.framebuffer);
        this.clear(objects, borrowed);
      } else {
        borrowed.drawTo(objects.framebuffer);
      }
      this.attach(objects, false);
    } finally {
      borrowed.restore();
    }
    return done;
  }

  /**
   * After the device has taken the frame from the canvas: give the canvas's read buffer back to
   * the page as the page left it. The browser cannot copy anything out of an antialiased canvas
   * whose read buffer is `NONE` (Chrome 159, with a graphics card and without: the copy is empty
   * and the page gets an INVALID_OPERATION), so `close()` holds it at `BACK` until here.
   */
  handedOver(): void {
    const readBuffer = this.heldReadBuffer;
    if (readBuffer === null) return;
    this.heldReadBuffer = null;
    const gl = this.gl;
    if (gl.isContextLost()) return;
    const before = gl.getParameter(READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    if (before !== null) gl.bindFramebuffer(READ_FRAMEBUFFER, null);
    gl.readBuffer(readBuffer);
    if (before !== null) gl.bindFramebuffer(READ_FRAMEBUFFER, before);
  }

  /**
   * Free the buffers. The framebuffer object itself is kept: the page may still have it bound,
   * and like a device's after its session it can no longer be drawn to.
   */
  release(): void {
    if (this.released) return;
    this.handedOver();
    this.released = true;
    (this.gl.canvas as Partial<EventTarget>).removeEventListener?.('webglcontextlost', this.onLost);
    const objects = this.objects;
    this.objects = null;
    if (objects === null) return;
    this.lastFramebuffer = objects.framebuffer;
    if (this.lost || this.gl.isContextLost()) return;
    const gl = this.gl;
    if (this.attached) {
      const borrowed = new Borrowed(gl);
      borrowed.drawTo(objects.framebuffer);
      this.attach(objects, false);
      borrowed.restore();
    }
    gl.deleteFramebuffer(objects.resolveFramebuffer);
    gl.deleteTexture(objects.texture);
    gl.deleteRenderbuffer(objects.color);
    gl.deleteRenderbuffer(objects.depthStencil);
    gl.deleteProgram(objects.program);
    gl.deleteVertexArray(objects.vertexArray);
  }

  /** False while the context is lost, or was lost and the framebuffer has not been rebuilt. */
  private usable(): boolean {
    if (this.released || this.lost) return false;
    if (this.gl.isContextLost()) {
      this.lost = true;
      return false;
    }
    return true;
  }

  private clamp(size: number): number {
    return Math.max(1, Math.min(Math.round(size), this.limit));
  }

  /** Make every object and give the buffers their storage. */
  private build(width: number, height: number): void {
    const gl = this.gl;
    this.limit = Math.min(
      gl.getParameter(MAX_RENDERBUFFER_SIZE) as number,
      gl.getParameter(MAX_TEXTURE_SIZE) as number,
    );
    const most = gl.getParameter(MAX_SAMPLES) as number;
    this.samples = this.options.antialias && most >= 2 ? Math.min(SAMPLES, most) : 0;
    const multisampled = this.samples > 0;

    const framebuffer = gl.createFramebuffer();
    const resolveFramebuffer = multisampled ? gl.createFramebuffer() : null;
    const color = multisampled ? gl.createRenderbuffer() : null;
    const depthStencil =
      this.options.depth || this.options.stencil ? gl.createRenderbuffer() : null;
    const vertexArray = gl.createVertexArray();
    const program = gl.createProgram();
    const made = { framebuffer, resolveFramebuffer, color, depthStencil, vertexArray, program };
    const discard = (): void => {
      gl.deleteFramebuffer(made.framebuffer);
      gl.deleteFramebuffer(made.resolveFramebuffer);
      gl.deleteRenderbuffer(made.color);
      gl.deleteRenderbuffer(made.depthStencil);
      gl.deleteVertexArray(made.vertexArray);
      gl.deleteProgram(made.program);
    };
    if (
      framebuffer === null ||
      vertexArray === null ||
      program === null ||
      (multisampled && (resolveFramebuffer === null || color === null)) ||
      ((this.options.depth || this.options.stencil) && depthStencil === null)
    ) {
      discard();
      throw new Error('the WebGL context could not create the objects of a framebuffer');
    }
    for (const [type, source] of [
      [VERTEX_SHADER, COPY_VS],
      [FRAGMENT_SHADER, COPY_FS],
    ] as const) {
      const shader = gl.createShader(type);
      if (shader === null) continue;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      // The program keeps what it needs of the shader.
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (gl.getProgramParameter(program, LINK_STATUS) !== true && !gl.isContextLost()) {
      const log = gl.getProgramInfoLog(program);
      discard();
      throw new Error(`the program that copies a frame into the canvas did not link: ${log}`);
    }
    const objects: Objects = {
      framebuffer,
      resolveFramebuffer,
      texture: null,
      color,
      depthStencil,
      program,
      vertexArray,
      uFrame: gl.getUniformLocation(program, 'uFrame'),
      uAlpha: gl.getUniformLocation(program, 'uAlpha'),
      uRows: gl.getUniformLocation(program, 'uRows'),
    };
    try {
      this.allocate(objects, this.clamp(width), this.clamp(height));
    } catch (error) {
      gl.deleteTexture(objects.texture);
      discard();
      throw error;
    }
    this.objects = objects;
  }

  /**
   * Give the buffers storage of the given size, check that the framebuffer is complete with them,
   * clear them, and leave the framebuffer without them, as it is between frames.
   */
  private allocate(objects: Objects, width: number, height: number): void {
    const gl = this.gl;
    const { depth, stencil, alpha } = this.options;
    const colorFormat = alpha ? RGBA8 : RGB8;
    const borrowed = new Borrowed(gl);
    try {
      borrowed.canvas();
      // A texture's storage cannot be given twice, so another size takes another texture. Storage
      // made this way reads nothing from the page's pixel-store state or its unpack buffer.
      gl.deleteTexture(objects.texture);
      objects.texture = gl.createTexture();
      if (objects.texture === null) {
        throw new Error('the WebGL context could not create the texture of a framebuffer');
      }
      borrowed.texture(objects.texture);
      gl.texStorage2D(TEXTURE_2D, 1, colorFormat, width, height);
      // A texture with one level is only complete when its filters ask for no others.
      gl.texParameteri(TEXTURE_2D, TEXTURE_MIN_FILTER, NEAREST);
      gl.texParameteri(TEXTURE_2D, TEXTURE_MAG_FILTER, NEAREST);
      if (objects.color !== null) {
        borrowed.renderbuffer(objects.color);
        gl.renderbufferStorageMultisample(RENDERBUFFER, this.samples, colorFormat, width, height);
      }
      if (objects.depthStencil !== null) {
        borrowed.renderbuffer(objects.depthStencil);
        const format =
          depth && stencil ? DEPTH24_STENCIL8 : depth ? DEPTH_COMPONENT24 : STENCIL_INDEX8;
        if (this.samples > 0) {
          gl.renderbufferStorageMultisample(RENDERBUFFER, this.samples, format, width, height);
        } else {
          gl.renderbufferStorage(RENDERBUFFER, format, width, height);
        }
      }
      if (objects.resolveFramebuffer !== null) {
        borrowed.drawTo(objects.resolveFramebuffer);
        gl.framebufferTexture2D(
          DRAW_FRAMEBUFFER,
          COLOR_ATTACHMENT0,
          TEXTURE_2D,
          objects.texture,
          0,
        );
      }
      borrowed.drawTo(objects.framebuffer);
      this.attach(objects, true);
      if (
        gl.checkFramebufferStatus(DRAW_FRAMEBUFFER) !== FRAMEBUFFER_COMPLETE &&
        !gl.isContextLost()
      ) {
        this.attach(objects, false);
        throw new Error(
          `the WebGL context could not give a framebuffer of ${width} × ${height} pixels` +
            (this.samples > 0 ? ` with ${this.samples} samples a pixel` : ''),
        );
      }
      this.width = width;
      this.height = height;
      borrowed.disable(SCISSOR_TEST);
      borrowed.disable(RASTERIZER_DISCARD);
      this.clear(objects, borrowed);
      this.attach(objects, false);
    } finally {
      borrowed.restore();
    }
  }

  /**
   * Put the buffers on the framebuffer, or take them off. The framebuffer must be the one bound
   * for drawing.
   */
  private attach(objects: Objects, on: boolean): void {
    const gl = this.gl;
    if (objects.color !== null) {
      gl.framebufferRenderbuffer(
        DRAW_FRAMEBUFFER,
        COLOR_ATTACHMENT0,
        RENDERBUFFER,
        on ? objects.color : null,
      );
    } else {
      gl.framebufferTexture2D(
        DRAW_FRAMEBUFFER,
        COLOR_ATTACHMENT0,
        TEXTURE_2D,
        on ? objects.texture : null,
        0,
      );
    }
    if (objects.depthStencil !== null) {
      const { depth, stencil } = this.options;
      gl.framebufferRenderbuffer(
        DRAW_FRAMEBUFFER,
        depth && stencil ? DEPTH_STENCIL_ATTACHMENT : depth ? DEPTH_ATTACHMENT : STENCIL_ATTACHMENT,
        RENDERBUFFER,
        on ? objects.depthStencil : null,
      );
    }
    this.attached = on;
  }

  /**
   * Clear every buffer of the framebuffer, which must be bound for drawing with its buffers on,
   * the scissor test and rasterizer discard off. The values are given with the calls, so the
   * page's clear values are not involved.
   */
  private clear(objects: Objects, borrowed: Borrowed): void {
    const gl = this.gl;
    const { depth, stencil } = this.options;
    borrowed.drawBuffer(objects.framebuffer, COLOR_ATTACHMENT0);
    borrowed.colorMask();
    gl.clearBufferfv(COLOR, 0, TRANSPARENT);
    if (depth) borrowed.depthMask();
    if (stencil) borrowed.stencilMask();
    if (depth && stencil) gl.clearBufferfi(DEPTH_STENCIL, 0, 1, 0);
    else if (depth) gl.clearBufferfv(DEPTH, 0, FARTHEST);
    else if (stencil) gl.clearBufferiv(STENCIL, 0, NO_STENCIL);
  }

  /**
   * Bring the multisampled colour down to one sample a pixel, in the texture. A blit is limited
   * by the scissor rectangle (off by now) and by nothing else of the page's state.
   */
  private resolve(objects: Objects, borrowed: Borrowed): void {
    if (objects.resolveFramebuffer === null) return;
    const gl = this.gl;
    borrowed.readFrom(objects.framebuffer);
    borrowed.readBuffer(objects.framebuffer);
    borrowed.drawTo(objects.resolveFramebuffer);
    const { width, height } = this;
    gl.blitFramebuffer(0, 0, width, height, 0, 0, width, height, COLOR_BUFFER_BIT, NEAREST);
  }

  /** Draw the frame's colour, and its alpha where it travels apart, into the canvas. */
  private copyToCanvas(objects: Objects, alpha: FrameAlpha, borrowed: Borrowed): boolean {
    const gl = this.gl;
    if (objects.texture === null) return false;
    borrowed.canvas();
    for (const capability of OFF_FOR_THE_COPY) borrowed.disable(capability);
    borrowed.colorMask();
    borrowed.viewport(this.width, alpha === 'above' ? this.height * 2 : this.height);
    if (!borrowed.program(objects.program)) return false;
    borrowed.vertexArray(objects.vertexArray);
    gl.uniform1i(objects.uFrame, borrowed.texture(objects.texture));
    gl.uniform1i(objects.uAlpha, alpha === 'kept' ? 0 : alpha === 'opaque' ? 1 : 2);
    gl.uniform1i(objects.uRows, this.height);
    gl.drawArrays(TRIANGLES, 0, 3);
    // What the device does next is copy the canvas, and the canvas must be readable for that:
    // see `handedOver()`.
    borrowed.readFrom(null);
    const readBuffer = gl.getParameter(READ_BUFFER) as number;
    if (readBuffer !== BACK) {
      gl.readBuffer(BACK);
      this.heldReadBuffer = readBuffer;
    }
    return true;
  }
}
