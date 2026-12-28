import { describe, expect, it, vi } from 'vitest';
import { XRLayer, XRWebGLLayer, markXRCompatible } from './layer.js';
import { XRViewport } from './pose.js';
import type { XRView } from './pose.js';
import { createXRSystem } from './system.js';
import { GL, clearState, createFakeTextureGL, drawState } from './testing/fake-gl.js';
import type { FakeFramebuffer, FakeRenderbuffer, FakeTextureGL } from './testing/fake-gl.js';
import type { RuntimeSubmission, XRImmersiveSessionMode } from './runtime.js';
import { FakeRuntime, createFakeGL } from './testing/fake-runtime.js';
import { inFrame, startSession } from './testing/harness.js';

function errorName(call: () => unknown): string {
  try {
    call();
  } catch (error) {
    return error instanceof DOMException ? error.name : (error as Error).constructor.name;
  }
  return 'no error';
}

function rect(viewport: XRViewport | null): number[] {
  if (viewport === null) throw new Error('no viewport');
  return [viewport.x, viewport.y, viewport.width, viewport.height];
}

/** Start an immersive session with a layer made with `init`, ready to draw. */
async function withLayer(init?: { framebufferScaleFactor?: number; antialias?: boolean }) {
  const runtime = new FakeRuntime();
  const xr = createXRSystem(runtime);
  const session = await xr.requestSession('immersive-vr');
  const gl = createFakeGL(300, 150);
  const layer = new XRWebGLLayer(session, gl, init);
  session.updateRenderState({ baseLayer: layer });
  runtime.frame();
  const local = await session.requestReferenceSpace('local');
  const viewports = () =>
    inFrame(runtime, session, (frame) =>
      frame.getViewerPose(local)!.views.map((view) => rect(layer.getViewport(view))),
    );
  return { runtime, xr, session, gl, layer, local, viewports };
}

