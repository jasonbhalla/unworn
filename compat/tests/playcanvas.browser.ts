/**
 * PlayCanvas on the simulated headset: the page in ../pages/playcanvas, opened and driven as a
 * person with a headset would, and checked by what PlayCanvas itself reports and by what it
 * draws. PlayCanvas's coordinates are WebXR's: y up, −z ahead, metres.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { HeadsetPage } from '../../cli/page.js';
import { decodePng } from '../../cli/testing/png.js';
import type { CompatServer } from '../serve.mjs';
import {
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
  errors: string[];
  session: { type: string; spaceType: string; features: string[] } | null;
  controllers: { hand: string; targetRayMode: string; profiles: string[]; buttons: number }[];
  hands: Record<string, { grip: number[] | null; origin: number[]; direction: number[] }>;
  selects: string[];
  picks: { entity: string; point: number[] }[];
  squeezes: string[];
  thumbstick: { hand: string; x: number; y: number } | null;
  hits: number;
  hit: number[] | null;
  placed: number[][];
  depth: {
    usage: string;
    format: string;
    views: number;
    width: number;
    height: number;
    valueToMeters: number;
    near: number | null;
    far: number | null;
    points: [number, number][];
    metres: (number | null)[];
  } | null;
}

interface Status {
  session: { mode: string; referenceSpace: string };
  head: { position: number[]; pitch: number; yaw: number };
  hands: Record<
    'left' | 'right',
    { grip: { position: number[] }; ray: { position: number[]; forward: number[] } }
  >;
}

/** The colour of the page's floor, which only its VR scene has. */
const FLOOR = colour(0x39, 0x42, 0x4e, 6);
const BLACK = colour(0, 0, 0, 8);

let server: CompatServer;
beforeAll(async () => {
  server = await serve();
});
afterAll(() => server.close());

const app = async (page: HeadsetPage) => (await page.evaluate('app')) as App;
const status = async (page: HeadsetPage) => (await page.command('status')) as Status;

/** How much of what the wearer sees is black: the edge of the lenses, and whatever hides the room. */
async function blackForTheWearer(page: HeadsetPage): Promise<number> {
  const picture = decodePng((await page.screenshot({ view: 'wearer' })).data);
  return find(picture, BLACK).share;
}

