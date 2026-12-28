import { describe, expect, it } from 'vitest';
import {
  XRInputSourceEvent,
  XRInputSourcesChangeEvent,
  XRReferenceSpaceEvent,
  XRSessionEvent,
} from './events.js';
import { XRWebGLLayer } from './layer.js';
import { XRRenderState } from './session.js';
import type { XRSession } from './session.js';
import { createXRSystem } from './system.js';
import { FakeRuntime, createFakeGL, fakeController } from './testing/fake-runtime.js';
import { inFrame, startSession } from './testing/harness.js';
import { IDENTITY_MATRIX, axisAngle, maxDifference, project } from './testing/matrix.js';

function errorName(call: () => unknown): string {
  try {
    call();
  } catch (error) {
    return error instanceof DOMException ? error.name : (error as Error).constructor.name;
  }
  return 'no error';
}

async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof DOMException ? error.name : (error as Error).constructor.name;
  }
  return 'resolved';
}

describe('XRRenderState', () => {
  it('starts with the defaults of the specification', async () => {
    const runtime = new FakeRuntime();
    const xr = createXRSystem(runtime, { scheduleInlineFrame: () => () => {} });
    const immersive = await xr.requestSession('immersive-vr');
    const state = immersive.renderState;
    expect(state).toBeInstanceOf(XRRenderState);
    expect(state.depthNear).toBe(0.1);
    expect(state.depthFar).toBe(1000);
    expect(state.baseLayer).toBeNull();
    expect(state.inlineVerticalFieldOfView).toBeNull();
    expect(state.passthroughFullyObscured).toBe(false);
    // No WebXR Layers API: libraries check for this attribute to decide how to render.
    expect('layers' in state).toBe(false);
    const inline = await xr.requestSession('inline');
    expect(inline.renderState.inlineVerticalFieldOfView).toBeCloseTo(Math.PI / 2, 12);
    expect(() => new (XRRenderState as unknown as new () => unknown)()).toThrow(TypeError);
  });

  it('is replaced, not changed, when updates are applied at the end of the next frame', async () => {
    const runtime = new FakeRuntime();
    const { session, layer } = await startSession(runtime);
    const before = session.renderState;
    session.updateRenderState({ depthNear: 0.3 });
    session.updateRenderState({ depthFar: 77 });
    // Nothing changes until a frame has passed.
    expect(session.renderState).toBe(before);
    expect(session.renderState.depthNear).toBe(0.1);
    runtime.frame();
    const after = session.renderState;
    expect(after).not.toBe(before);
    expect([after.depthNear, after.depthFar, after.baseLayer]).toEqual([0.3, 77, layer]);
    expect([before.depthNear, before.depthFar]).toEqual([0.1, 1000]);
    // No pending change: the object stays.
    runtime.frame();
    expect(session.renderState).toBe(after);
    session.updateRenderState({});
    session.updateRenderState();
    runtime.frame();
    expect(session.renderState).toBe(after);
  });

  it('validates what it is given', async () => {
    const runtime = new FakeRuntime();
    const { session, layer } = await startSession(runtime);
    const other = await startSession(new FakeRuntime());
    expect(errorName(() => session.updateRenderState({ baseLayer: other.layer }))).toBe(
      'InvalidStateError',
    );
    expect(errorName(() => session.updateRenderState({ inlineVerticalFieldOfView: 1 }))).toBe(
      'InvalidStateError',
    );
    expect(errorName(() => session.updateRenderState({ depthNear: NaN }))).toBe('TypeError');
    expect(errorName(() => session.updateRenderState({ depthFar: 'far' as never }))).toBe(
      'TypeError',
    );
    expect(errorName(() => session.updateRenderState({ baseLayer: {} as never }))).toBe(
      'TypeError',
    );
    expect(errorName(() => session.updateRenderState(4 as never))).toBe('TypeError');
    // The WebXR Layers API is not implemented: at most one layer, and not alongside baseLayer.
    const second = new XRWebGLLayer(session, createFakeGL());
    expect(errorName(() => session.updateRenderState({ layers: [layer, second] }))).toBe(
      'NotSupportedError',
    );
    expect(errorName(() => session.updateRenderState({ baseLayer: layer, layers: [layer] }))).toBe(
      'NotSupportedError',
    );
    // None of the rejected calls left anything pending.
    const before = session.renderState;
    runtime.frame();
    expect(session.renderState).toBe(before);
    session.updateRenderState({ layers: [second] });
    runtime.frame();
    expect(session.renderState.baseLayer).toBe(second);
    await session.end();
    expect(errorName(() => session.updateRenderState({ depthNear: 1 }))).toBe('InvalidStateError');
  });

  it('does not let the near plane go behind the viewer', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    session.updateRenderState({ depthNear: -5, depthFar: 10 });
    runtime.frame();
    expect(session.renderState.depthNear).toBe(0);
    expect(session.renderState.depthFar).toBe(10);
  });

  it('stops the frame loop when the base layer is taken away', async () => {
    const runtime = new FakeRuntime();
    const { session, layer } = await startSession(runtime);
    session.updateRenderState({ baseLayer: null });
    let runs = 0;
    const loop = () => {
      runs++;
      session.requestAnimationFrame(loop);
    };
    session.requestAnimationFrame(loop);
    runtime.frame();
    expect(runs).toBe(1);
    expect(session.renderState.baseLayer).toBeNull();
    runtime.frame();
    runtime.frame();
    expect(runs).toBe(1);
    session.updateRenderState({ baseLayer: layer });
    runtime.frame();
    runtime.frame();
    expect(runs).toBe(2);
  });

  it('passes the passthrough hint on to the device', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime, 'immersive-ar');
    session.updateRenderState({ passthroughFullyObscured: true });
    runtime.frame();
    expect(session.renderState.passthroughFullyObscured).toBe(true);
    inFrame(runtime, session, () => {});
    expect(runtime.submissions.at(-1)!.submission.passthroughFullyObscured).toBe(true);
  });
});

