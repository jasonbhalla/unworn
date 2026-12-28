import { describe, expect, it } from 'vitest';
import type { XRInputSourceEvent } from './events.js';
import { XRRay, XRRigidTransform } from './geometry.js';
import {
  XRHitTestResult,
  XRHitTestSource,
  XRTransientInputHitTestResult,
  XRTransientInputHitTestSource,
} from './hit-test.js';
import { XRPose } from './pose.js';
import { FakeRuntime, fakeController } from './testing/fake-runtime.js';
import { inFrame, startSession } from './testing/harness.js';
import { axisAngle, maxDifference } from './testing/matrix.js';

const AR = { requiredFeatures: ['hit-test'], optionalFeatures: ['local-floor'] };
/** The head 0.5 m right, 1.6 m up, 2 m forward of the origin, turned a quarter to the left. */
const HEAD = { p: [0.5, 1.6, -2], q: axisAngle([0, 1, 0], Math.PI / 2) };

async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof DOMException ? error.name : (error as Error).constructor.name;
  }
  return 'resolved';
}

function errorName(call: () => unknown): string {
  try {
    call();
  } catch (error) {
    return error instanceof DOMException ? error.name : (error as Error).constructor.name;
  }
  return 'no error';
}

async function startAR() {
  const runtime = new FakeRuntime();
  const started = await startSession(runtime, 'immersive-ar', AR);
  const viewer = await started.session.requestReferenceSpace('viewer');
  const local = await started.session.requestReferenceSpace('local');
  return { runtime, ...started, viewer, local };
}

describe('requestHitTestSource', () => {
  it("needs the 'hit-test' feature", async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime, 'immersive-ar');
    const viewer = await session.requestReferenceSpace('viewer');
    expect(await rejection(session.requestHitTestSource({ space: viewer }))).toBe(
      'NotSupportedError',
    );
    expect(
      await rejection(
        session.requestHitTestSourceForTransientInput({ profile: 'generic-touchscreen' }),
      ),
    ).toBe('NotSupportedError');
  });

  it('checks its options', async () => {
    const { session, viewer } = await startAR();
    const other = await startAR();
    expect(await rejection(session.requestHitTestSource({} as never))).toBe('TypeError');
    expect(await rejection(session.requestHitTestSource({ space: {} } as never))).toBe('TypeError');
    expect(await rejection((session.requestHitTestSource as () => Promise<unknown>)())).toBe(
      'TypeError',
    );
    expect(
      await rejection(
        session.requestHitTestSource({ space: viewer, entityTypes: ['wall'] as never }),
      ),
    ).toBe('TypeError');
    expect(
      await rejection(session.requestHitTestSource({ space: viewer, offsetRay: {} as never })),
    ).toBe('TypeError');
    expect(await rejection(session.requestHitTestSource({ space: other.viewer }))).toBe(
      'InvalidStateError',
    );
    expect(await rejection(session.requestHitTestSourceForTransientInput({} as never))).toBe(
      'TypeError',
    );
    await session.end();
    expect(await rejection(session.requestHitTestSource({ space: viewer }))).toBe(
      'InvalidStateError',
    );
  });

  it('resolves with an XRHitTestSource', async () => {
    const { session, viewer } = await startAR();
    const source = await session.requestHitTestSource({ space: viewer });
    expect(source).toBeInstanceOf(XRHitTestSource);
    expect(Object.prototype.toString.call(source)).toBe('[object XRHitTestSource]');
    expect(() => new (XRHitTestSource as unknown as new () => unknown)()).toThrow(TypeError);
  });
});

