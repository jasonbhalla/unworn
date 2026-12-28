// The app's tests. They open the app in headless Chrome on a simulated headset
// (https://github.com/jasonbhalla/unworn), put a wearer in it, and check what the app did.

import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname } from 'node:path';
import { after, before, test } from 'node:test';
import { HeadsetPage, readPixels } from 'unworn';

const app = new URL('../app/', import.meta.url);
const results = new URL('../test-results/', import.meta.url);
const TYPES = { '.html': 'text/html', '.js': 'text/javascript' };

let server;
let page;

/** What the app says about its cubes: { red: false, green: true, … }. */
const lit = async () =>
  Object.fromEntries(await page.evaluate('app.cubes.map((cube) => [cube.name, cube.lit])'));

before(async () => {
  // Any way of serving the app will do; here, its folder from a port that is free.
  server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname;
    try {
      const body = await readFile(new URL(`.${path === '/' ? '/index.html' : path}`, app));
      response.writeHead(200, { 'content-type': TYPES[extname(path) || '.html'] ?? 'text/plain' });
      response.end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  page = await HeadsetPage.open({
    url: `http://127.0.0.1:${server.address().port}/`,
    device: 'virtual-reality',
    // A machine with no graphics card draws in software: smaller frames keep that quick.
    renderScale: 0.25,
  });
  await page.enterXR(); // presses the app's own "Enter VR" button
  await mkdir(results, { recursive: true });
});

after(async () => {
  await page?.close();
  server?.close();
});

test('the app draws on the headset', async () => {
  const status = await page.command('status');
  assert.equal(status.session.mode, 'immersive-vr');
  assert.ok(status.session.framesSubmitted > 0, 'the app submitted no frames');
  assert.equal(await page.evaluate('app.presenting'), true);
  // What the wearer sees through the lens, kept for a person to look at.
  const picture = await page.screenshot();
  await writeFile(new URL('start.png', results), picture.data);
});

test('the trigger lights the cube the controller points at', async () => {
  // The red cube is 1.5 m ahead, in the coordinates of the app's own reference space.
  const click = await page.command('click', { target: [0, 1.4, -1.5] });
  assert.ok(click.events.includes('select'), 'the app was given no select event');
  assert.deepEqual(await lit(), { red: true, green: false, blue: false });
});

test('the wearer turns to a cube and lights it by clicking where they see it', async () => {
  await page.command('look_at', { target: [-1.5, 1.4, 0] }); // the green cube, to the left
  // No coordinates for the click this time: the cube is found in the picture of what the wearer
  // sees, by its colour, and clicked at that pixel.
  const picture = readPixels(await page.screenshot());
  const green = picture.find((r, g, b) => g > 60 && g > 2 * r && g > 2 * b);
  assert.ok(green, 'nothing green in the picture of what the wearer sees');
  await page.command('click', { pixel: green.pixel });
  assert.deepEqual(await lit(), { red: true, green: true, blue: false });
  await writeFile(new URL('after-the-turn.png', results), (await page.screenshot()).data);
});

test('a second pull of the trigger puts a cube out', async () => {
  await page.command('click', { target: [0, 1.4, -1.5] });
  assert.equal((await lit()).red, false);
});

test('the app reported no errors', () => {
  assert.deepEqual(page.newErrors(), []);
});