describe('ending a session', () => {
  it('tells the device, fires end and then resolves the promise', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const order: string[] = [];
    session.addEventListener('end', (event) => {
      expect(event).toBeInstanceOf(XRSessionEvent);
      expect((event as XRSessionEvent).session).toBe(session);
      order.push('listener');
    });
    session.onend = () => order.push('handler');
    const ended = session.end().then(() => order.push('promise'));
    expect(runtime.endCount).toBe(1);
    await ended;
    expect(order).toEqual(['listener', 'handler', 'promise']);
  });

  it('can only be done once', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    let ends = 0;
    session.addEventListener('end', () => ends++);
    const first = session.end();
    expect(await rejection(session.end())).toBe('InvalidStateError');
    await first;
    expect(await rejection(session.end())).toBe('InvalidStateError');
    expect(ends).toBe(1);
    expect(runtime.endCount).toBe(1);
  });

  it('stops the frame loop for good', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const hooks = runtime.hooks!;
    let runs = 0;
    session.requestAnimationFrame(() => runs++);
    await session.end();
    // A device that keeps delivering frames is ignored.
    hooks.onFrame(runtime.makeFrame());
    hooks.onVisibility('hidden');
    hooks.onReset();
    hooks.onEnd();
    expect(runs).toBe(0);
    expect(session.requestAnimationFrame(() => runs++)).toBe(0);
    expect(session.visibilityState).toBe('visible');
    expect(runtime.submissions.length).toBe(0);
  });

  it('fires end without calling the device back when the device ended it', async () => {
    const runtime = new FakeRuntime();
    const { xr, session } = await startSession(runtime);
    let ends = 0;
    session.addEventListener('end', () => ends++);
    runtime.hooks!.onEnd();
    expect(ends).toBe(0);
    await Promise.resolve();
    expect(ends).toBe(1);
    expect(runtime.endCount).toBe(0);
    expect(await rejection(session.end())).toBe('InvalidStateError');
    // The device is free for the next session.
    expect((await xr.requestSession('immersive-vr')) === session).toBe(false);
  });

  it('waits for the frame in progress when the device ends it mid-frame', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const local = await session.requestReferenceSpace('local');
    const seen = inFrame(runtime, session, (frame) => {
      runtime.hooks!.onEnd();
      // Still a working frame.
      return frame.getViewerPose(local) !== null;
    });
    expect(seen).toBe(true);
    expect(await rejection(session.end())).toBe('InvalidStateError');
  });
});

