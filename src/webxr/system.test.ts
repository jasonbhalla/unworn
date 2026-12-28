import { describe, expect, it } from 'vitest';
import { XRSession } from './session.js';
import { XRSystem, createXRSystem } from './system.js';
import { XRWebGLLayer } from './layer.js';
import { FakeRuntime, createFakeGL, fakeController } from './testing/fake-runtime.js';

/** The name of the DOMException (or the constructor of another error) a promise rejects with. */
async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof DOMException) return error.name;
    return (error as Error).constructor.name;
  }
  return 'resolved';
}

describe('navigator.xr.isSessionSupported', () => {
  it('always supports inline, and asks the device about immersive modes', async () => {
    const runtime = new FakeRuntime();
    runtime.modes = new Set(['immersive-vr']);
    const xr = createXRSystem(runtime);
    expect(await xr.isSessionSupported('inline')).toBe(true);
    expect(await xr.isSessionSupported('immersive-vr')).toBe(true);
    expect(await xr.isSessionSupported('immersive-ar')).toBe(false);
  });

  it('rejects a mode that is not an XRSessionMode with TypeError', async () => {
    const xr = createXRSystem(new FakeRuntime());
    expect(await rejection(xr.isSessionSupported('vr' as never))).toBe('TypeError');
    expect(await rejection((xr.isSessionSupported as () => Promise<boolean>)())).toBe('TypeError');
  });
});

