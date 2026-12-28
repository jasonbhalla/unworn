import { describe, expect, it } from 'vitest';
import { mixedRealityHeadset } from '../display/profile.js';
import { pose, v3 } from '../math/index.js';
import type { PoseLike } from '../math/index.js';
import { NS_PER_MS } from '../sim/clock.js';
import { HAND_JOINT_NAMES, HAND_JOINT_RADII, JOINT } from '../sim/hand-model.js';
import { createLivingRoom } from '../sim/room.js';
import { XRWebGLLayer } from '../webxr/layer.js';
import type { RuntimeFrame, RuntimeInput, RuntimeSessionHooks } from '../webxr/runtime.js';
import { createXRSystem } from '../webxr/system.js';
import { createFakeGL } from '../webxr/testing/fake-runtime.js';
import type { InputKind } from './hand-input.js';
import { Headset } from './headset.js';
import { HAND_PROFILES, HeadsetRuntime } from './xr-runtime.js';

const world = createLivingRoom();
const DEG = Math.PI / 180;

function device(input: InputKind | undefined, features: string[] = ['viewer', 'local']) {
  const headset = new Headset({
    profile: mixedRealityHeadset,
    world,
    input,
    wearer: { restlessness: 0 },
    hands: { restlessness: 0 },
  });
  const runtime = new HeadsetRuntime(headset);
  const frames: RuntimeFrame[] = [];
  const hooks: RuntimeSessionHooks = {
    onFrame(frame) {
      frames.push(frame);
      const size = runtime.framebufferSize('immersive-ar');
      runtime.submit(frame, {
        canvas: null,
        framebufferWidth: size.width,
        framebufferHeight: size.height,
        viewports: runtime.views('immersive-ar').map((v) => v.viewport),
        depthNear: 0.1,
        depthFar: 1000,
        passthroughFullyObscured: null,
      });
    },
    onEnd: () => {},
    onVisibility: () => {},
    onReset: () => {},
  };
  runtime.startSession('immersive-ar', hooks, { features, domOverlayRoot: null });
  const run = (ms: number) => headset.advance(ms * NS_PER_MS);
  const last = () => frames.at(-1)!;
  return { headset, runtime, frames, run, last };
}

/** How far a ray (along its −Z) passes from a point. */
function miss(ray: PoseLike | null, point: ArrayLike<number>): number {
  const local = pose.inverseTransformPoint(ray as never, point);
  return local[2] < 0 ? Math.hypot(local[0], local[1]) : v3.length(local);
}

/** The sources of each frame as a short description, with runs of equal frames folded together. */
function story(frames: RuntimeFrame[], from = 0): string[] {
  const out: string[] = [];
  for (const frame of frames.slice(from)) {
    const now = frame.inputs
      .map((i) => `${i.id}:${i.targetRayMode}${i.selecting ? ':selecting' : ''}`)
      .join(' ');
    if (out.at(-1) !== now) out.push(now);
  }
  return out;
}

describe('a device with controllers', () => {
  it('is what a headset is when nothing is said, and offers no hand joints', () => {
    const d = device(undefined, ['viewer', 'local', 'hand-tracking']);
    expect(d.headset.input).toBe('controllers');
    expect(d.runtime.supportedFeatures('immersive-ar').has('hand-tracking')).toBe(false);
    expect(d.runtime.supportedFeatures('immersive-vr').has('hand-tracking')).toBe(false);
    d.headset.hands.enqueue('right', { type: 'ready' }, { type: 'click' });
    d.run(1500);
    for (const frame of d.frames) {
      expect(frame.inputs.map((i) => i.id)).toEqual(['controller-left', 'controller-right']);
      for (const input of frame.inputs) {
        expect(input.hand).toBeNull();
        expect(input.gamepad!.buttons.length).toBeGreaterThanOrEqual(4);
        expect(input.profiles).not.toContain('generic-hand');
      }
    }
    expect(d.frames.some((f) => f.inputs[1].selecting)).toBe(true);
  });
});

