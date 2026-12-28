// The app's tests. They serve the app with Vite, open it in headless Chrome on a simulated headset
// (https://github.com/jasonbhalla/unworn), put a wearer in it, and check what the app did.

import { mkdir, writeFile } from 'node:fs/promises';
import { HeadsetPage, readPixels } from 'unworn';
import { createServer } from 'vite';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';

const results = new URL('../test-results/', import.meta.url);
const ALL_OUT = { red: false, green: false, blue: false, yellow: false };

/** How to tell each lamp's colour from the rest of the picture. */
const COLORS = {
  red: (r, g, b) => r > 150 && g < 80 && b < 80,
  green: (r, g, b) => g > 130 && r < 90 && b < 120,
  blue: (r, g, b) => b > 170 && r < 90 && g < 130,
  yellow: (r, g, b) => r > 160 && g > 130 && b < 80,
  white: (r, g, b) => r > 235 && g > 235 && b > 235,
};

let server;
let page;

/** What the app says about its lamps: { red: false, green: true, … }. */
const lit = () => page.evaluate('app.lit');

/** What the wearer sees through the lens, also kept as a file for a person to look at. */
async function see(saveAs) {
  const picture = await page.screenshot();
  if (saveAs) await writeFile(new URL(saveAs, results), picture.data);
  return readPixels(picture);
}

/** Pull the trigger on the middle of what is seen in a colour. */
async function clickOn(color) {
  const found = (await see()).find(COLORS[color]);
  expect(found, `nothing ${color} in view`).not.toBeNull();
  const { events } = await page.command('click', { pixel: found.pixel });
  expect(events).toEqual(['selectstart', 'select', 'selectend']);
}

beforeAll(async () => {
  await mkdir(results, { recursive: true });
  // The project's own development server, on a port that is free.
  server = await createServer({ logLevel: 'warn', server: { host: '127.0.0.1' } });
  await server.listen();
});

afterAll(() => server?.close());

// Every test starts with a fresh page and a wearer who has just put the headset on.
beforeEach(async () => {
  const opened = await HeadsetPage.open({
    url: server.resolvedUrls.local[0],
    device: 'virtual-reality',
    // A machine with no graphics card draws in software: smaller frames keep that quick.
    renderScale: 0.5,
  });
  page = opened;
  await page.enterXR(); // presses three.js's own "ENTER VR" button
  return async () => {
    try {
      // Whatever the app threw or wrote to the console as an error fails its test.
      expect(opened.newErrors()).toEqual([]);
    } finally {
      await opened.close();
    }
  };
});

test('the app enters VR and draws every frame of the display', async () => {
  const { session } = await page.command('status');
  expect(session.mode).toBe('immersive-vr');
  expect(session.framesSubmitted).toBeGreaterThan(0);

  const before = await page.evaluate('app.frames');
  await page.command('wait', { ms: 500 });
  expect(await page.evaluate('app.frames')).toBe(before + 45); // 90 frames a second

  // The two lamps in front are in view; the ones beside and behind are not.
  const picture = await see('start.png');
  expect(picture.find(COLORS.red)).not.toBeNull();
  expect(picture.find(COLORS.green)).not.toBeNull();
  expect(picture.find(COLORS.blue)).toBeNull();
  expect(picture.find(COLORS.yellow)).toBeNull();
});

test('the trigger lights the lamp it is aimed at, and only that one', async () => {
  await clickOn('red');
  expect(await lit()).toEqual({ ...ALL_OUT, red: true });

  // The wearer sees it turn white.
  const picture = await see('red-lit.png');
  expect(picture.find(COLORS.red)).toBeNull();
  expect(picture.find(COLORS.white)).not.toBeNull();

  await clickOn('green');
  expect(await lit()).toEqual({ ...ALL_OUT, red: true, green: true });
});

test('a lit lamp goes out by itself three seconds later', async () => {
  await clickOn('red');
  // The app waits with setTimeout. In a session its timers follow the headset's clock, so these
  // three seconds pass as fast as the machine can simulate them, and to the millisecond.
  await page.command('wait', { ms: 2900 });
  expect((await lit()).red).toBe(true);
  await page.command('wait', { ms: 200 });
  expect((await lit()).red).toBe(false);
  expect((await see()).find(COLORS.red)).not.toBeNull();
});

test('a trigger pulled on empty space lights nothing', async () => {
  const { events } = await page.command('click', { pixel: [480, 200] });
  expect(events).toContain('select');
  expect(await lit()).toEqual(ALL_OUT);
});

test('the wearer turns round to the lamp behind them and lights it', async () => {
  expect((await see()).find(COLORS.yellow)).toBeNull();
  // The app says where its lamp is; look_at turns the head and says at which pixel it is seen.
  const { yellow } = await page.evaluate('app.positions');
  const { target } = await page.command('look_at', { target: yellow });
  await see('turned-round.png');
  await page.command('click', { pixel: target.pixel });
  expect(await lit()).toEqual({ ...ALL_OUT, yellow: true });
});

test('the wearer walks up to the lamp on their left and lights it', async () => {
  const { blue } = await page.evaluate('app.positions');
  const far = await page.command('look_at', { target: blue });
  const walk = await page.command('walk', { forward: 1 });
  expect(walk.blocked).toBe(false);
  const near = await page.command('locate', { target: blue });
  expect(far.target.distance - near.distance).toBeCloseTo(1, 1);

  await clickOn('blue');
  expect(await lit()).toEqual({ ...ALL_OUT, blue: true });
  await see('walked-to-blue.png');
});
