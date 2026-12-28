import { describe, expect, it } from 'vitest';
import { XRInputSourceEvent, XRInputSourcesChangeEvent } from './events.js';
import type { XRFrame } from './frame.js';
import { XRGamepad, XRInputSource, XRInputSourceArray } from './input.js';
import { XRRigidTransform } from './geometry.js';
import { XRWebGLLayer } from './layer.js';
import { XRSpace } from './space.js';
import type { XRSession } from './session.js';
import { createXRSystem } from './system.js';
import { FakeRuntime, createFakeGL, fakeController, fakeHand } from './testing/fake-runtime.js';
import { inFrame, startSession } from './testing/harness.js';
import { axisAngle, maxDifference } from './testing/matrix.js';

const INPUT_EVENTS = [
  'selectstart',
  'select',
  'selectend',
  'squeezestart',
  'squeeze',
  'squeezeend',
];

/** Record every input-related event of a session, in order, as short strings. */
function recordEvents(session: XRSession): string[] {
  const log: string[] = [];
  for (const type of INPUT_EVENTS) {
    session.addEventListener(type, (event) => {
      log.push(`${type}:${(event as XRInputSourceEvent).inputSource.handedness}`);
    });
  }
  session.addEventListener('inputsourceschange', (event) => {
    const change = event as XRInputSourcesChangeEvent;
    log.push(`change:+${change.added.length}-${change.removed.length}`);
  });
  return log;
}

function errorName(call: () => unknown): string {
  try {
    call();
  } catch (error) {
    return error instanceof DOMException ? error.name : (error as Error).constructor.name;
  }
  return 'no error';
}

