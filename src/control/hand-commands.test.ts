import { describe, expect, it } from 'vitest';
import { mixedRealityHeadset, virtualRealityHeadset } from '../display/profile.js';
import type { InputKind } from '../headset/hand-input.js';
import { Headset } from '../headset/headset.js';
import { HeadsetRuntime } from '../headset/xr-runtime.js';
import { pose, v3 } from '../math/index.js';
import { HAND_SHAPES } from '../sim/hand-model.js';
import { createLivingRoom } from '../sim/room.js';
import { XRWebGLLayer } from '../webxr/layer.js';
import type { XRSession } from '../webxr/session.js';
import { createXRSystem } from '../webxr/system.js';
import { createFakeGL } from '../webxr/testing/fake-runtime.js';
import { CommandError, runCommand, type ControlTarget } from './commands.js';

interface HandResult {
  ray: { position: number[]; forward: number[] };
  grip: { position: number[]; forward: number[] };
  pressed: string[];
  holds: string;
  shape?: string;
  tracked: boolean;
  pinching?: boolean;
}
interface Result {
  elapsedMs: number;
  hand: HandResult;
  events?: string[];
  note?: string;
  eyes?: { yaw: number; pitch: number; origin: number[]; direction: number[]; keptOn?: number[] };
  sight?: { distance: number; from: string };
  pixel?: number[];
}

/** How far a ray passes from a point. */
function miss(ray: { position: number[]; forward: number[] }, point: number[]): number {
  const to = v3.sub(point, ray.position);
  const along = v3.dot(to, ray.forward);
  return along < 0 ? v3.length(to) : v3.length(v3.addScaled(to, ray.forward, -along));
}

/**
 * A headset with a page in a session, as the commands meet it in a browser: the real WebXR layer
 * on the real runtime, with a fake canvas. What the page is sent is written down in `page`.
 */
async function target(
  input: InputKind | undefined,
  { features = ['hand-tracking'], profile = mixedRealityHeadset } = {},
) {
  const headset = new Headset({
    profile,
    world: createLivingRoom(1),
    seed: 1,
    input,
    wearer: { restlessness: 0 },
    hands: { restlessness: 0 },
  });
  const runtime = new HeadsetRuntime(headset);
  const events: { type: string; hand: string }[] = [];
  const xr = createXRSystem(runtime, {
    onInputSourceEvent: (type, hand) => events.push({ type, hand }),
  });
  const session: XRSession = await xr.requestSession(
    profile === virtualRealityHeadset ? 'immersive-vr' : 'immersive-ar',
    { optionalFeatures: features },
  );
  session.updateRenderState({ baseLayer: new XRWebGLLayer(session, createFakeGL()) });
  const space = await session.requestReferenceSpace('local');
  // Every select, with the ray the page would read for it.
  const page: {
    type: string;
    mode: string;
    ray: { position: number[]; forward: number[] } | null;
  }[] = [];
  for (const type of ['selectstart', 'select', 'selectend'] as const) {
    session.addEventListener(type, (event) => {
      const e = event as unknown as {
        frame: { getPose(a: unknown, b: unknown): { transform: { matrix: Float32Array } } | null };
        inputSource: { targetRayMode: string; targetRaySpace: unknown };
      };
      const m = e.frame.getPose(e.inputSource.targetRaySpace, space)?.transform.matrix;
      page.push({
        type,
        mode: e.inputSource.targetRayMode,
        ray: m ? { position: [m[12], m[13], m[14]], forward: [-m[8], -m[9], -m[10]] } : null,
      });
    });
  }
  const loop = () => void session.requestAnimationFrame(loop);
  loop();
  const t: ControlTarget = {
    headset,
    runtime,
    takeInputEvents: () => events.splice(0),
    step: (ms) => headset.advance(Math.round(ms * 1e6)),
  };
  const run = async (name: string, args: Record<string, unknown> = {}) =>
    (await runCommand(t, name, args)) as Result;
  await run('wait', { ms: 100 });
  return { t, headset, session, page, run };
}

/** What a command answers when it is asked for something that cannot be done. */
async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(CommandError);
    return (error as Error).message;
  }
  throw new Error('The command did not refuse.');
}

// A point in the page's coordinates: ahead of where the wearer stood, a little right and down.
const THING = [0.35, -0.25, -2];