describe('navigator.xr.requestSession', () => {
  it('starts the device and resolves with a visible XRSession', async () => {
    const runtime = new FakeRuntime();
    const xr = createXRSystem(runtime);
    const session = await xr.requestSession('immersive-vr');
    expect(session).toBeInstanceOf(XRSession);
    expect(session.visibilityState).toBe('visible');
    expect(runtime.startCount).toBe(1);
    expect(runtime.startedMode).toBe('immersive-vr');
    expect(runtime.startedInfo?.features).toEqual(['viewer', 'local']);
  });

  it('grants the default features without being asked', async () => {
    const runtime = new FakeRuntime();
    const xr = createXRSystem(runtime);
    const inline = await xr.requestSession('inline');
    expect([...inline.enabledFeatures]).toEqual(['viewer']);
    const immersive = await xr.requestSession('immersive-ar');
    expect([...immersive.enabledFeatures]).toEqual(['viewer', 'local']);
    expect(Object.isFrozen(immersive.enabledFeatures)).toBe(true);
    expect(immersive.enabledFeatures).toBe(immersive.enabledFeatures);
  });

  it('grants optional features the device supports and silently drops the rest', async () => {
    const runtime = new FakeRuntime();
    const xr = createXRSystem(runtime);
    // What three.js's VRButton asks for, plus a made-up name and a repeat.
    const session = await xr.requestSession('immersive-vr', {
      optionalFeatures: [
        'local-floor',
        'bounded-floor',
        'layers',
        'hit-test',
        'bogus',
        'local-floor',
      ],
    });
    // 'layers' is not implemented, 'hit-test' is not offered for immersive-vr by this device,
    // 'bogus' is not a feature at all.
    expect([...session.enabledFeatures]).toEqual([
      'viewer',
      'local',
      'local-floor',
      'bounded-floor',
    ]);
  });

  it('rejects with NotSupportedError when a required feature cannot be granted', async () => {
    const runtime = new FakeRuntime();
    const xr = createXRSystem(runtime);
    expect(
      await rejection(xr.requestSession('immersive-vr', { requiredFeatures: ['hit-test'] })),
    ).toBe('NotSupportedError');
    expect(
      await rejection(xr.requestSession('immersive-vr', { requiredFeatures: ['bogus'] })),
    ).toBe('NotSupportedError');
    expect(runtime.startCount).toBe(0);
    // A failed request does not block the next one.
    const session = await xr.requestSession('immersive-vr', { requiredFeatures: ['local-floor'] });
    expect(session.enabledFeatures).toContain('local-floor');
  });

  it('never grants a known feature it does not implement, even when the device lists it', async () => {
    const runtime = new FakeRuntime();
    for (const name of ['anchors', 'plane-detection', 'layers', 'light-estimation']) {
      runtime.features['immersive-ar'].add(name);
    }
    const xr = createXRSystem(runtime);
    expect(
      await rejection(xr.requestSession('immersive-ar', { requiredFeatures: ['anchors'] })),
    ).toBe('NotSupportedError');
    expect(
      await rejection(xr.requestSession('immersive-ar', { requiredFeatures: ['plane-detection'] })),
    ).toBe('NotSupportedError');
    const session = await xr.requestSession('immersive-ar', {
      optionalFeatures: ['anchors', 'plane-detection', 'layers', 'light-estimation', 'hit-test'],
    });
    expect([...session.enabledFeatures]).toEqual(['viewer', 'local', 'hit-test']);
  });

  it('counts a default feature that is also required as granted', async () => {
    const xr = createXRSystem(new FakeRuntime());
    const session = await xr.requestSession('immersive-vr', {
      requiredFeatures: ['local', 'viewer'],
    });
    expect([...session.enabledFeatures]).toEqual(['viewer', 'local']);
  });

  it('rejects with NotSupportedError when the device does not support the mode', async () => {
    const runtime = new FakeRuntime();
    runtime.modes = new Set(['immersive-vr']);
    const xr = createXRSystem(runtime);
    expect(await rejection(xr.requestSession('immersive-ar'))).toBe('NotSupportedError');
    // The pending flag was cleared: a supported mode can still start.
    expect(await xr.requestSession('immersive-vr')).toBeInstanceOf(XRSession);
  });

  it('rejects bad arguments with TypeError', async () => {
    const xr = createXRSystem(new FakeRuntime());
    expect(await rejection(xr.requestSession('immersive' as never))).toBe('TypeError');
    expect(await rejection(xr.requestSession('inline', 7 as never))).toBe('TypeError');
    expect(await rejection(xr.requestSession('inline', { requiredFeatures: 5 as never }))).toBe(
      'TypeError',
    );
    expect(await rejection(xr.requestSession('immersive-ar', { domOverlay: { root: null } }))).toBe(
      'TypeError',
    );
  });

  it('allows only one immersive session at a time', async () => {
    const runtime = new FakeRuntime();
    const xr = createXRSystem(runtime);
    const first = xr.requestSession('immersive-vr');
    // While the first is still being set up...
    expect(await rejection(xr.requestSession('immersive-vr'))).toBe('InvalidStateError');
    const session = await first;
    // ...and while it runs.
    expect(await rejection(xr.requestSession('immersive-ar'))).toBe('InvalidStateError');
    expect(runtime.startCount).toBe(1);
    await session.end();
    const next = await xr.requestSession('immersive-ar');
    expect(next).not.toBe(session);
    expect(runtime.startCount).toBe(2);
  });

  it('lets inline sessions run side by side, hidden while an immersive one is active', async () => {
    const runtime = new FakeRuntime();
    const xr = createXRSystem(runtime, { scheduleInlineFrame: () => () => {} });
    const a = await xr.requestSession('inline');
    const b = await xr.requestSession('inline');
    expect(a).not.toBe(b);
    expect(runtime.startCount).toBe(0);
    const changes: string[] = [];
    a.addEventListener('visibilitychange', () => changes.push(a.visibilityState));
    const immersive = await xr.requestSession('immersive-vr');
    expect(a.visibilityState).toBe('hidden');
    expect(b.visibilityState).toBe('hidden');
    // An inline session started now starts hidden.
    const c = await xr.requestSession('inline');
    expect(c.visibilityState).toBe('hidden');
    await immersive.end();
    expect(a.visibilityState).toBe('visible');
    expect(c.visibilityState).toBe('visible');
    expect(changes).toEqual(['hidden', 'visible']);
  });

  it('does not offer hand tracking or bounded spaces to inline sessions', async () => {
    const runtime = new FakeRuntime();
    runtime.features.inline = new Set(['hand-tracking', 'bounded-floor', 'unbounded', 'local']);
    const xr = createXRSystem(runtime);
    const session = await xr.requestSession('inline', {
      optionalFeatures: ['hand-tracking', 'bounded-floor', 'unbounded', 'local'],
    });
    // 'local' needs a device that reports poses for inline sessions, which this fake does not.
    expect([...session.enabledFeatures]).toEqual(['viewer']);
    expect(
      await rejection(xr.requestSession('inline', { requiredFeatures: ['hand-tracking'] })),
    ).toBe('NotSupportedError');
  });

  it("grants 'dom-overlay' only when the page names a root element", async () => {
    const runtime = new FakeRuntime();
    const xr = createXRSystem(runtime);
    const without = await xr.requestSession('immersive-ar', { optionalFeatures: ['dom-overlay'] });
    expect(without.enabledFeatures).not.toContain('dom-overlay');
    expect(without.domOverlayState).toBeNull();
    expect(runtime.startedInfo?.domOverlayRoot).toBeNull();
    await without.end();

    const root = { tagName: 'DIV' };
    const session = await xr.requestSession('immersive-ar', {
      optionalFeatures: ['dom-overlay'],
      domOverlay: { root },
    });
    expect(session.enabledFeatures).toContain('dom-overlay');
    expect(runtime.startedInfo?.domOverlayRoot).toBe(root);
    // A headset floats the overlay in the world; a handheld screen shows it over the camera image.
    expect(session.domOverlayState).toEqual({ type: 'floating' });
    await session.end();

    runtime.interaction = 'screen-space';
    const handheld = await xr.requestSession('immersive-ar', {
      requiredFeatures: ['dom-overlay'],
      domOverlay: { root },
    });
    expect(handheld.domOverlayState).toEqual({ type: 'screen' });
    expect(handheld.interactionMode).toBe('screen-space');
    await handheld.end();
    expect(
      await rejection(xr.requestSession('immersive-ar', { requiredFeatures: ['dom-overlay'] })),
    ).toBe('NotSupportedError');
  });
});