describe('input sources', () => {
  it('are announced with inputsourceschange and listed in session.inputSources', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    expect(session.inputSources).toBeInstanceOf(XRInputSourceArray);
    expect(session.inputSources.length).toBe(0);
    const changes: XRInputSourcesChangeEvent[] = [];
    session.oninputsourceschange = (event) => changes.push(event);
    runtime.inputs = [fakeController('L', 'left'), fakeController('R', 'right')];
    runtime.frame();
    expect(changes.length).toBe(1);
    const [change] = changes;
    expect(change).toBeInstanceOf(XRInputSourcesChangeEvent);
    expect(change.session).toBe(session);
    expect(change.added.length).toBe(2);
    expect(change.removed.length).toBe(0);
    expect(Object.isFrozen(change.added)).toBe(true);
    expect(change.added[0]).toBeInstanceOf(XRInputSource);
    expect(change.added.map((source) => source.handedness)).toEqual(['left', 'right']);
    expect(session.inputSources.length).toBe(2);
    expect(session.inputSources[0]).toBe(change.added[0]);
    expect(session.inputSources[1]).toBe(change.added[1]);
    // Nothing changed: no further event.
    runtime.frame();
    expect(changes.length).toBe(1);
  });

  it('keep their identity from frame to frame, and the list is live', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const list = session.inputSources;
    runtime.inputs = [fakeController('L', 'left'), fakeController('R', 'right')];
    runtime.frame();
    const [left, right] = [list[0], list[1]];
    // The device hands over new objects every frame; the page keeps seeing the same sources.
    runtime.inputs = [
      fakeController('L', 'left', { originFromTargetRay: { p: [9, 9, 9], q: [0, 0, 0, 1] } }),
      fakeController('R', 'right'),
    ];
    runtime.frame();
    expect(session.inputSources).toBe(list);
    expect(list[0]).toBe(left);
    expect(list[1]).toBe(right);
    expect(left.targetRaySpace).toBe(left.targetRaySpace);
    expect(left.gripSpace).toBe(left.gripSpace);
    expect(left.gamepad).toBe(left.gamepad);
    expect(left.profiles).toBe(left.profiles);
  });

  it('are reported removed when they go, and the list shrinks', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    runtime.inputs = [fakeController('L', 'left'), fakeController('R', 'right')];
    runtime.frame();
    const [left, right] = [...session.inputSources];
    const changes: XRInputSourcesChangeEvent[] = [];
    session.addEventListener('inputsourceschange', (e) =>
      changes.push(e as XRInputSourcesChangeEvent),
    );
    runtime.inputs = [fakeController('R', 'right')];
    runtime.frame();
    expect(changes.length).toBe(1);
    expect(changes[0].added).toEqual([]);
    expect(changes[0].removed).toEqual([left]);
    expect(session.inputSources.length).toBe(1);
    expect(session.inputSources[0]).toBe(right);
    expect(session.inputSources[1]).toBeUndefined();
    expect(1 in session.inputSources).toBe(false);
  });

  it('are replaced by a new object when a fixed property changes', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    runtime.inputs = [fakeController('R', 'right')];
    runtime.frame();
    const original = session.inputSources[0];
    const changes: XRInputSourcesChangeEvent[] = [];
    session.addEventListener('inputsourceschange', (e) =>
      changes.push(e as XRInputSourcesChangeEvent),
    );

    const variants = [
      fakeController('R', 'right', { profiles: ['other-profile'] }),
      fakeController('R', 'left', { profiles: ['other-profile'] }),
      fakeController('R', 'left', { profiles: ['other-profile'], targetRayMode: 'gaze' }),
    ];
    let previous = original;
    for (const variant of variants) {
      runtime.inputs = [variant];
      runtime.frame();
      const change = changes.pop()!;
      expect(change.removed).toEqual([previous]);
      expect(change.added.length).toBe(1);
      expect(change.added[0]).not.toBe(previous);
      expect(session.inputSources.length).toBe(1);
      expect(session.inputSources[0]).toBe(change.added[0]);
      previous = change.added[0];
    }
    expect(previous.handedness).toBe('left');
    expect(previous.targetRayMode).toBe('gaze');
    expect([...previous.profiles]).toEqual(['other-profile']);
    // The old object keeps describing what it was.
    expect(original.handedness).toBe('right');
    expect(original.targetRayMode).toBe('tracked-pointer');
  });

  it('expose the fixed properties of the device input', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    runtime.inputs = [
      fakeController('R', 'right'),
      fakeController('tap', 'none', { targetRayMode: 'screen', profiles: [], gamepad: null }),
      fakeController('eyes', 'none', { targetRayMode: 'gaze', profiles: [] }),
    ];
    runtime.frame();
    const [controller, tap, gaze] = [...session.inputSources];
    expect(controller.handedness).toBe('right');
    expect(controller.targetRayMode).toBe('tracked-pointer');
    expect([...controller.profiles]).toEqual(['fake-touch', 'generic-trigger-squeeze-thumbstick']);
    expect(Object.isFrozen(controller.profiles)).toBe(true);
    expect(controller.targetRaySpace).toBeInstanceOf(XRSpace);
    expect(controller.gripSpace).toBeInstanceOf(XRSpace);
    expect(controller.gripSpace).not.toBe(controller.targetRaySpace);
    expect(controller.hand).toBeNull();
    expect(controller.skipRendering).toBe(false);
    // Nothing is held for a tap on a screen or a gaze cursor.
    expect(tap.targetRayMode).toBe('screen');
    expect(tap.gripSpace).toBeNull();
    expect(tap.gamepad).toBeNull();
    expect(gaze.gripSpace).toBeNull();
    // A gamepad that does not belong to a held, tracked controller has no standard mapping.
    expect(gaze.gamepad?.mapping).toBe('');
  });

  it('are told apart by the id of the device input: a repeated id is one source', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    runtime.inputs = [fakeController('same', 'left'), fakeController('same', 'right')];
    runtime.frame();
    expect(session.inputSources.length).toBe(1);
    expect(session.inputSources[0].handedness).toBe('left');
  });

  it('cannot be constructed by a page', () => {
    expect(() => new (XRInputSource as unknown as new () => unknown)()).toThrow(TypeError);
    expect(() => new (XRInputSourceArray as unknown as new () => unknown)()).toThrow(TypeError);
    expect(() => new (XRGamepad as unknown as new () => unknown)()).toThrow(TypeError);
  });
});