describe('status', () => {
  it('says which input the device has, what each hand holds and whether it is tracked', async () => {
    const controllers = await target(undefined);
    const withControllers = (await controllers.run('status')) as unknown as {
      input: string;
      hands: Record<string, HandResult>;
      eyes: { yaw: number; pitch: number; direction: number[] };
    };
    expect(withControllers.input).toBe('controllers');
    expect(withControllers.hands.right.holds).toBe('controller');
    expect(withControllers.hands.right.tracked).toBe(true);
    expect('shape' in withControllers.hands.right).toBe(false);
    expect('pinching' in withControllers.hands.right).toBe(false);
    // The eyes look straight ahead until they are sent somewhere.
    expect(withControllers.eyes.yaw).toBe(0);
    expect(withControllers.eyes.pitch).toBe(0);
    expect(withControllers.eyes.direction[2]).toBeCloseTo(-1, 3);

    for (const input of ['hands', 'gaze-pinch'] as const) {
      const d = await target(input);
      let status = (await d.run('status')) as unknown as {
        input: string;
        hands: Record<string, HandResult>;
      };
      expect(status.input).toBe(input);
      for (const hand of ['left', 'right']) {
        expect(status.hands[hand].holds).toBe('nothing');
        expect(status.hands[hand].shape).toBe('relaxed');
        // Hanging by the side, where the cameras do not look.
        expect(status.hands[hand].tracked).toBe(false);
        expect(status.hands[hand].pinching).toBe(false);
      }
      await d.run('rest_hand', { ready: true });
      await d.run('hand_shape', { shape: 'pinch' });
      status = (await d.run('status')) as never;
      expect(status.hands.right).toMatchObject({ shape: 'pinch', tracked: true, pinching: true });
      expect(status.hands.left).toMatchObject({
        shape: 'relaxed',
        tracked: false,
        pinching: false,
      });
    }
  });
});