describe('getHitTestResults', () => {
  it('casts the ray of the space, in the tracking origin, and asks the device', async () => {
    const { runtime, session, viewer } = await startAR();
    const source = await session.requestHitTestSource({ space: viewer });
    runtime.head = HEAD;
    runtime.hits = [];
    const results = inFrame(runtime, session, (frame) => frame.getHitTestResults(source));
    expect(results).toEqual([]);
    expect(runtime.hitTestCalls.length).toBe(1);
    const call = runtime.hitTestCalls[0];
    // From the head, along where it looks: turned a quarter left, forward is −X.
    expect(maxDifference(call.origin, [0.5, 1.6, -2])).toBeLessThan(1e-12);
    expect(maxDifference(call.direction, [-1, 0, 0])).toBeLessThan(1e-12);
    expect(call.entityTypes).toEqual(['plane']);
  });

  it('applies the offset ray in the axes of the space', async () => {
    const { runtime, session, viewer } = await startAR();
    // 10 cm above the head, pointing straight down the head's own −Y... and a second one
    // pointing to the head's right.
    const down = await session.requestHitTestSource({
      space: viewer,
      offsetRay: new XRRay({ x: 0, y: 0.1, z: 0 }, { x: 0, y: -2, z: 0 }),
      entityTypes: ['point', 'mesh'],
    });
    const right = await session.requestHitTestSource({
      space: viewer,
      offsetRay: new XRRay({ x: 0.2, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }),
    });
    runtime.head = HEAD;
    inFrame(runtime, session, (frame) => {
      frame.getHitTestResults(down);
      frame.getHitTestResults(right);
    });
    const [first, second] = runtime.hitTestCalls;
    expect(maxDifference(first.origin, [0.5, 1.7, -2])).toBeLessThan(1e-12);
    expect(maxDifference(first.direction, [0, -1, 0])).toBeLessThan(1e-12);
    expect(first.entityTypes).toEqual(['point', 'mesh']);
    // The head's +X points along world −Z after the quarter turn to the left.
    expect(maxDifference(second.origin, [0.5, 1.6, -2.2])).toBeLessThan(1e-12);
    expect(maxDifference(second.direction, [0, 0, -1])).toBeLessThan(1e-12);
  });

  it('works from reference spaces, offset spaces and controller rays', async () => {
    const { runtime, session, local } = await startAR();
    const floor = await session.requestReferenceSpace('local-floor');
    const q = axisAngle([1, 0, 0], -Math.PI / 2);
    runtime.inputs = [
      fakeController('R', 'right', { originFromTargetRay: { p: [0.2, 1.2, -0.3], q } }),
    ];
    runtime.frame();
    const fromFloor = await session.requestHitTestSource({ space: floor });
    const fromOffset = await session.requestHitTestSource({
      space: local.getOffsetReferenceSpace(new XRRigidTransform({ x: 1, y: 2, z: 3 })),
    });
    const fromController = await session.requestHitTestSource({
      space: session.inputSources[0].targetRaySpace,
    });
    inFrame(runtime, session, (frame) => {
      frame.getHitTestResults(fromFloor);
      frame.getHitTestResults(fromOffset);
      frame.getHitTestResults(fromController);
    });
    const [a, b, c] = runtime.hitTestCalls;
    // The floor is 1.5 m below the tracking origin.
    expect(maxDifference(a.origin, [0, -1.5, 0])).toBeLessThan(1e-12);
    expect(maxDifference(a.direction, [0, 0, -1])).toBeLessThan(1e-12);
    expect(maxDifference(b.origin, [1, 2, 3])).toBeLessThan(1e-12);
    // The controller is pitched a quarter turn down: it points at the floor.
    expect(maxDifference(c.origin, [0.2, 1.2, -0.3])).toBeLessThan(1e-12);
    expect(maxDifference(c.direction, [0, -1, 0])).toBeLessThan(1e-12);
  });

  it('returns results whose pose can be read in any space', async () => {
    const { runtime, session, viewer, local } = await startAR();
    const floor = await session.requestReferenceSpace('local-floor');
    const source = await session.requestHitTestSource({ space: viewer });
    const tilt = axisAngle([0, 0, 1], 0.3);
    runtime.hits = [
      { originFromHit: { p: [0.5, -1.5, -3], q: [0, 0, 0, 1] } },
      { originFromHit: { p: [0.5, -0.7, -4], q: tilt } },
    ];
    const { results, again, poses } = inFrame(runtime, session, (frame) => {
      const found = frame.getHitTestResults(source);
      return {
        results: found,
        again: frame.getHitTestResults(source),
        poses: {
          nearInLocal: found[0].getPose(local)!,
          nearOnFloor: found[0].getPose(floor)!,
          farInLocal: found[1].getPose(local)!,
        },
      };
    });
    expect(results.length).toBe(2);
    expect(results[0]).toBeInstanceOf(XRHitTestResult);
    expect(Object.isFrozen(results)).toBe(true);
    // One cast per source per frame, however often the page asks.
    expect(again).toBe(results);
    expect(runtime.hitTestCalls.length).toBe(1);
    expect(poses.nearInLocal).toBeInstanceOf(XRPose);
    const xyz = (p: XRPose) => [
      p.transform.position.x,
      p.transform.position.y,
      p.transform.position.z,
    ];
    expect(maxDifference(xyz(poses.nearInLocal), [0.5, -1.5, -3])).toBeLessThan(1e-12);
    expect(maxDifference(xyz(poses.nearOnFloor), [0.5, 0, -3])).toBeLessThan(1e-12);
    expect(maxDifference(xyz(poses.farInLocal), [0.5, -0.7, -4])).toBeLessThan(1e-12);
    const o = poses.farInLocal.transform.orientation;
    expect(maxDifference([o.x, o.y, o.z, o.w], tilt)).toBeLessThan(1e-12);
    // A result belongs to its frame.
    expect(errorName(() => results[0].getPose(local))).toBe('InvalidStateError');
  });

  it('is evaluated only when the page asks, and afresh every frame', async () => {
    const { runtime, session, viewer } = await startAR();
    const source = await session.requestHitTestSource({ space: viewer });
    session.requestAnimationFrame(() => {});
    runtime.frame();
    expect(runtime.hitTestCalls.length).toBe(0);
    runtime.hits = [{ originFromHit: { p: [0, 0, -1], q: [0, 0, 0, 1] } }];
    const first = inFrame(runtime, session, (frame) => frame.getHitTestResults(source));
    runtime.hits = [];
    const second = inFrame(runtime, session, (frame) => frame.getHitTestResults(source));
    expect(first.length).toBe(1);
    expect(second.length).toBe(0);
    expect(runtime.hitTestCalls.length).toBe(2);
  });

  it('finds nothing for a source that was given an empty list of entity types', async () => {
    const { runtime, session, viewer } = await startAR();
    const source = await session.requestHitTestSource({ space: viewer, entityTypes: [] });
    runtime.hits = [{ originFromHit: { p: [0, 0, -1], q: [0, 0, 0, 1] } }];
    expect(inFrame(runtime, session, (frame) => frame.getHitTestResults(source))).toEqual([]);
    expect(runtime.hitTestCalls.length).toBe(0);
  });

  it('finds nothing, without asking the device, while the space is not tracked', async () => {
    const { runtime, session, viewer } = await startAR();
    const source = await session.requestHitTestSource({ space: viewer });
    runtime.head = null;
    runtime.hits = [{ originFromHit: { p: [0, 0, -1], q: [0, 0, 0, 1] } }];
    expect(inFrame(runtime, session, (frame) => frame.getHitTestResults(source))).toEqual([]);
    expect(runtime.hitTestCalls.length).toBe(0);
  });

  it('refuses inactive frames, cancelled sources and sources of another session', async () => {
    const { runtime, session, viewer } = await startAR();
    const other = await startAR();
    const source = await session.requestHitTestSource({ space: viewer });
    const foreign = await other.session.requestHitTestSource({ space: other.viewer });
    const kept = inFrame(runtime, session, (frame) => {
      expect(errorName(() => frame.getHitTestResults(foreign))).toBe('InvalidStateError');
      expect(errorName(() => frame.getHitTestResults({} as never))).toBe('TypeError');
      return frame;
    });
    expect(errorName(() => kept.getHitTestResults(source))).toBe('InvalidStateError');
    source.cancel();
    inFrame(runtime, session, (frame) => {
      expect(errorName(() => frame.getHitTestResults(source))).toBe('InvalidStateError');
    });
    // Cancelling twice is an error too.
    expect(errorName(() => source.cancel())).toBe('InvalidStateError');
  });

  it('is available in the frame of an input event', async () => {
    const { runtime, session, viewer } = await startAR();
    const source = await session.requestHitTestSource({ space: viewer });
    runtime.inputs = [fakeController('R', 'right')];
    runtime.frame();
    runtime.hits = [{ originFromHit: { p: [0, 0, -1], q: [0, 0, 0, 1] } }];
    let count = -1;
    session.addEventListener('selectstart', (event) => {
      count = (event as XRInputSourceEvent).frame.getHitTestResults(source).length;
    });
    runtime.inputs = [fakeController('R', 'right', { selecting: true })];
    runtime.frame();
    expect(count).toBe(1);
  });
});

