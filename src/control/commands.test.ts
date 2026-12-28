import { describe, expect, it } from 'vitest';
import { mixedRealityHeadset } from '../display/profile.js';
import { Headset } from '../headset/headset.js';
import { quat, v3 } from '../math/index.js';
import { createLivingRoom } from '../sim/room.js';
import { CommandError, commands, runCommand, type ControlTarget } from './commands.js';
import { validate } from './schema.js';

const DEG = Math.PI / 180;

/** A headset with a wearer who holds perfectly still, driven with no page. */
function target(): ControlTarget & { headset: Headset } {
  const headset = new Headset({
    profile: mixedRealityHeadset,
    world: createLivingRoom(1),
    seed: 1,
    wearer: { restlessness: 0 },
    hands: { restlessness: 0 },
  });
  return { headset, step: (ms) => headset.advance(Math.round(ms * 1e6)) };
}

function gaze(t: ControlTarget) {
  const head = t.headset.wearer.kinematics.worldFromHead;
  const [yaw, pitch] = quat.toYawPitchRoll(head.q);
  return {
    yaw: yaw / DEG,
    pitch: pitch / DEG,
    position: head.p,
    forward: quat.rotate(head.q, [0, 0, -1]),
  };
}

describe('the commands', () => {
  it('have names, descriptions and schemas that fit their own defaults', () => {
    const names = commands.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    for (const command of commands) {
      expect(command.name).toMatch(/^[a-z][a-z_]*$/);
      expect(command.summary.length).toBeGreaterThan(10);
      expect(command.params.type).toBe('object');
      expect(command.params.additionalProperties).toBe(false);
      for (const [name, property] of Object.entries(command.params.properties)) {
        expect(property.description, `${command.name}.${name}`).toBeTruthy();
        if ('default' in property && property.default !== undefined) {
          expect(validate(property, property.default, name)).toEqual([]);
        }
      }
    }
  });

  it('turn the head by the angle asked for, and return when it is there', async () => {
    const t = target();
    await runCommand(t, 'wait', { ms: 200 });
    const before = gaze(t);
    const result = (await runCommand(t, 'look', { yaw: 40, pitch: -10 })) as {
      elapsedMs: number;
      head: { yaw: number };
    };
    const after = gaze(t);
    expect(after.yaw - before.yaw).toBeCloseTo(40, 0);
    expect(after.pitch - before.pitch).toBeCloseTo(-10, 0);
    expect(result.elapsedMs).toBeGreaterThan(200);
    expect(result.elapsedMs).toBeLessThan(3000);
    // The head has stopped: a little later it is where it was.
    await runCommand(t, 'wait', { ms: 500 });
    expect(gaze(t).yaw).toBeCloseTo(after.yaw, 1);
  });

  it('look at a point', async () => {
    const t = target();
    const point = [1.2, 0.8, -0.5];
    await runCommand(t, 'look_at', { target: point, space: 'world' });
    const { position, forward } = gaze(t);
    const to = v3.normalize(v3.sub(point, position));
    expect(Math.acos(v3.dot(to, forward)) / DEG).toBeLessThan(1);
  });

  it('walk by a distance, the way the wearer faces', async () => {
    const t = target();
    await runCommand(t, 'look', { yaw: 90 });
    const before = { ...t.headset.wearer.stance };
    const result = (await runCommand(t, 'walk', { forward: 0.5 })) as { blocked: boolean };
    const after = t.headset.wearer.stance;
    // Facing −Z at yaw 0, a turn of 90° to the left faces −X.
    expect(after.x - before.x).toBeCloseTo(-0.5, 1);
    expect(after.z - before.z).toBeCloseTo(0, 1);
    expect(result.blocked).toBe(false);
  });

  it('say so when the wearer is stopped by a wall', async () => {
    const t = target();
    const result = (await runCommand(t, 'walk', { forward: 15 })) as {
      blocked: boolean;
      shortByMetres: number;
    };
    expect(result.blocked).toBe(true);
    expect(result.shortByMetres).toBeGreaterThan(5);
  });

  it('point a controller at a point and click', async () => {
    const t = target();
    const point = [0.3, 1.2, 0.2];
    const pressed: boolean[] = [];
    const inner = t.step;
    t.step = (ms, seen) => {
      inner(ms, seen);
      pressed.push(t.headset.hands.state('left').buttons.trigger.pressed);
    };
    await runCommand(t, 'click', { hand: 'left', target: point, space: 'world' });
    const state = t.headset.hands.state('left');
    const to = v3.normalize(v3.sub(point, state.worldFromRay.p));
    const along = quat.rotate(state.worldFromRay.q, [0, 0, -1]);
    expect(Math.acos(v3.dot(to, along)) / DEG).toBeLessThan(1);
    // Pressed on the way, and let go by the end.
    expect(pressed).toContain(true);
    expect(state.buttons.trigger.pressed).toBe(false);
  });

  it('hold a control until it is released', async () => {
    const t = target();
    const held = (await runCommand(t, 'press', { button: 'squeeze' })) as {
      hand: { pressed: string[] };
    };
    expect(held.hand.pressed).toEqual(['squeeze']);
    await runCommand(t, 'wait', { ms: 300 });
    expect(t.headset.hands.state('right').buttons.squeeze.pressed).toBe(true);
    const released = (await runCommand(t, 'release', { button: 'squeeze' })) as {
      hand: { pressed: string[] };
    };
    expect(released.hand.pressed).toEqual([]);
  });

  it('let exactly the time asked for pass', async () => {
    const t = target();
    const before = t.headset.nowNs;
    const result = await runCommand(t, 'wait', { ms: 1234.5 });
    expect(result).toEqual({ elapsedMs: 1234.5 });
    expect(t.headset.nowNs - before).toBe(1_234_500_000);
  });

  it('switch stages and set the frame time', async () => {
    const t = target();
    const result = (await runCommand(t, 'set_stages', { reprojection: false })) as {
      stages: Record<string, boolean>;
    };
    expect(result.stages.reprojection).toBe(false);
    expect(result.stages.prediction).toBe(true);
    expect(t.headset.switches.reprojection).toBe(false);
    await runCommand(t, 'set_app_frame_time', { ms: 30 });
    expect(t.headset.appRenderMs).toBe(30);
  });

  it('report the state as plain data', async () => {
    const t = target();
    await runCommand(t, 'wait', { ms: 1200 });
    const status = (await runCommand(t, 'status')) as Record<string, any>;
    expect(JSON.parse(JSON.stringify(status))).toEqual(status);
    expect(status.timeMs).toBe(1200);
    expect(status.session).toBeNull();
    expect(status.head.space).toBe('world');
    expect(status.head.position).toHaveLength(3);
    expect(status.hands.right.pressed).toEqual([]);
    expect(status.tracking.tracking).toBe(true);
    expect(status.stages.reprojection).toBe(true);
    expect(status.room.anchors.tableTop).toHaveLength(3);
  });

  it('measure registration at a point the wearer can see, wherever they look', async () => {
    const t = target();
    const probe = [...t.headset.probe];
    await runCommand(t, 'look_at', { target: probe, space: 'world' });
    await runCommand(t, 'wait', { ms: 1200 });
    const seen = (await runCommand(t, 'status')) as Record<string, any>;
    expect(seen.registration.meanArcmin).toBeLessThan(1);
    for (let i = 0; i < 3; i++) expect(seen.registration.measuredAt[i]).toBeCloseTo(probe[i], 2);
    // Turn right round: the point on the table is behind the wearer, and the wall they
    // now face is measured in its place.
    await runCommand(t, 'look', { yaw: 180 });
    await runCommand(t, 'wait', { ms: 1200 });
    const away = (await runCommand(t, 'status')) as Record<string, any>;
    expect(away.registration.meanArcmin).toBeLessThan(1);
    expect(away.registration.measuredAt[2]).toBeGreaterThan(away.head.position[2] + 0.5);
    // With a stage off, the error shows there too.
    await runCommand(t, 'set_stages', { videoReprojection: false });
    const shaken = (await runCommand(t, 'shake_head', {})) as Record<string, any>;
    expect(shaken.registration.meanArcmin).toBeGreaterThan(20);
  });

  it('refuse what does not fit, saying what to change', async () => {
    const t = target();
    await expect(runCommand(t, 'look', { yaw: 'left' })).rejects.toThrow(
      'look: yaw must be a number, but is a string.',
    );
    await expect(runCommand(t, 'look', { yaw: Infinity })).rejects.toThrow(CommandError);
    await expect(runCommand(t, 'point', { target: [1, 2] })).rejects.toThrow(
      'target must have exactly 3 items',
    );
    await expect(runCommand(t, 'fly', {})).rejects.toThrow('There is no command "fly"');
    await expect(runCommand(t, 'walk', {})).rejects.toThrow('Say how far to walk');
    await expect(runCommand(t, 'look_at', { target: [0, 0, -1], space: 'local' })).rejects.toThrow(
      'exists only while the page has an XR session',
    );
    // Nothing moved, and nothing is left half done.
    expect(t.headset.nowNs).toBe(0);
    const pose = t.headset.wearer.kinematics.worldFromHead;
    expect([...pose.p, ...pose.q].every(Number.isFinite)).toBe(true);
  });

  it('give the same run twice', async () => {
    const run = async () => {
      const t = target();
      await runCommand(t, 'look', { yaw: -25, pitch: 5 });
      await runCommand(t, 'walk', { forward: 0.4, right: 0.2 });
      await runCommand(t, 'click', { target: [0, 1, 0], space: 'world' });
      return JSON.stringify(await runCommand(t, 'status'));
    };
    expect(await run()).toBe(await run());
  });
});
