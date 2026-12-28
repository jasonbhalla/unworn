import { afterEach, describe, expect, it } from 'vitest';
import * as webxr from './index.js';
import { WEBXR_GLOBALS, installWebXR } from './install.js';
import { XRSession } from './session.js';
import { XRSystem } from './system.js';
import { FakeRuntime, createFakeGL, fakeController } from './testing/fake-runtime.js';
import { XRWebGLBinding } from './webgl-binding.js';

type Globals = typeof globalThis;
type AnyRecord = Record<string, unknown>;

/** A stand-in for a window: an object with a navigator, as bare as the test needs. */
function fakeWindow(extra: AnyRecord = {}): Globals & AnyRecord {
  return { navigator: {}, ...extra } as unknown as Globals & AnyRecord;
}

async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof DOMException ? error.name : (error as Error).constructor.name;
  }
  return 'resolved';
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

describe('installWebXR', () => {
  it('puts an XRSystem on navigator.xr and the interface objects on the global object', () => {
    const target = fakeWindow();
    const uninstall = installWebXR(target, new FakeRuntime());
    const navigator = target.navigator as unknown as { xr: XRSystem };
    expect(navigator.xr).toBeInstanceOf(XRSystem);
    expect(navigator.xr).toBe(navigator.xr);
    expect('xr' in navigator).toBe(true);
    for (const [name, value] of Object.entries(WEBXR_GLOBALS)) {
      expect(target[name]).toBe(value);
      expect((value as { name: string }).name).toBe(name);
      // Like native interface objects, they are not enumerable on the global object.
      expect(Object.getOwnPropertyDescriptor(target, name)?.enumerable).toBe(false);
    }
    // What pages most often feature-detect.
    for (const name of [
      'XRSession',
      'XRWebGLLayer',
      'XRRigidTransform',
      'XRFrame',
      'XRHand',
      'XRRay',
    ]) {
      expect(typeof target[name]).toBe('function');
    }
    uninstall();
  });

  it('removes everything it added on uninstall', () => {
    const target = fakeWindow({ unrelated: 1 });
    const uninstall = installWebXR(target, new FakeRuntime());
    uninstall();
    expect(Object.keys(target).sort()).toEqual(['navigator', 'unrelated']);
    expect(Object.getOwnPropertyNames(target).sort()).toEqual(['navigator', 'unrelated']);
    expect('xr' in (target.navigator as object)).toBe(false);
    // Uninstalling twice is harmless.
    uninstall();
  });

  it('shadows a native navigator.xr and native interface objects, and restores them', () => {
    const nativeXR = { native: true };
    class Navigator {
      get xr() {
        return nativeXR;
      }
    }
    class NativeSession {}
    class NativeBinding {
      createProjectionLayer(): void {}
    }
    class NativeMediaBinding {}
    const navigator = new Navigator();
    const target = fakeWindow({
      XRSession: NativeSession,
      XRWebGLBinding: NativeBinding,
      XRMediaBinding: NativeMediaBinding,
    });
    (target as AnyRecord).navigator = navigator;

    const uninstall = installWebXR(target, new FakeRuntime());
    expect(navigator.xr).toBeInstanceOf(XRSystem);
    expect(target.XRSession).toBe(XRSession);
    // A native XRWebGLBinding would be handed our session by libraries. Ours takes its place; it
    // has no createProjectionLayer, which is how libraries see that the Layers API is not there.
    expect(target.XRWebGLBinding).toBe(XRWebGLBinding);
    expect('createProjectionLayer' in XRWebGLBinding.prototype).toBe(false);
    // There is nothing to put in the place of a native XRMediaBinding: it is hidden.
    expect(target.XRMediaBinding).toBeUndefined();
    expect('XRMediaBinding' in target).toBe(false);

    uninstall();
    expect(navigator.xr).toBe(nativeXR);
    expect(Object.getOwnPropertyDescriptor(navigator, 'xr')).toBeUndefined();
    expect(target.XRSession).toBe(NativeSession);
    expect(target.XRWebGLBinding).toBe(NativeBinding);
    expect(target.XRMediaBinding).toBe(NativeMediaBinding);
  });

  it('restores an own navigator.xr property exactly as it was', () => {
    const target = fakeWindow();
    const previous = { previous: true };
    Object.defineProperty(target.navigator, 'xr', {
      value: previous,
      writable: false,
      enumerable: false,
      configurable: true,
    });
    const uninstall = installWebXR(target, new FakeRuntime());
    expect((target.navigator as unknown as { xr: unknown }).xr).toBeInstanceOf(XRSystem);
    uninstall();
    expect(Object.getOwnPropertyDescriptor(target.navigator, 'xr')).toEqual({
      value: previous,
      writable: false,
      enumerable: false,
      configurable: true,
    });
  });

  it('creates a navigator where there is none', () => {
    const target = {} as Globals & AnyRecord;
    const uninstall = installWebXR(target, new FakeRuntime());
    expect((target.navigator as unknown as { xr: unknown }).xr).toBeInstanceOf(XRSystem);
    uninstall();
    expect('navigator' in target).toBe(false);
  });

  it('unwinds stacked installs in either order of nesting', async () => {
    const target = fakeWindow();
    const first = new FakeRuntime();
    first.modes = new Set(['immersive-vr']);
    const second = new FakeRuntime();
    second.modes = new Set(['immersive-ar']);
    const uninstallFirst = installWebXR(target, first);
    const xrFirst = (target.navigator as unknown as { xr: XRSystem }).xr;
    const uninstallSecond = installWebXR(target, second);
    const xrSecond = (target.navigator as unknown as { xr: XRSystem }).xr;
    expect(xrSecond).not.toBe(xrFirst);
    expect(await xrSecond.isSessionSupported('immersive-ar')).toBe(true);
    uninstallSecond();
    expect((target.navigator as unknown as { xr: XRSystem }).xr).toBe(xrFirst);
    uninstallFirst();
    expect('xr' in (target.navigator as object)).toBe(false);
    expect('XRSession' in target).toBe(false);
  });

  it('ends the running session on uninstall and starts no more', async () => {
    const runtime = new FakeRuntime();
    const target = fakeWindow();
    const uninstall = installWebXR(target, runtime);
    const xr = (target.navigator as unknown as { xr: XRSystem }).xr;
    const session = await xr.requestSession('immersive-vr');
    const gl = createFakeGL();
    session.updateRenderState({ baseLayer: new webxr.XRWebGLLayer(session, gl) });
    let ended = 0;
    session.addEventListener('end', () => ended++);
    expect(runtime.deviceChangeListener).not.toBeNull();
    uninstall();
    await Promise.resolve();
    expect(ended).toBe(1);
    expect(runtime.endCount).toBe(1);
    expect(gl.canvas).toEqual({ width: 300, height: 150 });
    expect(runtime.deviceChangeListener).toBeNull();
    // A page that kept the old object gets a clean refusal.
    expect(await xr.isSessionSupported('immersive-vr')).toBe(false);
    expect(await rejection(xr.requestSession('immersive-vr'))).toBe('NotSupportedError');
  });

  it('passes its options on', async () => {
    const target = fakeWindow();
    cleanups.push(installWebXR(target, new FakeRuntime(), { requireUserActivation: true }));
    const xr = (target.navigator as unknown as { xr: XRSystem }).xr;
    expect(await rejection(xr.requestSession('immersive-vr'))).toBe('SecurityError');
    (target.navigator as unknown as AnyRecord).userActivation = { isActive: true };
    expect(await xr.requestSession('immersive-vr')).toBeInstanceOf(XRSession);
  });
});

