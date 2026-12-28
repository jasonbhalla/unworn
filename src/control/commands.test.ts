import { describe, expect, it } from 'vitest';
import { mixedRealityHeadset, virtualRealityHeadset } from '../display/profile.js';
import { Headset } from '../headset/headset.js';
import type { HeadsetRuntime } from '../headset/xr-runtime.js';
import { pose, quat, v3 } from '../math/index.js';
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

  it('look at a point exactly, after a short turn as after a long one', async () => {
    // The eyes sit in front of the pivot of the neck, so they move as the head turns: the head
    // must still end with the point in the middle of the view, however short the turn was.
    const t = target();
    const start = v3.clone(t.headset.wearer.kinematics.worldFromHead.p);
    const points = [
      [start[0] + 0.1, start[1] - 0.05, start[2] - 2], // 3 degrees away
      [start[0] - 0.1, start[1] - 0.9, start[2] - 1.9], // 25 degrees down
      [start[0] + 2, start[1] - 1.5, start[2] + 1], // behind and down
      [start[0] + 0.3, start[1] + 0.1, start[2] - 0.35], // near: the eyes' own movement matters most
    ];
    for (const point of points) {
      const result = (await runCommand(t, 'look_at', { target: point, space: 'world' })) as {
        target: { distance: number; offCentre: number };
        note?: string;
      };
      const { position, forward } = gaze(t);
      const to = v3.normalize(v3.sub(point, position));
      expect(Math.acos(Math.min(1, v3.dot(to, forward))) / DEG).toBeLessThan(0.1);
      expect(result.target.offCentre).toBeLessThan(0.1);
      expect(result.target.distance).toBeCloseTo(v3.distance(point, position), 2);
      expect(result.note).toBeUndefined();
    }
    // Straight down is further than a head tips: the result says how far off it ended.
    const down = (await runCommand(t, 'look_at', {
      target: [gaze(t).position[0], 0, gaze(t).position[2]],
      space: 'world',
    })) as { target: { offCentre: number }; note?: string };
    expect(down.target.offCentre).toBeGreaterThan(5);
    expect(down.note).toMatch(/does not tip that far/);
  });

  it('say what of the room is in the middle of the view, and describe the room', async () => {
    const t = target();
    const room = (await runCommand(t, 'room')) as {
      space: string;
      seenByWearer: boolean;
      anchors: Record<string, number[]>;
      surfaces: {
        name: string;
        center: number[];
        normal: number[];
        right: number[];
        up: number[];
      }[];
    };
    expect(JSON.parse(JSON.stringify(room))).toEqual(room);
    expect(room.space).toBe('world');
    expect(room.seenByWearer).toBe(true);
    const names = room.surfaces.map((surface) => surface.name);
    expect(names).toEqual(expect.arrayContaining(['floor', 'ceiling', 'table']));
    const table = room.surfaces.find((surface) => surface.name === 'table')!;
    expect(table.normal).toEqual([0, 1, 0]);
    expect(table.center[1]).toBeCloseTo(room.anchors.tableTop[1], 3);

    // Looking at a point of the table top: the gaze ends on the table, at that point.
    const onTable = [table.center[0] + 0.2, table.center[1], table.center[2] + 0.1];
    const looked = (await runCommand(t, 'look_at', { target: onTable, space: 'world' })) as {
      gaze: { surface?: string; point: number[]; distance: number };
      target: { distance: number };
    };
    expect(looked.gaze.surface).toBe('table');
    expect(v3.distance(looked.gaze.point, onTable)).toBeLessThan(0.01);
    expect(looked.gaze.distance).toBeCloseTo(looked.target.distance, 2);
    // The same is in the status.
    const status = (await runCommand(t, 'status')) as { gaze: typeof looked.gaze };
    expect(status.gaze).toEqual(looked.gaze);

    // At the floor beside the table.
    const floor = (await runCommand(t, 'look_at', {
      target: [gaze(t).position[0] - 0.9, 0, gaze(t).position[2] - 0.4],
      space: 'world',
    })) as typeof looked;
    expect(floor.gaze.surface).toBe('floor');
    expect(floor.gaze.point[1]).toBeCloseTo(0, 3);
  });

  it('say nothing of the gaze into a room the wearer does not see', async () => {
    const headset = new Headset({
      profile: virtualRealityHeadset,
      world: createLivingRoom(1),
      seed: 1,
      wearer: { restlessness: 0 },
      hands: { restlessness: 0 },
    });
    const t: ControlTarget = { headset, step: (ms) => headset.advance(Math.round(ms * 1e6)) };
    const looked = (await runCommand(t, 'look', { yaw: 20 })) as { gaze?: unknown };
    expect(looked.gaze).toBeUndefined();
    const status = (await runCommand(t, 'status')) as { gaze: unknown };
    expect(status.gaze).toBeNull();
    const room = (await runCommand(t, 'room')) as { seenByWearer: boolean };
    expect(room.seenByWearer).toBe(false);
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
      blockedBy?: string;
      note?: string;
    };
    expect(result.blocked).toBe(true);
    expect(result.shortByMetres).toBeGreaterThan(5);
    expect(result.blockedBy).toBeDefined();
    expect(result.note).toContain(`${result.blockedBy} is in the way`);
  });

  it('name the furniture that stopped a walk, and give its footprint with the room', async () => {
    const t = target();
    type Room = {
      floor: [number, number][];
      furniture: { name: string; corners: [number, number][] }[];
    };
    const room = (await runCommand(t, 'room')) as Room;
    expect(room.floor).toHaveLength(4);
    expect(room.furniture.map((thing) => thing.name)).toEqual(
      expect.arrayContaining(['the table', 'the sofa', 'the bookshelf', 'the desk']),
    );
    // Straight at the middle of the sofa, from wherever the wearer stands.
    const sofa = room.furniture.find((thing) => thing.name === 'the sofa')!;
    const middle = [0, 1].map((i) => sofa.corners.reduce((sum, c) => sum + c[i]!, 0) / 4);
    const result = (await runCommand(t, 'walk', { to: middle })) as {
      blocked: boolean;
      blockedBy?: string;
      note?: string;
      head: { position: number[] };
    };
    expect(result.blocked).toBe(true);
    expect(result.blockedBy).toBe('the sofa');
    expect(result.note).toContain('the sofa is in the way');
    // A walk that arrives says none of this.
    const free = (await runCommand(t, 'walk', { forward: -0.3 })) as Record<string, unknown>;
    expect(free.blocked).toBe(false);
    expect(free.blockedBy).toBeUndefined();
    expect(free.note).toBeUndefined();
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

  it("aim a controller through a pixel of the wearer's view, at whatever is seen there", async () => {
    const t = target();
    // What a page answers: the line of sight of the left eye through the pixel asked for. Here,
    // a line from the eye that goes down and to the left by an amount that grows with the pixel.
    const asked: number[][] = [];
    const picture = { width: 960, height: 1000, eye: 'left' as const };
    let origin = v3.vec3();
    let direction = v3.vec3();
    t.sightLine = ([x, y]) => {
      asked.push([x, y]);
      if (x >= picture.width || y >= picture.height) return { picture, line: null, shown: false };
      const head = t.headset.wearer.kinematics.worldFromHead;
      origin = pose.transformPoint(head, [-0.032, 0, 0]);
      direction = quat.rotate(head.q, v3.normalize([-x / 1000, -y / 1000, -1]));
      return { picture, line: { origin, direction }, shown: true };
    };
    const result = (await runCommand(t, 'point', { pixel: [200, 300] })) as Record<string, unknown>;
    expect(asked).toEqual([[200, 300]]);
    expect(result.pixel).toEqual([200, 300]);
    expect(result.picture).toEqual(picture);
    expect(result.note).toBeUndefined();
    // The ray lies on the line: a point a metre along it and one ten metres along it are on
    // the ray, so it meets what the eye sees there at any distance.
    const ray = t.headset.hands.state('right').worldFromRay;
    for (const distance of [1, 10]) {
      const local = pose.inverseTransformPoint(ray, v3.addScaled(origin, direction, distance));
      expect(local[2]).toBeLessThan(0);
      expect(Math.hypot(local[0], local[1])).toBeLessThan(1e-6);
    }

    // The same with a click, and with the other hand.
    const clicked = (await runCommand(t, 'click', { hand: 'left', pixel: [40, 500] })) as {
      pixel: number[];
    };
    expect(clicked.pixel).toEqual([40, 500]);
    const left = t.headset.hands.state('left').worldFromRay;
    const far = pose.inverseTransformPoint(left, v3.addScaled(origin, direction, 5));
    expect(Math.hypot(far[0], far[1])).toBeLessThan(1e-6);

    // A pixel that is not in the picture, a pixel together with a point, neither, and a headset
    // with no picture to count pixels in.
    const before = t.headset.nowNs;
    await expect(runCommand(t, 'click', { pixel: [960, 10] })).rejects.toThrow(
      "The pixel 960,10 is outside the picture of the wearer's view, which is 960 by 1000",
    );
    await expect(runCommand(t, 'point', { pixel: [1, 1], target: [0, 1, -1] })).rejects.toThrow(
      'Give "target" or "pixel", not both.',
    );
    await expect(runCommand(t, 'point', {})).rejects.toThrow('Give "target", a point, or "pixel"');
    delete t.sightLine;
    await expect(runCommand(t, 'point', { pixel: [1, 1] })).rejects.toThrow(
      'which only a page in a browser has',
    );
    expect(t.headset.nowNs).toBe(before);
  });

  it('say so when the wearer sees nothing at the pixel', async () => {
    const t = target();
    const picture = { width: 960, height: 1000, eye: 'left' as const };
    t.sightLine = () => {
      const head = t.headset.wearer.kinematics.worldFromHead;
      return {
        picture,
        line: { origin: head.p, direction: quat.rotate(head.q, [0, 0, -1]) },
        shown: false,
      };
    };
    const result = (await runCommand(t, 'click', { pixel: [3, 4] })) as { note: string };
    expect(result.note).toBe(
      'The wearer sees nothing at the pixel 3,4: it is in the black part of the picture, outside what the lens shows. The controller was aimed along that line all the same.',
    );
  });

  it("say where a point is in the picture of the wearer's view", async () => {
    const t = target();
    const picture = { width: 960, height: 1000, eye: 'left' as const };
    // What a page answers: a picture whose middle is straight ahead of the head, 500 pixels to
    // a tangent of one.
    const asked: number[][] = [];
    t.sightPixel = (world) => {
      asked.push([world[0], world[1], world[2]]);
      const head = t.headset.wearer.kinematics.worldFromHead;
      const p = pose.inverseTransformPoint(head, world);
      if (!(p[2] < 0)) return { picture, pixel: null, distance: 0, shown: false };
      const pixel: [number, number] = [
        Math.floor(480 + (500 * p[0]) / -p[2]),
        Math.floor(500 - (500 * p[1]) / -p[2]),
      ];
      const shown = pixel[0] >= 0 && pixel[0] < 960 && pixel[1] >= 0 && pixel[1] < 1000;
      return { picture, pixel, distance: v3.length(p), shown };
    };
    const head = t.headset.wearer.kinematics.worldFromHead;
    const ahead = Array.from(pose.transformPoint(head, [0.2, -0.1, -2]));
    const before = t.headset.nowNs;
    const seen = (await runCommand(t, 'locate', { target: ahead, space: 'world' })) as {
      pixel: number[];
      inView: boolean;
      distance: number;
      picture: unknown;
      note?: string;
    };
    expect(asked[0][0]).toBeCloseTo(ahead[0], 9);
    expect(seen.pixel).toEqual([530, 525]);
    expect(seen.inView).toBe(true);
    expect(seen.distance).toBeCloseTo(Math.hypot(0.2, 0.1, 2), 3);
    expect(seen.picture).toEqual(picture);
    expect(seen.note).toBeUndefined();
    // Nothing moved, and no time passed.
    expect(t.headset.nowNs).toBe(before);

    // A point out of view is given a pixel outside the picture; one behind the wearer, none.
    const aside = Array.from(pose.transformPoint(head, [3, 0, -1]));
    const out = (await runCommand(t, 'locate', { target: aside, space: 'world' })) as {
      pixel: number[];
      inView: boolean;
    };
    expect(out.pixel[0]).toBeGreaterThan(960);
    expect(out.inView).toBe(false);
    const behind = Array.from(pose.transformPoint(head, [0, 0, 2]));
    const none = (await runCommand(t, 'locate', { target: behind, space: 'world' })) as {
      pixel: null;
      inView: boolean;
      distance: number;
      note: string;
    };
    expect(none.pixel).toBeNull();
    expect(none.inView).toBe(false);
    expect(none.distance).toBeCloseTo(2, 3);
    expect(none.note).toContain('behind the wearer, 180° round');

    // "look_at" says where its target ended in the picture.
    const looked = (await runCommand(t, 'look_at', { target: aside, space: 'world' })) as {
      target: { pixel: number[]; offCentre: number };
      picture: unknown;
    };
    expect(looked.target.offCentre).toBeLessThan(1);
    expect(Math.abs(looked.target.pixel[0] - 480)).toBeLessThan(8);
    expect(looked.picture).toEqual(picture);

    // Without a picture there is no pixel to give.
    delete t.sightPixel;
    await expect(runCommand(t, 'locate', { target: ahead, space: 'world' })).rejects.toThrow(
      'which only a page in a browser has',
    );
    const blind = (await runCommand(t, 'look_at', { target: ahead, space: 'world' })) as {
      target: { pixel?: number[] };
      picture?: unknown;
    };
    expect(blind.target.pixel).toBeUndefined();
    expect(blind.picture).toBeUndefined();
  });

  it("say so when the line of sight is out of the arm's reach", async () => {
    const t = target();
    const picture = { width: 960, height: 1000, eye: 'left' as const };
    // A line that passes three metres above the wearer.
    t.sightLine = () => ({
      picture,
      line: { origin: [0, 4.6, 0], direction: [0, 0, -1] },
      shown: true,
    });
    const result = (await runCommand(t, 'point', { pixel: [1, 1] })) as { note: string };
    expect(result.note).toContain('could not bring the controller onto this line of sight');
  });

  it('say so when the point to aim at is behind the wearer', async () => {
    const t = target();
    const head = t.headset.wearer.kinematics.worldFromHead;
    const ahead = pose.transformPoint(head, [0.3, -0.4, -1.5]);
    const behind = pose.transformPoint(head, [0.3, -0.4, 1.5]);
    const fine = (await runCommand(t, 'point', { target: [...ahead], space: 'world' })) as {
      note?: string;
    };
    expect(fine.note).toBeUndefined();
    const odd = (await runCommand(t, 'click', { target: [...behind], space: 'world' })) as {
      note?: string;
    };
    expect(odd.note).toContain('The target is behind the wearer, 1');
    expect(odd.note).toContain('Aim with "pixel"');
  });

  it('take and give points in the space the page draws in, wherever the page has moved it', async () => {
    const t = target();
    const head = pose.clone(t.headset.wearer.kinematics.worldFromHead);
    // A session whose `local` space is the room turned a quarter to the left about a point,
    // and a page that draws in a floor space it has moved within that.
    const worldFromLocal = pose.pose([1, 1.6, 2], quat.fromYawPitchRoll(Math.PI / 2, 0, 0));
    const localFromSpace = pose.pose([0.5, -1.6, -1], quat.fromYawPitchRoll(-0.4, 0, 0));
    t.runtime = {
      sessionMode: 'immersive-vr',
      worldFromOrigin: worldFromLocal,
      originHeightAboveFloor: () => 1.6,
    } as unknown as HeadsetRuntime;
    t.appSpace = () => ({ type: 'local-floor', localFromSpace, moved: true });
    const worldFromSpace = pose.compose(worldFromLocal, localFromSpace);

    const status = (await runCommand(t, 'status', {})) as {
      session: { referenceSpace: string };
      head: { space: string; position: number[] };
    };
    expect(status.session.referenceSpace).toBe('local-floor, moved by the page');
    expect(status.head.space).toBe('local-floor, moved by the page');
    const expected = pose.inverseTransformPoint(worldFromSpace, head.p);
    for (let i = 0; i < 3; i++) expect(status.head.position[i]).toBeCloseTo(expected[i], 3);

    // A point given in that space is pointed at where it is in the room.
    const inSpace = pose.inverseTransformPoint(
      worldFromSpace,
      pose.transformPoint(head, [0.2, -0.3, -1.5]),
    );
    await runCommand(t, 'point', { target: [...inSpace] });
    const ray = t.headset.hands.state('right').worldFromRay;
    const local = pose.inverseTransformPoint(ray, pose.transformPoint(head, [0.2, -0.3, -1.5]));
    expect(local[2]).toBeLessThan(0);
    expect(Math.hypot(local[0], local[1])).toBeLessThan(0.01);

    // Before the page has drawn a frame, only the kind of space is known: the plain one is meant.
    t.appSpace = () => ({ type: 'local-floor' });
    const plain = (await runCommand(t, 'status', {})) as { head: { space: string } };
    expect(plain.head.space).toBe('local-floor');
  });

  it('say what the page was sent for a click', async () => {
    const t = target();
    // A page with no session is sent nothing.
    const given = [
      { type: 'selectstart', hand: 'left' },
      { type: 'select', hand: 'left' },
      { type: 'selectend', hand: 'left' },
      { type: 'squeezestart', hand: 'right' },
    ];
    let taken = 0;
    t.takeInputEvents = () => (taken++ % 2 === 0 ? [] : given);
    const none = (await runCommand(t, 'click', { hand: 'left' })) as Record<string, unknown>;
    expect(none.events).toEqual([]);
    expect(none.note).toBe('No XR session is running: the page was sent no events.');

    // With a session: the events of the hand that clicked, in order.
    t.runtime = {
      sessionMode: 'immersive-vr',
      worldFromOrigin: pose.identity(),
      originHeightAboveFloor: () => 0,
    } as unknown as HeadsetRuntime;
    const some = (await runCommand(t, 'click', { hand: 'left' })) as Record<string, unknown>;
    expect(some.events).toEqual(['selectstart', 'select', 'selectend']);
    expect(some.note).toBeUndefined();
    const other = (await runCommand(t, 'press', { hand: 'right', button: 'squeeze' })) as {
      events: string[];
    };
    expect(other.events).toEqual(['squeezestart']);

    // A headset driven with no page says nothing about events.
    delete t.takeInputEvents;
    const plain = (await runCommand(t, 'click', {})) as Record<string, unknown>;
    expect('events' in plain).toBe(false);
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
    await expect(runCommand(t, 'click', { pixel: [1, 2, 3] })).rejects.toThrow(
      'pixel must have exactly 2 items',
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