describe('a device with hands', () => {
  it('offers hand tracking, in both kinds', () => {
    for (const input of ['hands', 'gaze-pinch'] as const) {
      const d = device(input);
      for (const mode of ['immersive-ar', 'immersive-vr'] as const) {
        expect(d.runtime.supportedFeatures(mode).has('hand-tracking')).toBe(true);
      }
      // Whether a session has the joints is settled when it starts.
      expect(d.runtime.handJointsGranted).toBe(false);
      expect(device(input, ['viewer', 'local', 'hand-tracking']).runtime.handJointsGranted).toBe(
        true,
      );
    }
  });

  it('gives each hand as a pointer that stays, with a ray, a grip, one button and 25 joints', () => {
    const d = device('hands', ['viewer', 'local', 'hand-tracking']);
    const target = [0.4, 1.2, -2];
    d.headset.hands.enqueue('left', { type: 'ready' });
    d.headset.hands.enqueue('right', { type: 'pointAt', target });
    d.run(1500);
    for (const frame of d.frames) {
      expect(frame.inputs.map((i) => i.id)).toEqual(['hand-left', 'hand-right']);
    }
    const [left, right] = d.last().inputs;
    for (const [input, side] of [
      [left, 'left'],
      [right, 'right'],
    ] as const) {
      expect(input.handedness).toBe(side);
      expect(input.targetRayMode).toBe('tracked-pointer');
      expect(input.profiles).toEqual(['generic-hand', 'generic-hand-select']);
      expect(input.profiles).toBe(HAND_PROFILES);
      expect(input.gamepad!.buttons).toHaveLength(1);
      expect(input.gamepad!.axes).toHaveLength(0);
      expect(input.gamepad!.buttons[0]).toEqual({
        value: expect.any(Number),
        pressed: false,
        touched: expect.any(Boolean),
      });
      expect(input.squeezing).toBe(false);
      expect(input.selecting).toBe(false);
      expect(input.hand!.originFromJoint).toHaveLength(HAND_JOINT_NAMES.length);
      expect(input.hand!.radii).toEqual(HAND_JOINT_RADII);
      expect(input.hand!.originFromJoint.every((joint) => joint !== null)).toBe(true);
      // The joints are those of the hand in the room, in the page's frame of reference.
      const truth = d.headset.hands.joints(side).worldFromJoint;
      const originFromWorld = pose.inverse(d.runtime.worldFromOrigin!);
      input.hand!.originFromJoint.forEach((joint, i) => {
        const expected = pose.transformPoint(originFromWorld, truth[i].p);
        expect(v3.distance(joint!.p, expected)).toBeLessThan(1e-6);
      });
      // The ray starts at the knuckle of the index finger; the grip is in the palm.
      const joints = input.hand!.originFromJoint;
      expect(
        v3.distance(input.originFromTargetRay!.p, joints[JOINT.indexProximal]!.p),
      ).toBeLessThan(1e-9);
      const palm = v3.lerp(joints[JOINT.wrist]!.p, joints[JOINT.middleProximal]!.p, 0.5);
      expect(v3.distance(input.originFromGrip!.p, palm)).toBeCloseTo(0.015, 6);
    }
    // The right hand's ray passes through what it points at (given in the same frame here:
    // the session began where the room's own origin is not, so move the target across).
    const inOrigin = pose.transformPoint(pose.inverse(d.runtime.worldFromOrigin!), target);
    expect(miss(right.originFromTargetRay, inOrigin)).toBeLessThan(1e-6);
    expect(left.originFromGrip!.p[0]).toBeLessThan(right.originFromGrip!.p[0]);
  });

  it('selects while thumb and index finger are pinched, and the ray does not move for it', () => {
    const d = device('hands');
    const target = [0.4, 1.2, -2];
    const inOrigin = pose.transformPoint(pose.inverse(d.runtime.worldFromOrigin!), target);
    d.headset.hands.enqueue('right', { type: 'pointAt', target });
    d.run(1500);
    const from = d.frames.length;
    d.headset.hands.enqueue('right', { type: 'click', holdSeconds: 0.2 });
    d.run(1500);
    expect(story(d.frames, from)).toEqual([
      'hand-left:tracked-pointer hand-right:tracked-pointer',
      'hand-left:tracked-pointer hand-right:tracked-pointer:selecting',
      'hand-left:tracked-pointer hand-right:tracked-pointer',
    ]);
    const selecting = d.frames.slice(from).filter((f) => f.inputs[1].selecting);
    // Held for the 0.2 s asked for, and for the time the fingers are within reach of each other.
    expect(selecting.length / 90).toBeGreaterThan(0.2);
    expect(selecting.length / 90).toBeLessThan(0.45);
    for (const frame of d.frames.slice(from)) {
      const right = frame.inputs[1];
      expect(miss(right.originFromTargetRay, inOrigin)).toBeLessThan(1e-6);
      const button = right.gamepad!.buttons[0];
      expect(button.pressed).toBe(right.selecting);
      expect(button.value).toBeGreaterThanOrEqual(0);
      expect(button.value).toBeLessThanOrEqual(1);
      // Pressed from 15 mm between the tips on the way in to 25 mm on the way out.
      if (right.selecting) expect(button.value).toBeGreaterThan(0.8);
      expect(right.squeezing).toBe(false);
    }
    // The button's value rose on the way in: it is not only 0 and 1.
    const values = new Set(d.frames.slice(from).map((f) => f.inputs[1].gamepad!.buttons[0].value));
    expect([...values].some((v) => v > 0 && v < 1)).toBe(true);
  });

  it('keeps the source of a hand it cannot see, with no poses, and selects nothing with it', () => {
    const d = device('hands', ['viewer', 'local', 'hand-tracking']);
    // Both hands hang by the side: out of the cameras' view.
    d.run(200);
    for (const input of d.last().inputs) {
      expect(input.originFromTargetRay).toBeNull();
      expect(input.originFromGrip).toBeNull();
      expect(input.hand!.originFromJoint).toHaveLength(25);
      expect(input.hand!.originFromJoint.every((joint) => joint === null)).toBe(true);
    }
    // A pinch out of view is not a select.
    d.headset.hands.enqueue('right', { type: 'click' });
    d.run(1000);
    expect(d.frames.some((f) => f.inputs[1].selecting)).toBe(false);
    expect(d.frames.every((f) => f.inputs.length === 2)).toBe(true);
    // Raised, it has poses again, under the same id.
    d.headset.hands.enqueue('right', { type: 'ready' });
    d.run(1500);
    expect(d.last().inputs[1].id).toBe('hand-right');
    expect(d.last().inputs[1].originFromTargetRay).not.toBeNull();
    expect(d.last().inputs[1].hand!.originFromJoint.every((joint) => joint !== null)).toBe(true);
    expect(d.last().inputs[0].originFromTargetRay).toBeNull();
  });

  it('ends a select when the hand is lost in the middle of a pinch', () => {
    const d = device('hands');
    d.headset.hands.enqueue('right', { type: 'ready' }, { type: 'press', button: 'trigger' });
    d.run(1500);
    expect(d.last().inputs[1].selecting).toBe(true);
    d.headset.hands.enqueue('right', { type: 'rest' });
    d.run(1500);
    expect(d.last().inputs[1].selecting).toBe(false);
    expect(d.last().inputs[1].originFromGrip).toBeNull();
  });
});

