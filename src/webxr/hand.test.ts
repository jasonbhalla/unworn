import { describe, expect, it } from 'vitest';
import { HAND_JOINTS, XRHand, XRJointPose, XRJointSpace } from './hand.js';
import { XRPose } from './pose.js';
import { XRSpace } from './space.js';
import { FakeRuntime, fakeController, fakeHand } from './testing/fake-runtime.js';
import { inFrame, startSession } from './testing/harness.js';
import { apply, maxDifference } from './testing/matrix.js';

/** The joint names in the order the WebXR Hand Input Module lists them. */
const SPEC_JOINT_ORDER = [
  'wrist',
  'thumb-metacarpal',
  'thumb-phalanx-proximal',
  'thumb-phalanx-distal',
  'thumb-tip',
  'index-finger-metacarpal',
  'index-finger-phalanx-proximal',
  'index-finger-phalanx-intermediate',
  'index-finger-phalanx-distal',
  'index-finger-tip',
  'middle-finger-metacarpal',
  'middle-finger-phalanx-proximal',
  'middle-finger-phalanx-intermediate',
  'middle-finger-phalanx-distal',
  'middle-finger-tip',
  'ring-finger-metacarpal',
  'ring-finger-phalanx-proximal',
  'ring-finger-phalanx-intermediate',
  'ring-finger-phalanx-distal',
  'ring-finger-tip',
  'pinky-finger-metacarpal',
  'pinky-finger-phalanx-proximal',
  'pinky-finger-phalanx-intermediate',
  'pinky-finger-phalanx-distal',
  'pinky-finger-tip',
];

const HANDS = { optionalFeatures: ['hand-tracking', 'local-floor'] };

function errorName(call: () => unknown): string {
  try {
    call();
  } catch (error) {
    return error instanceof DOMException ? error.name : (error as Error).constructor.name;
  }
  return 'no error';
}

async function withHand(wrist: readonly [number, number, number] = [0.2, 1.1, -0.3]) {
  const runtime = new FakeRuntime();
  const started = await startSession(runtime, 'immersive-vr', HANDS);
  runtime.inputs = [fakeHand('H', 'right', wrist)];
  runtime.frame();
  const source = started.session.inputSources[0];
  const local = await started.session.requestReferenceSpace('local');
  return { runtime, ...started, source, hand: source.hand!, local };
}

describe('XRHand', () => {
  it('is null unless hand tracking was granted and the source is a hand', async () => {
    const runtime = new FakeRuntime();
    runtime.inputs = [fakeHand('H', 'right'), fakeController('C', 'left')];
    const without = await startSession(runtime);
    runtime.frame();
    expect(without.session.inputSources.length).toBe(2);
    expect(without.session.inputSources[0].hand).toBeNull();
    await without.session.end();

    const { session } = await startSession(runtime, 'immersive-vr', HANDS);
    runtime.frame();
    expect(session.inputSources[0].hand).toBeInstanceOf(XRHand);
    expect(session.inputSources[1].hand).toBeNull();
    expect(session.inputSources[0].hand).toBe(session.inputSources[0].hand);
  });

  it('is a read-only map of the 25 joints in the order of the specification', async () => {
    const { hand } = await withHand();
    expect(HAND_JOINTS).toEqual(SPEC_JOINT_ORDER);
    expect(hand.size).toBe(25);
    expect([...hand.keys()]).toEqual(SPEC_JOINT_ORDER);
    const values = [...hand.values()];
    expect(values.length).toBe(25);
    values.forEach((space, i) => {
      expect(space).toBeInstanceOf(XRJointSpace);
      expect(space).toBeInstanceOf(XRSpace);
      expect(space.jointName).toBe(SPEC_JOINT_ORDER[i]);
      expect(hand.get(SPEC_JOINT_ORDER[i] as never)).toBe(space);
    });
    expect([...hand.entries()].map(([name, space]) => [name, space])).toEqual(
      SPEC_JOINT_ORDER.map((name, i) => [name, values[i]]),
    );
    expect([...hand].map(([name]) => name)).toEqual(SPEC_JOINT_ORDER);
    const visited: string[] = [];
    hand.forEach((space, name, map) => {
      expect(map).toBe(hand);
      expect(space.jointName).toBe(name);
      visited.push(name);
    });
    expect(visited).toEqual(SPEC_JOINT_ORDER);
    expect(hand.get('elbow' as never)).toBeUndefined();
    expect((hand as unknown as { set?: unknown }).set).toBeUndefined();
    expect(Object.prototype.toString.call(hand)).toBe('[object XRHand]');
    expect(() => new (XRHand as unknown as new () => unknown)()).toThrow(TypeError);
  });
});

