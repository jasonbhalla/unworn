import { describe, expect, it } from 'vitest';
import { XRReferenceSpaceEvent } from './events.js';
import { XRRigidTransform } from './geometry.js';
import { XRPose, XRViewerPose } from './pose.js';
import { XRBoundedReferenceSpace, XRReferenceSpace, XRSpace } from './space.js';
import { createXRSystem } from './system.js';
import { FakeRuntime, fakeController } from './testing/fake-runtime.js';
import { inFrame, startSession } from './testing/harness.js';
import { IDENTITY_MATRIX, apply, axisAngle, maxDifference, multiply } from './testing/matrix.js';

const ALL_SPACES = { optionalFeatures: ['local-floor', 'bounded-floor', 'unbounded'] };

/** The head 0.5 m right, 1.6 m up, 2 m forward of the tracking origin, turned a quarter left. */
const HEAD = { p: [0.5, 1.6, -2], q: axisAngle([0, 1, 0], Math.PI / 2) };
/** A quarter turn to the left about +Y, as a column-major rotation: +X → −Z, +Z → +X. */
const QUARTER_LEFT = [0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 0];

function position(t: XRRigidTransform): number[] {
  return [t.position.x, t.position.y, t.position.z];
}

async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof DOMException ? error.name : (error as Error).constructor.name;
  }
  return 'resolved';
}