describe('a device with the eyes and a pinch', () => {
  it('has no input source until a pinch, and one that lasts as long as the pinch', () => {
    const d = device('gaze-pinch');
    const target = [0.6, 1.0, -2.2];
    const inOrigin = pose.transformPoint(pose.inverse(d.runtime.worldFromOrigin!), target);
    d.headset.wearer.lookWithEyesAt(target);
    d.headset.hands.enqueue('right', { type: 'ready' });
    d.run(1500);
    expect(d.frames.every((f) => f.inputs.length === 0)).toBe(true);

    const from = d.frames.length;
    d.headset.hands.enqueue('right', { type: 'click', holdSeconds: 0.2 });
    d.run(1500);
    expect(story(d.frames, from)).toEqual(['', 'pinch-right-1:transient-pointer:selecting', '']);
    const during = d.frames.slice(from).filter((f) => f.inputs.length === 1);
    const first = during[0].inputs[0];
    expect(first.handedness).toBe('right');
    expect(first.profiles).toEqual([]);
    expect(first.gamepad).toBeNull();
    expect(first.hand).toBeNull();
    expect(first.squeezing).toBe(false);
    // The ray starts between the eyes and passes through what the eyes look at.
    const head = during[0].originFromViewer!;
    expect(v3.distance(first.originFromTargetRay!.p, head.p)).toBeLessThan(0.01);
    expect(miss(first.originFromTargetRay, inOrigin)).toBeLessThan(0.01);
    // The grip is where the fingers pinch: between the tips of thumb and index finger.
    const joints = d.headset.hands.joints('right').worldFromJoint;
    const between = v3.lerp(joints[JOINT.thumbTip].p, joints[JOINT.indexTip].p, 0.5);
    const pinchedAt = during.at(-1)!.inputs[0].originFromGrip!;
    const originFromWorld = pose.inverse(d.runtime.worldFromOrigin!);
    // (The fingers have opened since that frame: they are within a few centimetres of it.)
    expect(v3.distance(pinchedAt.p, pose.transformPoint(originFromWorld, between))).toBeLessThan(
      0.05,
    );
    for (const frame of during) {
      const input = frame.inputs[0];
      expect(miss(input.originFromTargetRay, inOrigin)).toBeLessThan(0.02);
      expect(v3.distance(input.originFromGrip!.p, frame.originFromViewer!.p)).toBeGreaterThan(0.3);
    }

    // A second pinch is a new source; the left hand's is its own.
    const again = d.frames.length;
    d.headset.hands.enqueue('right', { type: 'click' });
    d.run(1200);
    d.headset.hands.enqueue('left', { type: 'ready' }, { type: 'click' });
    d.run(2000);
    expect(story(d.frames, again)).toEqual([
      '',
      'pinch-right-2:transient-pointer:selecting',
      '',
      'pinch-left-1:transient-pointer:selecting',
      '',
    ]);
  });

  it('keeps the ray fixed in the grip: the eyes no longer move it, the hand does', () => {
    const d = device('gaze-pinch');
    const target = [0.2, 1.3, -2];
    const inOrigin = pose.transformPoint(pose.inverse(d.runtime.worldFromOrigin!), target);
    d.headset.wearer.lookWithEyesAt(target);
    d.headset.hands.enqueue('right', { type: 'ready' }, { type: 'press', button: 'trigger' });
    d.run(1600);
    const held = d.last().inputs[0];
    expect(held.id).toBe('pinch-right-1');
    const rayInGrip = pose.compose(
      pose.inverse(held.originFromGrip as never),
      held.originFromTargetRay as never,
    );

    d.headset.wearer.lookWithEyes(25 * DEG, 10 * DEG);
    d.run(300);
    expect(miss(d.last().inputs[0].originFromTargetRay, inOrigin)).toBeLessThan(0.02);

    const palm = v3.clone(d.headset.hands.state('right').worldFromGrip.p);
    const before = pose.clone(d.last().inputs[0].originFromTargetRay as never);
    d.headset.hands.enqueue('right', {
      type: 'reachTo',
      target: [palm[0] - 0.12, palm[1] + 0.05, palm[2]],
    });
    d.run(1200);
    const after = d.last().inputs[0];
    expect(after.id).toBe('pinch-right-1');
    expect(after.originFromTargetRay!.p[0] - before.p[0]).toBeCloseTo(-0.12, 6);
    expect(after.originFromTargetRay!.p[1] - before.p[1]).toBeCloseTo(0.05, 6);
    const now = pose.compose(
      pose.inverse(after.originFromGrip as never),
      after.originFromTargetRay as never,
    );
    expect(pose.difference(now, rayInGrip).distance).toBeLessThan(1e-9);
    expect(pose.difference(now, rayInGrip).angle).toBeLessThan(1e-6);

    d.headset.hands.enqueue('right', { type: 'release', button: 'trigger' });
    d.run(600);
    expect(d.last().inputs).toEqual([]);
  });

  it('gives the hands first, for their poses only, to a session with hand tracking', () => {
    const d = device('gaze-pinch', ['viewer', 'local', 'hand-tracking']);
    d.headset.wearer.lookWithEyesAt([0, 1.2, -2]);
    d.headset.hands.enqueue('left', { type: 'ready' });
    d.headset.hands.enqueue('right', { type: 'ready' });
    d.run(1500);
    const from = d.frames.length;
    d.headset.hands.enqueue('right', { type: 'click' });
    d.headset.hands.enqueue('left', { type: 'click', holdSeconds: 0.5 });
    d.run(2000);
    expect(story(d.frames, from)).toEqual([
      'hand-left:tracked-pointer hand-right:tracked-pointer',
      'hand-left:tracked-pointer hand-right:tracked-pointer pinch-left-1:transient-pointer:selecting pinch-right-1:transient-pointer:selecting',
      'hand-left:tracked-pointer hand-right:tracked-pointer pinch-left-1:transient-pointer:selecting',
      'hand-left:tracked-pointer hand-right:tracked-pointer',
    ]);
    for (const frame of d.frames.slice(from)) {
      for (const hand of frame.inputs.slice(0, 2)) {
        expect(hand.selecting).toBe(false);
        expect(hand.gamepad).toBeNull();
        expect(hand.hand!.originFromJoint.every((joint) => joint !== null)).toBe(true);
        expect(hand.profiles).toEqual(['generic-hand', 'generic-hand-select']);
      }
      for (const pinch of frame.inputs.slice(2)) expect(pinch.hand).toBeNull();
    }
  });

  it('ends the source when the hand is lost in the middle of a pinch', () => {
    const d = device('gaze-pinch');
    d.headset.hands.enqueue('right', { type: 'ready' }, { type: 'press', button: 'trigger' });
    d.run(1500);
    expect(d.last().inputs).toHaveLength(1);
    d.headset.hands.enqueue('right', { type: 'rest' });
    d.run(1500);
    expect(d.last().inputs).toEqual([]);
  });
});