describe('joint poses', () => {
  it('getJointPose gives where the joint is and how thick it is', async () => {
    const { runtime, session, hand, local } = await withHand([0.2, 1.1, -0.3]);
    const tip = hand.get('index-finger-tip')!;
    const wrist = hand.get('wrist')!;
    const { tipPose, wristPose, tipInWrist, viaGetPose } = inFrame(runtime, session, (frame) => ({
      tipPose: frame.getJointPose(tip, local)!,
      wristPose: frame.getJointPose(wrist, local)!,
      tipInWrist: frame.getJointPose(tip, wrist)!,
      viaGetPose: frame.getPose(tip, local)!,
    }));
    expect(tipPose).toBeInstanceOf(XRJointPose);
    expect(tipPose).toBeInstanceOf(XRPose);
    // 'index-finger-tip' is joint 9: the fake hand puts it 9 × 2 cm in front of the wrist.
    const xyz = (p: XRPose) => [
      p.transform.position.x,
      p.transform.position.y,
      p.transform.position.z,
    ];
    expect(maxDifference(xyz(tipPose), [0.2, 1.1, -0.48])).toBeLessThan(1e-12);
    expect(tipPose.radius).toBeCloseTo(0.014, 12);
    expect(maxDifference(xyz(wristPose), [0.2, 1.1, -0.3])).toBeLessThan(1e-12);
    expect(wristPose.radius).toBeCloseTo(0.005, 12);
    expect(maxDifference(xyz(tipInWrist), [0, 0, -0.18])).toBeLessThan(1e-12);
    expect(maxDifference(xyz(viaGetPose), xyz(tipPose))).toBe(0);
    expect(viaGetPose).not.toBeInstanceOf(XRJointPose);
  });

  it('are null while the hand is not tracked, and it is all joints or none', async () => {
    const { runtime, session, hand, local, source } = await withHand();
    const lost = fakeHand('H', 'right');
    // One joint missing: the specification has the whole hand reported or nothing.
    lost.hand!.originFromJoint[12] = null;
    runtime.inputs = [lost];
    const poses = inFrame(runtime, session, (frame) => ({
      wrist: frame.getJointPose(hand.get('wrist')!, local),
      missing: frame.getJointPose(hand.get('middle-finger-phalanx-intermediate')!, local),
    }));
    expect(poses).toEqual({ wrist: null, missing: null });
    // Losing tracking does not make it a different input source.
    expect(session.inputSources[0]).toBe(source);
    runtime.inputs = [fakeHand('H', 'right')];
    expect(
      inFrame(runtime, session, (frame) => frame.getJointPose(hand.get('wrist')!, local)),
    ).not.toBeNull();
  });

  it('getJointPose checks its arguments and the frame', async () => {
    const { runtime, session, hand, local } = await withHand();
    const wrist = hand.get('wrist')!;
    const kept = inFrame(runtime, session, (frame) => {
      expect(errorName(() => frame.getJointPose(local as never, local))).toBe('TypeError');
      expect(errorName(() => frame.getJointPose(wrist, {} as never))).toBe('TypeError');
      expect(errorName(() => (frame.getJointPose as (a: unknown) => unknown)(wrist))).toBe(
        'TypeError',
      );
      return frame;
    });
    expect(errorName(() => kept.getJointPose(wrist, local))).toBe('InvalidStateError');
  });
});