describe('XRInputSourceArray', () => {
  it('can be indexed, measured and iterated like the browser object', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    runtime.inputs = [fakeController('L', 'left'), fakeController('R', 'right')];
    runtime.frame();
    const list = session.inputSources;
    const [left, right] = [list[0], list[1]];
    expect([...list]).toEqual([left, right]);
    expect(Array.from(list)).toEqual([left, right]);
    expect([...list.values()]).toEqual([left, right]);
    expect([...list.keys()]).toEqual([0, 1]);
    expect([...list.entries()]).toEqual([
      [0, left],
      [1, right],
    ]);
    const seen: unknown[] = [];
    list.forEach((source, index, array) => seen.push([source, index, array === list]));
    expect(seen).toEqual([
      [left, 0, true],
      [right, 1, true],
    ]);
    // three.js walks it with a counted loop.
    const counted: XRInputSource[] = [];
    for (let i = 0; i < list.length; i++) counted.push(list[i]);
    expect(counted).toEqual([left, right]);
    expect(Object.prototype.toString.call(list)).toBe('[object XRInputSourceArray]');
  });
});

describe('poses of input sources', () => {
  async function withController(overrides = {}) {
    const runtime = new FakeRuntime();
    const started = await startSession(runtime, 'immersive-vr', {
      optionalFeatures: ['local-floor'],
    });
    runtime.inputs = [fakeController('R', 'right', overrides)];
    runtime.frame();
    const local = await started.session.requestReferenceSpace('local');
    const floor = await started.session.requestReferenceSpace('local-floor');
    return { runtime, ...started, local, floor, source: started.session.inputSources[0] };
  }

  it('place the target ray and the grip where the device says, in any reference space', async () => {
    const q = axisAngle([1, 0, 0], -0.5);
    const { runtime, session, local, floor, source } = await withController({
      originFromTargetRay: { p: [0.2, 1.2, -0.3], q },
      originFromGrip: { p: [0.2, 1.15, -0.25], q },
    });
    const poses = inFrame(runtime, session, (frame) => ({
      ray: frame.getPose(source.targetRaySpace, local)!,
      grip: frame.getPose(source.gripSpace!, local)!,
      rayOnFloor: frame.getPose(source.targetRaySpace, floor)!,
      gripInRay: frame.getPose(source.gripSpace!, source.targetRaySpace)!,
    }));
    const xyz = (t: { position: DOMPointReadOnly }) => [t.position.x, t.position.y, t.position.z];
    expect(maxDifference(xyz(poses.ray.transform), [0.2, 1.2, -0.3])).toBeLessThan(1e-12);
    const o = poses.ray.transform.orientation;
    expect(maxDifference([o.x, o.y, o.z, o.w], q)).toBeLessThan(1e-12);
    expect(maxDifference(xyz(poses.grip.transform), [0.2, 1.15, -0.25])).toBeLessThan(1e-12);
    expect(maxDifference(xyz(poses.rayOnFloor.transform), [0.2, 2.7, -0.3])).toBeLessThan(1e-12);
    // The grip is 5 cm below and 5 cm behind the ray origin in world axes; in the ray's own
    // axes, which are pitched down by 0.5 rad, that offset is rotated by +0.5 rad about X.
    const c = Math.cos(0.5);
    const s = Math.sin(0.5);
    const expected = [0, -0.05 * c - 0.05 * s, 0.05 * c - 0.05 * s];
    expect(maxDifference(xyz(poses.gripInRay.transform), expected)).toBeLessThan(1e-12);
    expect(poses.ray.emulatedPosition).toBe(false);
    expect(poses.ray.linearVelocity).toBeNull();
    expect(poses.ray.angularVelocity).toBeNull();
  });

  it('are null while the source is not tracked', async () => {
    const { runtime, session, local, source } = await withController();
    runtime.inputs = [
      fakeController('R', 'right', { originFromTargetRay: null, originFromGrip: null }),
    ];
    const poses = inFrame(runtime, session, (frame) => ({
      ray: frame.getPose(source.targetRaySpace, local),
      grip: frame.getPose(source.gripSpace!, local),
      localInRay: frame.getPose(local, source.targetRaySpace),
    }));
    expect(poses).toEqual({ ray: null, grip: null, localInRay: null });
    // Same source object once tracking returns.
    runtime.inputs = [fakeController('R', 'right')];
    runtime.frame();
    expect(session.inputSources[0]).toBe(source);
  });

  it('are null once the source has been removed', async () => {
    const { runtime, session, local, source } = await withController();
    runtime.inputs = [];
    expect(
      inFrame(runtime, session, (frame) => frame.getPose(source.targetRaySpace, local)),
    ).toBeNull();
  });

  it('carry the emulated-position flag and the velocities of the device', async () => {
    const { runtime, session, local, source } = await withController({
      emulatedPosition: true,
      linearVelocity: [1, 0, 0],
      angularVelocity: [0, 2, 0],
    });
    const turned = local.getOffsetReferenceSpace(
      new XRRigidTransform({}, { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 }),
    );
    const poses = inFrame(runtime, session, (frame) => ({
      inLocal: frame.getPose(source.targetRaySpace, local)!,
      inTurned: frame.getPose(source.targetRaySpace, turned)!,
    }));
    expect(poses.inLocal.emulatedPosition).toBe(true);
    const lv = poses.inLocal.linearVelocity!;
    expect([lv.x, lv.y, lv.z, lv.w]).toEqual([1, 0, 0, 0]);
    const av = poses.inLocal.angularVelocity!;
    expect([av.x, av.y, av.z, av.w]).toEqual([0, 2, 0, 0]);
    // In a space turned a quarter to the left, motion along world +X is along its own +Z.
    const turnedLv = poses.inTurned.linearVelocity!;
    expect(maxDifference([turnedLv.x, turnedLv.y, turnedLv.z], [0, 0, 1])).toBeLessThan(1e-12);
    const turnedAv = poses.inTurned.angularVelocity!;
    expect(maxDifference([turnedAv.x, turnedAv.y, turnedAv.z], [0, 2, 0])).toBeLessThan(1e-12);
  });
});

