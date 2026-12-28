/**
 * The simulated headset attached to a page that Playwright or Puppeteer drives
 * (`attach()`), in a real browser: the same small WebXR app, the same steps,
 * once with each.
 *
 * Needs Chrome, Chromium or Edge, and the built files (`npm run test:browser`
 * builds them first). The two libraries start the browser that is installed;
 * neither downloads one.
 */

import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import puppeteer from 'puppeteer-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { attach, type AttachedHeadset, type DriverPage } from './attach.js';
import { findChrome } from './chrome.js';
import { decodePng, isGreen, isRed, share } from './testing/png.js';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const bundle = readFileSync(here('../dist/unworn.js'), 'utf8');
const fixture = readFileSync(here('./testing/app.html'));
// Machines with no graphics card draw in software: small frames keep that quick.
const SCALE = 0.25;
// WebGL in software where there is no graphics card that works, as the tool's own browser has it.
const args = [
  '--enable-unsafe-swiftshader',
  '--ignore-gpu-blocklist',
  ...(process.env.UNWORN_CHROME_ARGS ?? '').split(/\s+/).filter(Boolean),
];

let server: Server;
let url: string;

beforeAll(async () => {
  server = createServer((request, response) => {
    if (request.url?.split('?')[0] === '/') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(fixture);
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

type Page = DriverPage & { goto(url: string): Promise<unknown> };

interface Driven {
  page: Page;
  newPage(): Promise<Page>;
  close(): Promise<unknown>;
}

const drivers: Record<string, () => Promise<Driven>> = {
  Playwright: async () => {
    const browser = await chromium.launch({ executablePath: findChrome() ?? undefined, args });
    const page = await browser.newPage();
    return { page, newPage: () => browser.newPage(), close: () => browser.close() };
  },
  Puppeteer: async () => {
    const browser = await puppeteer.launch({ executablePath: findChrome() ?? undefined, args });
    const page = await browser.newPage();
    return { page, newPage: () => browser.newPage(), close: () => browser.close() };
  },
};

describe.each(Object.keys(drivers))('attach() with %s', (name) => {
  let driven: Driven;
  let headset: AttachedHeadset;

  beforeAll(async () => {
    driven = await drivers[name]();
    headset = await attach(driven.page, {
      device: 'virtual-reality',
      bundle,
      renderScale: SCALE,
    });
  });

  afterAll(async () => {
    await driven?.close();
  });

  it('says so when the headset is not in the page yet', async () => {
    // Attached, but nothing has been loaded since.
    expect(await headset.installed()).toBe(false);
    await expect(headset.command('status')).rejects.toThrow(/before the page is loaded/);
  });

  it('is the WebXR device of the page that is loaded next, and starts its session', async () => {
    await driven.page.goto(url);
    expect(await headset.installed()).toBe(true);
    expect(await headset.presenting()).toBe(false);
    const entered = await headset.enterXR({ text: 'Enter VR' });
    expect(entered).toEqual({ mode: 'immersive-vr', clicked: 'Enter VR' });
    expect(await headset.presenting()).toBe(true);
    const status = await headset.command<{ session: { mode: string; framesSubmitted: number } }>(
      'status',
    );
    expect(status.session.mode).toBe('immersive-vr');
    expect(status.session.framesSubmitted).toBeGreaterThan(0);
    // The page is the driver's own as before.
    expect(await driven.page.evaluate('app.mode')).toBe('immersive-vr');
  });

  it('drives the wearer and shows what they see', async () => {
    const ahead = decodePng((await headset.screenshot()).data);
    expect(share(ahead, isRed)).toBeGreaterThan(0.01);
    expect(share(ahead, isGreen)).toBe(0);
    await headset.command('look', { yaw: 90 });
    const picture = await headset.screenshot({ width: 480 });
    expect(picture.mimeType).toBe('image/png');
    expect(picture.width).toBe(480);
    const left = decodePng(picture.data);
    expect(share(left, isGreen)).toBeGreaterThan(0.01);
    expect(share(left, isRed)).toBe(0);
  });

  it('pulls the trigger, and the page is given the events', async () => {
    const before = (await driven.page.evaluate('app.selects.length')) as number;
    const click = await headset.command<{ events: string[] }>('click', {
      target: [-1.5, 1.6, 0],
    });
    expect(click.events).toEqual(['selectstart', 'select', 'selectend']);
    expect(await driven.page.evaluate('app.selects.length')).toBe(before + 1);
  });

  it('reports a command that cannot be done in the words of the command', async () => {
    await expect(headset.command('look', { yaw: 'left' })).rejects.toThrow(/^look: /);
  });

  it('records a run', async () => {
    await headset.startRecording({ width: 320, fps: 10 });
    await headset.command('look', { yaw: -45 });
    const run = await headset.stopRecording({ stripFrames: 3 });
    expect(run.frames).toBeGreaterThan(2);
    expect(run.video.length).toBeGreaterThan(500);
    expect(decodePng(run.strip).width).toBeGreaterThan(300);
  });

  it('takes a picture of the page through the driver, and ends the session', async () => {
    const page = await headset.screenshot({ view: 'page' });
    expect(decodePng(page.data).width).toBeGreaterThan(100);
    await headset.exitXR();
    expect(await headset.presenting()).toBe(false);
    expect(await driven.page.evaluate('app.ended')).toBe(1);
  });

  it('gives the next page a headset with hands, if asked', async () => {
    const page = await driven.newPage();
    const hands = await attach(page, { device: 'virtual-reality', input: 'hands', bundle });
    await page.goto(url);
    const status = await hands.command<{
      input: string;
      hands: Record<'left' | 'right', { holds: string }>;
    }>('status');
    expect(status.input).toBe('hands');
    expect([status.hands.left.holds, status.hands.right.holds]).toEqual(['nothing', 'nothing']);
  });
});