describe('fillJointRadii', () => {
  it('writes one radius per joint, in the order given', async () => {
    const { runtime, session, hand } = await withHand();
    const radii = new Float32Array(27).fill(-1);
    const ok = inFrame(runtime, session, (frame) => frame.fillJointRadii(hand.values(), radii));
    expect(ok).toBe(true);
    for (let i = 0; i < 25; i++) expect(radii[i]).toBeCloseTo(0.005 + 0.001 * i, 6);
    // Entries beyond the joints given are left alone.
    expect([radii[25], radii[26]]).toEqual([-1, -1]);

    const two = new Float32Array(2);
    inFrame(runtime, session, (frame) =>
      frame.fillJointRadii([hand.get('pinky-finger-tip')!, hand.get('wrist')!], two),
    );
    expect(two[0]).toBeCloseTo(0.029, 6);
    expect(two[1]).toBeCloseTo(0.005, 6);
  });

  it('writes NaN and returns false for a hand that is not tracked', async () => {
    const { runtime, session, hand } = await withHand();
    const lost = fakeHand('H', 'right');
    lost.hand!.originFromJoint = lost.hand!.originFromJoint.map(() => null);
    runtime.inputs = [lost];
    const radii = new Float32Array(25);
    const ok = inFrame(runtime, session, (frame) => frame.fillJointRadii(hand.values(), radii));
    expect(ok).toBe(false);
    expect([...radii].every(Number.isNaN)).toBe(true);
  });

  it('rejects an array that is too short, wrong types, foreign joints and inactive frames', async () => {
    const { runtime, session, hand, local } = await withHand();
    const other = await withHand();
    const joints = [...hand.values()];
    const kept = inFrame(runtime, session, (frame) => {
      expect(errorName(() => frame.fillJointRadii(joints, new Float32Array(24)))).toBe('TypeError');
      expect(errorName(() => frame.fillJointRadii(joints, new Array(25) as never))).toBe(
        'TypeError',
      );
      expect(errorName(() => frame.fillJointRadii([local as never], new Float32Array(1)))).toBe(
        'TypeError',
      );
      expect(
        errorName(() => frame.fillJointRadii([other.hand.get('wrist')!], new Float32Array(1))),
      ).toBe('InvalidStateError');
      return frame;
    });
    expect(errorName(() => kept.fillJointRadii(joints, new Float32Array(25)))).toBe(
      'InvalidStateError',
    );
  });
});

describe('fillPoses', () => {
  it('writes a column-major matrix per space', async () => {
    const { runtime, session, hand, local, source } = await withHand([0.2, 1.1, -0.3]);
    const spaces = [hand.get('wrist')!, hand.get('thumb-tip')!, source.targetRaySpace];
    const transforms = new Float32Array(16 * 3 + 4).fill(7);
    const { ok, expected } = inFrame(runtime, session, (frame) => ({
      ok: frame.fillPoses(spaces, local, transforms),
      expected: spaces.map((space) => frame.getPose(space, local)!.transform.matrix),
    }));
    expect(ok).toBe(true);
    spaces.forEach((_, i) => {
      expect(maxDifference(transforms.subarray(16 * i, 16 * i + 16), expected[i])).toBe(0);
    });
    // The thumb tip is joint 4: 8 cm in front of the wrist.
    const thumbTip = apply(transforms.subarray(16, 32), [0, 0, 0, 1]);
    expect(maxDifference(thumbTip, [0.2, 1.1, -0.38, 1])).toBeLessThan(1e-6);
    expect([...transforms.subarray(48)]).toEqual([7, 7, 7, 7]);
  });

  it('writes NaN for spaces that are not tracked and returns false', async () => {
    const { runtime, session, hand, local } = await withHand();
    const lost = fakeHand('H', 'right');
    lost.hand!.originFromJoint[0] = null;
    runtime.inputs = [lost];
    const transforms = new Float32Array(32);
    const ok = inFrame(runtime, session, (frame) =>
      frame.fillPoses([local, hand.get('wrist')!], local, transforms),
    );
    expect(ok).toBe(false);
    expect([...transforms.subarray(0, 16)]).toEqual([
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
    ]);
    expect([...transforms.subarray(16)].every(Number.isNaN)).toBe(true);
  });

  it('rejects an array that is too short, wrong types and foreign spaces', async () => {
    const { runtime, session, hand, local } = await withHand();
    const other = await withHand();
    inFrame(runtime, session, (frame) => {
      const joints = [...hand.values()];
      expect(errorName(() => frame.fillPoses(joints, local, new Float32Array(25 * 16 - 1)))).toBe(
        'TypeError',
      );
      expect(errorName(() => frame.fillPoses(joints, local, new Float64Array(400) as never))).toBe(
        'TypeError',
      );
      expect(errorName(() => frame.fillPoses([{} as never], local, new Float32Array(16)))).toBe(
        'TypeError',
      );
      expect(errorName(() => frame.fillPoses(joints, null as never, new Float32Array(400)))).toBe(
        'TypeError',
      );
      expect(errorName(() => frame.fillPoses([other.local], local, new Float32Array(16)))).toBe(
        'InvalidStateError',
      );
      expect(errorName(() => frame.fillPoses(joints, other.local, new Float32Array(400)))).toBe(
        'InvalidStateError',
      );
    });
  });
});