describe('reference spaces', () => {
  it("'local' is the tracking origin: the viewer pose is the head pose", async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const local = await session.requestReferenceSpace('local');
    runtime.head = HEAD;
    const pose = inFrame(runtime, session, (frame) => frame.getViewerPose(local));
    expect(pose).toBeInstanceOf(XRViewerPose);
    expect(pose).toBeInstanceOf(XRPose);
    expect(maxDifference(pose!.transform.matrix, [...QUARTER_LEFT, 0.5, 1.6, -2, 1])).toBeLessThan(
      1e-6,
    );
    expect(pose!.emulatedPosition).toBe(false);
    // Each eye is half the IPD along the head's own X axis, which now points along world −Z.
    const [left, right] = pose!.views;
    expect(left.eye).toBe('left');
    expect(right.eye).toBe('right');
    expect(maxDifference(position(left.transform), [0.5, 1.6, -1.968])).toBeLessThan(1e-9);
    expect(maxDifference(position(right.transform), [0.5, 1.6, -2.032])).toBeLessThan(1e-9);
    expect(
      maxDifference(left.transform.matrix, [...QUARTER_LEFT, 0.5, 1.6, -1.968, 1]),
    ).toBeLessThan(1e-6);
  });

  it("'local-floor' is the same place lowered to the floor", async () => {
    const runtime = new FakeRuntime();
    runtime.floorHeight = 1.5;
    const { session } = await startSession(runtime, 'immersive-vr', ALL_SPACES);
    const floor = await session.requestReferenceSpace('local-floor');
    const local = await session.requestReferenceSpace('local');
    runtime.head = HEAD;
    const { pose, localInFloor } = inFrame(runtime, session, (frame) => ({
      pose: frame.getViewerPose(floor)!,
      localInFloor: frame.getPose(local, floor)!,
    }));
    // The tracking origin is 1.5 m above the floor, so everything is 1.5 m higher in floor space.
    expect(maxDifference(position(pose.transform), [0.5, 3.1, -2])).toBeLessThan(1e-9);
    expect(maxDifference(pose.transform.matrix, [...QUARTER_LEFT, 0.5, 3.1, -2, 1])).toBeLessThan(
      1e-6,
    );
    expect(
      maxDifference(localInFloor.transform.matrix, [...IDENTITY_MATRIX.slice(0, 12), 0, 1.5, 0, 1]),
    ).toBe(0);
  });

  it('tells a listener which reference spaces the page was given', async () => {
    const runtime = new FakeRuntime();
    const given: string[] = [];
    const { session, errors } = await startSession(runtime, 'immersive-vr', undefined, {
      onReferenceSpace: (type, mode) => {
        given.push(`${mode} ${type}`);
        if (type === 'viewer') throw new Error('a listener that fails');
      },
    });
    await session.requestReferenceSpace('local');
    // One that is refused is not reported.
    expect(await rejection(session.requestReferenceSpace('local-floor'))).toBe('NotSupportedError');
    // A listener that throws does not cost the page its space.
    expect(await session.requestReferenceSpace('viewer')).toBeInstanceOf(XRReferenceSpace);
    expect(given).toEqual(['immersive-vr local', 'immersive-vr viewer']);
    expect(errors.map((error) => (error as Error).message)).toEqual(['a listener that fails']);
  });

  it('tells a listener which space the page asks the viewer pose in, and where it is', async () => {
    const runtime = new FakeRuntime();
    const asked: { type: string; at: number[]; offset: number[]; mode: string }[] = [];
    const { session, errors } = await startSession(runtime, 'immersive-vr', ALL_SPACES, {
      onViewerPose: (space, mode) => {
        asked.push({
          type: space.type,
          at: Array.from(space.originFromSpace.p),
          offset: Array.from(space.originOffset.p),
          mode,
        });
        if (space.type === 'local') throw new Error('a listener that fails');
      },
    });
    const local = await session.requestReferenceSpace('local');
    const floor = await session.requestReferenceSpace('local-floor');
    const moved = floor.getOffsetReferenceSpace(new XRRigidTransform({ x: 2, y: 0, z: -1 }));
    runtime.head = HEAD;
    // A listener that throws does not cost the page its pose.
    expect(inFrame(runtime, session, (frame) => frame.getViewerPose(local))).not.toBeNull();
    inFrame(runtime, session, (frame) => frame.getViewerPose(floor));
    inFrame(runtime, session, (frame) => frame.getViewerPose(moved));
    // getPose is not the page drawing: nothing is reported for it.
    inFrame(runtime, session, (frame) => frame.getPose(local, floor));
    const height = runtime.originHeightAboveFloor();
    expect(asked.map((entry) => `${entry.mode} ${entry.type}`)).toEqual([
      'immersive-vr local',
      'immersive-vr local-floor',
      'immersive-vr local-floor',
    ]);
    expect(maxDifference(asked[0].at, [0, 0, 0])).toBeLessThan(1e-12);
    expect(maxDifference(asked[1].at, [0, -height, 0])).toBeLessThan(1e-12);
    expect(maxDifference(asked[1].offset, [0, 0, 0])).toBeLessThan(1e-12);
    expect(maxDifference(asked[2].at, [2, -height, -1])).toBeLessThan(1e-12);
    expect(maxDifference(asked[2].offset, [2, 0, -1])).toBeLessThan(1e-12);
    expect(errors.map((error) => (error as Error).message)).toEqual(['a listener that fails']);
  });

  it("'unbounded' is the tracking origin too", async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime, 'immersive-vr', ALL_SPACES);
    const unbounded = await session.requestReferenceSpace('unbounded');
    runtime.head = HEAD;
    const pose = inFrame(runtime, session, (frame) => frame.getViewerPose(unbounded)!);
    expect(maxDifference(position(pose.transform), [0.5, 1.6, -2])).toBeLessThan(1e-9);
  });

  it("'viewer' moves with the head: the viewer pose is the identity and the eyes sit either side", async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const viewer = await session.requestReferenceSpace('viewer');
    runtime.head = HEAD;
    const pose = inFrame(runtime, session, (frame) => frame.getViewerPose(viewer)!);
    expect(maxDifference(pose.transform.matrix, IDENTITY_MATRIX)).toBeLessThan(1e-12);
    expect(maxDifference(position(pose.views[0].transform), [-0.032, 0, 0])).toBeLessThan(1e-12);
    expect(maxDifference(position(pose.views[1].transform), [0.032, 0, 0])).toBeLessThan(1e-12);
  });

  it('gives view transforms whose inverse is the view matrix', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const local = await session.requestReferenceSpace('local');
    runtime.head = { p: [0.3, 1.4, 0.8], q: axisAngle([0.6, 0.8, 0], 1.1) };
    const pose = inFrame(runtime, session, (frame) => frame.getViewerPose(local)!);
    for (const view of pose.views) {
      const product = multiply(view.transform.matrix, view.transform.inverse.matrix);
      expect(maxDifference(product, IDENTITY_MATRIX)).toBeLessThan(1e-6);
      // The view matrix brings the eye's own position to the origin.
      const eye = position(view.transform);
      const atOrigin = apply(view.transform.inverse.matrix, [eye[0], eye[1], eye[2], 1]);
      expect(maxDifference(atOrigin, [0, 0, 0, 1])).toBeLessThan(1e-6);
      expect(view.transform).toBe(view.transform);
    }
  });

  it('getPose(a, b) and getPose(b, a) are inverses', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime, 'immersive-vr', ALL_SPACES);
    const viewer = await session.requestReferenceSpace('viewer');
    const floor = await session.requestReferenceSpace('local-floor');
    runtime.head = HEAD;
    const [ab, ba] = inFrame(runtime, session, (frame) => [
      frame.getPose(viewer, floor)!,
      frame.getPose(floor, viewer)!,
    ]);
    expect(
      maxDifference(multiply(ab.transform.matrix, ba.transform.matrix), IDENTITY_MATRIX),
    ).toBeLessThan(1e-6);
    expect(maxDifference(position(ab.transform), [0.5, 3.1, -2])).toBeLessThan(1e-9);
  });

  it('reports no viewer pose while the head is not tracked', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const local = await session.requestReferenceSpace('local');
    runtime.head = null;
    expect(inFrame(runtime, session, (frame) => frame.getViewerPose(local))).toBeNull();
    runtime.head = HEAD;
    expect(inFrame(runtime, session, (frame) => frame.getViewerPose(local))).not.toBeNull();
  });

  it('marks poses that depend on an emulated head position', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const local = await session.requestReferenceSpace('local');
    const viewer = await session.requestReferenceSpace('viewer');
    runtime.emulatedPosition = true;
    const flags = inFrame(runtime, session, (frame) => ({
      viewerInLocal: frame.getViewerPose(local)!.emulatedPosition,
      localInViewer: frame.getPose(local, viewer)!.emulatedPosition,
      // The head relative to itself is exact however badly it is tracked.
      viewerInViewer: frame.getViewerPose(viewer)!.emulatedPosition,
      localInLocal: frame.getPose(local, local)!.emulatedPosition,
    }));
    expect(flags).toEqual({
      viewerInLocal: true,
      localInViewer: true,
      viewerInViewer: false,
      localInLocal: false,
    });
  });
});

