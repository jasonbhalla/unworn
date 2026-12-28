/**
 * Hands as input, end to end in a real browser: WebXR pages with nothing of
 * Unworn in them are opened on a simulated headset whose input is controllers,
 * tracked hands, or the eyes and a pinch, and are driven with the commands.
 *
 * Needs Chrome, Chromium or Edge, and the built files (`npm run test:browser`
 * builds them first).
 */

import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HeadsetPage } from './page.js';
import { decodePng, isRed, share } from './testing/png.js';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const bundle = readFileSync(here('../dist/unworn.js'), 'utf8');
const cli = here('../dist/cli.mjs');
const pages: Record<string, Buffer> = {
  '/hands.html': readFileSync(here('./testing/hands.html')),
  '/three.html': readFileSync(here('./testing/hands-three.html')),
};
// three.js as this repository has it installed, for the page that uses it.
const three = here('../node_modules/three/');

let server: Server;
let base: string;

beforeAll(async () => {
  server = createServer((request, response) => {
    const path = (request.url ?? '').split('?')[0];
    if (pages[path]) {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(pages[path]);
      return;
    }
    if (path.startsWith('/three/') && path.endsWith('.js')) {
      const file = normalize(three + path.slice('/three/'.length));
      if (
        file.startsWith(three) &&
        !file.includes(`${sep}..`) &&
        existsSync(file) &&
        statSync(file).isFile()
      ) {
        response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
        response.end(readFileSync(file));
        return;
      }
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

// A quarter of the device's size for the app's frames, as in the other browser tests.
const SCALE = 0.25;
type Input = 'controllers' | 'hands' | 'gaze-pinch';
const open = (
  path: string,
  input: Input | undefined,
  device: 'virtual-reality' | 'mixed-reality' = 'virtual-reality',
) =>
  HeadsetPage.open({
    url: base + path,
    bundle,
    renderScale: SCALE,
    device,
    ...(input ? { input } : {}),
  });

/** The 25 joints of the WebXR Hand Input Module, in its order. */
const JOINTS = [
  'wrist',
  'thumb-metacarpal',
  'thumb-phalanx-proximal',
  'thumb-phalanx-distal',
  'thumb-tip',
  ...['index', 'middle', 'ring', 'pinky'].flatMap((finger) =>
    ['metacarpal', 'phalanx-proximal', 'phalanx-intermediate', 'phalanx-distal', 'tip'].map(
      (part) => `${finger}-finger-${part}`,
    ),
  ),
];

/** The red cube of the plain page (half a metre across), and the red block of the three.js one. */
const RED = [0, 1.6, -1.5];
/** How near a hand's ray comes to what it was aimed at, degrees: the wearer's hand is not still. */
const AIM = 1.5;

interface Ray {
  position: number[];
  forward: number[];
  down: number[];
}
interface Source {
  mode: string;
  hand: string;
  profiles: string[];
  hasHand: boolean;
  hasGrip: boolean;
  gamepad: {
    mapping: string;
    buttons: { value: number; pressed: boolean }[];
    axes: number[];
  } | null;
  object: number;
  ray: Ray | null;
  grip: Ray | null;
}
interface Event {
  seq: number;
  type: string;
  mode: string;
  hand: string;
  object: number;
  listed: boolean;
  ray: Ray | null;
  grip: Ray | null;
}
interface Change {
  seq: number;
  added: Source[];
  removed: Source[];
  listed: string[];
}
interface Hand {
  size: number;
  names: string[];
  jointNames: string[];
  byName: boolean;
  poses: Ray[] | null;
  some: boolean;
  radii: (number | null)[];
  posesFilled: boolean;
  filled: number[][] | null;
  radiiFilled: boolean;
  filledRadii: (number | null)[];
}

const distance = (a: number[], b: number[]) => Math.hypot(...a.map((v, i) => v - b[i]));
/** How far a ray passes from a point, m; and the angle between the ray and the way to the point, degrees. */
function miss(origin: number[], direction: number[], point: number[]) {
  const to = point.map((v, i) => v - origin[i]);
  const along = to.reduce((sum, v, i) => sum + v * direction[i], 0);
  const beside = Math.hypot(...to.map((v, i) => v - along * direction[i]));
  return { along, beside, degrees: (Math.atan2(beside, along) * 180) / Math.PI };
}

/** The middle of what is red in a picture of the wearer's view. */
async function redPixel(page: HeadsetPage): Promise<number[]> {
  const picture = decodePng((await page.screenshot({ view: 'wearer', width: 480 })).data);
  let count = 0,
    sumX = 0,
    sumY = 0;
  for (let y = 0; y < picture.height; y++) {
    for (let x = 0; x < picture.width; x++) {
      const i = 4 * (y * picture.width + x);
      if (isRed(picture.data[i], picture.data[i + 1], picture.data[i + 2])) {
        count++;
        sumX += x;
        sumY += y;
      }
    }
  }
  expect(count).toBeGreaterThan(100);
  return [Math.round(sumX / count), Math.round(sumY / count)];
}

const isYellow = (r: number, g: number, b: number) => r > 200 && g > 200 && b < 80;
const read = async <T>(page: HeadsetPage, expression: string) =>
  JSON.parse((await page.evaluate(`JSON.stringify(${expression})`)) as string) as T;
const command = async (page: HeadsetPage, name: string, args: Record<string, unknown> = {}) =>
  (await page.command(name, args)) as Record<string, any>;

describe('a page that uses hands, on a headset whose input is hands', () => {
  let page: HeadsetPage;
  beforeAll(async () => {
    page = await open('/hands.html', 'hands');
  });
  afterAll(() => page.close());

  it('is granted hand tracking, and has both hands as input sources from the start', async () => {
    await page.enterXR({ mode: 'immersive-vr' });
    expect(await read<string[]>(page, 'app.features')).toContain('hand-tracking');
    await command(page, 'wait', { ms: 100 });
    const status = await command(page, 'status');
    expect(status.input).toBe('hands');
    expect(status.hands.right).toMatchObject({
      holds: 'nothing',
      shape: 'relaxed',
      tracked: false,
    });

    const sources = await read<Source[]>(page, 'app.sources');
    expect(sources.map((s) => [s.mode, s.hand])).toEqual([
      ['tracked-pointer', 'left'],
      ['tracked-pointer', 'right'],
    ]);
    for (const source of sources) {
      expect(source.profiles).toEqual(['generic-hand', 'generic-hand-select']);
      expect(source.hasHand).toBe(true);
      expect(source.hasGrip).toBe(true);
      expect(source.gamepad!.mapping).toBe('xr-standard');
      expect(source.gamepad!.buttons).toEqual([{ value: 0, pressed: false }]);
      expect(source.gamepad!.axes).toEqual([]);
      // The hands hang by the wearer's sides, where the headset's cameras do not look.
      expect(source.ray).toBeNull();
      expect(source.grip).toBeNull();
    }
    const changes = await read<Change[]>(page, 'app.changes');
    expect(changes).toHaveLength(1);
    expect(changes[0].added).toHaveLength(2);
  });

  it('reads all 25 joints of a hand that the headset sees, in each of the three ways', async () => {
    const raised = await command(page, 'rest_hand', { ready: true });
    expect(raised.hand.tracked).toBe(true);
    const hands = await read<Record<string, Hand>>(page, 'app.hands');
    const right = hands.right;
    expect(right.size).toBe(25);
    expect(right.names).toEqual(JOINTS);
    expect(right.jointNames).toEqual(JOINTS);
    expect(right.byName).toBe(true);

    // getJointPose: a pose and a radius for every joint.
    expect(right.poses).toHaveLength(25);
    for (const radius of right.radii) {
      expect(radius).toBeGreaterThan(0.004);
      expect(radius).toBeLessThan(0.03);
    }
    // fillPoses and fillJointRadii: the same numbers, written into the page's arrays.
    expect(right.posesFilled).toBe(true);
    expect(right.radiiFilled).toBe(true);
    right.poses!.forEach((joint, i) => {
      expect(distance(joint.position, right.filled![i])).toBeLessThan(1e-6);
      expect(right.filledRadii[i]).toBeCloseTo(right.radii[i]!, 6);
    });

    // A hand: 15 to 21 cm from the wrist to the tip of the middle finger, in front of the head
    // and below it, with −Z of each joint along its bone and −Y of the wrist out of the palm.
    const at = (name: string) => right.poses![JOINTS.indexOf(name)];
    const head = await read<number[]>(page, 'app.head');
    const length = distance(at('wrist').position, at('middle-finger-tip').position);
    expect(length).toBeGreaterThan(0.15);
    expect(length).toBeLessThan(0.21);
    expect(at('wrist').position[2]).toBeLessThan(head[2] - 0.2);
    expect(at('wrist').position[1]).toBeLessThan(head[1]);
    const bone = at('index-finger-phalanx-intermediate').position.map(
      (v, i) => v - at('index-finger-phalanx-proximal').position[i],
    );
    const along = miss(
      at('index-finger-phalanx-proximal').position,
      at('index-finger-phalanx-proximal').forward,
      at('index-finger-phalanx-intermediate').position,
    );
    expect(Math.hypot(...bone)).toBeGreaterThan(0.03);
    expect(along.degrees).toBeLessThan(0.1);
    // Held up with the palm facing down and a little inwards.
    expect(at('wrist').down[1]).toBeLessThan(-0.7);

    // The source's ray starts at the knuckle of the index finger; its grip is in the palm.
    const sources = await read<Source[]>(page, 'app.sources');
    expect(
      distance(sources[1].ray!.position, at('index-finger-phalanx-proximal').position),
    ).toBeLessThan(1e-6);
    expect(distance(sources[1].grip!.position, at('wrist').position)).toBeLessThan(0.08);

    // The left hand still hangs down: its joints have no poses, by any of the three ways.
    expect(hands.left.size).toBe(25);
    expect(hands.left.poses).toBeNull();
    expect(hands.left.some).toBe(false);
    expect(hands.left.posesFilled).toBe(false);
    expect(hands.left.radiiFilled).toBe(false);
    expect(sources[0].ray).toBeNull();
  });

  it("shows the hand in the app's own picture where the wearer holds it", async () => {
    // The page draws a yellow cube at each joint it is given.
    const seen = decodePng((await page.screenshot({ view: 'app' })).data);
    expect(share(seen, isYellow)).toBeGreaterThan(0.0005);
    await command(page, 'rest_hand');
    const gone = decodePng((await page.screenshot({ view: 'app' })).data);
    expect(share(gone, isYellow)).toBe(0);
  });

  it('gets selectstart, select and selectend from a pinch, with the ray where the hand points', async () => {
    const before = (await read<Event[]>(page, 'app.events')).length;
    const result = await command(page, 'click', { target: RED });
    expect(result.events).toEqual(['selectstart', 'select', 'selectend']);
    expect(result.note).toBeUndefined();
    expect(result.hand).toMatchObject({ holds: 'nothing', tracked: true, pinching: false });

    const events = (await read<Event[]>(page, 'app.events')).slice(before);
    expect(events.map((e) => e.type)).toEqual(['selectstart', 'select', 'selectend']);
    const sources = await read<Source[]>(page, 'app.sources');
    for (const event of events) {
      expect(event.mode).toBe('tracked-pointer');
      expect(event.hand).toBe('right');
      // The same input source as before the pinch and after it.
      expect(event.object).toBe(sources[1].object);
      expect(event.listed).toBe(true);
      const ray = miss(event.ray!.position, event.ray!.forward, RED);
      expect(ray.degrees).toBeLessThan(AIM);
      expect(event.grip).not.toBeNull();
    }
    // No source came or went for it.
    expect(await read<Change[]>(page, 'app.changes')).toHaveLength(1);
    // The pinch is the one button of the hand's gamepad, and it is let go again.
    expect(sources[1].gamepad!.buttons[0].pressed).toBe(false);
  });

  it("is clicked at a pixel of the picture of the wearer's view", async () => {
    await command(page, 'rest_hand');
    const pixel = await redPixel(page);
    const before = (await read<Event[]>(page, 'app.events')).length;
    const result = await command(page, 'click', { pixel });
    expect(result.events).toEqual(['selectstart', 'select', 'selectend']);
    expect(result.note).toBeUndefined();
    expect(result.picture.width).toBe(480);
    const events = (await read<Event[]>(page, 'app.events')).slice(before);
    expect(events).toHaveLength(3);
    for (const event of events) {
      const ray = miss(event.ray!.position, event.ray!.forward, RED);
      expect(ray.along).toBeGreaterThan(0.5);
      expect(ray.beside).toBeLessThan(0.08);
    }
  });

  it('holds a pinch while the hand moves, and lets go where it is told', async () => {
    await command(page, 'point', { target: RED });
    const before = (await read<Event[]>(page, 'app.events')).length;
    const pressed = await command(page, 'press');
    expect(pressed.events).toEqual(['selectstart']);
    expect(pressed.hand).toMatchObject({ shape: 'pinch', pinching: true });
    expect((await read<Source[]>(page, 'app.sources'))[1].gamepad!.buttons[0]).toEqual({
      value: 1,
      pressed: true,
    });
    const elsewhere = [0.6, 1.2, -1.5];
    await command(page, 'point', { target: elsewhere });
    const released = await command(page, 'release');
    expect(released.events).toEqual(['select', 'selectend']);
    const events = (await read<Event[]>(page, 'app.events')).slice(before);
    expect(miss(events[0].ray!.position, events[0].ray!.forward, RED).degrees).toBeLessThan(AIM);
    expect(miss(events[1].ray!.position, events[1].ray!.forward, elsewhere).degrees).toBeLessThan(
      AIM,
    );
  });

  it('loses a hand that leaves what the cameras see, and has it back when it returns', async () => {
    // The hand stays at a place in front of the wearer; the head turns up, away from it.
    const head = await read<number[]>(page, 'app.head');
    const placed = await command(page, 'reach', {
      target: [head[0] + 0.1, head[1] - 0.2, head[2] - 0.4],
    });
    expect(placed.hand.tracked).toBe(true);
    const object = (await read<Source[]>(page, 'app.sources'))[1].object;
    expect((await read<Record<string, Hand>>(page, 'app.hands')).right.poses).toHaveLength(25);

    await command(page, 'look', { pitch: 55 });
    expect((await command(page, 'status')).hands.right.tracked).toBe(false);
    let sources = await read<Source[]>(page, 'app.sources');
    // The source is still there, and is the same object: it has no poses.
    expect(sources).toHaveLength(2);
    expect(sources[1].object).toBe(object);
    expect(sources[1].ray).toBeNull();
    expect(sources[1].grip).toBeNull();
    let hand = (await read<Record<string, Hand>>(page, 'app.hands')).right;
    expect(hand.size).toBe(25);
    expect(hand.poses).toBeNull();
    expect(hand.some).toBe(false);
    expect(hand.posesFilled).toBe(false);
    // A pinch that the headset does not see sends the page nothing, and the result says why.
    const unseen = await command(page, 'hand_shape', { shape: 'pinch' });
    expect(unseen.events).toEqual([]);
    expect(unseen.note).toContain('The headset does not see the right hand');
    await command(page, 'hand_shape', { shape: 'relaxed' });

    await command(page, 'look', { pitch: -55 });
    expect((await command(page, 'status')).hands.right.tracked).toBe(true);
    sources = await read<Source[]>(page, 'app.sources');
    expect(sources[1].object).toBe(object);
    expect(sources[1].ray).not.toBeNull();
    hand = (await read<Record<string, Hand>>(page, 'app.hands')).right;
    expect(hand.poses).toHaveLength(25);
    expect(hand.posesFilled).toBe(true);
    // In all of it, no input source was added or removed.
    expect(await read<Change[]>(page, 'app.changes')).toHaveLength(1);
  });

  it('says what to change when asked for a thumbstick', async () => {
    await expect(page.command('thumbstick', { x: 1, y: 0 })).rejects.toThrow(
      'The device\'s input is "hands": the hands hold no controllers, so there is no thumbstick.',
    );
  });
});

describe('a page on a headset whose input is the eyes and a pinch', () => {
  let page: HeadsetPage;
  beforeAll(async () => {
    // The page does not ask for hand tracking: it gets what a pinch gives and nothing else.
    page = await open('/hands.html?joints=no', 'gaze-pinch');
  });
  afterAll(() => page.close());

  it('has no input source at all until there is a pinch', async () => {
    await page.enterXR({ mode: 'immersive-vr' });
    await command(page, 'rest_hand', { ready: true });
    await command(page, 'wait', { ms: 300 });
    expect(await read<Source[]>(page, 'app.sources')).toEqual([]);
    expect(await read<Change[]>(page, 'app.changes')).toEqual([]);
    expect(await read<Event[]>(page, 'app.events')).toEqual([]);
    const status = await command(page, 'status');
    expect(status.input).toBe('gaze-pinch');
    expect(status.eyes).toMatchObject({ yaw: 0, pitch: 0 });
  });

  it('gets a transient pointer for as long as a pinch lasts, with the ray through what the eyes look at', async () => {
    const result = await command(page, 'click', { target: RED });
    expect(result.events).toEqual(['selectstart', 'select', 'selectend']);
    expect(result.note).toBeUndefined();
    expect(miss(result.eyes.origin, result.eyes.direction, RED).degrees).toBeLessThan(0.1);

    // In order: the source is added, selectstart, select, selectend, the source is removed.
    const changes = await read<Change[]>(page, 'app.changes');
    const events = await read<Event[]>(page, 'app.events');
    const story = [
      ...changes.map((c) => ({
        seq: c.seq,
        what: `added ${c.added.length} removed ${c.removed.length}`,
      })),
      ...events.map((e) => ({ seq: e.seq, what: e.type })),
    ]
      .sort((a, b) => a.seq - b.seq)
      .map((entry) => entry.what);
    expect(story).toEqual([
      'added 1 removed 0',
      'selectstart',
      'select',
      'selectend',
      'added 0 removed 1',
    ]);
    const added = changes[0].added[0];
    expect(added).toMatchObject({
      mode: 'transient-pointer',
      hand: 'right',
      profiles: [],
      hasHand: false,
      hasGrip: true,
      gamepad: null,
    });
    expect(changes[0].listed).toEqual(['transient-pointer']);
    expect(changes[1].removed[0].object).toBe(added.object);
    expect(changes[1].listed).toEqual([]);

    const head = await read<number[]>(page, 'app.head');
    for (const event of events) {
      expect(event.mode).toBe('transient-pointer');
      expect(event.object).toBe(added.object);
      expect(event.listed).toBe(true);
      // The ray starts between the eyes and passes through the cube that the eyes looked at.
      expect(distance(event.ray!.position, head)).toBeLessThan(0.03);
      expect(miss(event.ray!.position, event.ray!.forward, RED).degrees).toBeLessThan(1);
      // The grip is at the pinching fingers: in front of the head, at arm's length or less.
      const reach = distance(event.grip!.position, head);
      expect(reach).toBeGreaterThan(0.25);
      expect(reach).toBeLessThan(0.7);
    }
    expect(await read<Source[]>(page, 'app.sources')).toEqual([]);
  });

  it("is clicked at a pixel of the picture of the wearer's view", async () => {
    await command(page, 'look_eyes', { yaw: 0, pitch: 0 });
    const pixel = await redPixel(page);
    const before = (await read<Event[]>(page, 'app.events')).length;
    const result = await command(page, 'click', { pixel });
    expect(result.events).toEqual(['selectstart', 'select', 'selectend']);
    // This device shows nothing of the room, so the distance of the thing is taken to be 2 m.
    expect(result.sight).toEqual({ distance: 2, from: 'assumed' });
    const events = (await read<Event[]>(page, 'app.events')).slice(before);
    expect(events.map((e) => e.mode)).toEqual([
      'transient-pointer',
      'transient-pointer',
      'transient-pointer',
    ]);
    for (const event of events) {
      const ray = miss(event.ray!.position, event.ray!.forward, RED);
      expect(ray.along).toBeGreaterThan(0.5);
      expect(ray.beside).toBeLessThan(0.08);
    }
  });

  it('moves the ray of a held pinch with the hand, not with the eyes', async () => {
    await command(page, 'look_eyes', { target: RED });
    const before = (await read<Event[]>(page, 'app.events')).length;
    const pressed = await command(page, 'press');
    expect(pressed.events).toEqual(['selectstart']);
    const held = (await read<Source[]>(page, 'app.sources'))[0];
    expect(held.mode).toBe('transient-pointer');
    // The eyes look away: the ray stays.
    await command(page, 'look_eyes', { yaw: -25, pitch: 10 });
    const after = (await read<Source[]>(page, 'app.sources'))[0];
    expect(after.object).toBe(held.object);
    // (It is fixed in the grip of a hand that is not perfectly still.)
    expect(distance(after.ray!.position, held.ray!.position)).toBeLessThan(0.01);
    expect(distance(after.ray!.forward, held.ray!.forward)).toBeLessThan(0.02);
    // The hand moves 10 cm to the left: the ray moves 10 cm to the left.
    const grip = pressed.hand.grip.position as number[];
    await command(page, 'reach', { target: [grip[0] - 0.1, grip[1], grip[2]] });
    const moved = (await read<Source[]>(page, 'app.sources'))[0];
    expect(moved.ray!.position[0] - held.ray!.position[0]).toBeCloseTo(-0.1, 2);
    expect(moved.grip!.position[0] - held.grip!.position[0]).toBeCloseTo(-0.1, 2);
    expect(distance(moved.ray!.forward, held.ray!.forward)).toBeLessThan(0.02);
    const released = await command(page, 'release');
    expect(released.events).toEqual(['select', 'selectend']);
    expect((await read<Event[]>(page, 'app.events')).slice(before).map((e) => e.type)).toEqual([
      'selectstart',
      'select',
      'selectend',
    ]);
    expect(await read<Source[]>(page, 'app.sources')).toEqual([]);
  });
});

describe('a page that asks for hand tracking, with the eyes and a pinch as input', () => {
  let page: HeadsetPage;
  beforeAll(async () => {
    page = await open('/hands.html', 'gaze-pinch', 'mixed-reality');
  });
  afterAll(() => page.close());

  it('has the two hands first, for their poses only, and the pinch after them', async () => {
    await page.enterXR({ mode: 'immersive-ar' });
    expect(await read<string[]>(page, 'app.features')).toContain('hand-tracking');
    await command(page, 'rest_hand', { ready: true });
    let sources = await read<Source[]>(page, 'app.sources');
    expect(sources.map((s) => [s.mode, s.hand, s.hasHand])).toEqual([
      ['tracked-pointer', 'left', true],
      ['tracked-pointer', 'right', true],
    ]);
    expect(sources.map((s) => s.gamepad)).toEqual([null, null]);
    expect((await read<Record<string, Hand>>(page, 'app.hands')).right.poses).toHaveLength(25);

    // On this device the wearer sees the room: a pixel is looked at on the room behind it.
    const pixel = await redPixel(page);
    const result = await command(page, 'click', { pixel });
    expect(result.events).toEqual(['selectstart', 'select', 'selectend']);
    expect(result.sight.from).toBe('room');
    const events = await read<Event[]>(page, 'app.events');
    expect(events.map((e) => [e.type, e.mode])).toEqual([
      ['selectstart', 'transient-pointer'],
      ['select', 'transient-pointer'],
      ['selectend', 'transient-pointer'],
    ]);
    for (const event of events) {
      expect(miss(event.ray!.position, event.ray!.forward, RED).beside).toBeLessThan(0.08);
    }
    const changes = await read<Change[]>(page, 'app.changes');
    expect(changes.map((c) => c.listed)).toEqual([
      ['tracked-pointer', 'tracked-pointer'],
      ['tracked-pointer', 'tracked-pointer', 'transient-pointer'],
      ['tracked-pointer', 'tracked-pointer'],
    ]);
    sources = await read<Source[]>(page, 'app.sources');
    expect(sources).toHaveLength(2);
  });
});

describe('the same page on a headset with controllers', () => {
  let page: HeadsetPage;
  beforeAll(async () => {
    page = await open('/hands.html', undefined);
  });
  afterAll(() => page.close());

  it('is not granted hand tracking, and is clicked with the trigger', async () => {
    await page.enterXR({ mode: 'immersive-vr' });
    expect(await read<string[]>(page, 'app.features')).not.toContain('hand-tracking');
    const status = await command(page, 'status');
    expect(status.input).toBe('controllers');
    expect(status.hands.right).toMatchObject({ holds: 'controller', tracked: true });
    const sources = await read<Source[]>(page, 'app.sources');
    expect(sources.map((s) => s.hasHand)).toEqual([false, false]);
    expect(sources[0].gamepad!.buttons.length).toBeGreaterThanOrEqual(4);

    const byTarget = await command(page, 'click', { target: RED });
    expect(byTarget.events).toEqual(['selectstart', 'select', 'selectend']);
    await command(page, 'rest_hand', { ready: true });
    const byPixel = await command(page, 'click', { pixel: await redPixel(page) });
    expect(byPixel.events).toEqual(['selectstart', 'select', 'selectend']);
    const events = await read<Event[]>(page, 'app.events');
    expect(events).toHaveLength(6);
    for (const event of events) {
      expect(event.mode).toBe('tracked-pointer');
      expect(miss(event.ray!.position, event.ray!.forward, RED).beside).toBeLessThan(0.08);
    }
  });

  it('changes its input while the session runs', async () => {
    const before = (await read<Change[]>(page, 'app.changes')).length;
    const changed = await command(page, 'set_input', { input: 'hands' });
    expect(changed.input).toBe('hands');
    expect(changed.hands.right.holds).toBe('nothing');
    // The session began with controllers: it was not granted the joints.
    expect(changed.note).toContain('was not granted "hand-tracking"');
    const changes = (await read<Change[]>(page, 'app.changes')).slice(before);
    expect(changes).toHaveLength(1);
    expect(changes[0].removed.map((s) => s.profiles.includes('generic-hand'))).toEqual([
      false,
      false,
    ]);
    expect(changes[0].added.map((s) => [s.profiles[0], s.hasHand])).toEqual([
      ['generic-hand', false],
      ['generic-hand', false],
    ]);
    const events = (await read<Event[]>(page, 'app.events')).length;
    const click = await command(page, 'click', { target: RED });
    expect(click.events).toEqual(['selectstart', 'select', 'selectend']);
    expect((await read<Event[]>(page, 'app.events')).slice(events).map((e) => e.type)).toEqual([
      'selectstart',
      'select',
      'selectend',
    ]);
    expect((await command(page, 'set_input', { input: 'controllers' })).hands.right.holds).toBe(
      'controller',
    );
  });
});

interface ThreeState {
  frames: number;
  controllers: { visible: boolean; mode?: string }[];
  hands: {
    visible: boolean;
    joints: number;
    jointsVisible: number;
    radii: number;
    indexTip: number[] | null;
    spheres: number | null;
    model: string | null;
  }[];
}
interface ThreeEvent {
  type: string;
  index: number;
  mode?: string;
  hand?: string;
  hasHand?: boolean;
  origin?: number[];
  direction?: number[];
}

describe('three.js, with its own hand models', () => {
  it('draws both hands from the joints, and hears a pinch as select and as its own pinchstart', async () => {
    const page = await open('/three.html', 'hands');
    try {
      await page.enterXR();
      await command(page, 'rest_hand', { hand: 'left', ready: true });
      await command(page, 'rest_hand', { hand: 'right', ready: true });
      let state = await read<ThreeState>(page, 'app.read()');
      expect(state.frames).toBeGreaterThan(10);
      for (const hand of state.hands) {
        // XRHandModelFactory's spheres: one for each of the 25 joints, with the radius given.
        expect(hand).toMatchObject({
          visible: true,
          joints: 25,
          jointsVisible: 25,
          radii: 25,
          spheres: 25,
          model: 'XRHandPrimitiveModel',
        });
      }
      const connected = (await read<ThreeEvent[]>(page, 'app.events')).filter(
        (e) => e.type === 'connected',
      );
      expect(connected).toEqual([
        { type: 'connected', index: 0, mode: 'tracked-pointer', hand: 'left', hasHand: true },
        { type: 'connected', index: 1, mode: 'tracked-pointer', hand: 'right', hasHand: true },
      ]);
      // The joints are where the simulator has the hand: the tip of the right index finger is
      // in front of the head and to the right.
      expect(state.hands[1].indexTip![0]).toBeGreaterThan(state.hands[0].indexTip![0]);

      const before = (await read<ThreeEvent[]>(page, 'app.events')).length;
      const result = await command(page, 'click', { target: RED });
      expect(result.events).toEqual(['selectstart', 'select', 'selectend']);
      const events = (await read<ThreeEvent[]>(page, 'app.events')).slice(before);
      // three.js tells the app twice, from two sources: the session's select events, on the
      // controller, and its own reading of the distance between thumb tip and index fingertip,
      // on the hand.
      expect(
        events.filter((e) => e.type.startsWith('select')).map((e) => [e.type, e.index]),
      ).toEqual([
        ['selectstart', 1],
        ['select', 1],
        ['selectend', 1],
      ]);
      expect(events.filter((e) => e.type.startsWith('pinch'))).toEqual([
        { type: 'pinchstart', index: 1, hand: 'right' },
        { type: 'pinchend', index: 1, hand: 'right' },
      ]);
      for (const event of events.filter((e) => e.type.startsWith('select'))) {
        expect(miss(event.origin!, event.direction!, RED).degrees).toBeLessThan(AIM);
      }

      // A hand out of the cameras' view: three.js draws no sphere for it.
      await command(page, 'rest_hand', { hand: 'left' });
      state = await read<ThreeState>(page, 'app.read()');
      expect(state.hands[0]).toMatchObject({ jointsVisible: 0, spheres: 0 });
      expect(state.hands[1]).toMatchObject({ jointsVisible: 25, spheres: 25 });
      expect(state.controllers[0].visible).toBe(false);
    } finally {
      await page.close();
    }
  });

  it('with the eyes and a pinch: the hands keep the first two controllers and the pinch is a third', async () => {
    const page = await open('/three.html', 'gaze-pinch');
    try {
      await page.enterXR();
      await command(page, 'rest_hand', { ready: true });
      const before = (await read<ThreeEvent[]>(page, 'app.events')).length;
      const result = await command(page, 'click', { target: RED });
      expect(result.events).toEqual(['selectstart', 'select', 'selectend']);
      const events = (await read<ThreeEvent[]>(page, 'app.events')).slice(before);
      const selects = events.filter((e) => !e.type.startsWith('pinch'));
      expect(selects.map((e) => [e.type, e.index])).toEqual([
        ['connected', 2],
        ['selectstart', 2],
        ['select', 2],
        ['selectend', 2],
        ['disconnected', 2],
      ]);
      expect(selects[0]).toMatchObject({
        mode: 'transient-pointer',
        hand: 'right',
        hasHand: false,
      });
      // three.js still reads the pinch off the joints of the hand it was given.
      expect(
        events.filter((e) => e.type.startsWith('pinch')).map((e) => [e.type, e.index]),
      ).toEqual([
        ['pinchstart', 1],
        ['pinchend', 1],
      ]);
      const state = await read<ThreeState>(page, 'app.read()');
      expect(state.hands[1]).toMatchObject({ jointsVisible: 25, spheres: 25 });
    } finally {
      await page.close();
    }
  });

  it('with the eyes and a pinch and no hand tracking: the pinch is the first controller', async () => {
    const page = await open('/three.html?joints=no', 'gaze-pinch');
    try {
      await page.enterXR();
      await command(page, 'rest_hand', { ready: true });
      expect((await read<ThreeEvent[]>(page, 'app.events')).length).toBe(0);
      const result = await command(page, 'click', { target: RED });
      expect(result.events).toEqual(['selectstart', 'select', 'selectend']);
      const events = await read<ThreeEvent[]>(page, 'app.events');
      expect(events.map((e) => [e.type, e.index])).toEqual([
        ['connected', 0],
        ['selectstart', 0],
        ['select', 0],
        ['selectend', 0],
        ['disconnected', 0],
      ]);
      const state = await read<ThreeState>(page, 'app.read()');
      expect(state.hands[0]).toMatchObject({ joints: 0, spheres: null });
    } finally {
      await page.close();
    }
  });
});

describe('the command-line tool', () => {
  const run = promisify(execFile);
  const session = `hands-test-${process.pid}`;
  const unworn = async (...words: string[]) => {
    const { stdout } = await run(process.execPath, [cli, ...words, `--session=${session}`]);
    return JSON.parse(stdout) as Record<string, any>;
  };

  it('opens a page on a headset with hands, clicks it, and changes the input', async () => {
    try {
      await unworn(
        'open',
        `${base}/hands.html`,
        '--device',
        'virtual-reality',
        '--input',
        'hands',
        '--render-scale',
        String(SCALE),
        '--enter',
      );
      expect((await unworn('status')).input).toBe('hands');
      const clicked = await unworn('click', '--target', RED.join(','));
      expect(clicked.events).toEqual(['selectstart', 'select', 'selectend']);
      expect(clicked.hand.holds).toBe('nothing');
      expect((await unworn('hand_shape', '--shape', 'fist')).hand.shape).toBe('fist');
      expect((await unworn('look_eyes', '--yaw', '10', '--pitch', '-5')).eyes).toMatchObject({
        yaw: 10,
        pitch: -5,
      });
      expect((await unworn('set_input', '--input', 'gaze-pinch')).input).toBe('gaze-pinch');
      const pinched = await unworn('click', '--target', RED.join(','));
      expect(pinched.events).toEqual(['selectstart', 'select', 'selectend']);
      expect((await unworn('evaluate', 'app.events.at(-1).mode')).value).toBe('transient-pointer');
    } finally {
      await unworn('close').catch(() => undefined);
    }
  });
});
