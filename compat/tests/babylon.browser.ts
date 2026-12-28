/**
 * Babylon.js on the simulated headset: the page in ../pages/babylon, opened and driven as a
 * person with a headset would, and checked by what Babylon itself reports and by what it draws.
 *
 * Babylon's scenes are left-handed: a point (x, y, z) of the scene is (x, y, −z) in the WebXR
 * coordinates that the commands take.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { HeadsetPage } from '../../cli/page.js';
import type { CompatServer } from '../serve.mjs';
import {
  CYAN,
  GREEN,
  MAGENTA,
  RED,
  WHITE,
  YELLOW,
  appFrame,
  colour,
  distance,
  errors,
  find,
  loadedFromElsewhere,
  open,
  serve,
  until,
} from './harness.js';

interface App {
  states: string[];
  features: string[] | null;
  controllers: { hand: string; profile: string | null; components: string[] }[];
  picks: { mesh: string | null; point: number[] | null }[];
  triggers: string[];
  squeezes: string[];
  thumbstick: { hand: string; x: number; y: number } | null;
  teleports: number[][];
  hits: number;
  hit: number[] | null;
  placed: number[][];
  depth: { usage: string; format: string; width: number; height: number; middle?: number } | null;
}

interface Status {
  session: { mode: string; referenceSpace: string };
  head: { position: number[]; pitch: number; yaw: number };
  hands: Record<'left' | 'right', { grip: { position: number[] }; ray: { position: number[] } }>;
}

const VIOLET = colour(128, 0, 255);
/** A point of the Babylon scene in WebXR coordinates, and the other way. */
const mirrored = ([x, y, z]: readonly number[]) => [x, y, -z];

let server: CompatServer;
beforeAll(async () => {
  server = await serve();
});
afterAll(() => server.close());

const app = async (page: HeadsetPage) => (await page.evaluate('app')) as App;
const status = async (page: HeadsetPage) => (await page.command('status')) as Status;