describe('getOffsetReferenceSpace', () => {
  it('moves the origin to where the offset says', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const local = await session.requestReferenceSpace('local');
    const shifted = local.getOffsetReferenceSpace(new XRRigidTransform({ x: 1, y: 0, z: 0 }));
    expect(shifted).toBeInstanceOf(XRReferenceSpace);
    expect(shifted).not.toBe(local);
    runtime.head = HEAD;
    const pose = inFrame(runtime, session, (frame) => frame.getViewerPose(shifted)!);
    // The new origin is 1 m to the right, so the head is 1 m further left in it.
    expect(maxDifference(position(pose.transform), [-0.5, 1.6, -2])).toBeLessThan(1e-9);
  });

  it('applies the rotation of the offset', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const local = await session.requestReferenceSpace('local');
    const [x, y, z, w] = axisAngle([0, 1, 0], Math.PI);
    const turned = local.getOffsetReferenceSpace(new XRRigidTransform({ x: 1 }, { x, y, z, w }));
    runtime.head = { p: [0.5, 1.6, -2], q: [0, 0, 0, 1] };
    const pose = inFrame(runtime, session, (frame) => frame.getViewerPose(turned)!);
    // Seen from an origin at (1, 0, 0) that faces the other way: x and z flip around it.
    expect(maxDifference(position(pose.transform), [0.5, 1.6, 2])).toBeLessThan(1e-9);
    // And the head, which faces −Z in local, faces +Z there: a half turn about Y.
    expect(
      maxDifference(pose.transform.matrix.slice(0, 12), [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, 0]),
    ).toBeLessThan(1e-6);
  });

  it('composes: offsetting twice equals offsetting by the product', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime, 'immersive-vr', ALL_SPACES);
    const floor = await session.requestReferenceSpace('local-floor');
    const q1 = axisAngle([0, 1, 0], 0.7);
    const q2 = axisAngle([1, 0, 0], -0.4);
    const first = new XRRigidTransform(
      { x: 1, y: 0.5, z: -2 },
      { x: q1[0], y: q1[1], z: q1[2], w: q1[3] },
    );
    const second = new XRRigidTransform(
      { x: -0.3, y: 0, z: 0.9 },
      { x: q2[0], y: q2[1], z: q2[2], w: q2[3] },
    );
    const twice = floor.getOffsetReferenceSpace(first).getOffsetReferenceSpace(second);
    runtime.head = HEAD;
    const { viaTwice, viaFloor } = inFrame(runtime, session, (frame) => ({
      viaTwice: frame.getViewerPose(twice)!,
      viaFloor: frame.getViewerPose(floor)!,
    }));
    // floorFromViewer = first · second · twiceFromViewer.
    const product = multiply(multiply(first.matrix, second.matrix), viaTwice.transform.matrix);
    expect(maxDifference(product, viaFloor.transform.matrix)).toBeLessThan(1e-5);
  });

  it('needs an XRRigidTransform', async () => {
    const { session } = await startSession(new FakeRuntime());
    const local = await session.requestReferenceSpace('local');
    expect(() => local.getOffsetReferenceSpace({ x: 1 } as never)).toThrow(TypeError);
    expect(() => (local.getOffsetReferenceSpace as () => unknown)()).toThrow(TypeError);
  });
});