describe('PlayCanvas in VR', () => {
  let page: HeadsetPage;
  beforeAll(async () => {
    page = await open({ url: `${server.url}playcanvas/`, device: 'virtual-reality' });
  });
  afterAll(() => page.close());

  it("starts a session with the camera's startXr() and draws the scene where the wearer looks", async () => {
    const session = await page.enterXR();
    expect(session).toEqual({ mode: 'immersive-vr', clicked: 'Enter VR' });

    const state = await app(page);
    expect(state.states).toEqual(['start']);
    expect(state.errors).toEqual([]);
    expect(state.session).toMatchObject({ type: 'immersive-vr', spaceType: 'local-floor' });
    expect(state.session!.features).toContain('local-floor');
    expect((await status(page)).session.referenceSpace).toBe('local-floor');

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
    expect(find(left, FLOOR).share).toBeGreaterThan(0.2);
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

  it('lists both controllers as input sources, held and pointing as the hands are', async () => {
    const { controllers, hands } = await app(page);
    expect(controllers.map((controller) => controller.hand).sort()).toEqual(['left', 'right']);
    for (const controller of controllers) {
      expect(controller.targetRayMode).toBe('tracked-pointer');
      expect(controller.profiles[0]).toBe('generic-trigger-squeeze-thumbstick');
      expect(controller.buttons).toBeGreaterThanOrEqual(4);
    }
    const simulated = (await status(page)).hands;
    for (const hand of ['left', 'right'] as const) {
      expect(distance(hands[hand].grip!, simulated[hand].grip.position)).toBeLessThan(0.02);
      expect(distance(hands[hand].origin, simulated[hand].ray.position)).toBeLessThan(0.02);
      expect(distance(hands[hand].direction, simulated[hand].ray.forward)).toBeLessThan(0.02);
    }
  });

  it("clicks the box with a controller's trigger: the input source's ray meets it", async () => {
    await page.command('click', { target: [0, 1.3, -1.5] });
    const { selects, picks } = await app(page);
    expect(selects).toEqual(['right']);
    expect(picks).toHaveLength(1);
    expect(picks[0].entity).toBe('target');
    // The face of the box that looks at the wearer is at z = −1.35.
    expect(picks[0].point[2]).toBeCloseTo(-1.35, 3);
    expect(distance(picks[0].point, [0, 1.3, -1.35])).toBeLessThan(0.05);
    expect(picks[0].point[0]).toBeGreaterThan(0);

    // The page's answer to a pick is seen: the box is yellow now.
    await until(page, 'the box to turn yellow', async () => {
      const frame = await appFrame(page);
      return find(frame, YELLOW).share > 0.003 && find(frame, RED).share === 0;
    });
    expect(errors(page)).toEqual([]);
  });

  it('hears the squeeze and reads the thumbstick, and is told when the session ends', async () => {
    await page.command('click', { button: 'squeeze' });
    await page.command('thumbstick', { x: 0.5, y: -1 });
    await page.command('wait', { ms: 50 });
    let state = await app(page);
    expect(state.squeezes).toEqual(['right']);
    expect(state.thumbstick).toEqual({ hand: 'right', x: 0.5, y: -1 });
    await page.command('thumbstick', { x: 0, y: 0 });

    await page.exitXR();
    await expect.poll(async () => (await app(page)).states).toEqual(['start', 'end']);
    state = await app(page);
    expect(state.controllers).toEqual([]);
    expect(await page.presenting()).toBe(false);
    expect(errors(page)).toEqual([]);
  });
});

describe('PlayCanvas in AR', () => {
  let page: HeadsetPage;
  beforeAll(async () => {
    page = await open({ url: `${server.url}playcanvas/?mode=ar` });
  });
  afterAll(() => page.close());

  it('starts an AR session, leaves the room to be seen, and finds it by hit test and by depth sensing', async () => {
    const session = await page.enterXR();
    expect(session).toEqual({ mode: 'immersive-ar', clicked: 'Enter AR' });
    await page.command('wait', { ms: 300 });
    let state = await app(page);
    expect(state.errors).toEqual([]);
    expect(state.session!.features).toEqual(
      expect.arrayContaining(['local-floor', 'hit-test', 'depth-sensing']),
    );

    // The app's things are drawn, and the room is seen around them.
    await until(page, 'the box to be drawn', async () => find(await appFrame(page), RED).share > 0);
    expect(find(await appFrame(page), FLOOR).share).toBe(0);
    expect(await blackForTheWearer(page)).toBeLessThan(0.5);

    // Looking straight ahead, the ray from the middle of the view meets the far wall, and the
    // distance getDepth() gives for the middle of the view is the distance to that wall.
    let { head } = await status(page);
    expect(state.hits).toBeGreaterThan(0);
    expect(state.hit![1]).toBeCloseTo(head.position[1], 1);
    const toWall = head.position[2] - state.hit![2];
    expect(toWall).toBeGreaterThan(2);
    expect(state.depth).toMatchObject({ usage: 'cpu-optimized', format: 'float32', views: 2 });
    expect(Math.abs(state.depth!.metres[0]! - toWall)).toBeLessThan(0.25);

    // Looking down, it meets the floor; a press of the trigger leaves a marker there.
    await page.command('look', { pitch: -35 });
    await page.command('click');
    state = await app(page);
    expect(state.placed).toHaveLength(1);
    ({ head } = await status(page));
    const reach = head.position[1] / Math.tan((-head.pitch * Math.PI) / 180);
    const expected = [head.position[0], 0, head.position[2] - reach];
    expect(Math.abs(state.placed[0][1])).toBeLessThan(0.01);
    expect(distance(state.placed[0], expected)).toBeLessThan(0.15);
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

  it('gives a shader the same distances in the depth texture as getDepth() gives in script', async () => {
    // What getDepth() says for the page's points of the view, in a session with depth in
    // script, while the wearer looks straight ahead.
    const inScript = await open({ url: `${server.url}playcanvas/?mode=ar` });
    await inScript.enterXR();
    await inScript.command('wait', { ms: 300 });
    const measured = (await app(inScript)).depth!;
    await inScript.close();
    expect(measured.metres.every((metres) => metres !== null && metres > 0.5)).toBe(true);

    // The same view with depth as a texture: PlayCanvas hands it to the shader of its manual,
    // which draws the distance as a shade of grey, white at 4 m.
    const asTexture = await open({ url: `${server.url}playcanvas/?mode=ar&depth=gpu` });
    try {
      await asTexture.enterXR();
      await asTexture.command('wait', { ms: 300 });
      const { depth } = await app(asTexture);
      expect(depth).toMatchObject({ usage: 'gpu-optimized', format: 'float32', views: 2 });
      // The device's depth texture holds depth-buffer values, and PlayCanvas says so.
      expect(depth!.near).toBeGreaterThan(0);
      expect(depth!.far).toBeGreaterThan(depth!.near!);
      expect(depth!.valueToMeters).toBe(1);
      expect(depth!.metres).toEqual([null, null, null, null, null]);

      const greys = async () => {
        const frame = await appFrame(asTexture);
        return measured.points.map(([u, v]) => {
          const at = 4 * (Math.floor(v * frame.height) * frame.width + Math.floor(u * frame.width));
          const [r, g, b] = frame.data.slice(at, at + 3);
          return r === g && g === b ? (r / 255) * 4 : NaN;
        });
      };
      await until(asTexture, 'the depth to be drawn', async () =>
        (await greys()).every((metres) => metres > 0),
      );
      const drawn = await greys();
      measured.metres.forEach((metres, i) => {
        expect(Math.abs(drawn[i] - metres!), `at ${measured.points[i]}`).toBeLessThan(0.15);
      });
      // Of these points the ceiling is the nearest thing and the wall the furthest: the
      // picture is the right way up.
      expect(drawn[1]).toBeLessThan(drawn[3]);
      expect(drawn[3]).toBeLessThan(drawn[0]);

      expect(errors(asTexture)).toEqual([]);
      expect(await loadedFromElsewhere(asTexture, server)).toEqual([]);
    } finally {
      await asTexture.close();
    }
  });

  // An XRWebGLLayer made with alpha has a framebuffer with an alpha channel, whatever the canvas
  // has (WebXR Device API, "XRWebGLLayerInit"). `new pc.Application(canvas)` creates its WebGL
  // context with `alpha: false`, and the room must be seen around what it draws all the same.
  describe('on a canvas that has no alpha channel', () => {
    let opaque: HeadsetPage;
    beforeAll(async () => {
      opaque = await open({ url: `${server.url}playcanvas/?mode=ar&canvas=opaque` });
      await opaque.enterXR();
      await opaque.command('wait', { ms: 300 });
      await until(
        opaque,
        'the box to be drawn',
        async () => find(await appFrame(opaque), RED).share > 0,
      );
    });
    afterAll(() => opaque.close());

    it('leaves the room to be seen, with nothing said about the canvas', async () => {
      // The page is what it says: PlayCanvas draws with WebGL 2 into a canvas without alpha.
      expect(
        await opaque.evaluate(
          '[application.graphicsDevice.isWebGL2, application.graphicsDevice.gl.getContextAttributes().alpha]',
        ),
      ).toEqual([true, false]);
      expect(await blackForTheWearer(opaque)).toBeLessThan(0.5);
      const said = opaque.logs({ limit: 50 }).map((entry) => entry.text);
      expect(said.filter((text) => /^Unworn: /.test(text))).toEqual([]);
      expect(errors(opaque)).toEqual([]);
    });
  });
});