describe('session attributes', () => {
  it('report how the device shows the scene', async () => {
    const runtime = new FakeRuntime();
    const vr = await startSession(runtime, 'immersive-vr');
    expect(vr.session.environmentBlendMode).toBe('opaque');
    expect(vr.session.interactionMode).toBe('world-space');
    expect(vr.session.isSystemKeyboardSupported).toBe(false);
    expect(vr.session.domOverlayState).toBeNull();
    expect(vr.session.visibilityState).toBe('visible');
    await vr.session.end();
    const ar = await startSession(runtime, 'immersive-ar');
    expect(ar.session.environmentBlendMode).toBe('alpha-blend');
    runtime.blendModes['immersive-ar'] = 'additive';
    expect(ar.session.environmentBlendMode).toBe('additive');
  });

  it('are plain data for an inline session', async () => {
    const xr = createXRSystem(new FakeRuntime(), { scheduleInlineFrame: () => () => {} });
    const inline = await xr.requestSession('inline');
    expect(inline.environmentBlendMode).toBe('opaque');
    expect(inline.interactionMode).toBe('screen-space');
    expect(inline.frameRate).toBeNull();
    expect(inline.supportedFrameRates).toBeNull();
  });
});

describe('frame rate', () => {
  it('is reported with the rates the page may choose', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    expect(session.frameRate).toBe(90);
    const rates = session.supportedFrameRates!;
    expect(rates).toBeInstanceOf(Float32Array);
    expect([...rates]).toEqual([72, 90, 120]);
    expect(session.supportedFrameRates).toBe(rates);
  });

  it('can be changed with updateTargetFrameRate, which fires frameratechange', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const events: Event[] = [];
    session.onframeratechange = (event) => events.push(event);
    await session.updateTargetFrameRate(120);
    expect(runtime.rate).toBe(120);
    expect(session.frameRate).toBe(120);
    expect(events.length).toBe(1);
    expect(events[0]).toBeInstanceOf(XRSessionEvent);
    expect((events[0] as XRSessionEvent).session).toBe(session);
    // The same rate again is not a change.
    await session.updateTargetFrameRate(120);
    runtime.frame();
    expect(events.length).toBe(1);
  });

  it('rejects rates that are not offered', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    expect(await rejection(session.updateTargetFrameRate(100))).toBe('TypeError');
    expect(await rejection(session.updateTargetFrameRate(NaN))).toBe('TypeError');
    expect(await rejection((session.updateTargetFrameRate as () => Promise<void>)())).toBe(
      'TypeError',
    );
    expect(runtime.rate).toBe(90);
    runtime.rates = [];
    expect(session.supportedFrameRates).toBeNull();
    expect(await rejection(session.updateTargetFrameRate(90))).toBe('InvalidStateError');
    runtime.rates = [72, 90];
    await session.end();
    expect(await rejection(session.updateTargetFrameRate(72))).toBe('InvalidStateError');
  });

  it('fires frameratechange when the device changes its rate by itself', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    let changes = 0;
    session.addEventListener('frameratechange', () => changes++);
    runtime.frame();
    expect(changes).toBe(0);
    runtime.rate = 72;
    runtime.frame();
    runtime.frame();
    expect(changes).toBe(1);
  });
});