describe('XRWebGLLayer', () => {
  it('sizes the canvas to the framebuffer of the device as soon as it is made', async () => {
    const runtime = new FakeRuntime();
    const xr = createXRSystem(runtime);
    const session = await xr.requestSession('immersive-vr');
    const gl = createFakeGL(300, 150);
    const layer = new XRWebGLLayer(session, gl);
    expect(gl.canvas).toEqual({ width: 2000, height: 1000 });
    expect(layer.framebufferWidth).toBe(2000);
    expect(layer.framebufferHeight).toBe(1000);
    expect(layer).toBeInstanceOf(XRLayer);
    expect(layer).toBeInstanceOf(EventTarget);
  });

  it('draws into the canvas of a context that is not WebGL 2: its framebuffer is null', async () => {
    const { layer } = await withLayer();
    expect(layer.framebuffer).toBeNull();
    expect(layer.ignoreDepthValues).toBe(true);
    expect(layer.antialias).toBe(true);
    expect(layer.fixedFoveation).toBeNull();
    layer.fixedFoveation = 1;
    expect(layer.fixedFoveation).toBeNull();
  });

  it('reports antialiasing as the context really has it, where the canvas is the framebuffer', async () => {
    const runtime = new FakeRuntime();
    const xr = createXRSystem(runtime);
    const session = await xr.requestSession('immersive-vr');
    const aliased = createFakeGL();
    aliased.attributes = { antialias: false };
    expect(new XRWebGLLayer(session, aliased, { antialias: true }).antialias).toBe(false);
    // Without context attributes to read, the request is all there is to go by.
    const unknown = createFakeGL();
    unknown.attributes = null;
    expect(new XRWebGLLayer(session, unknown, { antialias: false }).antialias).toBe(false);
    expect(new XRWebGLLayer(session, unknown).antialias).toBe(true);
  });

  it('says in the console that a canvas without alpha hides the real world, once', async () => {
    const warnings: unknown[][] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation((...words) => {
      warnings.push(words);
    });
    try {
      const runtime = new FakeRuntime();
      const xr = createXRSystem(runtime);
      const opaque = createFakeGL();
      opaque.attributes = { alpha: false };
      const withAlpha = createFakeGL();
      withAlpha.attributes = { alpha: true };

      // Nothing to say where nothing shows through anyway, where the canvas has an alpha
      // channel, or where the page asked for a layer without one.
      const vr = await xr.requestSession('immersive-vr');
      new XRWebGLLayer(vr, opaque);
      await vr.end();
      const ar = await xr.requestSession('immersive-ar');
      new XRWebGLLayer(ar, withAlpha);
      new XRWebGLLayer(ar, createFakeGL());
      new XRWebGLLayer(ar, opaque, { alpha: false });
      expect(warnings).toEqual([]);

      // A layer with alpha (the default) on a canvas without: a browser would show the world.
      new XRWebGLLayer(ar, opaque);
      expect(warnings).toHaveLength(1);
      expect(String(warnings[0][0])).toMatch(/alpha: false.*real world is hidden/);
      new XRWebGLLayer(ar, opaque, { alpha: true });
      expect(warnings).toHaveLength(1);

      // A WebGL 2 context gives the layer a framebuffer with alpha of its own: nothing is hidden.
      const webgl2 = createFakeTextureGL(2);
      webgl2.attributes = { alpha: false };
      new XRWebGLLayer(ar, webgl2);
      expect(warnings).toHaveLength(1);
      const webgl1 = createFakeTextureGL(1);
      webgl1.attributes = { alpha: false };
      new XRWebGLLayer(ar, webgl1);
      expect(warnings).toHaveLength(2);

      // A display that adds light shows black as nothing, with or without alpha.
      await ar.end();
      runtime.blendModes['immersive-ar'] = 'additive';
      const glasses = await xr.requestSession('immersive-ar');
      const other = createFakeGL();
      other.attributes = { alpha: false };
      new XRWebGLLayer(glasses, other);
      expect(warnings).toHaveLength(2);
    } finally {
      warn.mockRestore();
    }
  });

  it('gives each view the viewport of the device', async () => {
    const { viewports } = await withLayer();
    expect(viewports()).toEqual([
      [0, 0, 1000, 1000],
      [1000, 0, 1000, 1000],
    ]);
  });

  it('scales the framebuffer and the viewports by framebufferScaleFactor', async () => {
    const half = await withLayer({ framebufferScaleFactor: 0.5 });
    expect(half.gl.canvas).toEqual({ width: 1000, height: 500 });
    expect([half.layer.framebufferWidth, half.layer.framebufferHeight]).toEqual([1000, 500]);
    expect(half.viewports()).toEqual([
      [0, 0, 500, 500],
      [500, 0, 500, 500],
    ]);
    const native = await withLayer({ framebufferScaleFactor: 1.5 });
    expect(native.gl.canvas).toEqual({ width: 3000, height: 1500 });
    expect(native.viewports()).toEqual([
      [0, 0, 1500, 1500],
      [1500, 0, 1500, 1500],
    ]);
  });

  it('keeps neighbouring viewports touching when the scale does not divide evenly', async () => {
    const { gl, viewports } = await withLayer({ framebufferScaleFactor: 0.3333 });
    expect(gl.canvas).toEqual({ width: 667, height: 333 });
    const [left, right] = viewports();
    expect(left[0]).toBe(0);
    expect(left[0] + left[2]).toBe(right[0]);
    expect(right[0] + right[2]).toBe(667);
    expect(left[3]).toBe(333);
  });

  it('clamps unreasonable scale factors', async () => {
    const huge = await withLayer({ framebufferScaleFactor: 100 });
    expect(huge.gl.canvas).toEqual({ width: 8000, height: 4000 });
    const tiny = await withLayer({ framebufferScaleFactor: 0.0001 });
    expect(tiny.gl.canvas).toEqual({ width: 100, height: 50 });
  });

  it('follows the drawing buffer when the browser could not allocate the full size', async () => {
    const runtime = new FakeRuntime();
    const xr = createXRSystem(runtime);
    const session = await xr.requestSession('immersive-vr');
    // A context whose drawing buffer is capped at half of what the canvas asks for.
    const canvas = { width: 300, height: 150 };
    const gl = {
      canvas,
      get drawingBufferWidth() {
        return Math.min(canvas.width, 1000);
      },
      get drawingBufferHeight() {
        return Math.min(canvas.height, 500);
      },
    };
    const layer = new XRWebGLLayer(session, gl);
    session.updateRenderState({ baseLayer: layer });
    runtime.frame();
    const local = await session.requestReferenceSpace('local');
    expect([layer.framebufferWidth, layer.framebufferHeight]).toEqual([1000, 500]);
    const viewports = inFrame(runtime, session, (frame) =>
      frame.getViewerPose(local)!.views.map((view) => rect(layer.getViewport(view))),
    );
    expect(viewports).toEqual([
      [0, 0, 500, 500],
      [500, 0, 500, 500],
    ]);
  });

  it('checks its arguments', async () => {
    const runtime = new FakeRuntime();
    const xr = createXRSystem(runtime);
    const session = await xr.requestSession('immersive-vr');
    const gl = createFakeGL();
    const Layer = XRWebGLLayer as unknown as new (...args: unknown[]) => XRWebGLLayer;
    expect(errorName(() => new Layer())).toBe('TypeError');
    expect(errorName(() => new Layer(session))).toBe('TypeError');
    expect(errorName(() => new Layer({}, gl))).toBe('TypeError');
    expect(errorName(() => new Layer(session, {}))).toBe('TypeError');
    expect(errorName(() => new Layer(session, null))).toBe('TypeError');
    expect(errorName(() => new Layer(session, gl, { framebufferScaleFactor: NaN }))).toBe(
      'TypeError',
    );
    expect(errorName(() => new Layer(session, gl, 3))).toBe('TypeError');
    // None of the failed attempts touched the canvas.
    expect(gl.canvas).toEqual({ width: 300, height: 150 });
    expect(errorName(() => new (XRLayer as unknown as new () => unknown)())).toBe('TypeError');
  });

  it('refuses a lost context and an ended session with InvalidStateError', async () => {
    const runtime = new FakeRuntime();
    const xr = createXRSystem(runtime);
    const session = await xr.requestSession('immersive-vr');
    const lost = createFakeGL();
    lost.lost = true;
    expect(errorName(() => new XRWebGLLayer(session, lost))).toBe('InvalidStateError');
    expect(lost.canvas).toEqual({ width: 300, height: 150 });
    await session.end();
    expect(errorName(() => new XRWebGLLayer(session, createFakeGL()))).toBe('InvalidStateError');
  });

  it('can insist on an XR-compatible context, as a browser does', async () => {
    const runtime = new FakeRuntime();
    const xr = createXRSystem(runtime, {
      requireXRCompatible: true,
      scheduleInlineFrame: () => () => {},
    });
    const session = await xr.requestSession('immersive-vr');
    const plain = createFakeGL();
    expect(errorName(() => new XRWebGLLayer(session, plain))).toBe('InvalidStateError');
    // Either way of making it compatible is accepted.
    markXRCompatible(plain);
    expect(new XRWebGLLayer(session, plain)).toBeInstanceOf(XRWebGLLayer);
    const created = createFakeGL();
    created.attributes = { antialias: true, xrCompatible: true };
    expect(new XRWebGLLayer(session, created)).toBeInstanceOf(XRWebGLLayer);
    // Inline sessions never need it.
    const inline = await xr.requestSession('inline');
    expect(new XRWebGLLayer(inline, createFakeGL())).toBeInstanceOf(XRWebGLLayer);
  });
});