describe('click', () => {
  it('pulls the trigger on a device with controllers, as before', async () => {
    const d = await target('controllers');
    const result = await d.run('click', { target: THING });
    expect(result.events).toEqual(['selectstart', 'select', 'selectend']);
    expect(result.hand.holds).toBe('controller');
    expect(miss(result.hand.ray, THING)).toBeLessThan(0.002);
    expect(d.page.map((e) => `${e.type} ${e.mode}`)).toEqual([
      'selectstart tracked-pointer',
      'select tracked-pointer',
      'selectend tracked-pointer',
    ]);
    for (const e of d.page) expect(miss(e.ray!, THING)).toBeLessThan(0.002);
  });

  it('aims the hand and pinches on a device with hands', async () => {
    const d = await target('hands');
    const result = await d.run('click', { target: THING });
    expect(result.events).toEqual(['selectstart', 'select', 'selectend']);
    expect(result.note).toBeUndefined();
    expect(result.hand).toMatchObject({ holds: 'nothing', tracked: true, pinching: false });
    // The hand is as it was before the pinch.
    expect(result.hand.shape).toBe('relaxed');
    expect(miss(result.hand.ray, THING)).toBeLessThan(0.002);
    expect(d.page.map((e) => `${e.type} ${e.mode}`)).toEqual([
      'selectstart tracked-pointer',
      'select tracked-pointer',
      'selectend tracked-pointer',
    ]);
    // The page's ray passes through the thing at each of the three events.
    for (const e of d.page) expect(miss(e.ray!, THING)).toBeLessThan(0.002);

    // The left hand, and no target: it is held up where it is seen, and pinches.
    const left = await d.run('click', { hand: 'left' });
    expect(left.events).toEqual(['selectstart', 'select', 'selectend']);
    expect(left.hand.tracked).toBe(true);
    expect(left.note).toBeUndefined();
  });

  it('looks with the eyes and pinches on a device with the eyes and a pinch', async () => {
    const d = await target('gaze-pinch');
    const result = await d.run('click', { target: THING });
    expect(result.events).toEqual(['selectstart', 'select', 'selectend']);
    expect(result.note).toBeUndefined();
    // The eyes are on the thing, and stay on it.
    expect(
      miss({ position: result.eyes!.origin, forward: result.eyes!.direction }, THING),
    ).toBeLessThan(0.002);
    expect(result.eyes!.keptOn).toEqual(THING.map((x) => expect.closeTo(x, 3)));
    expect(d.page.map((e) => `${e.type} ${e.mode}`)).toEqual([
      'selectstart transient-pointer',
      'select transient-pointer',
      'selectend transient-pointer',
    ]);
    // The ray of the pinch starts at the head and passes through the thing: exactly when it
    // begins, and within the few millimetres the fingers carry it afterwards.
    expect(v3.length(d.page[0].ray!.position)).toBeLessThan(0.01);
    expect(miss(d.page[0].ray!, THING)).toBeLessThan(0.002);
    for (const e of d.page) expect(miss(e.ray!, THING)).toBeLessThan(0.03);
    // No source is left behind.
    expect(d.session.inputSources.length).toBe(2);
    expect(
      [...d.session.inputSources].every((source) => source.targetRayMode === 'tracked-pointer'),
    ).toBe(true);
  });

  it('goes through a pixel of the view on each kind of input', async () => {
    for (const input of ['controllers', 'hands', 'gaze-pinch'] as const) {
      const d = await target(input);
      // The line of sight of the left eye through the thing, as a picture would give it.
      const worldFromOrigin = d.t.runtime!.worldFromOrigin!;
      const world = pose.transformPoint(worldFromOrigin, THING);
      d.t.sightLine = () => {
        const head = d.headset.wearer.kinematics.worldFromHead;
        const eye = pose.transformPoint(head, [-d.headset.profile.ipd / 2, 0, 0]);
        return {
          picture: { width: 960, height: 540, eye: 'left' },
          line: { origin: eye, direction: v3.normalize(v3.sub(world, eye)) },
          shown: true,
        };
      };
      const result = await d.run('click', { pixel: [500, 300] });
      expect(result.events, input).toEqual(['selectstart', 'select', 'selectend']);
      expect(result.pixel).toEqual([500, 300]);
      expect(result.note, input).toBeUndefined();
      expect(d.page).toHaveLength(3);
      // A thing two metres away is hit within a few centimetres whichever input clicked it.
      for (const e of d.page) expect(miss(e.ray!, THING), input).toBeLessThan(0.04);
      if (input === 'gaze-pinch') {
        // The wearer sees the room: the eyes went to the room behind the pixel.
        expect(result.sight!.from).toBe('room');
        expect(result.sight!.distance).toBeGreaterThan(2);
      } else {
        expect(result.sight).toBeUndefined();
      }
    }
  });

  it('takes a distance for granted where the wearer does not see the room', async () => {
    const d = await target('gaze-pinch', { profile: virtualRealityHeadset });
    const worldFromOrigin = d.t.runtime!.worldFromOrigin!;
    const world = pose.transformPoint(worldFromOrigin, THING);
    d.t.sightLine = () => {
      const head = d.headset.wearer.kinematics.worldFromHead;
      const eye = pose.transformPoint(head, [-d.headset.profile.ipd / 2, 0, 0]);
      return {
        picture: { width: 960, height: 540, eye: 'left' },
        line: { origin: eye, direction: v3.normalize(v3.sub(world, eye)) },
        shown: true,
      };
    };
    const result = await d.run('click', { pixel: [500, 300] });
    expect(result.sight).toEqual({ distance: 2, from: 'assumed' });
    expect(result.events).toEqual(['selectstart', 'select', 'selectend']);
    // The thing is about two metres away, so the assumed distance costs next to nothing here.
    expect(miss(d.page[0].ray!, THING)).toBeLessThan(0.005);
  });

  it('says what to change when asked for a control that hands do not have', async () => {
    for (const input of ['hands', 'gaze-pinch'] as const) {
      const d = await target(input);
      for (const refused of [
        d.run('click', { button: 'squeeze' }),
        d.run('press', { button: 'a' }),
        d.run('release', { button: 'thumbstick' }),
        d.run('thumbstick', { x: 1, y: 0 }),
      ]) {
        const sentence = await refusal(refused);
        expect(sentence).toContain(`The device's input is "${input}"`);
        expect(sentence).toContain('set_input {"input": "controllers"}');
      }
    }
  });
});