describe('user activation', () => {
  it('is not required by default', async () => {
    const xr = createXRSystem(new FakeRuntime(), { hasUserActivation: () => false });
    expect(await xr.requestSession('immersive-vr')).toBeInstanceOf(XRSession);
  });

  it('when required, rejects immersive requests made without a gesture with SecurityError', async () => {
    let active = false;
    const runtime = new FakeRuntime();
    const xr = createXRSystem(runtime, {
      requireUserActivation: true,
      hasUserActivation: () => active,
    });
    expect(await rejection(xr.requestSession('immersive-vr'))).toBe('SecurityError');
    expect(runtime.startCount).toBe(0);
    active = true;
    expect(await xr.requestSession('immersive-vr')).toBeInstanceOf(XRSession);
  });

  it('when required, lets a plain inline session start but not one that asks for features', async () => {
    const runtime = new FakeRuntime();
    const xr = createXRSystem(runtime, {
      requireUserActivation: true,
      hasUserActivation: () => false,
    });
    expect(await xr.requestSession('inline')).toBeInstanceOf(XRSession);
    expect(await rejection(xr.requestSession('inline', { optionalFeatures: ['local'] }))).toBe(
      'SecurityError',
    );
  });

  it('reads navigator.userActivation of its target by default', async () => {
    const target = { navigator: { userActivation: { isActive: false } } };
    const xr = createXRSystem(new FakeRuntime(), { requireUserActivation: true }, target);
    expect(await rejection(xr.requestSession('immersive-vr'))).toBe('SecurityError');
    target.navigator.userActivation.isActive = true;
    expect(await xr.requestSession('immersive-vr')).toBeInstanceOf(XRSession);
  });
});

describe('the start of a session', () => {
  it('ignores frames the device delivers before startSession returns', async () => {
    const runtime = new FakeRuntime();
    runtime.inputs = [fakeController('right', 'right')];
    runtime.onStart = (hooks) => hooks.onFrame(runtime.makeFrame());
    const xr = createXRSystem(runtime);
    const session = await xr.requestSession('immersive-vr');
    expect(session.inputSources.length).toBe(0);
  });

  it('announces input sources only once the page has had the chance to listen', async () => {
    const runtime = new FakeRuntime();
    runtime.inputs = [fakeController('right', 'right')];
    // A device that pumps its first frame from a microtask: it runs before the page's own code.
    runtime.onStart = (hooks) => queueMicrotask(() => hooks.onFrame(runtime.makeFrame()));
    const xr = createXRSystem(runtime);
    const session = await xr.requestSession('immersive-vr');
    // This is the first moment the page can add a listener, as three.js does.
    expect(session.inputSources.length).toBe(0);
    const added: unknown[] = [];
    session.addEventListener('inputsourceschange', (event) => {
      added.push(...(event as unknown as { added: unknown[] }).added);
    });
    runtime.frame();
    expect(added.length).toBe(1);
    expect(session.inputSources[0]).toBe(added[0]);
  });

  it('reports a device that ends the session while starting it', async () => {
    const runtime = new FakeRuntime();
    runtime.onStart = (hooks) => hooks.onEnd();
    const xr = createXRSystem(runtime);
    expect(await rejection(xr.requestSession('immersive-vr'))).toBe('NotSupportedError');
    runtime.onStart = null;
    expect(await xr.requestSession('immersive-vr')).toBeInstanceOf(XRSession);
  });
});

describe('XRSystem', () => {
  it('cannot be constructed by a page', () => {
    expect(() => new (XRSystem as unknown as new () => XRSystem)()).toThrow(TypeError);
    expect(() => new (XRSession as unknown as new () => XRSession)()).toThrow(TypeError);
  });

  it('is an EventTarget named XRSystem', () => {
    const xr = createXRSystem(new FakeRuntime());
    expect(xr).toBeInstanceOf(EventTarget);
    expect(Object.prototype.toString.call(xr)).toBe('[object XRSystem]');
    expect(xr.ondevicechange).toBeNull();
  });

  it('fires devicechange, after shutting down the sessions on the old device', async () => {
    const runtime = new FakeRuntime();
    const xr = createXRSystem(runtime, { scheduleInlineFrame: () => () => {} });
    const session = await xr.requestSession('immersive-vr');
    const gl = createFakeGL();
    session.updateRenderState({ baseLayer: new XRWebGLLayer(session, gl) });
    const order: string[] = [];
    session.addEventListener('end', () => order.push('end'));
    xr.addEventListener('devicechange', () => order.push('devicechange'));
    let handled = 0;
    xr.ondevicechange = () => handled++;
    expect(runtime.deviceChangeListener).not.toBeNull();
    runtime.deviceChangeListener?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(['end', 'devicechange']);
    expect(handled).toBe(1);
    expect(gl.canvas).toEqual({ width: 300, height: 150 });
    // The device is free again.
    expect(await xr.requestSession('immersive-vr')).toBeInstanceOf(XRSession);
  });
});