describe('makeXRCompatible', () => {
  it('is added to WebGL contexts, resolves, and is taken away again', async () => {
    class WebGLRenderingContext {}
    class WebGL2RenderingContext {}
    const target = fakeWindow({ WebGLRenderingContext, WebGL2RenderingContext });
    const uninstall = installWebXR(target, new FakeRuntime(), { requireXRCompatible: true });
    const xr = (target.navigator as unknown as { xr: XRSystem }).xr;
    const session = await xr.requestSession('immersive-vr');

    const gl = Object.assign(new WebGL2RenderingContext(), createFakeGL()) as unknown as ReturnType<
      typeof createFakeGL
    > & { makeXRCompatible(): Promise<void> };
    expect(() => new webxr.XRWebGLLayer(session, gl)).toThrow(DOMException);
    expect(typeof gl.makeXRCompatible).toBe('function');
    expect(await gl.makeXRCompatible()).toBeUndefined();
    expect(new webxr.XRWebGLLayer(session, gl)).toBeInstanceOf(webxr.XRWebGLLayer);
    expect(typeof (new WebGLRenderingContext() as AnyRecord).makeXRCompatible).toBe('function');
    // A lost context cannot be made compatible.
    const lost = Object.assign(new WebGL2RenderingContext(), createFakeGL(), { lost: true });
    expect(await rejection((lost as unknown as typeof gl).makeXRCompatible())).toBe(
      'InvalidStateError',
    );
    expect(() => new webxr.XRWebGLLayer(session, lost)).toThrow(DOMException);

    uninstall();
    expect('makeXRCompatible' in WebGLRenderingContext.prototype).toBe(false);
    expect('makeXRCompatible' in WebGL2RenderingContext.prototype).toBe(false);
  });

  it('replaces a native one, which would look for a real headset, and restores it', async () => {
    let nativeCalls = 0;
    class WebGL2RenderingContext {
      makeXRCompatible(): Promise<void> {
        nativeCalls++;
        return Promise.reject(new Error('no device'));
      }
    }
    const native = WebGL2RenderingContext.prototype.makeXRCompatible;
    const target = fakeWindow({ WebGL2RenderingContext });
    const uninstall = installWebXR(target, new FakeRuntime());
    await new WebGL2RenderingContext().makeXRCompatible();
    expect(nativeCalls).toBe(0);
    uninstall();
    expect(WebGL2RenderingContext.prototype.makeXRCompatible).toBe(native);
  });

  it('is not needed for install to work: no WebGL globals, no error', () => {
    const target = fakeWindow();
    expect(() => installWebXR(target, new FakeRuntime())()).not.toThrow();
  });
});