describe('inline sessions', () => {
  /** An inline session whose frames the test pumps by hand. */
  async function startInline(runtime = new FakeRuntime(), features: string[] = []) {
    const pending: ((time: number) => void)[] = [];
    let cancelled = 0;
    const xr = createXRSystem(runtime, {
      scheduleInlineFrame: (callback) => {
        pending.push(callback);
        return () => {
          cancelled++;
          pending.splice(pending.indexOf(callback), 1);
        };
      },
    });
    const session = await xr.requestSession('inline', { optionalFeatures: features });
    const gl = createFakeGL(300, 150);
    const pump = (time: number) => {
      const callback = pending.shift();
      if (!callback) throw new Error('No inline frame was scheduled.');
      callback(time);
    };
    return { runtime, xr, session, gl, pending, pump, cancelled: () => cancelled };
  }

  async function ready(
    session: XRSession,
    gl: ReturnType<typeof createFakeGL>,
    pump: (t: number) => void,
  ) {
    const layer = new XRWebGLLayer(session, gl);
    session.updateRenderState({ baseLayer: layer });
    pump(0);
    return layer;
  }

  it('ask for a frame only when there is something to do', async () => {
    const { session, gl, pending, pump } = await startInline();
    expect(pending.length).toBe(0);
    let runs = 0;
    session.requestAnimationFrame(() => runs++);
    // Without a base layer nothing can be drawn, so nothing is scheduled.
    expect(pending.length).toBe(0);
    session.updateRenderState({ baseLayer: new XRWebGLLayer(session, gl) });
    expect(pending.length).toBe(1);
    // This frame applies the render state; the next one runs the callback.
    pump(10);
    expect(runs).toBe(0);
    expect(pending.length).toBe(1);
    pump(20);
    expect(runs).toBe(1);
    expect(pending.length).toBe(0);
    session.requestAnimationFrame(() => runs++);
    session.requestAnimationFrame(() => runs++);
    expect(pending.length).toBe(1);
    pump(30);
    expect(runs).toBe(3);
  });

  it('draw one view that fills the canvas, which keeps its size', async () => {
    const { session, gl, pump } = await startInline();
    const layer = await ready(session, gl, pump);
    expect(gl.canvas).toEqual({ width: 300, height: 150 });
    expect([layer.framebufferWidth, layer.framebufferHeight]).toEqual([300, 150]);
    const viewer = await session.requestReferenceSpace('viewer');
    let result:
      | { time: number; eyes: string[]; viewport: number[]; matrix: number[]; p: Float32Array }
      | undefined;
    session.requestAnimationFrame((time, frame) => {
      const pose = frame.getViewerPose(viewer)!;
      const viewport = layer.getViewport(pose.views[0])!;
      result = {
        time,
        eyes: pose.views.map((view) => view.eye),
        viewport: [viewport.x, viewport.y, viewport.width, viewport.height],
        matrix: [...pose.views[0].transform.matrix],
        p: pose.views[0].projectionMatrix,
      };
    });
    pump(1234);
    expect(result!.time).toBe(1234);
    expect(result!.eyes).toEqual(['none']);
    expect(result!.viewport).toEqual([0, 0, 300, 150]);
    expect(maxDifference(result!.matrix, IDENTITY_MATRIX)).toBe(0);
    // The default vertical field of view is 90°: the top edge is at 45°. The canvas is twice as
    // wide as it is high, so the side edges are at tan = 2.
    const p = result!.p;
    expect(project(p, [0, 3, -3]).y).toBeCloseTo(1, 5);
    expect(project(p, [0, -3, -3]).y).toBeCloseTo(-1, 5);
    expect(project(p, [6, 0, -3]).x).toBeCloseTo(1, 5);
    expect(project(p, [-6, 0, -3]).x).toBeCloseTo(-1, 5);
    expect(project(p, [0, 0, -0.1]).z).toBeCloseTo(-1, 5);
  });

  it('take their field of view from inlineVerticalFieldOfView, within limits', async () => {
    const { session, gl, pump } = await startInline();
    await ready(session, gl, pump);
    const viewer = await session.requestReferenceSpace('viewer');
    session.updateRenderState({ inlineVerticalFieldOfView: 1 });
    pump(0);
    expect(session.renderState.inlineVerticalFieldOfView).toBe(1);
    let p: Float32Array | undefined;
    session.requestAnimationFrame((_, frame) => {
      p = frame.getViewerPose(viewer)!.views[0].projectionMatrix;
    });
    pump(16);
    const edge = Math.tan(0.5);
    expect(project(p!, [0, edge * 2, -2]).y).toBeCloseTo(1, 5);
    expect(project(p!, [edge * 2 * 2, 0, -2]).x).toBeCloseTo(1, 5);
    // A field of view must stay strictly between 0 and 180°.
    session.updateRenderState({ inlineVerticalFieldOfView: 10 });
    pump(32);
    expect(session.renderState.inlineVerticalFieldOfView).toBeLessThan(Math.PI);
    expect(session.renderState.inlineVerticalFieldOfView).toBeGreaterThan(3);
    session.updateRenderState({ inlineVerticalFieldOfView: -1 });
    pump(48);
    expect(session.renderState.inlineVerticalFieldOfView).toBeGreaterThan(0);
    expect(session.renderState.inlineVerticalFieldOfView).toBeLessThan(0.1);
  });

  it('never involve the device', async () => {
    const { runtime, session, gl, pump, pending, cancelled } = await startInline();
    await ready(session, gl, pump);
    session.requestAnimationFrame(() => {});
    pump(0);
    session.requestAnimationFrame(() => {});
    expect(pending.length).toBe(1);
    await session.end();
    expect(runtime.startCount).toBe(0);
    expect(runtime.submissions.length).toBe(0);
    expect(runtime.endCount).toBe(0);
    // The frame that was waiting is cancelled.
    expect(cancelled()).toBe(1);
    expect(pending.length).toBe(0);
    expect(gl.canvas).toEqual({ width: 300, height: 150 });
  });

  it('pause while an immersive session is showing', async () => {
    const { xr, runtime, session, gl, pump, pending } = await startInline();
    await ready(session, gl, pump);
    let runs = 0;
    session.requestAnimationFrame(() => runs++);
    const immersive = await xr.requestSession('immersive-vr');
    expect(session.visibilityState).toBe('hidden');
    // The frame that was already scheduled runs no callbacks, and no more are scheduled.
    pump(0);
    expect(runs).toBe(0);
    expect(pending.length).toBe(0);
    expect(runtime.startCount).toBe(1);
    await immersive.end();
    expect(session.visibilityState).toBe('visible');
    expect(pending.length).toBe(1);
    pump(16);
    expect(runs).toBe(1);
  });

  it("follow the head when the device reports poses for them and 'local' was granted", async () => {
    const runtime = new FakeRuntime();
    runtime.features.inline = new Set(['local']);
    runtime.inlineFrame = (time) => runtime.makeFrame({ time });
    const { session, gl, pump } = await startInline(runtime, ['local']);
    expect([...session.enabledFeatures]).toEqual(['viewer', 'local']);
    await ready(session, gl, pump);
    const local = await session.requestReferenceSpace('local');
    runtime.head = { p: [0, 1.6, 0.5], q: axisAngle([0, 1, 0], Math.PI / 2) };
    let matrix: number[] | undefined;
    session.requestAnimationFrame((_, frame) => {
      matrix = [...frame.getViewerPose(local)!.transform.matrix];
    });
    pump(16);
    expect(
      maxDifference(matrix!, [0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 1.6, 0.5, 1]),
    ).toBeLessThan(1e-6);
  });

  it('use the requestAnimationFrame of the page by default', async () => {
    const callbacks = new Map<number, (time: number) => void>();
    let next = 0;
    const cancelled: number[] = [];
    const target = {
      requestAnimationFrame(callback: (time: number) => void) {
        callbacks.set(++next, callback);
        return next;
      },
      cancelAnimationFrame(handle: number) {
        cancelled.push(handle);
        callbacks.delete(handle);
      },
    };
    const xr = createXRSystem(new FakeRuntime(), {}, target);
    const session = await xr.requestSession('inline');
    session.updateRenderState({ baseLayer: new XRWebGLLayer(session, createFakeGL()) });
    expect(callbacks.size).toBe(1);
    callbacks.get(1)!(5);
    callbacks.delete(1);
    const times: number[] = [];
    session.requestAnimationFrame((time) => times.push(time));
    callbacks.get(2)!(21);
    callbacks.delete(2);
    expect(times).toEqual([21]);
    session.requestAnimationFrame(() => {});
    await session.end();
    expect(cancelled).toEqual([3]);
  });

  it('fall back to a timer where there is no requestAnimationFrame', async () => {
    const xr = createXRSystem(new FakeRuntime(), {}, {});
    const session = await xr.requestSession('inline');
    session.updateRenderState({ baseLayer: new XRWebGLLayer(session, createFakeGL()) });
    const time = await new Promise<number>((resolve) => session.requestAnimationFrame(resolve));
    expect(typeof time).toBe('number');
    await session.end();
  });
});

