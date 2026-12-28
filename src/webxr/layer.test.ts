import { describe, expect, it, vi } from 'vitest';
import { XRLayer, XRWebGLLayer, markXRCompatible } from './layer.js';
import { XRViewport } from './pose.js';
import type { XRView } from './pose.js';
import { createXRSystem } from './system.js';
import { GL, clearState, createFakeTextureGL } from './testing/fake-gl.js';
import type { FakeTextureGL } from './testing/fake-gl.js';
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

  it('draws into the canvas: its framebuffer is null', async () => {
    const { layer } = await withLayer();
    expect(layer.framebuffer).toBeNull();
    expect(layer.ignoreDepthValues).toBe(true);
    expect(layer.antialias).toBe(true);
    expect(layer.fixedFoveation).toBeNull();
    layer.fixedFoveation = 1;
    expect(layer.fixedFoveation).toBeNull();
  });

  it('reports antialiasing as the context really has it', async () => {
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

      // A display that adds light shows black as nothing, with or without alpha.
      await ar.end();
      runtime.blendModes['immersive-ar'] = 'additive';
      const glasses = await xr.requestSession('immersive-ar');
      const other = createFakeGL();
      other.attributes = { alpha: false };
      new XRWebGLLayer(glasses, other);
      expect(warnings).toHaveLength(1);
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

describe('the framebuffer of an immersive session', () => {
  /** What a clear of a whole, untouched drawing buffer looks like. */
  const CLEARED = { canvas: true, color: [0, 0, 0, 0], depth: 1, stencil: 0, everywhere: true };

  /** An immersive session whose layer draws into a context that records its clears. */
  async function withContext(version: 1 | 2 = 2) {
    const runtime = new FakeRuntime();
    const xr = createXRSystem(runtime);
    const session = await xr.requestSession('immersive-vr');
    const gl = createFakeTextureGL(version);
    session.updateRenderState({ baseLayer: new XRWebGLLayer(session, gl) });
    runtime.frame();
    return { runtime, xr, session, gl };
  }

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
    for (const version of [1, 2] as const) {
      const { runtime, session, gl } = await withContext(version);
      disturb(gl);
      const before = clearState(gl);
      inFrame(runtime, session, () => {
        // The page finds its own state inside the callback, too.
        expect(clearState(gl)).toEqual(before);
      });
      expect(gl.clears).toEqual([CLEARED]);
      expect(clearState(gl)).toEqual(before);
      expect(gl.errors).toEqual([]);
    }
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

  it("is not what an inline session draws into: its canvas is the page's to clear", async () => {
    const pending: ((time: number) => void)[] = [];
    const xr = createXRSystem(new FakeRuntime(), {
      scheduleInlineFrame: (callback) => {
        pending.push(callback);
        return () => {};
      },
    });
    const session = await xr.requestSession('inline');
    const gl = createFakeTextureGL();
    session.updateRenderState({ baseLayer: new XRWebGLLayer(session, gl) });
    pending.shift()!(0);
    let ran = false;
    session.requestAnimationFrame(() => (ran = true));
    pending.shift()!(16);
    expect(ran).toBe(true);
    expect(gl.clears).toEqual([]);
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