describe('hit tests for transient input', () => {
  const tap = (id: string, x: number) =>
    fakeController(id, 'none', {
      targetRayMode: 'screen',
      profiles: ['generic-touchscreen'],
      gamepad: null,
      selecting: true,
      originFromTargetRay: { p: [x, 1.4, 0], q: axisAngle([1, 0, 0], -Math.PI / 4) },
      originFromGrip: null,
    });

  it('casts the ray of each matching source that is touching now', async () => {
    const { runtime, session, local } = await startAR();
    const source = await session.requestHitTestSourceForTransientInput({
      profile: 'generic-touchscreen',
    });
    expect(source).toBeInstanceOf(XRTransientInputHitTestSource);
    // Nobody is touching: no entries at all.
    expect(
      inFrame(runtime, session, (frame) => frame.getHitTestResultsForTransientInput(source)),
    ).toEqual([]);

    runtime.inputs = [tap('t1', 0.1), fakeController('R', 'right'), tap('t2', -0.3)];
    runtime.hits = [{ originFromHit: { p: [0.1, 0, -1.4], q: [0, 0, 0, 1] } }];
    const { results, x } = inFrame(runtime, session, (frame) => {
      const found = frame.getHitTestResultsForTransientInput(source);
      return { results: found, x: found[0].results[0].getPose(local)!.transform.position.x };
    });
    // One entry per touch, none for the controller.
    expect(results.length).toBe(2);
    expect(results[0]).toBeInstanceOf(XRTransientInputHitTestResult);
    expect(results[0].inputSource).toBe(session.inputSources[0]);
    expect(results[1].inputSource).toBe(session.inputSources[2]);
    expect(results[0].results.length).toBe(1);
    expect(results[0].results[0]).toBeInstanceOf(XRHitTestResult);
    expect(x).toBeCloseTo(0.1, 12);
    expect(runtime.hitTestCalls.length).toBe(2);
    const s = Math.SQRT1_2;
    expect(maxDifference(runtime.hitTestCalls[0].origin, [0.1, 1.4, 0])).toBeLessThan(1e-12);
    expect(maxDifference(runtime.hitTestCalls[0].direction, [0, -s, -s])).toBeLessThan(1e-12);
    expect(maxDifference(runtime.hitTestCalls[1].origin, [-0.3, 1.4, 0])).toBeLessThan(1e-12);
  });

  it('ignores sources with another profile', async () => {
    const { runtime, session } = await startAR();
    const source = await session.requestHitTestSourceForTransientInput({
      profile: 'some-other-profile',
    });
    runtime.inputs = [tap('t1', 0.1)];
    expect(
      inFrame(runtime, session, (frame) => frame.getHitTestResultsForTransientInput(source)),
    ).toEqual([]);
    expect(runtime.hitTestCalls.length).toBe(0);
  });

  it('can be cancelled once', async () => {
    const { runtime, session } = await startAR();
    const source = await session.requestHitTestSourceForTransientInput({
      profile: 'generic-touchscreen',
    });
    source.cancel();
    inFrame(runtime, session, (frame) => {
      expect(errorName(() => frame.getHitTestResultsForTransientInput(source))).toBe(
        'InvalidStateError',
      );
      expect(errorName(() => frame.getHitTestResultsForTransientInput({} as never))).toBe(
        'TypeError',
      );
    });
    expect(errorName(() => source.cancel())).toBe('InvalidStateError');
  });
});