describe('getViewport', () => {
  it('returns XRViewport objects, the same ones while nothing changes', async () => {
    const { runtime, session, layer, local } = await withLayer();
    const first = inFrame(runtime, session, (frame) => {
      const views = frame.getViewerPose(local)!.views;
      const viewport = layer.getViewport(views[0])!;
      expect(viewport).toBeInstanceOf(XRViewport);
      expect(layer.getViewport(views[0])).toBe(viewport);
      return viewport;
    });
    const second = inFrame(runtime, session, (frame) =>
      layer.getViewport(frame.getViewerPose(local)!.views[0]),
    );
    expect(second).toBe(first);
  });

  it('only accepts a view of the frame being drawn', async () => {
    const { runtime, session, layer, local } = await withLayer();
    const other = await withLayer();
    let stale: XRView | undefined;
    inFrame(runtime, session, (frame) => {
      stale = frame.getViewerPose(local)!.views[0];
      expect(errorName(() => layer.getViewport({} as never))).toBe('TypeError');
      expect(errorName(() => (layer.getViewport as () => unknown)())).toBe('TypeError');
      // A layer of another session.
      expect(errorName(() => other.layer.getViewport(stale!))).toBe('InvalidStateError');
    });
    expect(errorName(() => layer.getViewport(stale!))).toBe('InvalidStateError');
    inFrame(runtime, session, () => {
      expect(errorName(() => layer.getViewport(stale!))).toBe('InvalidStateError');
    });
  });

  it('follows the viewports of the device from frame to frame', async () => {
    const { runtime, viewports, gl } = await withLayer();
    runtime.size = { width: 1600, height: 900 };
    runtime.eyeViews[0].viewport = { x: 0, y: 0, width: 800, height: 900 };
    runtime.eyeViews[1].viewport = { x: 800, y: 0, width: 800, height: 900 };
    expect(viewports()).toEqual([
      [0, 0, 800, 900],
      [800, 0, 800, 900],
    ]);
    expect(gl.canvas).toEqual({ width: 1600, height: 900 });
  });

  it('applies requestViewportScale at the first getViewport of a frame', async () => {
    const { runtime, session, layer, local } = await withLayer();
    const frames: number[][][] = [];
    const draw = (request: number | null, when: 'before' | 'after' | 'never') =>
      inFrame(runtime, session, (frame) => {
        const views = frame.getViewerPose(local)!.views;
        if (when === 'before') views[0].requestViewportScale(request);
        const out = views.map((view) => rect(layer.getViewport(view)));
        if (when === 'after') views[0].requestViewportScale(request);
        frames.push(out);
      });
    // Requested before the viewport is read: applies in this frame, to that view only.
    draw(0.5, 'before');
    expect(frames[0]).toEqual([
      [0, 0, 500, 500],
      [1000, 0, 1000, 1000],
    ]);
    // Requested after: this frame's viewport is already fixed, the next frame gets it.
    draw(0.25, 'after');
    expect(frames[1][0]).toEqual([0, 0, 500, 500]);
    draw(null, 'never');
    expect(frames[2][0]).toEqual([0, 0, 250, 250]);
    // null, zero and negative requests change nothing; more than 1 means 1.
    draw(null, 'before');
    draw(0, 'before');
    draw(-1, 'before');
    expect(frames.slice(3).map((f) => f[0])).toEqual([
      [0, 0, 250, 250],
      [0, 0, 250, 250],
      [0, 0, 250, 250],
    ]);
    draw(7, 'before');
    expect(frames[6][0]).toEqual([0, 0, 1000, 1000]);
  });

  it('tells the device the viewports that were actually used', async () => {
    const { runtime, session, layer, local } = await withLayer({ framebufferScaleFactor: 0.5 });
    inFrame(runtime, session, (frame) => {
      const views = frame.getViewerPose(local)!.views;
      views[1].requestViewportScale(0.5);
      views.forEach((view) => layer.getViewport(view));
    });
    const { submission } = runtime.submissions.at(-1)!;
    expect(submission.framebufferWidth).toBe(1000);
    expect(submission.framebufferHeight).toBe(500);
    expect(submission.viewports).toEqual([
      { x: 0, y: 0, width: 500, height: 500 },
      { x: 500, y: 0, width: 250, height: 250 },
    ]);
  });
});

describe('the canvas after the session', () => {
  it('gets its size back when the page ends the session', async () => {
    const { session, gl } = await withLayer();
    expect(gl.canvas).toEqual({ width: 2000, height: 1000 });
    await session.end();
    expect(gl.canvas).toEqual({ width: 300, height: 150 });
  });

  it('gets its size back when the device ends the session', async () => {
    const { runtime, gl } = await withLayer({ framebufferScaleFactor: 2 });
    expect(gl.canvas).toEqual({ width: 4000, height: 2000 });
    runtime.hooks!.onEnd();
    expect(gl.canvas).toEqual({ width: 300, height: 150 });
  });

  it('gets its size back even if the layer never became the base layer', async () => {
    const runtime = new FakeRuntime();
    const xr = createXRSystem(runtime);
    const session = await xr.requestSession('immersive-vr');
    const gl = createFakeGL(640, 480);
    new XRWebGLLayer(session, gl);
    expect(gl.canvas).toEqual({ width: 2000, height: 1000 });
    await session.end();
    expect(gl.canvas).toEqual({ width: 640, height: 480 });
  });

  it('is restored once, to the original size, when several layers used it', async () => {
    const { runtime, session, gl } = await withLayer({ framebufferScaleFactor: 0.5 });
    const second = new XRWebGLLayer(session, gl, { framebufferScaleFactor: 1 });
    expect(gl.canvas).toEqual({ width: 2000, height: 1000 });
    session.updateRenderState({ baseLayer: second });
    runtime.frame();
    runtime.frame();
    expect(gl.canvas).toEqual({ width: 2000, height: 1000 });
    await session.end();
    expect(gl.canvas).toEqual({ width: 300, height: 150 });
  });

  it('is sized again if the page resizes it mid-session, and that size is the one restored', async () => {
    const { runtime, session, gl } = await withLayer();
    // A resize handler of the page fires while presenting.
    gl.canvas.width = 800;
    gl.canvas.height = 600;
    runtime.frame();
    expect(gl.canvas).toEqual({ width: 2000, height: 1000 });
    await session.end();
    expect(gl.canvas).toEqual({ width: 800, height: 600 });
  });

  it('is left alone if the page resized it after the last frame', async () => {
    const { session, gl } = await withLayer();
    gl.canvas.width = 1024;
    gl.canvas.height = 768;
    await session.end();
    expect(gl.canvas).toEqual({ width: 1024, height: 768 });
  });
});