describe('press and release', () => {
  it('hold a pinch while the hand moves, and the ray of a hand goes with it', async () => {
    const d = await target('hands');
    await d.run('point', { target: THING });
    const pressed = await d.run('press');
    expect(pressed.events).toEqual(['selectstart']);
    expect(pressed.hand).toMatchObject({ shape: 'pinch', pinching: true, pressed: [] });
    const moved = await d.run('point', { target: [-0.4, 0, -2] });
    expect(moved.hand.pinching).toBe(true);
    expect(moved.events).toBeUndefined();
    const released = await d.run('release');
    expect(released.events).toEqual(['select', 'selectend']);
    expect(released.hand).toMatchObject({ shape: 'relaxed', pinching: false });
    expect(miss(d.page[0].ray!, THING)).toBeLessThan(0.002);
    expect(miss(d.page[1].ray!, [-0.4, 0, -2])).toBeLessThan(0.002);
    expect(miss(d.page[2].ray!, [-0.4, 0, -2])).toBeLessThan(0.002);
  });

  it('drag with the eyes and a pinch: the ray starts where the eyes look and follows the hand', async () => {
    const d = await target('gaze-pinch', { features: [] });
    await d.run('look_eyes', { target: THING });
    const pressed = await d.run('press');
    expect(pressed.events).toEqual(['selectstart']);
    expect(d.session.inputSources.length).toBe(1);
    expect(miss(d.page[0].ray!, THING)).toBeLessThan(0.002);
    const grip = pressed.hand.grip.position;
    const moved = await d.run('reach', { target: [grip[0] - 0.1, grip[1] + 0.05, grip[2]] });
    expect(moved.hand.pinching).toBe(true);
    const released = await d.run('release');
    expect(released.events).toEqual(['select', 'selectend']);
    expect(d.session.inputSources.length).toBe(0);
    // The ray moved as the hand did: 10 cm to the left and 5 cm up, pointing the same way.
    const [start, select] = [d.page[0].ray!, d.page[1].ray!];
    expect(select.position[0] - start.position[0]).toBeCloseTo(-0.1, 2);
    expect(select.position[1] - start.position[1]).toBeCloseTo(0.05, 2);
    expect(v3.dot(select.forward, start.forward)).toBeGreaterThan(0.9999);
  });

  it('say so when the headset does not see the hand that pinched', async () => {
    const d = await target('hands');
    // The hand is by the side, and a shape does not move the arm.
    const unseen = await d.run('hand_shape', { shape: 'pinch' });
    expect(unseen.hand).toMatchObject({ shape: 'pinch', tracked: false, pinching: false });
    expect(unseen.events).toEqual([]);
    expect(unseen.note).toContain('The headset does not see the right hand');
    expect(unseen.note).toContain('rest_hand {"ready": true}');
    // Raised while pinched, it is seen to pinch.
    const raised = await d.run('rest_hand', { ready: true });
    expect(raised.events).toEqual(['selectstart']);
    expect(raised.hand).toMatchObject({ tracked: true, pinching: true });
    // Lowered while pinched, the page is told that the select is over.
    const lowered = await d.run('rest_hand');
    expect(lowered.events).toEqual(['select', 'selectend']);
    expect(lowered.hand).toMatchObject({ tracked: false, pinching: false });
  });
});

describe('hand_shape', () => {
  it('gives an empty hand each of the shapes', async () => {
    const d = await target('hands');
    await d.run('rest_hand', { ready: true });
    for (const shape of HAND_SHAPES) {
      const result = await d.run('hand_shape', { shape });
      expect(result.hand.shape).toBe(shape);
      expect(result.hand.pinching).toBe(shape === 'pinch');
      expect(result.elapsedMs).toBeGreaterThan(0);
    }
    const left = await d.run('hand_shape', { hand: 'left', shape: 'fist' });
    expect(left.hand.shape).toBe('fist');
    expect(d.headset.hands.state('right').shape).toBe('fist');
  });

  it('says what to change for a hand that holds a controller, and for a shape there is not', async () => {
    const d = await target('controllers');
    const sentence = await refusal(d.run('hand_shape', { shape: 'open' }));
    expect(sentence).toContain('holds a controller');
    expect(sentence).toContain('set_input {"input": "hands"}');
    expect(await refusal(d.run('hand_shape', { shape: 'wave' }))).toContain('shape');
    expect(await refusal(d.run('hand_shape'))).toContain('shape');
  });
});

