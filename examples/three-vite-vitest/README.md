# Test a three.js VR app with Vite and Vitest, with no headset

A project to copy: a three.js VR app built with Vite, Vitest tests that run it on a simulated
headset, and a workflow that runs those tests on every push. Nothing in the app knows it is being
tested, and no device, emulator extension or browser download is needed: the tests start the
Chrome that is installed and give the page [Unworn](https://github.com/jasonbhalla/unworn) as its
WebXR device.

```bash
npm install
npm test
```

```text
 ✓ the app enters VR and draws every frame of the display
 ✓ the trigger lights the lamp it is aimed at, and only that one
 ✓ a lit lamp goes out by itself three seconds later
 ✓ a trigger pulled on empty space lights nothing
 ✓ the wearer turns round to the lamp behind them and lights it
 ✓ the wearer walks up to the lamp on their left and lights it
```

It needs Node 22.12 or newer and Chrome, Chromium or Edge. The six tests take about seven seconds
on a desktop machine with a graphics card, and about fifteen where the browser draws in software.
`npm run dev` serves the app for a browser of your own.

## What is here

| File                         | What it is                                                                                          |
| ---------------------------- | --------------------------------------------------------------------------------------------------- |
| `src/main.js`, `index.html`  | The app under test, in three.js: four lamps. A trigger lights one; it goes out three seconds later. |
| `test/app.test.js`           | The tests, for Vitest. They start the project's own Vite development server.                        |
| `vite.config.js`             | Vite's and Vitest's settings in one file.                                                           |
| `.github/workflows/test.yml` | Runs the tests on GitHub and keeps the pictures of what the wearer saw.                             |

## How a test goes

```js
import { HeadsetPage, readPixels } from 'unworn';
import { createServer } from 'vite';

const server = await createServer({ server: { host: '127.0.0.1' } });
await server.listen();

const page = await HeadsetPage.open({
  url: server.resolvedUrls.local[0],
  device: 'virtual-reality',
});
await page.enterXR(); // presses three.js's own "ENTER VR" button

const picture = readPixels(await page.screenshot()); // what the wearer sees through the lens
const red = picture.find((r, g, b) => r > 150 && g < 80 && b < 80); // the red lamp in it
await page.command('click', { pixel: red.pixel }); // the trigger, on what is seen at that pixel
expect(await page.evaluate('app.lit.red')).toBe(true); // ask the app what happened

await page.command('wait', { ms: 3000 }); // three seconds of the headset's time
expect(await page.evaluate('app.lit.red')).toBe(false); // the app's own setTimeout has fired
```

- The wearer is driven with commands: `look`, `look_at`, `walk`, `point`, `click`, `press`,
  `thumbstick` and more.
  [Driving the headset](https://github.com/jasonbhalla/unworn/blob/main/docs/driving.md) lists
  them all.
- A thing is clicked where it is seen: `readPixels()` finds it in the picture by its colour, and
  `look_at` and `locate` give the pixel a point of the scene is seen at.
- Simulated time moves only while a command runs, and while the session runs the app's
  `setTimeout`, `setInterval`, `Date.now()` and `performance.now()` follow it. So the lamp's three
  seconds take a fraction of a real second, end at the same frame on every machine, and a test
  never sleeps.
- Every test starts with a fresh page, and fails if the app threw an error or wrote one to the
  console (`page.newErrors()`).
- `test-results/` holds the pictures the tests saved. The workflow uploads them, so a failing run
  can be looked at.

## Use it for your own app

1. Copy `test/app.test.js` into your project, and from `package.json` the `unworn` line (and
   `vitest`, if you do not have it).
2. Give your tests something to read. This app keeps its state on `window.app`; yours may already
   have something, and `page.evaluate()` runs any JavaScript in the page.
3. For an app that sees the room (`immersive-ar`), open with `device: 'mixed-reality'`: the
   headset then stands in a simulated living room, with a floor, walls and a table for hit tests.
   For hands in place of controllers, add `input: 'hands'`.
4. Copy `.github/workflows/test.yml` to `.github/workflows/` at the top of your repository.

A project without a bundler, tested with Node's own test runner, is next door:
[test-a-webxr-app](../test-a-webxr-app).