/** Leave a context the way a renderer might at the end of a frame. */
function disturb(gl: FakeTextureGL): void {
  gl.bindFramebuffer(GL.FRAMEBUFFER, { page: 'render target' });
  gl.enable(GL.SCISSOR_TEST);
  gl.colorMask(false, true, false, true);
  gl.depthMask(false);
  gl.stencilMaskSeparate(GL.FRONT, 0x0f);
  gl.stencilMaskSeparate(GL.BACK, 0);
  gl.clearColor(0.25, 0.5, 0.75, 1);
  gl.clearDepth(0.5);
  gl.clearStencil(7);
  if (gl.version === 2) {
    gl.bindFramebuffer(GL.READ_FRAMEBUFFER, { page: 'read target' });
    gl.enable(GL.RASTERIZER_DISCARD);
  }
}

describe('the framebuffer of an immersive session on a WebGL 2 context', () => {
  type Init = ConstructorParameters<typeof XRWebGLLayer>[2];

  /** An immersive session whose layer is on a fake WebGL 2 context, ready to draw. */
  async function withFramebuffer(
    options: {
      mode?: XRImmersiveSessionMode;
      init?: Init;
      attributes?: FakeTextureGL['attributes'] & { premultipliedAlpha?: boolean };
      prepare?: (gl: FakeTextureGL, runtime: FakeRuntime) => void;
    } = {},
  ) {
    const runtime = new FakeRuntime();
    const xr = createXRSystem(runtime);
    const session = await xr.requestSession(options.mode ?? 'immersive-ar');
    const gl = createFakeTextureGL(2);
    if (options.attributes) gl.attributes = options.attributes;
    options.prepare?.(gl, runtime);
    const layer = new XRWebGLLayer(session, gl, options.init);
    session.updateRenderState({ baseLayer: layer });
    runtime.frame();
    const framebuffer = () => layer.framebuffer as unknown as FakeFramebuffer;
    /** Deliver a frame in which the page draws `what` into the layer's framebuffer. */
    const draw = (what: unknown) =>
      inFrame(runtime, session, () => {
        gl.bindFramebuffer(GL.FRAMEBUFFER, layer.framebuffer);
        gl.paint(what);
        gl.bindFramebuffer(GL.FRAMEBUFFER, null);
      });
    return { runtime, xr, session, gl, layer, framebuffer, draw };
  }

  /** What a copy of the canvas gives while the device is handed each frame, frame after frame. */
  function watchHandOver(runtime: FakeRuntime, gl: FakeTextureGL) {
    const handed: { picture: unknown; submission: RuntimeSubmission }[] = [];
    const submit = runtime.submit.bind(runtime);
    runtime.submit = (frame, submission) => {
      handed.push({ picture: gl.canvasPicture(), submission });
      submit(frame, submission);
    };
    return handed;
  }

  /** The storage of what is attached to a framebuffer at `point`, in a few words. */
  function attached(framebuffer: FakeFramebuffer, point: number): unknown {
    const buffer = framebuffer.attachments.get(point);
    if (buffer === undefined) return null;
    const format = 'samples' in buffer ? buffer.format : buffer.internalFormat;
    const samples = 'samples' in buffer ? buffer.samples : 0;
    return { format, samples, size: [buffer.width, buffer.height] };
  }

  it('is a framebuffer of its own, of the recommended size, whatever the canvas has', async () => {
    const { runtime, session, gl, layer, framebuffer } = await withFramebuffer({
      attributes: { antialias: false, alpha: false },
    });
    expect(gl.framebuffers).toContain(layer.framebuffer);
    expect([layer.framebufferWidth, layer.framebufferHeight]).toEqual([2000, 1000]);
    expect(layer.antialias).toBe(true);
    expect(layer.ignoreDepthValues).toBe(true);
    const size = [2000, 1000];
    inFrame(runtime, session, () => {
      // The defaults of a layer: alpha, depth, antialiasing, no stencil.
      expect(attached(framebuffer(), GL.COLOR_ATTACHMENT0)).toEqual({
        format: GL.RGBA8,
        samples: 4,
        size,
      });
      expect(attached(framebuffer(), GL.DEPTH_ATTACHMENT)).toEqual({
        format: GL.DEPTH_COMPONENT24,
        samples: 4,
        size,
      });
      expect(attached(framebuffer(), GL.STENCIL_ATTACHMENT)).toBeNull();
    });
    expect(gl.errors).toEqual([]);
  });

  it('has the alpha, depth, stencil and antialiasing the layer was made with', async () => {
    const size = [2000, 1000];
    const cases: { init: Init; color: unknown; depth: unknown; stencil: unknown }[] = [
      {
        init: { antialias: false, alpha: false, stencil: true },
        color: { format: GL.RGB8, samples: 0, size },
        depth: { format: GL.DEPTH24_STENCIL8, samples: 0, size },
        stencil: { format: GL.DEPTH24_STENCIL8, samples: 0, size },
      },
      {
        init: { depth: false, stencil: true },
        color: { format: GL.RGBA8, samples: 4, size },
        depth: null,
        stencil: { format: GL.STENCIL_INDEX8, samples: 4, size },
      },
      {
        init: { depth: false },
        color: { format: GL.RGBA8, samples: 4, size },
        depth: null,
        stencil: null,
      },
    ];
    for (const { init, color, depth, stencil } of cases) {
      const { runtime, session, gl, layer, framebuffer } = await withFramebuffer({ init });
      expect(layer.antialias).toBe(init?.antialias !== false);
      inFrame(runtime, session, () => {
        expect(attached(framebuffer(), GL.COLOR_ATTACHMENT0)).toEqual(color);
        expect(attached(framebuffer(), GL.DEPTH_ATTACHMENT)).toEqual(depth);
        expect(attached(framebuffer(), GL.STENCIL_ATTACHMENT)).toEqual(stencil);
        expect(gl.checkFramebufferStatus(GL.FRAMEBUFFER)).toBe(GL.FRAMEBUFFER_COMPLETE);
      });
      expect(gl.errors).toEqual([]);
    }
  });

  it('says it is not antialiased when the context cannot give multisampled buffers', async () => {
    const { layer } = await withFramebuffer({ prepare: (gl) => (gl.limits.samples = 1) });
    expect(layer.antialias).toBe(false);
  });

  it('follows framebufferScaleFactor and the size the device recommends', async () => {
    const { runtime, session, gl, layer, framebuffer } = await withFramebuffer({
      init: { framebufferScaleFactor: 0.5 },
    });
    expect([layer.framebufferWidth, layer.framebufferHeight]).toEqual([1000, 500]);
    expect(gl.canvas).toEqual({ width: 1000, height: 500 });
    runtime.size = { width: 1600, height: 900 };
    inFrame(runtime, session, () => {
      expect([layer.framebufferWidth, layer.framebufferHeight]).toEqual([800, 450]);
      expect(attached(framebuffer(), GL.COLOR_ATTACHMENT0)).toMatchObject({ size: [800, 450] });
      expect(attached(framebuffer(), GL.DEPTH_ATTACHMENT)).toMatchObject({ size: [800, 450] });
      expect(gl.checkFramebufferStatus(GL.FRAMEBUFFER)).toBe(GL.FRAMEBUFFER_COMPLETE);
    });
    expect(gl.canvas).toEqual({ width: 800, height: 450 });
    expect(gl.errors).toEqual([]);
  });

  it('is no larger than the context can make a buffer', async () => {
    const { gl, layer } = await withFramebuffer({ prepare: (gl) => (gl.limits.size = 1024) });
    expect([layer.framebufferWidth, layer.framebufferHeight]).toEqual([1024, 1000]);
    expect(gl.errors).toEqual([]);
  });

  it('fails with OperationError when the context cannot make the framebuffer', async () => {
    const runtime = new FakeRuntime();
    const session = await createXRSystem(runtime).requestSession('immersive-vr');
    const gl = createFakeTextureGL(2);
    gl.outOfMemory = true;
    expect(errorName(() => new XRWebGLLayer(session, gl))).toBe('OperationError');
  });

  it('can be drawn to only while the callbacks of a frame run', async () => {
    const { runtime, session, gl, layer } = await withFramebuffer();
    const status = () => {
      gl.bindFramebuffer(GL.FRAMEBUFFER, layer.framebuffer);
      const answer = gl.checkFramebufferStatus(GL.FRAMEBUFFER);
      gl.bindFramebuffer(GL.FRAMEBUFFER, null);
      return answer;
    };
    expect(status()).toBe(GL.FRAMEBUFFER_INCOMPLETE_MISSING_ATTACHMENT);
    expect(inFrame(runtime, session, status)).toBe(GL.FRAMEBUFFER_COMPLETE);
    expect(status()).toBe(GL.FRAMEBUFFER_INCOMPLETE_MISSING_ATTACHMENT);
    expect(gl.errors).toEqual([]);
    // What a page draws into it between frames goes nowhere, and WebGL says so.
    gl.bindFramebuffer(GL.FRAMEBUFFER, layer.framebuffer);
    gl.paint('drawn between frames');
    gl.bindFramebuffer(GL.FRAMEBUFFER, null);
    expect(gl.errors).toEqual([
      'INVALID_FRAMEBUFFER_OPERATION: a draw with a framebuffer that is not complete',
    ]);
  });

  it('starts every frame cleared: colour to transparent black, depth to 1, stencil to 0', async () => {
    const { runtime, session, gl, framebuffer, draw } = await withFramebuffer({
      init: { stencil: true },
    });
    const contents = () => {
      const color = framebuffer().attachments.get(GL.COLOR_ATTACHMENT0) as FakeRenderbuffer;
      const depth = framebuffer().attachments.get(GL.DEPTH_ATTACHMENT) as FakeRenderbuffer;
      return { color: color.content, depth: depth.depth, stencil: depth.stencil };
    };
    const CLEARED = { color: 'transparent black', depth: 1, stencil: 0 };
    expect(inFrame(runtime, session, contents)).toEqual(CLEARED);
    draw('the first frame');
    expect(inFrame(runtime, session, contents)).toEqual(CLEARED);
    // Also when the page left state behind that limits a clear.
    inFrame(runtime, session, () => {
      gl.bindFramebuffer(GL.FRAMEBUFFER, framebuffer());
      gl.paint('the third frame');
      disturb(gl);
    });
    const before = clearState(gl);
    expect(inFrame(runtime, session, contents)).toEqual(CLEARED);
    expect(clearState(gl)).toEqual(before);
    expect(gl.errors).toEqual([]);
  });

  it('hands the device each frame in the canvas, with its alpha', async () => {
    const { runtime, gl, draw } = await withFramebuffer();
    const handed = watchHandOver(runtime, gl);
    draw('a frame');
    expect(handed).toHaveLength(1);
    const { picture, submission } = handed[0];
    // One draw over the whole canvas, each pixel taking its own texel of the frame.
    expect(picture).toEqual({
      viewport: [0, 0, 2000, 1000],
      uniforms: { uFrame: 0, uAlpha: 0, uRows: 1000 },
      textures: { uFrame: 'a frame' },
    });
    expect(submission).toMatchObject({
      canvas: gl.canvas,
      canvasWidth: 2000,
      canvasHeight: 1000,
      alphaRegion: null,
      framebufferWidth: 2000,
      framebufferHeight: 1000,
    });
    expect(gl.canvas).toEqual({ width: 2000, height: 1000 });
    // An antialiased frame is brought down to one sample a pixel first, in full.
    expect(gl.blits.map((blit) => [blit.source, blit.destination])).toEqual([
      [
        [0, 0, 2000, 1000],
        [0, 0, 2000, 1000],
      ],
    ]);
    draw('the next frame');
    expect(handed[1].picture).toMatchObject({ textures: { uFrame: 'the next frame' } });
    expect(gl.errors).toEqual([]);
  });

  it('writes the alpha above the colour where the canvas cannot hold it', async () => {
    for (const attributes of [{ alpha: false }, { premultipliedAlpha: false }]) {
      const { runtime, gl, layer, draw } = await withFramebuffer({ attributes });
      const handed = watchHandOver(runtime, gl);
      // The canvas is twice as high as the frame; the frame is not.
      expect(gl.canvas).toEqual({ width: 2000, height: 2000 });
      expect([layer.framebufferWidth, layer.framebufferHeight]).toEqual([2000, 1000]);
      draw('a frame');
      expect(handed[0].picture).toEqual({
        viewport: [0, 0, 2000, 2000],
        uniforms: { uFrame: 0, uAlpha: 2, uRows: 1000 },
        textures: { uFrame: 'a frame' },
      });
      expect(handed[0].submission).toMatchObject({
        canvasWidth: 2000,
        canvasHeight: 2000,
        alphaRegion: { x: 0, y: 1000, width: 2000, height: 1000 },
        framebufferWidth: 2000,
        framebufferHeight: 1000,
        viewports: [
          { x: 0, y: 0, width: 1000, height: 1000 },
          { x: 1000, y: 0, width: 1000, height: 1000 },
        ],
      });
      expect(gl.errors).toEqual([]);
    }
  });

  it('writes the canvas opaque where the device uses no alpha', async () => {
    const cases = [
      // A session that hides the room.
      { mode: 'immersive-vr' as const, attributes: { alpha: false } },
      { mode: 'immersive-vr' as const },
      // A layer made without alpha.
      { mode: 'immersive-ar' as const, init: { alpha: false } },
      { mode: 'immersive-ar' as const, init: { alpha: false }, attributes: { alpha: false } },
    ];
    for (const options of cases) {
      const { runtime, gl, draw } = await withFramebuffer(options);
      const handed = watchHandOver(runtime, gl);
      expect(gl.canvas).toEqual({ width: 2000, height: 1000 });
      draw('a frame');
      expect(handed[0].picture).toMatchObject({
        viewport: [0, 0, 2000, 1000],
        uniforms: { uAlpha: 1 },
        textures: { uFrame: 'a frame' },
      });
      expect(handed[0].submission.alphaRegion).toBeNull();
      expect(gl.errors).toEqual([]);
    }
  });

  it('shows the device nothing of what a page draws to the canvas', async () => {
    const { runtime, session, gl } = await withFramebuffer();
    const handed = watchHandOver(runtime, gl);
    inFrame(runtime, session, () => {
      gl.bindFramebuffer(GL.FRAMEBUFFER, null);
      gl.paint('drawn to the canvas');
    });
    // The frame is what is in the layer's framebuffer: nothing.
    expect(handed[0].picture).toMatchObject({ textures: { uFrame: 'transparent black' } });
    expect(gl.errors).toEqual([]);
  });

  it('leaves the WebGL state of the page as it found it, whatever that is', async () => {
    const { runtime, session, gl, layer } = await withFramebuffer({ init: { stencil: true } });
    const handed = watchHandOver(runtime, gl);
    const mine = gl.createTexture();
    const spare = gl.createRenderbuffer();
    const program = gl.createProgram()!;
    for (const type of [GL.VERTEX_SHADER, GL.FRAGMENT_SHADER]) {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, 'void main() {}');
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    const vertexArray = gl.createVertexArray();
    /** What a renderer with unusual habits leaves behind when its frame is drawn. */
    const leave = (): void => {
      // The layer's framebuffer draws and reads nowhere, and so does the canvas.
      gl.bindFramebuffer(GL.FRAMEBUFFER, layer.framebuffer);
      gl.drawBuffers([GL.NONE]);
      gl.readBuffer(GL.NONE);
      gl.bindFramebuffer(GL.FRAMEBUFFER, null);
      gl.drawBuffers([GL.NONE]);
      gl.readBuffer(GL.NONE);
      disturb(gl);
      for (const capability of [
        GL.BLEND,
        GL.DEPTH_TEST,
        GL.STENCIL_TEST,
        GL.CULL_FACE,
        GL.SAMPLE_COVERAGE,
        GL.SAMPLE_ALPHA_TO_COVERAGE,
      ]) {
        gl.enable(capability);
      }
      gl.disable(GL.DITHER);
      gl.viewport(7, 9, 31, 17);
      gl.useProgram(program);
      gl.bindVertexArray(vertexArray);
      gl.bindRenderbuffer(GL.RENDERBUFFER, spare);
      gl.activeTexture(GL.TEXTURE0 + 5);
      gl.bindTexture(GL.TEXTURE_2D, mine);
      gl.bindSampler(5, { page: 'sampler' });
      gl.pixelStorei(GL.UNPACK_ALIGNMENT, 1);
      gl.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, true);
      gl.pixelStorei(GL.UNPACK_ROW_LENGTH, 3);
      gl.bindBuffer(GL.PIXEL_UNPACK_BUFFER, { page: 'unpack buffer' });
    };
    const before = inFrame(runtime, session, () => {
      gl.bindFramebuffer(GL.FRAMEBUFFER, layer.framebuffer);
      gl.paint('the first frame');
      leave();
      return drawState(gl);
    });
    expect(drawState(gl)).toEqual(before);
    // The browser shows the canvas between two frames.
    gl.show();
    inFrame(runtime, session, () => {
      // The page finds its own state inside the callback, too, and a framebuffer that was cleared
      // although it was left drawing nowhere.
      expect(drawState(gl)).toEqual(before);
      const color = (layer.framebuffer as unknown as FakeFramebuffer).attachments.get(
        GL.COLOR_ATTACHMENT0,
      ) as FakeRenderbuffer;
      expect(color.content).toBe('transparent black');
      gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, layer.framebuffer);
      gl.drawBuffers([GL.COLOR_ATTACHMENT0]);
      gl.disable(GL.RASTERIZER_DISCARD);
      gl.paint('the second frame');
      leave();
      expect(drawState(gl)).toEqual(before);
    });
    expect(drawState(gl)).toEqual(before);
    // The frames arrived all the same, and the canvas could be copied when they were handed over.
    expect(handed.map((entry) => entry.picture)).toMatchObject([
      { textures: { uFrame: 'the first frame' } },
      { textures: { uFrame: 'the second frame' } },
    ]);
    // Changing the size of the framebuffer and ending the session leave the state alone as well.
    runtime.size = { width: 1600, height: 900 };
    runtime.frame();
    expect(gl.canvas).toEqual({ width: 1600, height: 900 });
    expect(drawState(gl)).toEqual(before);
    await session.end();
    expect(gl.canvas).toEqual({ width: 300, height: 150 });
    expect(drawState(gl)).toEqual(before);
    expect(gl.errors).toEqual([]);
  });

  it('is not copied for a frame whose picture the device does not keep', async () => {
    const { runtime, session, gl, framebuffer, draw } = await withFramebuffer();
    const kept: boolean[] = [false, true];
    (runtime as { keepsPicture?: () => boolean }).keepsPicture = () => kept.shift()!;
    draw('not looked at');
    expect(gl.draws).toEqual([]);
    expect(gl.blits).toEqual([]);
    // The device is told of the frame all the same, and the next frame starts cleared.
    expect(runtime.submissions).toHaveLength(1);
    inFrame(runtime, session, () => {
      const color = framebuffer().attachments.get(GL.COLOR_ATTACHMENT0) as FakeRenderbuffer;
      expect(color.content).toBe('transparent black');
      gl.bindFramebuffer(GL.FRAMEBUFFER, framebuffer());
      gl.paint('looked at');
      gl.bindFramebuffer(GL.FRAMEBUFFER, null);
    });
    expect(gl.draws).toHaveLength(1);
    expect(gl.canvasBuffer.content).toMatchObject({ textures: { uFrame: 'looked at' } });
    expect(gl.errors).toEqual([]);
  });

  it('is left alone when no callback will run', async () => {
    const { runtime, session, gl, layer } = await withFramebuffer();
    const calls = gl.calls.length;
    runtime.frame();
    runtime.hooks!.onVisibility('hidden');
    session.requestAnimationFrame(() => {});
    runtime.frame();
    expect(gl.calls.length).toBe(calls);
    expect(runtime.submissions).toEqual([]);
    gl.bindFramebuffer(GL.FRAMEBUFFER, layer.framebuffer);
    expect(gl.checkFramebufferStatus(GL.FRAMEBUFFER)).not.toBe(GL.FRAMEBUFFER_COMPLETE);
    gl.bindFramebuffer(GL.FRAMEBUFFER, null);
    runtime.hooks!.onVisibility('visible');
    runtime.frame();
    expect(runtime.submissions).toHaveLength(1);
    expect(gl.errors).toEqual([]);
  });

  it('stays quiet while the context is lost, and is made again when the context is back', async () => {
    const { runtime, session, gl, layer, draw } = await withFramebuffer();
    const handed = watchHandOver(runtime, gl);
    draw('before');
    const old = layer.framebuffer;
    gl.lose();
    let ran = 0;
    inFrame(runtime, session, () => ran++);
    inFrame(runtime, session, () => ran++);
    expect(ran).toBe(2);
    // Nothing to hand over, and nothing asked of the context.
    expect(handed).toHaveLength(1);
    expect(layer.framebuffer).toBe(old);
    expect([layer.framebufferWidth, layer.framebufferHeight]).toEqual([2000, 1000]);

    gl.restore();
    inFrame(runtime, session, () => {
      // Every object of the old context is dead: the layer has a new framebuffer.
      expect(layer.framebuffer).not.toBe(old);
      expect(gl.framebuffers).toContain(layer.framebuffer);
      gl.bindFramebuffer(GL.FRAMEBUFFER, layer.framebuffer);
      expect(gl.checkFramebufferStatus(GL.FRAMEBUFFER)).toBe(GL.FRAMEBUFFER_COMPLETE);
      gl.paint('after');
      gl.bindFramebuffer(GL.FRAMEBUFFER, null);
    });
    expect(handed).toHaveLength(2);
    expect(handed[1].picture).toMatchObject({ textures: { uFrame: 'after' } });
    expect(gl.errors).toEqual([]);
  });

  it('survives a context that is lost and restored between two frames', async () => {
    const { runtime, gl, layer, draw } = await withFramebuffer();
    const handed = watchHandOver(runtime, gl);
    const old = layer.framebuffer;
    gl.lose();
    gl.restore();
    draw('after');
    expect(layer.framebuffer).not.toBe(old);
    expect(handed[0].picture).toMatchObject({ textures: { uFrame: 'after' } });
    expect(gl.errors).toEqual([]);
  });

  it('ends its session without a word when the context is lost', async () => {
    const { session, gl } = await withFramebuffer();
    gl.lose();
    await session.end();
    expect(gl.canvas).toEqual({ width: 300, height: 150 });
    expect(gl.errors).toEqual([]);
  });

  it('gives its buffers back when the session ends, and can then not be drawn to', async () => {
    const { session, gl, layer, draw } = await withFramebuffer({ init: { stencil: true } });
    draw('a frame');
    const framebuffer = layer.framebuffer;
    await session.end();
    expect(gl.renderbuffers.map((renderbuffer) => renderbuffer.deleted)).toEqual([true, true]);
    expect(gl.textures.every((texture) => texture.deleted)).toBe(true);
    // The page may still hold the framebuffer: it is the same object, with nothing in it.
    expect(layer.framebuffer).toBe(framebuffer);
    gl.bindFramebuffer(GL.FRAMEBUFFER, layer.framebuffer);
    expect(gl.checkFramebufferStatus(GL.FRAMEBUFFER)).not.toBe(GL.FRAMEBUFFER_COMPLETE);
    gl.bindFramebuffer(GL.FRAMEBUFFER, null);
    expect(gl.canvas).toEqual({ width: 300, height: 150 });
    expect(gl.errors).toEqual([]);
  });

  it('gives the canvas its size back after a session that made it twice as high', async () => {
    const { session, gl } = await withFramebuffer({ attributes: { alpha: false } });
    expect(gl.canvas).toEqual({ width: 2000, height: 2000 });
    await session.end();
    expect(gl.canvas).toEqual({ width: 300, height: 150 });
  });

  it('takes its size back when the page resized the canvas while it drew', async () => {
    const { runtime, session, gl, layer } = await withFramebuffer();
    const handed = watchHandOver(runtime, gl);
    inFrame(runtime, session, () => {
      gl.canvas.width = 640;
      gl.canvas.height = 480;
      gl.bindFramebuffer(GL.FRAMEBUFFER, layer.framebuffer);
      gl.paint('a frame');
      gl.bindFramebuffer(GL.FRAMEBUFFER, null);
    });
    expect(gl.canvas).toEqual({ width: 2000, height: 1000 });
    expect(handed[0].picture).toMatchObject({ textures: { uFrame: 'a frame' } });
    await session.end();
    expect(gl.canvas).toEqual({ width: 640, height: 480 });
    expect(gl.errors).toEqual([]);
  });
});