describe('on the real global object', () => {
  it('works in Node, where navigator exists but WebGL and DOMPointReadOnly do not', async () => {
    const before = Object.getOwnPropertyNames(globalThis).sort();
    const runtime = new FakeRuntime();
    const uninstall = installWebXR(globalThis, runtime);
    cleanups.push(uninstall);
    const nav = navigator as unknown as { xr: XRSystem };
    expect(nav.xr).toBeInstanceOf(XRSystem);
    expect(await nav.xr.isSessionSupported('immersive-vr')).toBe(true);
    const globals = globalThis as unknown as AnyRecord;
    const Transform = globals.XRRigidTransform as typeof webxr.XRRigidTransform;
    const moved = new Transform({ x: 1, y: 2, z: 3 });
    expect([moved.position.x, moved.position.y, moved.position.z, moved.position.w]).toEqual([
      1, 2, 3, 1,
    ]);
    expect(moved.inverse.position.x).toBe(-1);
    uninstall();
    expect((navigator as unknown as AnyRecord).xr).toBeUndefined();
    expect('xr' in navigator).toBe(false);
    expect(globals.XRSession).toBeUndefined();
    expect(Object.getOwnPropertyNames(globalThis).sort()).toEqual(before);
  });
});

describe('a page written against the browser API', () => {
  it('runs the whole enter-VR flow of a typical rendering library through the globals', async () => {
    const runtime = new FakeRuntime();
    runtime.inputs = [fakeController('L', 'left'), fakeController('R', 'right')];
    runtime.head = { p: [0, 0.1, 0], q: [0, 0, 0, 1] };
    const target = fakeWindow();
    cleanups.push(installWebXR(target, runtime));
    const window = target as unknown as {
      navigator: { xr: XRSystem };
      XRWebGLLayer: typeof webxr.XRWebGLLayer;
      XRWebGLBinding: { prototype: object };
    };
    const gl = createFakeGL(800, 600);

    // 1. The button: is VR there at all?
    expect('xr' in window.navigator).toBe(true);
    expect(await window.navigator.xr.isSessionSupported('immersive-vr')).toBe(true);

    // 2. Enter: the features a library asks for by default, some of which do not exist here.
    const session = await window.navigator.xr.requestSession('immersive-vr', {
      optionalFeatures: ['local-floor', 'bounded-floor', 'layers'],
    });
    const connected: string[] = [];
    session.addEventListener('inputsourceschange', (event) => {
      for (const source of (event as webxr.XRInputSourcesChangeEvent).added)
        connected.push(source.handedness);
    });
    const squeezes: string[] = [];
    session.addEventListener('squeezestart', (e) =>
      squeezes.push((e as webxr.XRInputSourceEvent).inputSource.handedness),
    );

    // 3. The layer: no layers API, so a plain XRWebGLLayer on the page's own context.
    expect((session.renderState as unknown as AnyRecord).layers).toBeUndefined();
    expect('createProjectionLayer' in window.XRWebGLBinding.prototype).toBe(false);
    const layer = new window.XRWebGLLayer(session, gl, {
      antialias: true,
      alpha: true,
      depth: true,
      stencil: false,
      framebufferScaleFactor: 1,
    });
    session.updateRenderState({ baseLayer: layer });
    const reference = await session.requestReferenceSpace('local-floor');

    // 4. The loop.
    const drawn: { eye: string; viewport: number[]; height: number; framebuffer: unknown }[][] = [];
    const onFrame = (_time: number, frame: webxr.XRFrame) => {
      session.requestAnimationFrame(onFrame);
      const pose = frame.getViewerPose(reference);
      if (!pose) return;
      const baseLayer = session.renderState.baseLayer!;
      drawn.push(
        pose.views.map((view) => {
          const viewport = baseLayer.getViewport(view)!;
          return {
            eye: view.eye,
            viewport: [viewport.x, viewport.y, viewport.width, viewport.height],
            height: view.transform.position.y,
            framebuffer: baseLayer.framebuffer,
          };
        }),
      );
    };
    session.requestAnimationFrame(onFrame);
    runtime.frame();
    runtime.frame();
    runtime.inputs = [
      fakeController('L', 'left'),
      fakeController('R', 'right', { squeezing: true }),
    ];
    runtime.frame();

    expect(connected).toEqual(['left', 'right']);
    expect(squeezes).toEqual(['right']);
    expect(drawn.length).toBe(2);
    expect(drawn[0]).toEqual([
      { eye: 'left', viewport: [0, 0, 1000, 1000], height: 1.6, framebuffer: null },
      { eye: 'right', viewport: [1000, 0, 1000, 1000], height: 1.6, framebuffer: null },
    ]);
    expect(gl.canvas).toEqual({ width: 2000, height: 1000 });
    expect(runtime.submissions.length).toBe(2);
    expect(runtime.submissions[0].submission.canvas).toBe(gl.canvas);

    // 5. Exit.
    await session.end();
    expect(gl.canvas).toEqual({ width: 800, height: 600 });
    expect(runtime.endCount).toBe(1);
  });
});

describe('the module', () => {
  it('exports every interface object it installs', () => {
    const exported = webxr as unknown as AnyRecord;
    for (const [name, value] of Object.entries(WEBXR_GLOBALS)) expect(exported[name]).toBe(value);
    expect(typeof webxr.installWebXR).toBe('function');
    expect(typeof webxr.createXRSystem).toBe('function');
  });

  it('gives its classes the names and brands a browser gives them', () => {
    for (const [name, value] of Object.entries(WEBXR_GLOBALS)) {
      const prototype = (value as { prototype: object }).prototype;
      expect((prototype as AnyRecord)[Symbol.toStringTag as unknown as string]).toBe(name);
    }
  });
});