describe('requestReferenceSpace', () => {
  it("gives 'viewer' and, for immersive sessions, 'local' without any feature request", async () => {
    const { session } = await startSession(new FakeRuntime());
    const viewer = await session.requestReferenceSpace('viewer');
    const local = await session.requestReferenceSpace('local');
    expect(viewer).toBeInstanceOf(XRReferenceSpace);
    expect(viewer).toBeInstanceOf(XRSpace);
    expect(viewer).toBeInstanceOf(EventTarget);
    expect(local).toBeInstanceOf(XRReferenceSpace);
    expect(await session.requestReferenceSpace('local')).not.toBe(local);
  });

  it('rejects types that were not requested and granted with NotSupportedError', async () => {
    const { session } = await startSession(new FakeRuntime());
    expect(await rejection(session.requestReferenceSpace('local-floor'))).toBe('NotSupportedError');
    expect(await rejection(session.requestReferenceSpace('bounded-floor'))).toBe(
      'NotSupportedError',
    );
    expect(await rejection(session.requestReferenceSpace('unbounded'))).toBe('NotSupportedError');
  });

  it('rejects a string that is not a reference space type with TypeError', async () => {
    const { session } = await startSession(new FakeRuntime());
    expect(await rejection(session.requestReferenceSpace('floor' as never))).toBe('TypeError');
    expect(await rejection((session.requestReferenceSpace as () => Promise<unknown>)())).toBe(
      'TypeError',
    );
  });

  it("rejects 'bounded-floor' when the device has no bounds, even if the feature was granted", async () => {
    const runtime = new FakeRuntime();
    runtime.boundsPolygon = null;
    const { session } = await startSession(runtime, 'immersive-vr', ALL_SPACES);
    expect(session.enabledFeatures).toContain('bounded-floor');
    expect(await rejection(session.requestReferenceSpace('bounded-floor'))).toBe(
      'NotSupportedError',
    );
  });

  it("gives inline sessions 'viewer' only", async () => {
    const runtime = new FakeRuntime();
    const xr = createXRSystem(runtime, { scheduleInlineFrame: () => () => {} });
    const session = await xr.requestSession('inline');
    expect(await session.requestReferenceSpace('viewer')).toBeInstanceOf(XRReferenceSpace);
    expect(await rejection(session.requestReferenceSpace('local'))).toBe('NotSupportedError');
  });

  it('rejects with InvalidStateError after the session has ended', async () => {
    const { session } = await startSession(new FakeRuntime());
    await session.end();
    expect(await rejection(session.requestReferenceSpace('viewer'))).toBe('InvalidStateError');
  });

  it('cannot be bypassed by constructing spaces', () => {
    expect(() => new (XRSpace as unknown as new () => XRSpace)()).toThrow(TypeError);
    expect(() => new (XRReferenceSpace as unknown as new () => XRSpace)()).toThrow(TypeError);
    expect(() => new (XRBoundedReferenceSpace as unknown as new () => XRSpace)()).toThrow(
      TypeError,
    );
  });
});

