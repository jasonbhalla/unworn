/**
 * A-Frame on the simulated headset: the page in ../pages/aframe, opened and driven as a person
 * with a headset would, and checked by what A-Frame itself reports and by what it draws.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { HeadsetPage } from '../../cli/page.js';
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
} from './harness.js';

interface App {
  entered: { ar: boolean; vr: boolean; features: string[] | null }[];
  exited: number;
  controllers: { hand: string; name: string }[];
  clicks: { target: string; by: string | null; point: number[] | null }[];
  hovers: number;
  hitTest: { started: number; achieved: number; selected: number[][] };
}

/** The colour of the floor the page draws in VR and hides in AR. */
const FLOOR = colour(0x39, 0x42, 0x4e, 6);

let server: CompatServer;
beforeAll(async () => {
  server = await serve();
});
afterAll(() => server.close());

const app = async (page: HeadsetPage) => (await page.evaluate('app')) as App;

describe('A-Frame in VR', () => {
  let page: HeadsetPage;
  beforeAll(async () => {
    page = await open({ url: `${server.url}aframe/`, device: 'virtual-reality' });
  });
  afterAll(() => page.close());

  it("starts a session from A-Frame's own button and draws the scene where the wearer looks", async () => {
    const session = await page.enterXR();
    expect(session.mode).toBe('immersive-vr');
    expect(session.clicked).toMatch(/^Enter VR/);

    // A-Frame says it is in VR, on the floor-level space it asks for by default.
    const { entered } = await app(page);
    expect(entered).toHaveLength(1);
    expect(entered[0]).toMatchObject({ vr: true, ar: false });
    expect(entered[0].features).toContain('local-floor');
    const status = (await page.command('status')) as Record<string, any>;
    expect(status.session.referenceSpace).toBe('local-floor');

    // The red box is a little below eye level straight ahead, and the white post stands on
    // the floor to its right: the right way up and the right way round.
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

    // The floor the page draws in VR fills the lower part of the picture.
    expect(find(left, FLOOR).share).toBeGreaterThan(0.2);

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

  it("clicks the box with a controller's trigger: A-Frame's cursor reports where the ray met it", async () => {
    // The box, in the scene's own coordinates.
    await page.command('click', { target: [0, 1.3, -1.5] });
    const { clicks, hovers } = await app(page);
    expect(clicks).toHaveLength(1);
    expect(clicks[0].target).toBe('target');
    // The ray comes from the right hand, below and beside the head, and meets the face of the
    // box that looks at the wearer (z = −1.35) just short of the middle it was aimed at.
    const point = clicks[0].point!;
    expect(point[2]).toBeCloseTo(-1.35, 3);
    expect(distance(point, [0, 1.3, -1.35])).toBeLessThan(0.05);
    expect(point[0]).toBeGreaterThan(0);
    expect(hovers).toBeGreaterThan(0);

    // The page's answer to a click is seen: the box is yellow now.
    const frame = await appFrame(page);
    expect(find(frame, YELLOW).share).toBeGreaterThan(0.003);
    expect(find(frame, RED).share).toBe(0);
    expect(errors(page)).toEqual([]);
  });

  // A-Frame 1.8.0 does not take up a controller whose profiles are all generic ones, which is
  // what the simulated controllers report: see "What does not work" in ../README.md. This test
  // passes while that is so, and fails on the day it stops being so.
  it.fails('gives each hand a laser pointer (laser-controls)', async () => {
    expect((await app(page)).controllers).toHaveLength(2);
  });
});

describe('A-Frame in AR', () => {
  let page: HeadsetPage;
  beforeAll(async () => {
    page = await open({ url: `${server.url}aframe/` });
  });
  afterAll(() => page.close());

  it('starts an AR session, leaves the room to be seen, and places a thing on the floor by hit test', async () => {
    const session = await page.enterXR({ mode: 'immersive-ar' });
    expect(session.mode).toBe('immersive-ar');
    expect(session.clicked).toMatch(/^Enter AR/);
    const { entered } = await app(page);
    expect(entered[0]).toMatchObject({ ar: true, vr: false });
    expect(entered[0].features).toEqual(expect.arrayContaining(['local-floor', 'hit-test']));

    // The app's frame has the box, and nothing of the floor (#39424e) that the page hides in AR.
    const frame = await appFrame(page);
    expect(find(frame, RED).share).toBeGreaterThan(0.003);
    expect(find(frame, FLOOR).share).toBe(0);

    // A-Frame's hit test starts with the session and finds the room.
    await page.command('wait', { ms: 500 });
    expect((await app(page)).hitTest).toMatchObject({ started: 1, achieved: 1 });

    // A select while the controller points at a spot on the floor places the thing there.
    const spot = [0.4, 0, -1];
    await page.command('click', { target: spot });
    const { hitTest } = await app(page);
    expect(hitTest.selected).toHaveLength(1);
    expect(distance(hitTest.selected[0], spot)).toBeLessThan(0.03);
    const placed = (await page.evaluate(
      "(() => { const o = document.querySelector('#placed').object3D; return { visible: o.visible, at: o.position.toArray() } })()",
    )) as { visible: boolean; at: number[] };
    expect(placed.visible).toBe(true);
    expect(distance(placed.at, spot)).toBeLessThan(0.03);

    // And it is seen there: down and to the right of straight ahead.
    await page.command('look', { pitch: -30 });
    const disc = find(await appFrame(page), MAGENTA);
    expect(disc.share).toBeGreaterThan(0.001);
    expect(disc.x).toBeGreaterThan(0.5);

    expect(errors(page)).toEqual([]);
    expect(await loadedFromElsewhere(page, server)).toEqual([]);
  });
});