describe('Babylon.js in VR', () => {
  let page: HeadsetPage;
  beforeAll(async () => {
    page = await open({ url: `${server.url}babylon/`, device: 'virtual-reality' });
  });
  afterAll(() => page.close());

  it("starts a session from Babylon's own button and draws the scene where the wearer looks", async () => {
    const session = await page.enterXR();
    expect(session).toEqual({ mode: 'immersive-vr', clicked: 'immersive-vr - local-floor' });

    const state = await app(page);
    expect(state.states).toEqual(['ENTERING_XR', 'IN_XR']);
    expect(state.features).toContain('local-floor');
    // Babylon draws in an offset reference space of its own from the first frame: the tool
    // follows the space the page draws in, and says that the page has moved it.
    expect((await status(page)).session.referenceSpace).toBe('local-floor, moved by the page');

    // The red box is a little below eye level straight ahead, and the white post stands on
    // the floor to its right: the right way up and the right way round.
    await until(page, 'the box to be drawn', async () => find(await appFrame(page), RED).share > 0);
    const left = await appFrame(page, 'left');
    const box = find(left, RED);
    const post = find(left, WHITE);
    expect(box.share).toBeGreaterThan(0.003);
    expect(box.y).toBeGreaterThan(0.5);
    expect(post.x).toBeGreaterThan(box.x);
    expect(post.y).toBeGreaterThan(box.y);
    expect(post.height).toBeGreaterThan(3 * post.width);
    // Each eye has its own picture: something near is further right for the left eye.
    const right = find(await appFrame(page, 'right'), RED);
    expect(right.share).toBeGreaterThan(0.003);
    expect(box.x).toBeGreaterThan(right.x + 0.01);

    // What is to the wearer's left is seen after a turn of the head.
    expect(find(left, GREEN).share).toBe(0);
    await page.command('look', { yaw: 90 });
    const turned = await appFrame(page);
    expect(find(turned, GREEN).share).toBeGreaterThan(0.003);
    expect(find(turned, RED).share).toBe(0);
    await page.command('look', { yaw: -90 });

    expect(errors(page)).toEqual([]);
    expect(await loadedFromElsewhere(page, server)).toEqual([]);
  });

  it('takes up both controllers and holds them where the hands are', async () => {
    const { controllers } = await app(page);
    expect(controllers.map((controller) => controller.hand).sort()).toEqual(['left', 'right']);
    for (const controller of controllers) {
      expect(controller.profile).toBe('generic-trigger-squeeze-thumbstick');
      expect(controller.components).toEqual([
        'xr-standard-trigger',
        'xr-standard-squeeze',
        'xr-standard-thumbstick',
      ]);
    }
    // The meshes Babylon moves with each controller, against where the simulator has the hands.
    const meshes = (await page.evaluate(
      `xr.input.controllers.map((controller) => ({
        hand: controller.inputSource.handedness,
        grip: controller.grip.absolutePosition.asArray(),
        pointer: controller.pointer.absolutePosition.asArray(),
      }))`,
    )) as { hand: 'left' | 'right'; grip: number[]; pointer: number[] }[];
    const { hands } = await status(page);
    for (const mesh of meshes) {
      expect(distance(mirrored(mesh.grip), hands[mesh.hand].grip.position)).toBeLessThan(0.02);
      expect(distance(mirrored(mesh.pointer), hands[mesh.hand].ray.position)).toBeLessThan(0.02);
    }
  });

  it("clicks the box with a controller's trigger: Babylon's pointer picks it where the ray met it", async () => {
    await page.command('click', { target: mirrored([0, 1.3, 1.5]) });
    const { picks, triggers } = await app(page);
    expect(triggers).toEqual(['right']);
    expect(picks).toHaveLength(1);
    expect(picks[0].mesh).toBe('target');
    // The face of the box that looks at the wearer is at z = 1.35 in the scene.
    const point = picks[0].point!;
    expect(point[2]).toBeCloseTo(1.35, 3);
    expect(distance(point, [0, 1.3, 1.35])).toBeLessThan(0.05);
    expect(point[0]).toBeGreaterThan(0);

    // The page's answer to a pick is seen: the box is yellow now.
    await until(page, 'the box to turn yellow', async () => {
      const frame = await appFrame(page);
      return find(frame, YELLOW).share > 0.003 && find(frame, RED).share === 0;
    });
    expect(errors(page)).toEqual([]);
  });

  it('hears the squeeze, and teleports to where the controller points when the thumbstick is let go', async () => {
    await page.command('click', { button: 'squeeze' });
    expect((await app(page)).squeezes).toEqual(['right']);

    // Babylon's teleport: thumbstick forward to aim, let go to move.
    const spot = [0.5, 0, 2.5];
    await page.command('point', { target: mirrored(spot) });
    await page.command('thumbstick', { x: 0, y: -1 });
    await page.command('wait', { ms: 300 });
    let state = await app(page);
    expect(state.thumbstick).toEqual({ hand: 'right', x: 0, y: -1 });
    expect(state.teleports).toEqual([]);
    await page.command('thumbstick', { x: 0, y: 0 });
    await page.command('wait', { ms: 300 });
    state = await app(page);
    expect(state.teleports).toHaveLength(1);
    // The camera is put above the spot, at the height of the wearer's eyes.
    const [x, y, z] = state.teleports[0];
    expect(Math.hypot(x - spot[0], z - spot[2])).toBeLessThan(0.1);
    expect(y).toBeGreaterThan(1.5);
    expect(y).toBeLessThan(1.7);
    // The wearer has not taken a step: Babylon moved its world with an offset reference space.
    // The tool follows the space the page draws in, so the head is now reported at the spot,
    // in the scene's own coordinates.
    const { head } = await status(page);
    expect(distance([head.position[0], head.position[2]], [spot[0], -spot[2]])).toBeLessThan(0.1);
    // From the new place the box is behind the wearer.
    expect(find(await appFrame(page), RED).share).toBe(0);

    // A point given to a command is still a point of the scene: turned round, the wearer
    // clicks the same box by the coordinates it had before the teleport.
    await page.command('look', { yaw: 180 });
    const before = (await app(page)).picks.length;
    await page.command('click', { target: mirrored([0, 1.3, 1.5]) });
    const { picks } = await app(page);
    expect(picks).toHaveLength(before + 1);
    expect(picks.at(-1)!.mesh).toBe('target');
    expect(errors(page)).toEqual([]);
  });

  it('is told when the wearer takes the headset off', async () => {
    await page.exitXR();
    await expect.poll(async () => (await app(page)).states.at(-1)).toBe('NOT_IN_XR');
    expect(await page.presenting()).toBe(false);
    expect(errors(page)).toEqual([]);
  });
});