describe('the canvas of an immersive session on a WebGL 1 context', () => {
  /** What a clear of a whole, untouched drawing buffer looks like. */
  const CLEARED = { canvas: true, color: [0, 0, 0, 0], depth: 1, stencil: 0, everywhere: true };

  /** An immersive session whose layer draws into the canvas of a context that records its clears. */
  async function withContext() {
    const runtime = new FakeRuntime();
    const xr = createXRSystem(runtime);
    const session = await xr.requestSession('immersive-vr');
    const gl = createFakeTextureGL(1);
    const layer = new XRWebGLLayer(session, gl);
    session.updateRenderState({ baseLayer: layer });
    runtime.frame();
    return { runtime, xr, session, gl, layer };
  }

  it('is the framebuffer: the layer has none of its own', async () => {
    const { runtime, session, gl, layer } = await withContext();
    expect(layer.framebuffer).toBeNull();
    expect([layer.framebufferWidth, layer.framebufferHeight]).toEqual([2000, 1000]);
    expect(gl.canvas).toEqual({ width: 2000, height: 1000 });
    inFrame(runtime, session, () => gl.paint('drawn to the canvas'));
    expect(gl.canvasBuffer.content).toBe('drawn to the canvas');
    expect(runtime.submissions.at(-1)!.submission).toMatchObject({
      canvas: gl.canvas,
      canvasWidth: 2000,
      canvasHeight: 1000,
      alphaRegion: null,
    });
    expect(gl.framebuffers).toEqual([]);
    expect(gl.errors).toEqual([]);
  });

  it('is cleared before the callbacks of every animation frame', async () => {
    const { runtime, session, gl } = await withContext();
    // No callback was due in the frame that applied the render state: nothing to clear for.
    expect(gl.clears).toEqual([]);
    const seen: number[] = [];
    session.requestAnimationFrame(() => seen.push(gl.clears.length));
    session.requestAnimationFrame(() => seen.push(gl.clears.length));
    runtime.frame();
    // Once per frame, before the first callback.
    expect(seen).toEqual([1, 1]);
    expect(gl.clears).toEqual([CLEARED]);
    inFrame(runtime, session, () => expect(gl.clears.length).toBe(2));
    expect(gl.clears).toEqual([CLEARED, CLEARED]);
    expect(gl.errors).toEqual([]);
  });

  it('is cleared in full whatever state the page left, and that state is put back', async () => {
    const { runtime, session, gl } = await withContext();
    disturb(gl);
    const before = clearState(gl);
    inFrame(runtime, session, () => {
      // The page finds its own state inside the callback, too.
      expect(clearState(gl)).toEqual(before);
    });
    expect(gl.clears).toEqual([CLEARED]);
    expect(clearState(gl)).toEqual(before);
    expect(gl.errors).toEqual([]);
  });

  it('is left alone when no callback will run', async () => {
    const { runtime, session, gl } = await withContext();
    runtime.frame();
    runtime.hooks!.onVisibility('hidden');
    session.requestAnimationFrame(() => {});
    runtime.frame();
    expect(gl.clears).toEqual([]);
    runtime.hooks!.onVisibility('visible');
    runtime.frame();
    expect(gl.clears).toEqual([CLEARED]);
  });

  it('is not cleared through a lost context', async () => {
    const { runtime, session, gl } = await withContext();
    gl.lost = true;
    let ran = false;
    inFrame(runtime, session, () => (ran = true));
    expect(ran).toBe(true);
    expect(gl.clears).toEqual([]);
  });
});