describe('select and squeeze events', () => {
  async function setUp() {
    const runtime = new FakeRuntime();
    const started = await startSession(runtime);
    runtime.inputs = [fakeController('R', 'right')];
    runtime.frame();
    const log = recordEvents(started.session);
    return { runtime, ...started, log, source: started.session.inputSources[0] };
  }

  it('fire selectstart on press, then select and selectend on release', async () => {
    const { runtime, log } = await setUp();
    runtime.inputs = [fakeController('R', 'right', { selecting: true })];
    runtime.frame();
    expect(log).toEqual(['selectstart:right']);
    // Held: nothing more.
    runtime.frame();
    runtime.frame();
    expect(log).toEqual(['selectstart:right']);
    runtime.inputs = [fakeController('R', 'right')];
    runtime.frame();
    expect(log).toEqual(['selectstart:right', 'select:right', 'selectend:right']);
    runtime.frame();
    expect(log.length).toBe(3);
  });

  it('tell a listener what the page was sent, after the page has had it', async () => {
    const runtime = new FakeRuntime();
    const order: string[] = [];
    const { session, errors } = await startSession(runtime, 'immersive-vr', undefined, {
      onInputSourceEvent: (type, hand) => {
        order.push(`sent ${type}:${hand}`);
        if (type === 'select') throw new Error('a listener that fails');
      },
    });
    for (const type of ['selectstart', 'select', 'selectend']) {
      session.addEventListener(type, () => order.push(`page ${type}`));
    }
    runtime.inputs = [fakeController('L', 'left')];
    runtime.frame();
    runtime.inputs = [fakeController('L', 'left', { selecting: true })];
    runtime.frame();
    runtime.inputs = [fakeController('L', 'left')];
    runtime.frame();
    expect(order).toEqual([
      'page selectstart',
      'sent selectstart:left',
      'page select',
      'sent select:left',
      'page selectend',
      'sent selectend:left',
    ]);
    // A listener that throws does not stop the events that follow.
    expect(errors.map((error) => (error as Error).message)).toEqual(['a listener that fails']);
  });

  it('fire squeezestart, squeeze and squeezeend the same way, independently of select', async () => {
    const { runtime, log } = await setUp();
    runtime.inputs = [fakeController('R', 'right', { squeezing: true })];
    runtime.frame();
    runtime.inputs = [fakeController('R', 'right', { squeezing: true, selecting: true })];
    runtime.frame();
    runtime.inputs = [fakeController('R', 'right', { selecting: true })];
    runtime.frame();
    runtime.inputs = [fakeController('R', 'right')];
    runtime.frame();
    expect(log).toEqual([
      'squeezestart:right',
      'selectstart:right',
      'squeeze:right',
      'squeezeend:right',
      'select:right',
      'selectend:right',
    ]);
  });

  it('carry the input source and a frame that is active only during the event', async () => {
    const { runtime, session, source } = await setUp();
    const local = await session.requestReferenceSpace('local');
    let kept: XRFrame | undefined;
    let event: XRInputSourceEvent | undefined;
    session.onselectstart = (e) => {
      event = e;
      kept = e.frame;
      expect(e).toBeInstanceOf(XRInputSourceEvent);
      expect(e.type).toBe('selectstart');
      expect(e.inputSource).toBe(source);
      expect(e.frame.session).toBe(session);
      const pose = e.frame.getPose(e.inputSource.targetRaySpace, local)!;
      expect(pose.transform.position.x).toBeCloseTo(0.2, 12);
      expect(pose.transform.position.y).toBeCloseTo(1.2, 12);
      // An event frame is not an animation frame: it has no viewer pose.
      expect(errorName(() => e.frame.getViewerPose(local))).toBe('InvalidStateError');
    };
    runtime.inputs = [fakeController('R', 'right', { selecting: true })];
    runtime.frame();
    expect(event).toBeDefined();
    expect(errorName(() => kept!.getPose(source.targetRaySpace, local))).toBe('InvalidStateError');
  });

  it('fire before the animation frame callbacks of the same frame', async () => {
    const { runtime, session, log } = await setUp();
    session.requestAnimationFrame(() => log.push('callback'));
    runtime.inputs = [fakeController('R', 'right', { selecting: true })];
    runtime.frame();
    expect(log).toEqual(['selectstart:right', 'callback']);
  });

  it('run a frame callback requested from an event listener in that same frame', async () => {
    const { runtime, session, log } = await setUp();
    session.addEventListener('selectstart', () => {
      session.requestAnimationFrame(() => log.push('callback'));
    });
    runtime.inputs = [fakeController('R', 'right', { selecting: true })];
    runtime.frame();
    expect(log).toEqual(['selectstart:right', 'callback']);
  });

  it('announce a source before its first event, even when it arrives already pressed', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const log = recordEvents(session);
    runtime.inputs = [fakeController('L', 'left', { selecting: true })];
    runtime.frame();
    expect(log).toEqual(['change:+1-0', 'selectstart:left']);
  });

  it('complete the action of a transient source that disappears, before removing it', async () => {
    const runtime = new FakeRuntime();
    runtime.interaction = 'screen-space';
    const { session } = await startSession(runtime, 'immersive-ar');
    const local = await session.requestReferenceSpace('local');
    const log = recordEvents(session);
    const listedDuring: number[] = [];
    const positions: number[] = [];
    for (const type of ['selectstart', 'select', 'selectend']) {
      session.addEventListener(type, (event) => {
        const e = event as XRInputSourceEvent;
        listedDuring.push(session.inputSources.length);
        positions.push(e.frame.getPose(e.inputSource.targetRaySpace, local)!.transform.position.x);
      });
    }
    // A tap: the touch exists only while the finger is down.
    const tap = (x: number) =>
      fakeController('tap', 'none', {
        targetRayMode: 'screen',
        profiles: ['generic-touchscreen'],
        gamepad: null,
        selecting: true,
        originFromTargetRay: { p: [x, 1, 0], q: [0, 0, 0, 1] },
        originFromGrip: null,
      });
    runtime.inputs = [tap(0.1)];
    runtime.frame();
    runtime.inputs = [tap(0.25)];
    runtime.frame();
    runtime.inputs = [];
    runtime.frame();
    expect(log).toEqual([
      'change:+1-0',
      'selectstart:none',
      'select:none',
      'selectend:none',
      'change:+0-1',
    ]);
    // The source was still listed during all three events, and the events of the frame in
    // which it vanished report where it last was.
    expect(listedDuring).toEqual([1, 1, 1]);
    expect(positions).toEqual([0.1, 0.25, 0.25]);
    expect(session.inputSources.length).toBe(0);
  });

  it('end, without completing, the action of a controller that is disconnected', async () => {
    const { runtime, session, log } = await setUp();
    runtime.inputs = [fakeController('R', 'right', { selecting: true, squeezing: true })];
    runtime.frame();
    runtime.inputs = [];
    runtime.frame();
    expect(log).toEqual([
      'selectstart:right',
      'squeezestart:right',
      'selectend:right',
      'squeezeend:right',
      'change:+0-1',
    ]);
    expect(session.inputSources.length).toBe(0);
  });

  it('end the action of a source that is replaced, and let the new one start its own', async () => {
    const { runtime, log, source } = await setUp();
    runtime.inputs = [fakeController('R', 'right', { selecting: true })];
    runtime.frame();
    runtime.inputs = [fakeController('R', 'left', { selecting: true })];
    runtime.frame();
    expect(log).toEqual([
      'selectstart:right',
      'selectend:right',
      'change:+1-1',
      'selectstart:left',
    ]);
    expect(source.gamepad!.connected).toBe(false);
  });

  it('are not fired while the session is visible-blurred, which also cancels actions in progress', async () => {
    const { runtime, session, log } = await setUp();
    runtime.inputs = [fakeController('R', 'right', { selecting: true })];
    runtime.frame();
    runtime.hooks!.onVisibility('visible-blurred');
    expect(log).toEqual(['selectstart:right', 'selectend:right']);
    // Released and pressed again while blurred: the page hears nothing.
    runtime.inputs = [fakeController('R', 'right')];
    runtime.frame();
    runtime.inputs = [fakeController('R', 'right', { squeezing: true })];
    runtime.frame();
    expect(log).toEqual(['selectstart:right', 'selectend:right']);
    expect(session.inputSources.length).toBe(1);
    // Back in focus with the grip still held: that is a new action.
    runtime.hooks!.onVisibility('visible');
    runtime.frame();
    expect(log).toEqual(['selectstart:right', 'selectend:right', 'squeezestart:right']);
  });

  it('reach both addEventListener listeners and on<event> handlers, handler in its set order', async () => {
    const { runtime, session } = await setUp();
    const order: string[] = [];
    session.addEventListener('select', () => order.push('listener 1'));
    session.onselect = () => order.push('handler');
    session.addEventListener('select', () => order.push('listener 2'));
    // Replacing the handler keeps its place in the order; removing it stops it.
    session.onselect = () => order.push('handler (replaced)');
    expect(typeof session.onselect).toBe('function');
    runtime.inputs = [fakeController('R', 'right', { selecting: true })];
    runtime.frame();
    runtime.inputs = [fakeController('R', 'right')];
    runtime.frame();
    expect(order).toEqual(['listener 1', 'handler (replaced)', 'listener 2']);
    session.onselect = null;
    expect(session.onselect).toBeNull();
    runtime.inputs = [fakeController('R', 'right', { selecting: true })];
    runtime.frame();
    runtime.inputs = [fakeController('R', 'right')];
    runtime.frame();
    expect(order.slice(3)).toEqual(['listener 1', 'listener 2']);
  });

  it('do not stop when a listener throws', async () => {
    const { runtime, session, log } = await setUp();
    session.addEventListener('selectstart', () => {
      throw new Error('listener failed');
    });
    let ran = false;
    session.requestAnimationFrame(() => (ran = true));
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => uncaught.push(error);
    process.on('uncaughtException', onUncaught);
    try {
      runtime.inputs = [fakeController('R', 'right', { selecting: true, squeezing: true })];
      runtime.frame();
      // EventTarget reports listener exceptions asynchronously.
      await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      process.off('uncaughtException', onUncaught);
    }
    expect(log).toEqual(['selectstart:right', 'squeezestart:right']);
    expect(ran).toBe(true);
    expect(uncaught.length).toBe(1);
  });
});