describe('Babylon.js in AR', () => {
  let page: HeadsetPage;
  beforeAll(async () => {
    page = await open({ url: `${server.url}babylon/?mode=ar` });
  });
  afterAll(() => page.close());

  it('starts an AR session, and finds the room by hit test and by depth sensing', async () => {
    const session = await page.enterXR();
    expect(session).toEqual({ mode: 'immersive-ar', clicked: 'immersive-ar - local-floor' });
    await page.command('wait', { ms: 300 });
    let state = await app(page);
    expect(state.features).toEqual(
      expect.arrayContaining(['local-floor', 'hit-test', 'depth-sensing']),
    );

    // Looking straight ahead, the ray from the middle of the view meets the far wall, and the
    // depth Babylon reads in script for the middle of the view is the distance to that wall.
    let { head } = await status(page);
    expect(state.hits).toBeGreaterThan(0);
    const wall = mirrored(state.hit!);
    expect(wall[1]).toBeCloseTo(head.position[1], 1);
    const toWall = head.position[2] - wall[2];
    expect(toWall).toBeGreaterThan(2);
    expect(state.depth).toMatchObject({ usage: 'cpu', format: 'ushort' });
    expect(Math.abs(state.depth!.middle! - toWall)).toBeLessThan(0.25);

    // Looking down, it meets the floor; a press of the trigger leaves a marker there.
    await page.command('look', { pitch: -35 });
    await page.command('click');
    state = await app(page);
    expect(state.placed).toHaveLength(1);
    ({ head } = await status(page));
    const reach = head.position[1] / Math.tan((-head.pitch * Math.PI) / 180);
    const expected = [head.position[0], 0, head.position[2] - reach];
    expect(Math.abs(state.placed[0][1])).toBeLessThan(0.01);
    expect(distance(mirrored(state.placed[0]), expected)).toBeLessThan(0.15);
    // And the marker is seen, in the middle of the view.
    await until(
      page,
      'the marker to be drawn',
      async () => find(await appFrame(page), MAGENTA).share > 0.0003,
    );
    expect(Math.abs(find(await appFrame(page), MAGENTA).x - 0.5)).toBeLessThan(0.2);

    expect(errors(page)).toEqual([]);
    expect(await loadedFromElsewhere(page, server)).toEqual([]);
  });
});

describe('Babylon.js in AR, with depth as a texture', () => {
  let page: HeadsetPage;
  beforeAll(async () => {
    page = await open({ url: `${server.url}babylon/?mode=ar&depth=gpu` });
  });
  afterAll(() => page.close());

  it('hides what is behind the real wall, and shows it again when depth sensing is paused', async () => {
    await page.enterXR();
    await page.command('wait', { ms: 300 });
    expect((await app(page)).depth).toMatchObject({ usage: 'gpu', format: 'float' });

    // The cyan box is in front of the far wall and the violet one behind it: once Babylon has
    // its shaders that read the depth texture, the cyan box is drawn and the violet one is not.
    const seen = async () => {
      const frame = await appFrame(page);
      return { cyan: find(frame, CYAN).share > 0.001, violet: find(frame, VIOLET).share > 0 };
    };
    await until(
      page,
      'the box in front of the wall to be drawn and the one behind it hidden',
      async () => {
        const { cyan, violet } = await seen();
        return cyan && !violet;
      },
    );
    // It stays so.
    await page.command('wait', { ms: 200 });
    expect(await seen()).toEqual({ cyan: true, violet: false });

    // Without depth nothing is hidden: the violet box was drawn all along.
    await page.evaluate(
      `xr.baseExperience.sessionManager.onXRFrameObservable.addOnce(() => {
        xr.baseExperience.featuresManager.getEnabledFeature('xr-depth-sensing').pauseDepthSensingAsync();
      })`,
    );
    await until(
      page,
      'the box behind the wall to be drawn once depth sensing is paused',
      async () => {
        const { cyan, violet } = await seen();
        return cyan && violet;
      },
    );

    expect(errors(page)).toEqual([]);
    expect(await loadedFromElsewhere(page, server)).toEqual([]);
  });
});