describe('the canvas of an inline session', () => {
  it("is what the session draws into, and the page's to clear", async () => {
    const pending: ((time: number) => void)[] = [];
    const xr = createXRSystem(new FakeRuntime(), {
      scheduleInlineFrame: (callback) => {
        pending.push(callback);
        return () => {};
      },
    });
    const session = await xr.requestSession('inline');
    const gl = createFakeTextureGL();
    const layer = new XRWebGLLayer(session, gl);
    session.updateRenderState({ baseLayer: layer });
    pending.shift()!(0);
    let ran = false;
    session.requestAnimationFrame(() => (ran = true));
    pending.shift()!(16);
    expect(ran).toBe(true);
    // A WebGL 2 context, and still no framebuffer of the layer's: nothing was made or cleared.
    expect(layer.framebuffer).toBeNull();
    expect(gl.clears).toEqual([]);
    expect(gl.framebuffers).toEqual([]);
    expect(gl.canvas).toEqual({ width: 300, height: 150 });
  });
});

describe('XRWebGLLayer.getNativeFramebufferScaleFactor', () => {
  it('asks the device, and is 0 for an ended session and 1 for an inline one', async () => {
    const runtime = new FakeRuntime();
    const xr = createXRSystem(runtime, { scheduleInlineFrame: () => () => {} });
    const inline = await xr.requestSession('inline');
    const session = await xr.requestSession('immersive-vr');
    expect(XRWebGLLayer.getNativeFramebufferScaleFactor(session)).toBe(1.5);
    expect(XRWebGLLayer.getNativeFramebufferScaleFactor(inline)).toBe(1);
    await session.end();
    expect(XRWebGLLayer.getNativeFramebufferScaleFactor(session)).toBe(0);
    expect(errorName(() => XRWebGLLayer.getNativeFramebufferScaleFactor({} as never))).toBe(
      'TypeError',
    );
  });
});
