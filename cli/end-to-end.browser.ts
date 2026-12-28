/**
 * End to end, in a real browser: a plain WebXR page with nothing of Unworn in
 * it is opened on the simulated headset, driven, and looked at.
 *
 * Needs Chrome, Chromium or Edge, and the built files (`npm run test:browser`
 * builds them first).
 */

import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sessionPaths } from './daemon.js';
import { HeadsetPage } from './page.js';
import { readPixels } from './pixels.js';
import {
  colourAt,
  crop,
  decodePng,
  difference,
  isBlue,
  isGreen,
  isMagenta,
  isRed,
  share,
  type Image,
} from './testing/png.js';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const bundle = readFileSync(here('../dist/unworn.js'), 'utf8');
const cli = here('../dist/cli.mjs');
const fixture = readFileSync(here('./testing/app.html'));
const card = readFileSync(here('./testing/layer.html'));
const timersPage = readFileSync(here('./testing/timers.html'));

let server: Server;
let url: string;

beforeAll(async () => {
  server = createServer((request, response) => {
    const path = request.url?.split('?')[0];
    if (path === '/' || path === '/app.html') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(fixture);
    } else if (path === '/layer.html') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(card);
    } else if (path === '/timers.html') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(timersPage);
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(() => {
  server.close();
});

// A quarter of the device's size for the app's frames: the machines that run these tests for
// every change have no graphics card, and what is checked here does not need the pixels.
const SCALE = 0.25;
const open = (options: Partial<Parameters<typeof HeadsetPage.open>[0]> = {}) =>
  HeadsetPage.open({ url, bundle, renderScale: SCALE, ...options });

describe('a WebXR page on the simulated headset', () => {
  let page: HeadsetPage;
  beforeAll(async () => {
    page = await open({ device: 'virtual-reality' });
  });
  afterAll(() => page.close());

  it('has WebXR, before any session', async () => {
    expect(await page.evaluate('navigator.xr.isSessionSupported("immersive-vr")')).toBe(true);
    expect(await page.evaluate('navigator.xr.isSessionSupported("immersive-ar")')).toBe(false);
    expect(await page.presenting()).toBe(false);
  });

  it("starts the session by clicking the page's own button", async () => {
    const session = await page.enterXR();
    expect(session).toEqual({ mode: 'immersive-vr', clicked: 'Enter VR' });
    expect(await page.evaluate('app.mode')).toBe('immersive-vr');
    expect(await page.evaluate('app.frames')).toBeGreaterThan(3);
  });

  it("gives the page the head where the wearer stands, in the page's own space", async () => {
    const status = (await page.command('status')) as Record<string, any>;
    expect(status.session.mode).toBe('immersive-vr');
    expect(status.session.referenceSpace).toBe('local-floor');
    expect(status.head.space).toBe('local-floor');
    const head = (await page.evaluate('app.head')) as number[];
    // What the app was told and what the simulator says agree, at eye height above the floor.
    for (let i = 0; i < 3; i++) expect(head[i]).toBeCloseTo(status.head.position[i], 2);
    expect(head[1]).toBeGreaterThan(1.5);
    expect(head[1]).toBeLessThan(1.7);
  });

  it('shows the app what is in front of the wearer, and what is beside them after a turn', async () => {
    const ahead = decodePng((await page.screenshot({ view: 'app' })).data);
    expect(share(ahead, isRed)).toBeGreaterThan(0.01);
    expect(share(ahead, isGreen)).toBe(0);

    const turned = (await page.command('look', { yaw: 90 })) as { head: { yaw: number } };
    expect(turned.head.yaw).toBeCloseTo(90, 0);
    const left = decodePng((await page.screenshot({ view: 'app' })).data);
    expect(share(left, isGreen)).toBeGreaterThan(0.01);
    expect(share(left, isRed)).toBe(0);

    // Through the lens the wearer sees the same cube.
    const worn = decodePng((await page.screenshot({ view: 'wearer', width: 480 })).data);
    expect(worn.width).toBe(480);
    expect(share(worn, isGreen)).toBeGreaterThan(0.01);
    expect(share(worn, isBlue)).toBe(0);

    await page.command('look', { yaw: -90 });
  });

  it('points a controller where it is told and clicks: the page gets a select', async () => {
    // The red cube, in the page's own coordinates.
    const target = [0, 1.6, -1.5];
    await page.command('click', { hand: 'left', target });
    const selects = (await page.evaluate('app.selects')) as {
      hand: string;
      origin: number[];
      direction: number[];
    }[];
    expect(selects).toHaveLength(1);
    expect(selects[0].hand).toBe('left');
    const to = target.map((v, i) => v - selects[0].origin[i]);
    const length = Math.hypot(...to);
    const cos = to.reduce((sum, v, i) => sum + (v / length) * selects[0].direction[i], 0);
    expect((Math.acos(Math.min(1, cos)) * 180) / Math.PI).toBeLessThan(1.5);

    await page.command('click', { button: 'squeeze' });
    expect(await page.evaluate('app.squeezes')).toBe(1);
    expect(await page.evaluate('app.selects.length')).toBe(1);
  });

  it('clicks what the wearer sees at a pixel of the picture of their view', async () => {
    const shot = await page.screenshot({ view: 'wearer', width: 480 });
    const picture = decodePng(shot.data);
    expect([shot.width, shot.height]).toEqual([picture.width, picture.height]);
    // The middle of the red cube, as it is seen in the picture.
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
    const pixel = [Math.round(sumX / count), Math.round(sumY / count)];
    // The library's own reader of pictures finds the same.
    const pixels = readPixels(shot);
    const red = pixels.find(isRed);
    expect(red?.count).toBe(count);
    expect(red?.pixel).toEqual(pixel);
    expect(red && red.box.width * red.box.height).toBeGreaterThanOrEqual(count);
    expect(isRed(...(pixels.at(pixel[0], pixel[1]).slice(0, 3) as [number, number, number]))).toBe(
      true,
    );
    expect(pixels.find(isMagenta)).toBeNull();
    expect(() => pixels.at(pixels.width, 0)).toThrow('is not in the picture, which is 480 by');
    expect(() => readPixels(new Uint8Array([0xff, 0xd8, 0xff]))).toThrow('this picture is a JPEG');
    const before = (await page.evaluate('app.selects.length')) as number;

    const result = (await page.command('click', { pixel })) as {
      events: string[];
      picture: { width: number; height: number; eye: string };
      note?: string;
    };
    // The command says what the page was sent, and which picture it counted the pixel in.
    expect(result.events).toEqual(['selectstart', 'select', 'selectend']);
    expect(result.picture).toEqual({ width: 480, height: picture.height, eye: 'left' });
    expect(result.note).toBeUndefined();

    // The ray the page was given with its select goes through the cube, which is half a metre
    // across and a metre and a half away: no coordinates were given, only where it is seen.
    const selects = (await page.evaluate('app.selects')) as {
      hand: string;
      origin: number[];
      direction: number[];
    }[];
    expect(selects).toHaveLength(before + 1);
    const { hand, origin, direction } = selects[selects.length - 1];
    expect(hand).toBe('right');
    const to = [0, 1.6, -1.5].map((v, i) => v - origin[i]);
    const along = to.reduce((sum, v, i) => sum + v * direction[i], 0);
    expect(along).toBeGreaterThan(0.5);
    expect(Math.hypot(...to.map((v, i) => v - along * direction[i]))).toBeLessThan(0.08);

    await expect(page.command('point', { pixel: [480, 10] })).rejects.toThrow(
      "outside the picture of the wearer's view, which is 480 by",
    );
    await page.command('rest_hand', { ready: true });
  });

  it("says where a point is in the picture of the wearer's view", async () => {
    interface Located {
      pixel: [number, number] | null;
      inView: boolean;
      distance: number;
      picture: { width: number; height: number; eye: string };
      note?: string;
    }
    // The green cube is to the wearer's left, so behind the edge of what they see; the page
    // draws nothing behind them.
    const cube = [-1.5, 1.6, 0];
    const unseen = await page.command<Located>('locate', { target: cube });
    expect(unseen.inView).toBe(false);
    const behind = await page.command<Located>('locate', { target: [0, 1.6, 1.5] });
    expect(behind.pixel).toBeNull();
    expect(behind.note).toContain('behind the wearer');

    const looked = await page.command<{
      target: { pixel: [number, number]; offCentre: number };
      picture: Located['picture'];
    }>('look_at', { target: cube });
    expect(looked.target.offCentre).toBeLessThan(1);
    const shot = decodePng(
      (await page.screenshot({ view: 'wearer', width: looked.picture.width })).data,
    );
    expect(looked.picture).toEqual({ width: shot.width, height: shot.height, eye: 'left' });
    // The middle of the wearer's view is not the middle of one eye's picture: the left eye sits
    // to the left of the head's middle, and sees further to the left than to the right.
    const [x, y] = looked.target.pixel;
    expect(x).toBeGreaterThan(shot.width / 2 + shot.width / 40);
    // The page drew the cube there.
    const at = 4 * (y * shot.width + x);
    expect(isGreen(shot.data[at], shot.data[at + 1], shot.data[at + 2])).toBe(true);

    // "locate" gives the same pixel with nothing moved, and a click on it selects the cube.
    const located = await page.command<Located>('locate', { target: cube });
    expect(located.pixel).toEqual([x, y]);
    expect(located.inView).toBe(true);
    expect(located.distance).toBeGreaterThan(1.2);
    expect(located.distance).toBeLessThan(1.8);
    const before = (await page.evaluate('app.selects.length')) as number;
    const click = await page.command<{ events: string[]; note?: string }>('click', {
      pixel: located.pixel,
    });
    expect(click.events).toEqual(['selectstart', 'select', 'selectend']);
    expect(click.note).toBeUndefined();
    const selects = (await page.evaluate('app.selects')) as {
      origin: number[];
      direction: number[];
    }[];
    expect(selects).toHaveLength(before + 1);
    const { origin, direction } = selects[selects.length - 1];
    const to = cube.map((v, i) => v - origin[i]);
    const along = to.reduce((sum, v, i) => sum + v * direction[i], 0);
    expect(Math.hypot(...to.map((v, i) => v - along * direction[i]))).toBeLessThan(0.08);

    // The corner of the picture is black: the lens shows nothing there, and a command that is
    // given such a pixel says so.
    const corner = await page.command<{ note?: string }>('point', { pixel: [2, 2] });
    expect(corner.note).toContain('The wearer sees nothing at the pixel 2,2');
    const corners = 4 * (2 * shot.width + 2);
    expect(shot.data[corners] + shot.data[corners + 1] + shot.data[corners + 2]).toBeLessThan(12);

    await page.command('rest_hand', { ready: true });
    await page.command('look_at', { target: [0, 1.6, -1.5] });
  });

  it('walks the wearer, and the app sees the head move', async () => {
    const before = (await page.evaluate('app.head')) as number[];
    const result = (await page.command('walk', { right: 0.4 })) as { blocked: boolean };
    expect(result.blocked).toBe(false);
    const after = (await page.evaluate('app.head')) as number[];
    expect(after[0] - before[0]).toBeCloseTo(0.4, 1);
    expect(after[2] - before[2]).toBeCloseTo(0, 1);
  });

  it("moves time only when told to, and the page's clock with it", async () => {
    const frames = await page.evaluate('app.frames');
    const time = await page.evaluate('performance.now()');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await page.evaluate('app.frames')).toBe(frames);
    expect(await page.evaluate('performance.now()')).toBe(time);

    await page.command('wait', { ms: 1000 });
    // A second at 90 Hz.
    expect(await page.evaluate('app.frames')).toBe((frames as number) + 90);
    expect(await page.evaluate('performance.now()')).toBeCloseTo((time as number) + 1000, 6);
    // In a frame, the page's clock is a little after the time the frame was given.
    const clock = (await page.evaluate('app.clock')) as [number, number][];
    for (const [frameTime, now] of clock) {
      expect(now - frameTime).toBeGreaterThanOrEqual(0);
      expect(now - frameTime).toBeLessThan(12);
    }
  });

  it('draws the room from outside and the browser window', async () => {
    const outside = decodePng((await page.screenshot({ view: 'outside', width: 640 })).data);
    expect([outside.width, outside.height]).toEqual([640, 400]);
    // A picture of a room has many colours.
    const colours = new Set<number>();
    for (let i = 0; i < outside.data.length; i += 4 * 97) {
      colours.add((outside.data[i] << 16) | (outside.data[i + 1] << 8) | outside.data[i + 2]);
    }
    expect(colours.size).toBeGreaterThan(50);

    const window = await page.screenshot({ view: 'page', format: 'jpeg' });
    expect(window.mimeType).toBe('image/jpeg');
    expect(window.data.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
  });

  it('passes on what the page reports', async () => {
    // Nothing so far: the browser's own request for /favicon.ico, which this server does not
    // have, is not the page's error.
    expect(page.newErrors()).toEqual([]);
    await page.evaluate(
      'console.error("the app says no"), setTimeout(() => { throw new Error("late") }, 0), 1',
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    const errors = page.newErrors();
    expect(errors[0]).toBe('the app says no');
    expect(errors[1]).toContain('late');
    expect(page.newErrors()).toEqual([]);
    // A file the page itself asked for and did not get is its error.
    await page.evaluate('fetch("/not-there.json").catch(() => 0), 1');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(page.newErrors().join(' ')).toContain('not-there.json');
    expect(page.logs({ errorsOnly: true }).length).toBeGreaterThanOrEqual(2);
  });

  it('says what is wrong with a command, and changes nothing', async () => {
    const before = await page.command('status');
    await expect(page.command('look', { yaw: 'left' })).rejects.toThrow(
      'look: yaw must be a number, but is a string.',
    );
    await expect(page.command('teleport', {})).rejects.toThrow('There is no command "teleport"');
    await expect(page.evaluate('nope.nope')).rejects.toThrow('nope is not defined');
    expect(await page.command('status')).toEqual(before);
  });

  it("ends the session from the device's side", async () => {
    await page.exitXR();
    expect(await page.presenting()).toBe(false);
    expect(await page.evaluate('app.ended')).toBe(1);
  });
});

describe('opening pages', () => {
  it('gives the same run twice: the same numbers and the same picture', async () => {
    const run = async () => {
      const page = await open({ device: 'mixed-reality', seed: 5 });
      try {
        await page.enterXR({ mode: 'immersive-ar' });
        await page.command('look', { yaw: 35, pitch: -8 });
        await page.command('walk', { forward: 0.3 });
        await page.command('click', { target: [0, 1.6, -1.5] });
        const status = JSON.stringify(await page.command('status'));
        const picture = (await page.screenshot({ view: 'app' })).data;
        return { status, picture: picture.toString('base64') };
      } finally {
        await page.close();
      }
    };
    const [first, second] = [await run(), await run()];
    expect(JSON.parse(first.status).session.mode).toBe('immersive-ar');
    expect(second.status).toBe(first.status);
    expect(second.picture).toBe(first.picture);
  });

  it('draws in software when asked, and still shows the newest frame after a long wait', async () => {
    const page = await open({ device: 'virtual-reality', software: true });
    try {
      await page.enterXR();
      await page.command('wait', { ms: 2000 });
      await page.command('look', { yaw: 90 });
      const left = decodePng((await page.screenshot({ view: 'app', width: 320 })).data);
      expect(share(left, isGreen)).toBeGreaterThan(0.01);
      const worn = decodePng((await page.screenshot({ view: 'wearer', width: 320 })).data);
      expect(share(worn, isGreen)).toBeGreaterThan(0.01);
    } finally {
      await page.close();
    }
  });

  it("asks the page for frames of the device's size, or of the fraction asked for", async () => {
    for (const [renderScale, expected] of [
      [1, [2560, 1280]],
      [0.25, [640, 320]],
    ] as const) {
      const page = await open({ device: 'virtual-reality', renderScale });
      try {
        await page.enterXR();
        expect(await page.evaluate('app.framebuffer')).toEqual(expected);
      } finally {
        await page.close();
      }
    }
  });

  it('gives an AR page the depth of the room, to read in script', async () => {
    const page = await open({ url: `${url}?depth=cpu`, device: 'mixed-reality' });
    try {
      await page.enterXR({ mode: 'immersive-ar' });
      expect(await page.evaluate('app.features')).toContain('depth-sensing');
      const depth = (await page.evaluate('app.depth')) as Record<string, any>;
      expect(depth.usage).toBe('cpu-optimized');
      expect(depth.size).toEqual([128, 128]);
      // The wearer faces the far wall: the middle of the view is as far off as the wall is.
      const toWall = (await page.evaluate(
        'unworn.headset.wearer.stance.z - unworn.headset.world.bounds.minZ',
      )) as number;
      expect(toWall).toBeGreaterThan(2);
      expect(Math.abs(depth.middle - toWall)).toBeLessThan(0.1);
      // Half a metre nearer after half a metre's walk.
      await page.command('walk', { forward: 0.5 });
      const nearer = (await page.evaluate('app.depth.middle')) as number;
      expect(depth.middle - nearer).toBeGreaterThan(0.4);
      expect(depth.middle - nearer).toBeLessThan(0.6);
    } finally {
      await page.close();
    }
  });

  it('hides what an AR page draws behind the room, when the page draws the depth it is given', async () => {
    // The page's magenta cube is metres beyond the wall the wearer faces.
    const magenta = async (query: string, mode: 'immersive-ar' | 'immersive-vr') => {
      const page = await open({ url: `${url}?depth=${query}`, device: 'mixed-reality' });
      try {
        await page.enterXR({ mode });
        const picture = decodePng((await page.screenshot({ view: 'app', width: 320 })).data);
        // The cube ahead of the wearer, in the room, is seen either way.
        expect(share(picture, isRed)).toBeGreaterThan(0.01);
        return {
          share: share(picture, isMagenta),
          depth: (await page.evaluate('app.depth ?? null')) as Record<string, any> | null,
          features: (await page.evaluate('app.features')) as string[],
        };
      } finally {
        await page.close();
      }
    };
    const without = await magenta('none', 'immersive-ar');
    expect(without.share).toBeGreaterThan(0.005);

    const hidden = await magenta('gpu', 'immersive-ar');
    expect(hidden.depth).toMatchObject({ usage: 'gpu-optimized', textureType: 'texture-array' });
    expect(hidden.share).toBe(0);

    // A session that hides the room is given no depth, and hides nothing.
    const virtual = await magenta('gpu', 'immersive-vr');
    expect(virtual.features).not.toContain('depth-sensing');
    expect(virtual.share).toBeGreaterThan(0.005);
  });

  it('records a run as a video in simulated time, with a film strip of it', async () => {
    const page = await open({ device: 'virtual-reality' });
    try {
      await page.enterXR();
      // The wearer faces the red cube; the green one is a quarter turn to the left.
      const started = await page.startRecording({ width: 320, fps: 30 });
      expect(started).toMatchObject({ width: 320, fps: 30 });
      expect(started.height % 2).toBe(0);
      await expect(page.startRecording()).rejects.toThrow('already running');
      const before = (await page.command<{ timeMs: number }>('status')).timeMs;
      await page.command('look', { yaw: 90 });
      await page.command('wait', { ms: 300 });
      const elapsed = ((await page.command<{ timeMs: number }>('status')).timeMs - before) / 1000;
      const run = await page.stopRecording({ stripFrames: 4 });
      await expect(page.stopRecording()).rejects.toThrow('No recording is running');

      // As long as the simulated time that passed, at 30 frames for each second of it,
      // however long the machine took.
      expect(run.seconds).toBeGreaterThan(elapsed);
      expect(run.seconds).toBeLessThan(elapsed + 0.1);
      expect(Math.abs(run.frames - elapsed * 30)).toBeLessThan(3);
      expect(run.mimeType).toBe('video/webm');
      expect([...run.video.subarray(0, 4)]).toEqual([0x1a, 0x45, 0xdf, 0xa3]);

      // The film strip: four frames from the first moment to the last, red first, green last.
      expect(run.stripTimes).toHaveLength(4);
      expect(run.stripTimes[0]).toBe(0);
      expect(run.stripTimes[3]).toBeCloseTo(run.seconds, 1);
      const strip = decodePng(run.strip);
      const column = (index: number, test: (r: number, g: number, b: number) => boolean) => {
        const from = Math.floor((strip.width * index) / 4);
        const to = Math.floor((strip.width * (index + 1)) / 4);
        let hits = 0;
        for (let y = 0; y < strip.height; y++)
          for (let x = from; x < to; x++) {
            const i = (y * strip.width + x) * 4;
            if (test(strip.data[i], strip.data[i + 1], strip.data[i + 2])) hits++;
          }
        return hits / ((to - from) * strip.height);
      };
      expect(column(0, isRed)).toBeGreaterThan(0.01);
      expect(column(0, isGreen)).toBe(0);
      expect(column(3, isGreen)).toBeGreaterThan(0.01);
      expect(column(3, isRed)).toBe(0);

      // The video itself, played by the browser: its length, and what its first and last
      // frames show.
      const played = (await page.evaluate(`(async () => {
        const bytes = Uint8Array.from(atob(${JSON.stringify(run.video.toString('base64'))}), (c) => c.charCodeAt(0));
        const video = document.createElement('video');
        video.muted = true;
        video.src = URL.createObjectURL(new Blob([bytes], { type: 'video/webm' }));
        await new Promise((ok, no) => {
          video.onloadedmetadata = ok;
          video.onerror = () => no(new Error('The video does not play: ' + video.error?.message));
        });
        const canvas = document.createElement('canvas');
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        const shares = [];
        for (const time of [0, video.duration - 0.02]) {
          video.currentTime = time;
          await new Promise((ok) => (video.onseeked = ok));
          ctx.drawImage(video, 0, 0);
          const d = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
          let red = 0, green = 0;
          for (let i = 0; i < d.length; i += 4) {
            if (d[i] > 150 && d[i + 1] < 90 && d[i + 2] < 90) red++;
            if (d[i + 1] > 150 && d[i] < 90 && d[i + 2] < 90) green++;
          }
          shares.push({ red: red / (d.length / 4), green: green / (d.length / 4) });
        }
        return { duration: video.duration, width: video.videoWidth, height: video.videoHeight, shares };
      })()`)) as {
        duration: number;
        width: number;
        height: number;
        shares: { red: number; green: number }[];
      };
      expect(played.duration).toBeCloseTo(run.seconds, 1);
      expect([played.width, played.height]).toEqual([run.width, run.height]);
      expect(played.shares[0].red).toBeGreaterThan(0.01);
      expect(played.shares[0].green).toBe(0);
      expect(played.shares[1].green).toBeGreaterThan(0.01);
      expect(played.shares[1].red).toBe(0);
    } finally {
      await page.close();
    }
  });

  it('gives a run as an animated picture, which the browser itself reads as one', async () => {
    const page = await open({ device: 'virtual-reality' });
    try {
      await page.enterXR();
      await page.startRecording({ width: 320, fps: 30 });
      await page.command('look', { yaw: 90 });
      await page.command('wait', { ms: 300 });
      const run = await page.stopRecording({ animation: { fps: 10, holdMs: 700 } });
      const animation = run.animation!;
      expect(animation.mimeType).toBe('image/webp');
      expect(animation.fps).toBe(10);
      expect([animation.width, animation.height]).toEqual([run.width, run.height]);
      // Every third frame of the video, and its last.
      const thirds = Math.ceil(run.frames / 3);
      expect(animation.frames).toBe((run.frames - 1) % 3 === 0 ? thirds : thirds + 1);
      expect(animation.data.subarray(0, 4).toString('latin1')).toBe('RIFF');
      expect(animation.data.subarray(8, 12).toString('latin1')).toBe('WEBP');

      // The browser's own decoder of pictures: how many frames, how long each stays, and what
      // the first and the last show.
      const read = (await page.evaluate(`(async () => {
        const bytes = Uint8Array.from(atob(${JSON.stringify(animation.data.toString('base64'))}), (c) => c.charCodeAt(0));
        const decoder = new ImageDecoder({ data: bytes, type: 'image/webp' });
        await decoder.tracks.ready;
        await decoder.completed;
        const track = decoder.tracks.selectedTrack;
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        const frames = [];
        for (let i = 0; i < track.frameCount; i++) {
          const { image } = await decoder.decode({ frameIndex: i });
          const frame = { ms: image.duration / 1000, width: image.displayWidth, height: image.displayHeight };
          if (i === 0 || i === track.frameCount - 1) {
            canvas.width = image.displayWidth;
            canvas.height = image.displayHeight;
            ctx.drawImage(image, 0, 0);
            const d = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
            let red = 0, green = 0;
            for (let p = 0; p < d.length; p += 4) {
              if (d[p] > 150 && d[p + 1] < 90 && d[p + 2] < 90) red++;
              if (d[p + 1] > 150 && d[p] < 90 && d[p + 2] < 90) green++;
            }
            frame.red = red / (d.length / 4);
            frame.green = green / (d.length / 4);
          }
          frames.push(frame);
          image.close();
        }
        return { animated: track.animated, forever: track.repetitionCount === Infinity, frames };
      })()`)) as {
        animated: boolean;
        forever: boolean;
        frames: { ms: number; width: number; height: number; red?: number; green?: number }[];
      };
      expect(read.animated).toBe(true);
      expect(read.forever).toBe(true);
      expect(read.frames).toHaveLength(animation.frames);
      for (const frame of read.frames)
        expect([frame.width, frame.height]).toEqual([animation.width, animation.height]);
      // A tenth of a second each, the last but one perhaps less, and the last held as asked.
      const times = read.frames.map((frame) => frame.ms);
      expect(times.at(-1)).toBe(700);
      for (const ms of times.slice(0, -2)) expect(ms).toBe(100);
      expect(times.at(-2)).toBeLessThanOrEqual(100);
      const played = times.slice(0, -1).reduce((sum, ms) => sum + ms, 0) / 1000;
      expect(Math.abs(played + 1 / 30 - run.seconds)).toBeLessThan(0.02);
      const first = read.frames[0];
      const last = read.frames.at(-1)!;
      expect(first.red).toBeGreaterThan(0.01);
      expect(first.green).toBe(0);
      expect(last.green).toBeGreaterThan(0.01);
      expect(last.red).toBe(0);
    } finally {
      await page.close();
    }
  });

  it('treats a page served over plain http from another name as secure, as WebXR pages are', async () => {
    // The name is made to lead to this machine; the browser would not trust it by itself.
    const named = url.replace('127.0.0.1', 'app.unworn-test.example');
    const page = await open({
      url: named,
      device: 'virtual-reality',
      args: ['--host-resolver-rules=MAP app.unworn-test.example 127.0.0.1'],
    });
    try {
      expect(await page.evaluate('location.hostname')).toBe('app.unworn-test.example');
      expect(await page.evaluate('isSecureContext')).toBe(true);
      // So what a page has only in a secure context is there: here, the video encoder.
      await page.enterXR();
      await page.startRecording({ width: 128 });
      await page.command('wait', { ms: 100 });
      expect((await page.stopRecording()).frames).toBeGreaterThan(2);
    } finally {
      await page.close();
    }
  });

  it('waits for a button that the page makes after it has loaded', async () => {
    const page = await open({ url: `${url}?late=1200`, device: 'virtual-reality' });
    try {
      // Not there yet, and not waited for: the answer says so at once.
      await expect(page.enterXR({ waitMs: 0 })).rejects.toThrow('No control that starts');
      expect(await page.enterXR()).toEqual({ mode: 'immersive-vr', clicked: 'Enter VR' });
    } finally {
      await page.close();
    }
  });

  it('reports the frames of the last second only once the session has run for one', async () => {
    const page = await open({ device: 'virtual-reality' });
    try {
      await page.enterXR();
      const early = (await page.command('status')) as Record<string, any>;
      expect(early.session.framesSubmitted).toBeGreaterThan(0);
      expect(early.session.appFramesPerSecond).toBeNull();
      await page.command('wait', { ms: 1000 });
      const later = (await page.command('status')) as Record<string, any>;
      expect(later.session.appFramesPerSecond).toBeGreaterThan(10);
    } finally {
      await page.close();
    }
  });

  it('finds the button by its words or a selector, and lists the buttons when it cannot', async () => {
    const page = await open({ device: 'mixed-reality' });
    try {
      await expect(page.enterXR({ text: 'Launch', waitMs: 300 })).rejects.toThrow(
        'The controls on the page are: "Enter VR", "Start AR", "About".',
      );
      expect(await page.enterXR({ selector: '#ar' })).toEqual({
        mode: 'immersive-ar',
        clicked: 'Start AR',
      });
    } finally {
      await page.close();
    }
  });

  it("runs the headset's own tracker when asked", async () => {
    const page = await open({ device: 'mixed-reality', tracking: 'vio' });
    try {
      await page.enterXR({ mode: 'immersive-ar' });
      await page.command('look', { yaw: 20 });
      const status = (await page.command('status')) as Record<string, any>;
      expect(status.tracking.standIn).toBe(false);
      expect(status.tracking.tracking).toBe(true);
      // The page is given the tracker's estimate: close to the truth, and not the truth.
      expect(status.tracking.positionErrorMm).toBeGreaterThan(0);
      expect(status.tracking.positionErrorMm).toBeLessThan(60);
      expect(status.tracking.orientationErrorDeg).toBeLessThan(2);
    } finally {
      await page.close();
    }
  });

  it('speaks the coordinates the page draws in, also after the page has moved them', async () => {
    const page = await open({ device: 'virtual-reality' });
    const cube = [0, 1.6, -1.5];
    /** How far the ray the page was given with its last select passes from the red cube. */
    const miss = async () => {
      const selects = (await page.evaluate('app.selects')) as {
        origin: number[];
        direction: number[];
      }[];
      const { origin, direction } = selects[selects.length - 1];
      const to = cube.map((v, i) => v - origin[i]);
      const along = to.reduce((sum, v, i) => sum + v * direction[i], 0);
      return Math.hypot(...to.map((v, i) => v - along * direction[i]));
    };
    try {
      await page.enterXR();
      // The page asks for a second space, which it does not draw in. The commands keep to the
      // one it asks the viewer's pose in.
      await page.evaluate('app.askForLocal()');
      await page.command('wait', { ms: 50 });
      const before = (await page.command('status')) as Record<string, any>;
      expect(before.session.referenceSpace).toBe('local-floor');
      expect(before.head.position[1]).toBeGreaterThan(1.5);
      await page.command('click', { target: cube });
      expect(await miss()).toBeLessThan(0.05);

      // The page moves its space, as a teleport does: half a metre aside and a twelfth of a
      // turn. The cube is drawn at the same coordinates as before, which is now another place.
      await page.evaluate('app.teleport(0.5, 0, 0.3, 30)');
      await page.command('wait', { ms: 50 });
      const after = (await page.command('status')) as Record<string, any>;
      expect(after.session.referenceSpace).toBe('local-floor, moved by the page');
      // The head is reported where the page itself is told it is.
      const head = (await page.evaluate('app.head')) as number[];
      for (let i = 0; i < 3; i++) expect(after.head.position[i]).toBeCloseTo(head[i], 1);
      expect(Math.abs(after.head.position[0] - before.head.position[0])).toBeGreaterThan(0.2);
      // And a point is taken in the moved coordinates: the same numbers reach the cube again.
      await page.command('click', { target: cube });
      expect(await miss()).toBeLessThan(0.05);
    } finally {
      await page.close();
    }
  });

  it('is a library for Node: the built module opens a page with nothing else given', async () => {
    const library = (await import(here('../dist/node.mjs'))) as typeof import('./library.js');
    expect(library.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(library.commands.map((command) => command.name)).toContain('click');
    expect(existsSync(here('../dist/types/cli/library.d.ts'))).toBe(true);
    // No `bundle`: the module finds the page script it was built with.
    const page = await library.HeadsetPage.open({
      url,
      device: 'virtual-reality',
      renderScale: SCALE,
    });
    try {
      await page.enterXR();
      const status = await page.command<import('./library.js').Status>('status');
      expect(status.session?.mode).toBe('immersive-vr');
      expect(status.room.seenByWearer).toBe(false);
      const picture = await page.screenshot({ width: 320 });
      expect(picture.width).toBe(320);
    } finally {
      await page.close();
    }
  });

  it('says when nothing answers at the address', async () => {
    await expect(open({ url: 'http://127.0.0.1:9/' })).rejects.toThrow(
      /Could not open .*127\.0\.0\.1:9/,
    );
    await expect(open({ url: 'localhost:5173' })).rejects.toThrow('is not a full address');
  });
});

// What an XRWebGLLayer gives a page to draw into, seen from both ends: the page in
// `testing/timers.html` waits with `setTimeout` and `setInterval` and reads the date, and writes
// down what `performance.now()` and `Date.now()` said each time.
describe("the page's timers and date", () => {
  type Entry = { what: string; at: number; date: number };
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const entries = async (page: HeadsetPage) => (await page.evaluate('window.log')) as Entry[];
  const happened = async (page: HeadsetPage) =>
    (await entries(page)).map((entry) => entry.what).filter((what) => what !== 'frame');

  it("are the browser's own before a session and after it, and the headset's during it", async () => {
    const page = await open({ url: `${url}timers.html`, device: 'virtual-reality' });
    try {
      // Before a session the page is an ordinary page: a timer needs no command to run, and
      // the date is today's.
      expect(await page.evaluate('new Promise((r) => setTimeout(() => r("ran"), 30))')).toBe('ran');
      expect(Math.abs(((await page.evaluate('Date.now()')) as number) - Date.now())).toBeLessThan(
        10_000,
      );

      await page.enterXR();
      await page.evaluate('window.startTimers()');
      // Timers with no delay ran at once, with no command to move time on.
      await sleep(300);
      expect((await happened(page)).slice(-4)).toEqual(['set', 'chain 1', 'chain 2', 'chain 3']);
      // Nothing else did, however much real time passes: and the date stands still.
      const before = (await page.evaluate('({ date: Date.now(), now: performance.now() })')) as {
        date: number;
        now: number;
      };
      await sleep(700);
      expect(await page.evaluate('({ date: Date.now(), now: performance.now() })')).toEqual(before);
      expect((await happened(page)).at(-1)).toBe('chain 3');
      expect(page.newErrors()).toEqual([]);

      // 250 ms of simulated time: two turns of the interval, and the date is 250 ms on.
      await page.command('wait', { ms: 250 });
      expect((await happened(page)).slice(-2)).toEqual(['interval 100', 'interval 100']);
      expect(await page.evaluate('Date.now()')).toBe(before.date + 250);

      // The timer that throws: the command that carried time past it reports the error, and
      // the timers after it ran all the same.
      await page.command('wait', { ms: 350 });
      expect(page.newErrors().join(' ')).toContain('thrown by a timer');
      expect((await happened(page)).slice(-6)).toEqual([
        'interval 100',
        'interval 100',
        'interval 100',
        'after the error',
        'interval 100',
        'timeout 500',
      ]);

      // Each ran at its own instant of simulated time, between the frames around it.
      const log = await entries(page);
      const set = log.find((entry) => entry.what === 'set')!;
      const at = (what: string) =>
        log.filter((entry) => entry.what === what).map((entry) => Math.round(entry.at - set.at));
      expect(at('interval 100')).toEqual([100, 200, 300, 400]);
      expect(at('after the error')).toEqual([301]);
      expect(at('timeout 500')).toEqual([500]);
      const timeout = log.findIndex((entry) => entry.what === 'timeout 500');
      const frames = log.filter((entry) => entry.what === 'frame');
      const period = frames[frames.length - 1]!.at - frames[frames.length - 2]!.at;
      expect(period).toBeGreaterThan(5);
      const frameBefore = log
        .slice(0, timeout)
        .reverse()
        .find((entry) => entry.what === 'frame')!;
      const frameAfter = log.slice(timeout).find((entry) => entry.what === 'frame')!;
      expect(frameBefore.at).toBeLessThanOrEqual(log[timeout]!.at);
      expect(frameAfter.at).toBeGreaterThanOrEqual(log[timeout]!.at);
      expect(frameAfter.at - frameBefore.at).toBeCloseTo(period, 3);
      // The date and performance.now() moved together.
      expect(log[timeout]!.date - set.date).toBe(500);

      // A timer that is still waiting when the session ends goes on in real time.
      await page.evaluate(
        'window.later = new Promise((r) => setTimeout(() => r(window.unworn.presenting), 1000)), 1',
      );
      await page.command('wait', { ms: 600 });
      const dateInSession = (await page.evaluate('Date.now()')) as number;
      await page.exitXR();
      expect(await page.evaluate('window.later')).toBe(false);
      // The date did not jump back or forward, and it moves again.
      const dateAfter = (await page.evaluate('Date.now()')) as number;
      expect(dateAfter).toBeGreaterThanOrEqual(dateInSession + 350);
      expect(dateAfter).toBeLessThan(dateInSession + 10_000);
      expect(await page.evaluate('new Promise((r) => setTimeout(() => r("ran"), 30))')).toBe('ran');
    } finally {
      await page.close();
    }
  });

  it('are left alone when the page is opened with real page time', async () => {
    const page = await open({
      url: `${url}timers.html`,
      device: 'virtual-reality',
      pageTime: 'real',
    });
    try {
      await page.enterXR();
      await page.evaluate('window.startTimers()');
      await sleep(700);
      // Real time ran them, with no command.
      expect(await happened(page)).toContain('timeout 500');
    } finally {
      await page.close();
    }
  });
});

// `testing/layer.html` draws a flat test card into each eye and says what it was given, and the
// pictures are the frames as the headset got them.
describe('the framebuffer of an XRWebGLLayer', () => {
  /** What the page says of itself. */
  interface CardState {
    frames: number;
    canvasBefore: [number, number];
    canvasDuring: [number, number];
    canvasAfter: [number, number] | null;
    hasFramebuffer: boolean;
    framebuffer: [number, number];
    viewports: [number, number, number, number][];
    antialias: boolean;
    bits: { alpha: number; depth: number; stencil: number; samples: number };
    statusInFrame: boolean;
    softEdgePixels: number | null;
    glErrors: string[];
    contextLost: number;
    contextRestored: number;
    framebuffersSeen: number;
    stateChanges: string[];
    stateChecks: number;
  }
  const FIELDS = [
    'frames',
    'canvasBefore',
    'canvasDuring',
    'canvasAfter',
    'hasFramebuffer',
    'framebuffer',
    'viewports',
    'antialias',
    'bits',
    'statusInFrame',
    'softEdgePixels',
    'glErrors',
    'contextLost',
    'contextRestored',
    'framebuffersSeen',
    'stateChanges',
    'stateChecks',
  ];
  const stateOf = async (page: HeadsetPage) =>
    (await page.evaluate(
      `Object.fromEntries(${JSON.stringify(FIELDS)}.map((name) => [name, app[name]]))`,
    )) as CardState;

  const openCard = (query: string) =>
    open({ url: `${url}layer.html?${query}`, device: 'mixed-reality' });

  /** The frame the page drew, as the headset got it: the picture of each eye. */
  async function eyes(page: HeadsetPage): Promise<[Image, Image]> {
    const both = decodePng((await page.screenshot({ view: 'app', eye: 'both', width: 640 })).data);
    const half = both.width / 2;
    return [crop(both, 0, 0, half, both.height), crop(both, half, 0, half, both.height)];
  }

  interface Seen {
    state: CardState;
    left: Image;
    right: Image;
    /** What the wearer sees with the left eye. */
    worn: Image;
    /** What the page and the browser wrote to the console. */
    said: string[];
    errors: string[];
    /** The size of the canvas once the session had ended. */
    canvasAfter: [number, number] | null;
  }
  const seenBefore = new Map<string, Promise<Seen>>();
  /** Open the card with a query, let it draw for a moment, look, end the session, and close. */
  function seen(query: string): Promise<Seen> {
    let result = seenBefore.get(query);
    if (!result) {
      result = (async () => {
        const page = await openCard(query);
        try {
          await page.enterXR();
          await page.command('wait', { ms: 100 });
          const [left, right] = await eyes(page);
          const worn = decodePng((await page.screenshot({ view: 'wearer', width: 320 })).data);
          const state = await stateOf(page);
          await page.evaluate('app.end()');
          return {
            state,
            left,
            right,
            worn,
            said: page.logs({ limit: 50 }).map((entry) => entry.text),
            errors: page.newErrors(),
            canvasAfter: (await stateOf(page)).canvasAfter,
          };
        } finally {
          await page.close();
        }
      })();
      seenBefore.set(query, result);
    }
    return result;
  }

  // Where things are on the card, in fractions of an eye's picture from its top left.
  const PLACE = {
    eye: [0.125, 0.125],
    depth: [0.875, 0.125],
    stencil: [0.125, 0.875],
    stencilCorner: [0.03, 0.97],
    green: [0.875, 0.875],
    triangle: [0.47, 0.55],
    clear: [0.5, 0.08],
  } as const;
  // The colours of the card, as a picture of the app's frame shows them. What is see-through
  // is shown over a dark grey checkerboard; the green is drawn half see-through.
  const COLOURS: Record<string, readonly [number, number, number]> = {
    red: [255, 0, 0],
    blue: [0, 0, 255],
    magenta: [255, 0, 255],
    cyan: [0, 255, 255],
    yellow: [255, 255, 0],
    white: [255, 255, 255],
    black: [0, 0, 0],
    'see-through': [61, 61, 61],
    'green, half see-through': [36, 191, 36],
    'green, opaque': [0, 128, 0],
  };
  /** The name of the colour at a place of a picture, or its numbers when it is none of the card's. */
  function colourNameAt(picture: Image, place: readonly [number, number]): string {
    const colour = colourAt(picture, place[0], place[1]);
    for (const [name, expected] of Object.entries(COLOURS)) {
      if (colour.every((value, channel) => Math.abs(value - expected[channel]) <= 14)) return name;
    }
    return colour.map(Math.round).join(', ');
  }

  /** Is this eye's picture the card, as a framebuffer with these buffers shows it? */
  function expectCard(
    picture: Image,
    card: { eye: 'left' | 'right'; seeThrough: boolean; depth?: boolean; stencil?: boolean },
  ): void {
    const { eye, seeThrough, depth = true, stencil = false } = card;
    const clear = seeThrough ? 'see-through' : 'black';
    expect({
      eye: colourNameAt(picture, PLACE.eye),
      depth: colourNameAt(picture, PLACE.depth),
      stencil: colourNameAt(picture, PLACE.stencil),
      stencilCorner: colourNameAt(picture, PLACE.stencilCorner),
      green: colourNameAt(picture, PLACE.green),
      triangle: colourNameAt(picture, PLACE.triangle),
      clear: colourNameAt(picture, PLACE.clear),
    }).toEqual({
      eye: eye === 'left' ? 'red' : 'blue',
      // Magenta is drawn in front of cyan: without a depth buffer the cyan, drawn last, stays.
      depth: depth ? 'magenta' : 'cyan',
      // Yellow goes through a stencil that passes the middle of its square: without a stencil
      // buffer it fills the square to the corner.
      stencil: 'yellow',
      stencilCorner: stencil ? clear : 'yellow',
      green: seeThrough ? 'green, half see-through' : 'green, opaque',
      triangle: 'white',
      clear,
    });
  }

  const isBlack = (r: number, g: number, b: number) => r < 12 && g < 12 && b < 12;
  const isBoard = (r: number, g: number, b: number) =>
    Math.abs(r - g) < 4 && Math.abs(g - b) < 4 && r > 40 && r < 85;

  it('gives each eye its half of a framebuffer of its own, the right way up, see-through where the page left it clear', async () => {
    const { state, left, right, errors } = await seen('mode=ar');
    expect(errors).toEqual([]);
    expect(state.glErrors).toEqual([]);
    expect(state.hasFramebuffer).toBe(true);
    expect(state.statusInFrame).toBe(true);
    expect(state.framebuffer).toEqual([640, 320]);
    expect(state.viewports).toEqual([
      [0, 0, 320, 320],
      [320, 0, 320, 320],
    ]);
    expect(state.bits).toEqual({ alpha: 8, depth: 24, stencil: 0, samples: 4 });
    expectCard(left, { eye: 'left', seeThrough: true });
    expectCard(right, { eye: 'right', seeThrough: true });
  });

  it('shows the room around what an AR page draws, also on a canvas that has no alpha channel', async () => {
    const withAlpha = await seen('mode=ar');
    const without = await seen('mode=ar&alpha=0');
    expect(without.errors).toEqual([]);
    expect(without.state.glErrors).toEqual([]);
    expect(without.state.bits.alpha).toBe(8);
    expectCard(without.left, { eye: 'left', seeThrough: true });
    expectCard(without.right, { eye: 'right', seeThrough: true });
    // The wearer sees the card's squares and the room around them: black is the edge of the
    // lenses and no more. A frame that hid the room would leave four fifths of the view black.
    expect(share(without.worn, isRed)).toBeGreaterThan(0.005);
    expect(share(without.worn, isBlack)).toBeLessThan(0.3);
    expect(difference(without.worn, withAlpha.worn).share).toBeLessThan(0.001);
    // Nothing is said about the canvas: there is nothing the page has to change.
    expect(without.said.filter((text) => text.startsWith('Unworn:'))).toEqual([]);
  });

  it('shows nothing of a frame that a page draws to the canvas and not to the framebuffer of the layer', async () => {
    const right = await seen('mode=ar');
    expect(share(right.left, isRed)).toBeGreaterThan(0.03);
    expect(share(right.worn, isRed)).toBeGreaterThan(0.005);

    const wrong = await seen('mode=ar&target=canvas');
    expect(wrong.errors).toEqual([]);
    expect(wrong.state.frames).toBeGreaterThan(5);
    // The frame is clear from edge to edge, and the wearer sees the room and nothing else.
    expect(share(wrong.left, isBoard)).toBe(1);
    expect(share(wrong.right, isBoard)).toBe(1);
    // (A few pixels of the room's own things are red; the card's square is a hundred times that.)
    expect(share(wrong.worn, isRed)).toBeLessThan(0.0005);
    expect(share(wrong.worn, isBlack)).toBeLessThan(0.3);

    // In a session that hides the room, the frame is black from edge to edge.
    const hidden = await seen('mode=vr&target=canvas');
    expect(share(hidden.left, isBlack)).toBe(1);
    expect(share(hidden.right, isBlack)).toBe(1);
    expect(share(hidden.worn, isBlack)).toBe(1);
  });

  it('is opaque in a session that hides the room, and when the layer is made without alpha', async () => {
    const virtual = await seen('mode=vr');
    expect(virtual.state.bits.alpha).toBe(8);
    expectCard(virtual.left, { eye: 'left', seeThrough: false });
    expectCard(virtual.right, { eye: 'right', seeThrough: false });

    const opaque = await seen('mode=ar&layerAlpha=0');
    expect(opaque.errors).toEqual([]);
    expect(opaque.state.bits.alpha).toBe(0);
    expectCard(opaque.left, { eye: 'left', seeThrough: false });
    // The layer covers the room: the wearer sees the card on black.
    expect(share(opaque.worn, isBlack)).toBeGreaterThan(0.7);
    expect(share(opaque.worn, isRed)).toBeGreaterThan(0.005);
  });

  it('makes the framebuffer the fraction of the recommended size that framebufferScaleFactor asks for', async () => {
    for (const [scale, width, height] of [
      [0.5, 320, 160],
      [2, 1280, 640],
    ] as const) {
      const { state, left, right, errors } = await seen(`mode=ar&scale=${scale}`);
      expect(errors).toEqual([]);
      expect(state.framebuffer).toEqual([width, height]);
      expect(state.canvasDuring).toEqual([width, height]);
      expect(state.viewports).toEqual([
        [0, 0, width / 2, height],
        [width / 2, 0, width / 2, height],
      ]);
      expectCard(left, { eye: 'left', seeThrough: true });
      expectCard(right, { eye: 'right', seeThrough: true });
    }
  });

  it('antialiases the framebuffer when the layer asks for it, whatever the canvas is', async () => {
    // Pixels on the triangle's slanted edges that are part white: in the framebuffer as the page
    // reads it back, and in the picture of the frame the headset got.
    const partWhite = (picture: Image) =>
      share(
        crop(
          picture,
          picture.width / 4,
          Math.floor(picture.height / 4),
          picture.width / 2,
          Math.floor(picture.height / 2),
        ),
        (_r, _g, b) => b > 100 && b < 235,
      );

    // A canvas that is not antialiased, a layer that is (the default).
    const smooth = await seen('mode=ar&antialias=0');
    expect(smooth.state.antialias).toBe(true);
    expect(smooth.state.bits.samples).toBeGreaterThan(1);
    expect(smooth.state.softEdgePixels).toBeGreaterThan(100);
    expectCard(smooth.left, { eye: 'left', seeThrough: true });

    // An antialiased canvas (the default), a layer that asks for none.
    const hard = await seen('mode=ar&layerAntialias=0');
    expect(hard.state.antialias).toBe(false);
    expect(hard.state.bits.samples).toBe(0);
    expect(hard.state.softEdgePixels).toBe(0);
    expectCard(hard.left, { eye: 'left', seeThrough: true });

    // The picture is scaled, which softens every edge a little; smoothed edges are softer still.
    expect(partWhite(smooth.left)).toBeGreaterThan(1.5 * partWhite(hard.left));
  });

  it('gives the framebuffer the depth and stencil buffers the layer was made with', async () => {
    for (const { query, depth, stencil } of [
      { query: 'mode=ar', depth: true, stencil: false },
      { query: 'mode=ar&layerStencil=1', depth: true, stencil: true },
      { query: 'mode=ar&layerDepth=0', depth: false, stencil: false },
      { query: 'mode=ar&layerDepth=0&layerStencil=1', depth: false, stencil: true },
    ]) {
      const { state, left, right, errors } = await seen(query);
      expect(errors).toEqual([]);
      expect(state.glErrors).toEqual([]);
      expect(state.bits.depth > 0).toBe(depth);
      expect(state.bits.stencil > 0).toBe(stencil);
      expectCard(left, { eye: 'left', seeThrough: true, depth, stencil });
      expectCard(right, { eye: 'right', seeThrough: true, depth, stencil });
    }
  });

  it('hands over the same frame from every kind of canvas, and gives the canvas its size back', async () => {
    const reference = await seen('mode=ar');
    // Where the canvas cannot hold the frame's alpha in its own alpha channel, it is twice as
    // high for the session, with the alpha written above the colour.
    for (const { canvas, rows } of [
      { canvas: '', rows: 1 },
      { canvas: '&antialias=0', rows: 1 },
      { canvas: '&alpha=0', rows: 2 },
      { canvas: '&premultipliedAlpha=0', rows: 2 },
      { canvas: '&alpha=0&antialias=0', rows: 2 },
      { canvas: '&premultipliedAlpha=0&antialias=0&depth=0&stencil=1', rows: 2 },
    ]) {
      const { state, left, right, errors, canvasAfter } = await seen(`mode=ar${canvas}`);
      expect(errors).toEqual([]);
      expect(state.glErrors).toEqual([]);
      expect(state.framebuffer).toEqual([640, 320]);
      expect(state.canvasBefore).toEqual([320, 160]);
      expect(state.canvasDuring).toEqual([640, 320 * rows]);
      expect(canvasAfter).toEqual([320, 160]);
      expect(difference(left, reference.left).largest).toBeLessThanOrEqual(2);
      expect(difference(right, reference.right).largest).toBeLessThanOrEqual(2);
    }
  });

  it('leaves the WebGL state of the page as it found it', async () => {
    // The page leaves every piece of state it can in an awkward shape whenever it gives control
    // back, and compares when it gets control again: after making the layer, between frames
    // (those whose picture is taken and those whose picture is not), and after the session.
    for (const { query, card } of [
      { query: 'mode=ar&state=odd', card: { seeThrough: true } },
      // The canvas's read buffer taken away as well: the browser cannot copy such a canvas, so
      // the layer has to give it one for as long as the headset takes to copy the frame.
      { query: 'mode=ar&state=odd&unreadable=1', card: { seeThrough: true } },
      {
        query: 'mode=ar&state=odd&alpha=0&layerStencil=1',
        card: { seeThrough: true, stencil: true },
      },
      {
        query: 'mode=ar&state=odd&premultipliedAlpha=0&antialias=0&layerDepth=0&layerStencil=1',
        card: { seeThrough: true, depth: false, stencil: true },
      },
      {
        query: 'mode=vr&state=odd&layerAntialias=0&layerDepth=0',
        card: { seeThrough: false, depth: false },
      },
    ]) {
      const page = await openCard(query);
      try {
        await page.enterXR();
        for (let i = 0; i < 4; i++) {
          await page.command('wait', { ms: 40 });
          const [left, right] = await eyes(page);
          expectCard(left, { eye: 'left', ...card });
          expectCard(right, { eye: 'right', ...card });
        }
        const during = await stateOf(page);
        expect(during.stateChanges).toEqual([]);
        expect(during.glErrors).toEqual([]);
        expect(during.stateChecks).toBeGreaterThan(10);
        await page.evaluate('app.end()');
        const after = await stateOf(page);
        expect(after.stateChanges).toEqual([]);
        expect(after.glErrors).toEqual([]);
        expect(after.stateChecks).toBe(during.stateChecks + 1);
        expect(after.canvasAfter).toEqual(after.canvasBefore);
        expect(page.newErrors()).toEqual([]);
      } finally {
        await page.close();
      }
    }
  });

  it('takes no drawing into the framebuffer between frames', async () => {
    const page = await openCard('mode=ar');
    try {
      await page.enterXR();
      await page.command('wait', { ms: 50 });
      // The page tries to paint the whole framebuffer magenta from outside a frame.
      expect(await page.evaluate('app.drawOutsideAFrame()')).toEqual({
        complete: false,
        // INVALID_FRAMEBUFFER_OPERATION
        error: '0x506',
      });
      await page.command('wait', { ms: 50 });
      const [left, right] = await eyes(page);
      expectCard(left, { eye: 'left', seeThrough: true });
      expectCard(right, { eye: 'right', seeThrough: true });
      expect((await stateOf(page)).glErrors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('makes the framebuffer again when the page gets its WebGL context back', async () => {
    const page = await openCard('mode=ar');
    const until = async (what: string, expression: string) => {
      for (let i = 0; i < 100; i++) {
        if (await page.evaluate(expression)) return;
        await page.command('wait', { ms: 20 });
      }
      throw new Error(`Waited in vain for ${what}`);
    };
    try {
      await page.enterXR();
      await page.command('wait', { ms: 50 });
      expectCard((await eyes(page))[0], { eye: 'left', seeThrough: true });

      await page.evaluate('app.loseContext()');
      await until('the context to be lost', 'app.contextLost === 1');
      // The session goes on: the page gets its frames, and nothing throws.
      const frames = (await stateOf(page)).frames;
      await page.command('wait', { ms: 100 });
      expect((await stateOf(page)).frames).toBeGreaterThan(frames + 3);
      expect(page.newErrors()).toEqual([]);

      await page.evaluate('app.restoreContext()');
      await until('the context to come back', 'app.contextRestored === 1');
      await page.command('wait', { ms: 100 });
      const [left, right] = await eyes(page);
      expectCard(left, { eye: 'left', seeThrough: true });
      expectCard(right, { eye: 'right', seeThrough: true });
      const state = await stateOf(page);
      // The old framebuffer went with the old context; the layer has a new one.
      expect(state.framebuffersSeen).toBe(2);
      expect(state.statusInFrame).toBe(true);
      expect(state.framebuffer).toEqual([640, 320]);
      expect(state.glErrors).toEqual([]);
      expect(page.newErrors()).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('keeps the canvas as the framebuffer of a WebGL 1 context, and says what a canvas without alpha hides', async () => {
    const plain = await seen('mode=ar&webgl=1');
    expect(plain.errors).toEqual([]);
    expect(plain.state.hasFramebuffer).toBe(false);
    expect(plain.state.framebuffer).toEqual([640, 320]);
    expect(plain.state.canvasDuring).toEqual([640, 320]);
    expect(plain.canvasAfter).toEqual([320, 160]);
    expectCard(plain.left, { eye: 'left', seeThrough: true });
    expectCard(plain.right, { eye: 'right', seeThrough: true });
    expect(plain.said.filter((text) => text.startsWith('Unworn:'))).toEqual([]);

    // Without an alpha channel in the canvas there is none in the frame: the room is hidden,
    // and the page is told so once.
    const opaque = await seen('mode=ar&webgl=1&alpha=0');
    expect(opaque.errors).toEqual([]);
    expectCard(opaque.left, { eye: 'left', seeThrough: false });
    expect(share(opaque.worn, isBlack)).toBeGreaterThan(0.7);
    expect(
      opaque.said.filter((text) => /^Unworn: .*WebGL 1.*alpha: false/.test(text)),
    ).toHaveLength(1);
  });
});

describe('the command-line tool', () => {
  const run = promisify(execFile);
  const session = `test-${process.pid}`;
  const unworn = async (...words: string[]) => {
    const { stdout } = await run(process.execPath, [cli, ...words, `--session=${session}`]);
    return JSON.parse(stdout) as Record<string, any>;
  };

  it('keeps a page open between commands', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'unworn-test-'));
    try {
      const opened = await unworn(
        'open',
        url,
        '--device',
        'virtual-reality',
        '--render-scale',
        String(SCALE),
        '--enter',
      );
      expect(opened.session).toEqual({ mode: 'immersive-vr', clicked: 'Enter VR' });

      const looked = await unworn('look', '--yaw', '-90');
      expect(looked.head.yaw).toBeCloseTo(-90, 0);

      const file = join(folder, 'view.png');
      const shot = await unworn('screenshot', '--view', 'app', '--out', file);
      expect(shot.file).toBe(file);
      expect(share(decodePng(readFileSync(file)), isBlue)).toBeGreaterThan(0.01);

      const value = await unworn('evaluate', 'app.mode');
      expect(value).toEqual({ value: 'immersive-vr' });

      // A recording between two commands, saved where the command line says.
      expect((await unworn('record_start', '--width', '128')).recording).toBe(true);
      await unworn('look', '--yaw', '20');
      const video = join(folder, 'runs', 'turn.webm');
      const recorded = await unworn('record_stop', '--out', video);
      expect(recorded.file).toBe(video);
      expect(recorded.strip).toBe(join(folder, 'runs', 'turn.png'));
      expect(readFileSync(video).length).toBe(recorded.bytes);
      expect(decodePng(readFileSync(recorded.strip)).width).toBeGreaterThan(128);

      // The same as an animated picture, by the ending of the file's name.
      await unworn('record_start', '--width', '128');
      await unworn('look', '--yaw', '-20');
      const moving = join(folder, 'runs', 'back.webp');
      const animated = await unworn('record_stop', '--out', moving, '--animation-fps', '10');
      expect(animated).toMatchObject({ mimeType: 'image/webp', framesPerSecond: 10, file: moving });
      const webp = readFileSync(moving);
      expect(webp.length).toBe(animated.bytes);
      expect(webp.subarray(8, 16).toString('latin1')).toBe('WEBPVP8X');

      const failed = await run(process.execPath, [
        cli,
        'look',
        '--yaw',
        'x',
        `--session=${session}`,
      ]).then(
        () => null,
        (error: { code: number; stderr: string }) => error,
      );
      expect(failed?.code).toBe(2);
      expect(failed?.stderr).toContain('--yaw takes a number');
    } finally {
      const closed = await unworn('close');
      expect(closed.openPages).toEqual([]);
      rmSync(folder, { recursive: true, force: true });
    }
    // With the page closed, the background process has gone.
    const after = await run(process.execPath, [cli, 'status', `--session=${session}`]).then(
      () => null,
      (error: { code: number; stderr: string }) => error,
    );
    expect(after?.stderr).toContain('No page is open');
    // …and has left nothing behind: its log is kept only if it dies.
    const { log } = sessionPaths(session);
    if (log) {
      const deadline = Date.now() + 10_000;
      while (existsSync(log) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      expect(existsSync(log)).toBe(false);
    }
  });

  it('gives each project folder a browser of its own when no session is named', async () => {
    const base = mkdtempSync(join(tmpdir(), 'unworn-test-'));
    const one = join(base, 'one');
    const two = join(base, 'two');
    const deep = join(one, 'src', 'deep');
    for (const folder of [deep, two]) mkdirSync(folder, { recursive: true });
    for (const folder of [one, two]) writeFileSync(join(folder, 'package.json'), '{}');
    // No UNWORN_SESSION from outside: these commands name no session at all.
    const env = { ...process.env, UNWORN_SESSION: '' };
    const from = async (cwd: string, ...words: string[]) => {
      const { stdout } = await run(process.execPath, [cli, ...words], { cwd, env });
      return JSON.parse(stdout) as Record<string, any>;
    };
    const fails = (cwd: string, ...words: string[]) =>
      run(process.execPath, [cli, ...words], { cwd, env }).then(
        () => null,
        (error: { code: number; stderr: string }) => error,
      );
    try {
      await from(one, 'open', url, '--device', 'virtual-reality', '--render-scale', String(SCALE));
      // Anywhere inside the project is the same session…
      expect((await from(deep, 'status')).device.name).toMatch(/virtual/i);
      // …and another project has none, and is told where pages are open.
      const other = await fails(two, 'status');
      expect(other?.code).toBe(2);
      expect(other?.stderr).toContain('No page is open for this folder');
      const name =
        /Pages are open in (?:another session|other sessions): (.*)\. Add --session/.exec(
          other?.stderr ?? '',
        )?.[1];
      expect(name).toMatch(/"one-[0-9a-f]{6}"/);
      // Its own page is its own: closing it leaves the first one open.
      await from(two, 'open', url, '--render-scale', String(SCALE));
      expect((await from(two, 'status')).device.name).toMatch(/mixed/i);
      expect((await from(two, 'close')).openPages).toEqual([]);
      expect((await from(one, 'status')).device.name).toMatch(/virtual/i);
      // A session can be reached by its name from anywhere.
      const session = /"(one-[0-9a-f]{6})"/.exec(name ?? '')![1];
      expect((await from(two, 'status', '--session', session)).device.name).toMatch(/virtual/i);
      expect((await from(deep, 'close')).openPages).toEqual([]);
      expect((await fails(one, 'status'))?.stderr).toContain('No page is open');
    } finally {
      await fails(one, 'close');
      await fails(two, 'close');
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('serves the tools over MCP on standard input and output', async () => {
    const child = spawn(process.execPath, [cli, 'mcp'], { stdio: ['pipe', 'pipe', 'inherit'] });
    const lines = createInterface({ input: child.stdout });
    const waiting = new Map<number, (answer: any) => void>();
    lines.on('line', (line) => {
      const answer = JSON.parse(line);
      waiting.get(answer.id)?.(answer);
    });
    let id = 0;
    const request = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<any>((resolve) => {
        const mine = ++id;
        waiting.set(mine, resolve);
        const meta = {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
        };
        child.stdin.write(
          JSON.stringify({ jsonrpc: '2.0', id: mine, method, params: { ...params, _meta: meta } }) +
            '\n',
        );
      });
    const tool = async (name: string, args: Record<string, unknown> = {}) => {
      const answer = await request('tools/call', { name, arguments: args });
      return answer.result;
    };
    try {
      const discovered = await request('server/discover');
      expect(discovered.result.capabilities).toEqual({ tools: {} });
      const listed = await request('tools/list');
      expect(listed.result.tools.length).toBeGreaterThan(15);

      const opened = await tool('open', {
        url,
        device: 'virtual-reality',
        renderScale: SCALE,
        enter: true,
      });
      expect(opened.isError).toBe(false);
      expect(JSON.parse(opened.content[0].text).session.mode).toBe('immersive-vr');

      const clicked = await tool('click', { target: [0, 1.6, -1.5] });
      expect(JSON.parse(clicked.content[0].text).hand.space).toBe('local-floor');

      const shot = await tool('screenshot', { view: 'app', width: 320 });
      expect(shot.content[1].type).toBe('image');
      expect(shot.content[1].mimeType).toBe('image/png');
      const picture = decodePng(Buffer.from(shot.content[1].data, 'base64'));
      expect(picture.width).toBe(320);
      expect(share(picture, isRed)).toBeGreaterThan(0.01);

      const wrong = await tool('walk', { forward: 'far' });
      expect(wrong.isError).toBe(true);
      expect(wrong.content[0].text).toContain('forward must be a number');
    } finally {
      // The input ending is the signal to stop: the browser is closed and the process exits.
      child.stdin.end();
      const code = await new Promise((resolve) => child.once('exit', resolve));
      expect(code).toBe(0);
    }
    expect(existsSync(cli)).toBe(true);
  });
});