describe('the gamepad of an input source', () => {
  it('has the fixed attributes of the WebXR Gamepads Module', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    runtime.inputs = [fakeController('R', 'right')];
    runtime.frame();
    const gamepad = session.inputSources[0].gamepad!;
    expect(gamepad).toBeInstanceOf(XRGamepad);
    expect(Object.prototype.toString.call(gamepad)).toBe('[object Gamepad]');
    expect(gamepad.id).toBe('');
    expect(gamepad.index).toBe(-1);
    expect(gamepad.connected).toBe(true);
    expect(gamepad.mapping).toBe('xr-standard');
    expect(gamepad.buttons.length).toBe(4);
    expect(gamepad.axes.length).toBe(4);
    expect(gamepad.hapticActuators.length).toBe(0);
    expect(Object.prototype.toString.call(gamepad.buttons[0])).toBe('[object GamepadButton]');
  });

  it('is one live object whose buttons and axes follow the device', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const controller = fakeController('R', 'right');
    runtime.inputs = [controller];
    runtime.frame();
    const gamepad = session.inputSources[0].gamepad!;
    const trigger = gamepad.buttons[0];
    expect([trigger.pressed, trigger.touched, trigger.value]).toEqual([false, false, 0]);
    expect([...gamepad.axes]).toEqual([0, 0, 0, 0]);

    controller.gamepad!.buttons[0] = { pressed: true, touched: true, value: 0.75 };
    controller.gamepad!.buttons[3] = { pressed: false, touched: true, value: 0 };
    controller.gamepad!.axes = [0, 0, -0.5, 1];
    const changed = runtime.frame();
    expect(session.inputSources[0].gamepad).toBe(gamepad);
    expect(gamepad.buttons[0]).toBe(trigger);
    expect([trigger.pressed, trigger.touched, trigger.value]).toEqual([true, true, 0.75]);
    expect(gamepad.buttons[3].touched).toBe(true);
    expect([...gamepad.axes]).toEqual([0, 0, -0.5, 1]);
    expect(gamepad.timestamp).toBe(changed.time);

    // The timestamp is the time of the last change, not of the last frame.
    runtime.frame();
    runtime.frame();
    expect(gamepad.timestamp).toBe(changed.time);
    controller.gamepad!.axes = [0, 0, 0, 0];
    const released = runtime.frame();
    expect(gamepad.timestamp).toBe(released.time);
  });

  it('is disconnected when its source is removed, and when the session ends', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    runtime.inputs = [fakeController('L', 'left'), fakeController('R', 'right')];
    runtime.frame();
    const left = session.inputSources[0].gamepad!;
    const right = session.inputSources[1].gamepad!;
    runtime.inputs = [fakeController('R', 'right')];
    runtime.frame();
    expect(left.connected).toBe(false);
    expect(right.connected).toBe(true);
    await session.end();
    expect(right.connected).toBe(false);
  });

  it('sends haptic pulses to the device', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const controller = fakeController('R', 'right');
    controller.gamepad!.haptics = true;
    runtime.inputs = [controller];
    runtime.frame();
    const gamepad = session.inputSources[0].gamepad!;
    expect(gamepad.hapticActuators.length).toBe(1);
    const actuator = gamepad.hapticActuators[0];
    expect(actuator.type).toBe('vibration');
    expect(await actuator.pulse(0.6, 100)).toBe(true);
    // Out-of-range intensity is clamped.
    expect(await actuator.pulse(3, 50)).toBe(true);
    expect(runtime.pulses).toEqual([
      { inputId: 'R', intensity: 0.6, durationMs: 100 },
      { inputId: 'R', intensity: 1, durationMs: 50 },
    ]);
    runtime.inputs = [];
    runtime.frame();
    expect(await actuator.pulse(1, 100)).toBe(false);
    expect(runtime.pulses.length).toBe(2);
  });
});