describe('XRBoundedReferenceSpace', () => {
  /** A 4 m × 3 m rectangle around the origin, listed counter-clockwise seen from above. */
  const COUNTER_CLOCKWISE = [
    { x: -2, z: -1.5 },
    { x: -2, z: 1.5 },
    { x: 2, z: 1.5 },
    { x: 2, z: -1.5 },
  ];

  it('reports the play area clockwise seen from above, on the floor', async () => {
    const runtime = new FakeRuntime();
    runtime.boundsPolygon = COUNTER_CLOCKWISE;
    const { session } = await startSession(runtime, 'immersive-vr', ALL_SPACES);
    const bounded = (await session.requestReferenceSpace(
      'bounded-floor',
    )) as XRBoundedReferenceSpace;
    expect(bounded).toBeInstanceOf(XRBoundedReferenceSpace);
    expect(bounded).toBeInstanceOf(XRReferenceSpace);
    const geometry = bounded.boundsGeometry;
    expect(Object.isFrozen(geometry)).toBe(true);
    expect(bounded.boundsGeometry).toBe(geometry);
    expect(geometry.map((p) => [p.x, p.y, p.z, p.w])).toEqual([
      [2, 0, -1.5, 1],
      [2, 0, 1.5, 1],
      [-2, 0, 1.5, 1],
      [-2, 0, -1.5, 1],
    ]);
    // Clockwise seen from above: walking the edge, the inside is on the right. With +X right and
    // +Z towards the viewer of the map, that is a positive shoelace sum in (x, z).
    let twiceArea = 0;
    geometry.forEach((a, i) => {
      const b = geometry[(i + 1) % geometry.length];
      twiceArea += a.x * b.z - b.x * a.z;
    });
    expect(twiceArea).toBeCloseTo(2 * 4 * 3, 9);
  });

  it('keeps a polygon that is already clockwise as it is', async () => {
    const runtime = new FakeRuntime();
    runtime.boundsPolygon = [...COUNTER_CLOCKWISE].reverse();
    const { session } = await startSession(runtime, 'immersive-vr', ALL_SPACES);
    const bounded = (await session.requestReferenceSpace(
      'bounded-floor',
    )) as XRBoundedReferenceSpace;
    expect(bounded.boundsGeometry.map((p) => [p.x, p.z])).toEqual([
      [2, -1.5],
      [2, 1.5],
      [-2, 1.5],
      [-2, -1.5],
    ]);
  });

  it('is at floor level', async () => {
    const runtime = new FakeRuntime();
    runtime.boundsPolygon = COUNTER_CLOCKWISE;
    runtime.floorHeight = 1.2;
    const { session } = await startSession(runtime, 'immersive-vr', ALL_SPACES);
    const bounded = await session.requestReferenceSpace('bounded-floor');
    runtime.head = { p: [0, 0.4, 0], q: [0, 0, 0, 1] };
    const pose = inFrame(runtime, session, (frame) => frame.getViewerPose(bounded)!);
    expect(maxDifference(position(pose.transform), [0, 1.6, 0])).toBeLessThan(1e-12);
  });

  it('expresses the bounds in an offset space, and follows changes of the play area', async () => {
    const runtime = new FakeRuntime();
    runtime.boundsPolygon = COUNTER_CLOCKWISE;
    const { session } = await startSession(runtime, 'immersive-vr', ALL_SPACES);
    const bounded = (await session.requestReferenceSpace(
      'bounded-floor',
    )) as XRBoundedReferenceSpace;
    const shifted = bounded.getOffsetReferenceSpace(new XRRigidTransform({ x: 1, y: 0, z: 0.5 }));
    expect(shifted).toBeInstanceOf(XRBoundedReferenceSpace);
    expect((shifted as XRBoundedReferenceSpace).boundsGeometry.map((p) => [p.x, p.y, p.z])).toEqual(
      [
        [1, 0, -2],
        [1, 0, 1],
        [-3, 0, 1],
        [-3, 0, -2],
      ],
    );
    const before = bounded.boundsGeometry;
    runtime.boundsPolygon = [
      { x: 0, z: 0 },
      { x: 1, z: 0 },
      { x: 1, z: 1 },
    ];
    expect(bounded.boundsGeometry).not.toBe(before);
    expect(bounded.boundsGeometry.length).toBe(3);
    runtime.boundsPolygon = null;
    expect(bounded.boundsGeometry).toEqual([]);
  });
});