describe('event classes', () => {
  it('can be constructed by a page with their init dictionaries', async () => {
    const runtime = new FakeRuntime();
    runtime.inputs = [fakeController('R', 'right')];
    const { session } = await startSession(runtime);
    runtime.frame();
    const source = session.inputSources[0];
    const local = await session.requestReferenceSpace('local');
    const frame = inFrame(runtime, session, (f) => f);

    const sessionEvent = new XRSessionEvent('end', { session });
    expect(sessionEvent).toBeInstanceOf(Event);
    expect(sessionEvent.type).toBe('end');
    expect(sessionEvent.session).toBe(session);
    expect(sessionEvent.bubbles).toBe(false);
    expect(new XRSessionEvent('x', { session, bubbles: true, cancelable: true }).cancelable).toBe(
      true,
    );

    const inputEvent = new XRInputSourceEvent('select', { frame, inputSource: source });
    expect(inputEvent.frame).toBe(frame);
    expect(inputEvent.inputSource).toBe(source);

    const changeEvent = new XRInputSourcesChangeEvent('inputsourceschange', {
      session,
      added: [source],
      removed: [],
    });
    expect(changeEvent.added).toEqual([source]);
    expect(changeEvent.removed).toEqual([]);
    expect(changeEvent.added).toBe(changeEvent.added);

    const resetEvent = new XRReferenceSpaceEvent('reset', { referenceSpace: local });
    expect(resetEvent.referenceSpace).toBe(local);
    expect(resetEvent.transform).toBeNull();

    // A constructed event can be dispatched like any other.
    let received: Event | undefined;
    session.addEventListener('custom', (event) => (received = event));
    session.dispatchEvent(new XRSessionEvent('custom', { session }));
    expect(received).toBeInstanceOf(XRSessionEvent);
  });

  it('insist on their required members', async () => {
    const { session } = await startSession(new FakeRuntime());
    expect(errorName(() => new XRSessionEvent('end', {} as never))).toBe('TypeError');
    expect(
      errorName(() => new (XRSessionEvent as unknown as new (t: string) => unknown)('end')),
    ).toBe('TypeError');
    expect(errorName(() => new XRInputSourceEvent('select', { frame: {} } as never))).toBe(
      'TypeError',
    );
    expect(
      errorName(() => new XRInputSourcesChangeEvent('c', { session, added: [] } as never)),
    ).toBe('TypeError');
    expect(errorName(() => new XRReferenceSpaceEvent('reset', {} as never))).toBe('TypeError');
    expect(Object.prototype.toString.call(new XRSessionEvent('end', { session }))).toBe(
      '[object XRSessionEvent]',
    );
  });
});

describe('event handler attributes', () => {
  it('exist on the session for every event, default to null and ignore non-functions', async () => {
    const { session } = await startSession(new FakeRuntime());
    const names = [
      'onend',
      'oninputsourceschange',
      'ontrackedsourceschange',
      'onselect',
      'onselectstart',
      'onselectend',
      'onsqueeze',
      'onsqueezestart',
      'onsqueezeend',
      'onvisibilitychange',
      'onframeratechange',
    ] as const;
    for (const name of names) {
      expect(name in session).toBe(true);
      expect(session[name]).toBeNull();
    }
    (session as unknown as { onend: unknown }).onend = 'not a function';
    expect(session.onend).toBeNull();
    const handler = () => {};
    session.onend = handler;
    expect(session.onend).toBe(handler);
    // Handlers are per object.
    const other = await startSession(new FakeRuntime());
    expect(other.session.onend).toBeNull();
  });
});