describe('tracked sources', () => {
  it("are listed separately, and only when 'tracked-sources' was granted", async () => {
    const runtime = new FakeRuntime();
    runtime.features['immersive-vr'].add('tracked-sources');
    const hand = fakeHand('H', 'left', undefined, { trackedOnly: true });
    runtime.inputs = [fakeController('R', 'right'), hand];

    const plain = await startSession(runtime);
    runtime.frame();
    expect(plain.session.inputSources.length).toBe(1);
    expect(plain.session.trackedSources.length).toBe(0);
    await plain.session.end();

    const xr = createXRSystem(runtime);
    const session = await xr.requestSession('immersive-vr', {
      optionalFeatures: ['tracked-sources'],
    });
    expect(session.enabledFeatures).toContain('tracked-sources');
    const log: string[] = [];
    session.addEventListener('inputsourceschange', () => log.push('inputsourceschange'));
    session.addEventListener('trackedsourceschange', (event) => {
      const change = event as XRInputSourcesChangeEvent;
      log.push(`trackedsourceschange:+${change.added.length}-${change.removed.length}`);
    });
    runtime.frame();
    expect(log).toEqual(['inputsourceschange', 'trackedsourceschange:+1-0']);
    expect(session.inputSources.length).toBe(1);
    expect(session.trackedSources.length).toBe(1);
    expect(session.trackedSources[0].handedness).toBe('left');
    // A tracked-only source does not produce select events.
    const selects: string[] = [];
    session.addEventListener('selectstart', (e) =>
      selects.push((e as XRInputSourceEvent).inputSource.handedness),
    );
    hand.selecting = true;
    runtime.frame();
    expect(selects).toEqual([]);
    // When it becomes a primary source it moves lists, as a new object.
    const tracked = session.trackedSources[0];
    runtime.inputs = [fakeController('R', 'right'), { ...hand, trackedOnly: false }];
    runtime.frame();
    expect(session.trackedSources.length).toBe(0);
    expect(session.inputSources.length).toBe(2);
    expect(session.inputSources[1]).not.toBe(tracked);
    expect(selects).toEqual(['left']);
  });
});

describe('input in inline sessions', () => {
  it('reports no profiles, to avoid fingerprinting', async () => {
    const runtime = new FakeRuntime();
    let pump: ((time: number) => void) | null = null;
    const xr = createXRSystem(runtime, {
      scheduleInlineFrame: (callback) => {
        pump = callback;
        return () => (pump = null);
      },
    });
    runtime.inlineFrame = (time: number) => runtime.makeFrame({ time });
    runtime.inputs = [fakeController('R', 'right')];
    const session = await xr.requestSession('inline');
    session.updateRenderState({ baseLayer: new XRWebGLLayer(session, createFakeGL()) });
    expect(pump).not.toBeNull();
    pump!(16);
    expect(session.inputSources.length).toBe(1);
    expect([...session.inputSources[0].profiles]).toEqual([]);
  });
});