describe('the reset event', () => {
  it('fires on every reference space except viewer spaces when the tracking origin jumps', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime, 'immersive-vr', ALL_SPACES);
    const viewer = await session.requestReferenceSpace('viewer');
    const local = await session.requestReferenceSpace('local');
    const floor = await session.requestReferenceSpace('local-floor');
    const offset = local.getOffsetReferenceSpace(new XRRigidTransform({ x: 1 }));
    const seen: [string, XRReferenceSpaceEvent][] = [];
    viewer.addEventListener('reset', (e) => seen.push(['viewer', e as XRReferenceSpaceEvent]));
    local.addEventListener('reset', (e) => seen.push(['local', e as XRReferenceSpaceEvent]));
    floor.onreset = (e) => seen.push(['floor', e]);
    offset.addEventListener('reset', (e) => seen.push(['offset', e as XRReferenceSpaceEvent]));
    runtime.hooks!.onReset();
    expect(seen.map(([name]) => name)).toEqual(['local', 'floor', 'offset']);
    const [, event] = seen[0];
    expect(event).toBeInstanceOf(XRReferenceSpaceEvent);
    expect(event.referenceSpace).toBe(local);
    expect(event.transform).toBeNull();
  });

  it('carries the jump as the new origin in the old coordinates of each space', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime, 'immersive-vr', ALL_SPACES);
    const local = await session.requestReferenceSpace('local');
    const floor = await session.requestReferenceSpace('local-floor');
    // An offset space whose origin is 1 m along +X of local and faces the other way.
    const [x, y, z, w] = axisAngle([0, 1, 0], Math.PI);
    const offset = local.getOffsetReferenceSpace(new XRRigidTransform({ x: 1 }, { x, y, z, w }));
    const transforms = new Map<XRReferenceSpace, XRRigidTransform | null>();
    for (const space of [local, floor, offset]) {
      space.addEventListener('reset', (e) => {
        transforms.set(space, (e as XRReferenceSpaceEvent).transform);
      });
    }
    // The origin moved 2 m forward (−Z) without turning.
    runtime.hooks!.onReset({ p: [0, 0, -2], q: [0, 0, 0, 1] });
    expect(maxDifference(position(transforms.get(local)!), [0, 0, -2])).toBeLessThan(1e-12);
    expect(maxDifference(position(transforms.get(floor)!), [0, 0, -2])).toBeLessThan(1e-12);
    // In the turned space the same jump points along its own +Z.
    expect(maxDifference(position(transforms.get(offset)!), [0, 0, 2])).toBeLessThan(1e-12);
    expect(
      maxDifference(transforms.get(offset)!.matrix.slice(0, 12), IDENTITY_MATRIX.slice(0, 12)),
    ).toBeLessThan(1e-6);
  });

  it('is held back until the frame in progress has finished', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const local = await session.requestReferenceSpace('local');
    const order: string[] = [];
    local.addEventListener('reset', () => order.push('reset'));
    inFrame(runtime, session, () => {
      runtime.hooks!.onReset();
      order.push('callback done');
    });
    expect(order).toEqual(['callback done', 'reset']);
  });
});

describe('spaces of another session', () => {
  it('are refused with InvalidStateError', async () => {
    const runtimeA = new FakeRuntime();
    const a = await startSession(runtimeA);
    const b = await startSession(new FakeRuntime());
    const localA = await a.session.requestReferenceSpace('local');
    const localB = await b.session.requestReferenceSpace('local');
    runtimeA.inputs = [fakeController('right', 'right')];
    inFrame(runtimeA, a.session, (frame) => {
      const source = a.session.inputSources[0];
      for (const call of [
        () => frame.getViewerPose(localB),
        () => frame.getPose(localA, localB),
        () => frame.getPose(localB, localA),
        () => frame.getPose(source.targetRaySpace, localB),
      ]) {
        let name = 'no error';
        try {
          call();
        } catch (error) {
          name = (error as DOMException).name;
        }
        expect(name).toBe('InvalidStateError');
      }
    });
  });
});