describe('changing the input while a session runs', () => {
  it('swaps the sources, and keeps what the session was granted', () => {
    const d = device('controllers', ['viewer', 'local', 'hand-tracking']);
    d.run(100);
    expect(d.last().inputs.map((i) => i.id)).toEqual(['controller-left', 'controller-right']);
    d.headset.setInput('hands');
    d.headset.hands.enqueue('right', { type: 'ready' });
    d.run(1500);
    expect(d.last().inputs.map((i) => i.id)).toEqual(['hand-left', 'hand-right']);
    expect(d.last().inputs[1].originFromGrip).not.toBeNull();
    d.headset.setInput('gaze-pinch');
    d.run(100);
    expect(d.last().inputs.map((i) => i.id)).toEqual(['hand-left', 'hand-right']);
    d.headset.setInput('controllers');
    d.run(1500);
    expect(d.last().inputs.map((i) => i.id)).toEqual(['controller-left', 'controller-right']);
    expect(d.last().inputs[1].gamepad!.buttons.length).toBeGreaterThanOrEqual(4);
  });
});

describe('what a page is given, through the WebXR layer', () => {
  /** A session on the real runtime, as a page would have it, with every input event written down. */
  async function session(input: InputKind, features: string[]) {
    const headset = new Headset({
      profile: mixedRealityHeadset,
      world,
      input,
      wearer: { restlessness: 0 },
      hands: { restlessness: 0 },
    });
    const runtime = new HeadsetRuntime(headset);
    const xr = createXRSystem(runtime);
    const xrSession = await xr.requestSession('immersive-ar', { optionalFeatures: features });
    xrSession.updateRenderState({ baseLayer: new XRWebGLLayer(xrSession, createFakeGL()) });
    const space = await xrSession.requestReferenceSpace('local');
    const events: string[] = [];
    for (const type of ['selectstart', 'select', 'selectend', 'squeezestart'] as const) {
      xrSession.addEventListener(type, (event) => {
        const source = (
          event as unknown as { inputSource: { targetRayMode: string; handedness: string } }
        ).inputSource;
        events.push(`${type} ${source.targetRayMode} ${source.handedness}`);
      });
    }
    xrSession.addEventListener('inputsourceschange', (event) => {
      const change = event as unknown as {
        added: { targetRayMode: string }[];
        removed: { targetRayMode: string }[];
      };
      for (const source of change.added) events.push(`added ${source.targetRayMode}`);
      for (const source of change.removed) events.push(`removed ${source.targetRayMode}`);
    });
    const loop = () => void xrSession.requestAnimationFrame(loop);
    loop();
    return {
      headset,
      xrSession,
      space,
      events,
      run: (ms: number) => headset.advance(ms * NS_PER_MS),
    };
  }

  it('hands: two sources with hands, and the three select events for a pinch', async () => {
    const s = await session('hands', ['hand-tracking']);
    s.headset.hands.enqueue('right', { type: 'ready' });
    s.run(1500);
    expect(s.events).toEqual(['added tracked-pointer', 'added tracked-pointer']);
    const sources = [...s.xrSession.inputSources];
    expect(sources.map((source) => source.handedness)).toEqual(['left', 'right']);
    expect(sources.map((source) => source.hand?.size)).toEqual([25, 25]);
    expect([...sources[1].hand!.keys()]).toEqual([...HAND_JOINT_NAMES]);
    expect([...sources[1].profiles]).toEqual(['generic-hand', 'generic-hand-select']);
    let read = 0;
    s.xrSession.requestAnimationFrame((_time, frame) => {
      for (const joint of sources[1].hand!.values()) {
        const jointPose = frame.getJointPose(joint, s.space)!;
        expect(jointPose.radius).toBe(HAND_JOINT_RADII[read]);
        expect(Number.isFinite(jointPose.transform.position.x)).toBe(true);
        read++;
      }
      // The hand that hangs by the side has no joint poses.
      expect(frame.getJointPose(sources[0].hand!.get('wrist')!, s.space)).toBeNull();
    });
    s.run(50);
    expect(read).toBe(25);

    s.headset.hands.enqueue('right', { type: 'click' });
    s.run(1200);
    expect(s.events.slice(2)).toEqual([
      'selectstart tracked-pointer right',
      'select tracked-pointer right',
      'selectend tracked-pointer right',
    ]);
    // The same objects all along.
    expect([...s.xrSession.inputSources]).toEqual(sources);
  });

  it('hands without the feature: the sources, and no joints', async () => {
    const s = await session('hands', []);
    s.headset.hands.enqueue('right', { type: 'ready' }, { type: 'click' });
    s.run(2000);
    const sources = [...s.xrSession.inputSources];
    expect(sources.map((source) => source.hand)).toEqual([null, null]);
    expect(s.events.slice(2)).toEqual([
      'selectstart tracked-pointer right',
      'select tracked-pointer right',
      'selectend tracked-pointer right',
    ]);
  });

  it('the eyes and a pinch: a source is added, selects, and is removed', async () => {
    const s = await session('gaze-pinch', []);
    s.headset.wearer.lookWithEyesAt([0.3, 1.2, -2]);
    s.headset.hands.enqueue('right', { type: 'ready' });
    s.run(1500);
    expect(s.events).toEqual([]);
    expect(s.xrSession.inputSources.length).toBe(0);
    s.headset.hands.enqueue('right', { type: 'click' });
    s.run(1200);
    expect(s.events).toEqual([
      'added transient-pointer',
      'selectstart transient-pointer right',
      'select transient-pointer right',
      'selectend transient-pointer right',
      'removed transient-pointer',
    ]);
    expect(s.xrSession.inputSources.length).toBe(0);
  });

  it('the eyes and a pinch with hand tracking: the hands select nothing', async () => {
    const s = await session('gaze-pinch', ['hand-tracking']);
    s.headset.hands.enqueue('right', { type: 'ready' });
    s.run(1500);
    expect([...s.xrSession.inputSources].map((source) => source.hand?.size)).toEqual([25, 25]);
    expect([...s.xrSession.inputSources].map((source) => source.gamepad)).toEqual([null, null]);
    s.headset.hands.enqueue('right', { type: 'click' });
    s.run(1200);
    expect(s.events.slice(2)).toEqual([
      'added transient-pointer',
      'selectstart transient-pointer right',
      'select transient-pointer right',
      'selectend transient-pointer right',
      'removed transient-pointer',
    ]);
    expect(s.xrSession.inputSources.length).toBe(2);
  });
});