describe('look_eyes', () => {
  it('turns the eyes by angles, to a point, and says when they stop short', async () => {
    const d = await target('gaze-pinch');
    const head = d.headset.wearer.kinematics.worldFromHead.q.slice();
    const angles = await d.run('look_eyes', { yaw: 20, pitch: -10 });
    expect(angles.eyes).toMatchObject({ yaw: 20, pitch: -10 });
    expect(angles.eyes!.direction[0]).toBeLessThan(0);
    expect(angles.eyes!.direction[1]).toBeLessThan(0);
    expect(angles.note).toBeUndefined();
    expect(angles.elapsedMs).toBeGreaterThan(0);
    // The head did not turn.
    expect([...d.headset.wearer.kinematics.worldFromHead.q]).toEqual([...head]);

    const at = await d.run('look_eyes', { target: THING });
    expect(miss({ position: at.eyes!.origin, forward: at.eyes!.direction }, THING)).toBeLessThan(
      0.002,
    );
    expect(at.note).toBeUndefined();

    const far = await d.run('look_eyes', { yaw: 70 });
    expect(far.eyes!.yaw).toBe(40);
    expect(far.note).toContain('40° to a side');
    const behind = await d.run('look_eyes', { target: [2, 0, 0.5] });
    expect(behind.note).toContain('short of the point');
    expect(behind.note).toContain('look_at');

    const ahead = await d.run('look_eyes', { yaw: 0, pitch: 0 });
    expect(ahead.eyes).toMatchObject({ yaw: 0, pitch: 0 });
    expect(ahead.eyes!.keptOn).toBeUndefined();
  });

  it('says what to change when it is not told where, or told twice', async () => {
    const d = await target('gaze-pinch');
    expect(await refusal(d.run('look_eyes'))).toContain('Say where the eyes are to look');
    expect(await refusal(d.run('look_eyes', { yaw: 5, target: THING }))).toContain(
      'one way to say where',
    );
    expect(await refusal(d.run('look_eyes', { pixel: [1, 1], target: THING }))).toContain(
      'not both',
    );
    expect(await refusal(d.run('look_eyes', { pixel: [1, 1] }))).toContain(
      'only a page in a browser',
    );
  });
});

describe('set_input', () => {
  it('changes the input while a session runs, and the page sees the sources change', async () => {
    const d = await target('controllers', { features: [] });
    const changes: string[] = [];
    d.session.addEventListener('inputsourceschange', (event) => {
      const e = event as unknown as { added: { profiles: string[] }[]; removed: unknown[] };
      changes.push(`+${e.added.length} -${e.removed.length} ${e.added[0]?.profiles[0] ?? ''}`);
    });
    const hands = (await d.run('set_input', { input: 'hands' })) as unknown as {
      input: string;
      hands: Record<string, HandResult>;
      note?: string;
    };
    expect(hands.input).toBe('hands');
    expect(hands.hands.right.holds).toBe('nothing');
    // The session began with controllers, so it has no joints to give.
    expect(hands.note).toContain('was not granted "hand-tracking"');
    expect(changes).toEqual(['+2 -2 generic-hand']);
    expect([...d.session.inputSources].map((source) => source.hand)).toEqual([null, null]);
    const click = await d.run('click', { target: THING });
    expect(click.events).toEqual(['selectstart', 'select', 'selectend']);

    const eyes = (await d.run('set_input', { input: 'gaze-pinch' })) as unknown as {
      input: string;
    };
    expect(eyes.input).toBe('gaze-pinch');
    expect(changes.at(-1)).toBe('+0 -2 ');
    expect(d.session.inputSources.length).toBe(0);

    const back = (await d.run('set_input', { input: 'controllers' })) as unknown as {
      input: string;
      hands: Record<string, HandResult>;
      note?: string;
    };
    expect(back.note).toBeUndefined();
    expect(back.hands.left.holds).toBe('controller');
    expect(d.session.inputSources.length).toBe(2);
    expect((await d.run('click', { button: 'squeeze' })).events).toEqual([
      'squeezestart',
      'squeeze',
      'squeezeend',
    ]);
  });

  it('cancels what is held when the input changes: selectend with no select', async () => {
    const d = await target('controllers', { features: [] });
    await d.run('press');
    await d.run('set_input', { input: 'hands' });
    expect(d.page.map((e) => e.type)).toEqual(['selectstart', 'selectend']);
    // And a pinch that is held when the controllers are picked up again.
    await d.run('rest_hand', { ready: true });
    expect((await d.run('press')).events).toEqual(['selectstart']);
    await d.run('set_input', { input: 'controllers' });
    expect(d.page.map((e) => e.type)).toEqual([
      'selectstart',
      'selectend',
      'selectstart',
      'selectend',
    ]);
    expect(d.headset.hands.state('right').buttons.trigger.pressed).toBe(false);
  });

  it('gives the joints to a session that was granted them', async () => {
    const d = await target('hands');
    expect([...d.session.inputSources].map((source) => source.hand?.size)).toEqual([25, 25]);
    const same = (await d.run('set_input', { input: 'gaze-pinch' })) as unknown as {
      note?: string;
    };
    expect(same.note).toBeUndefined();
    expect([...d.session.inputSources].map((source) => source.hand?.size)).toEqual([25, 25]);
    expect(await refusal(d.run('set_input', { input: 'wand' }))).toContain('input');
  });
});
