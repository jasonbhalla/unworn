# Test a WebXR app with no headset

A small project to copy: a WebXR app, tests that run it on a simulated headset, and a workflow
that runs those tests on every push. Nothing in the app knows it is being tested, and no device,
emulator extension or browser download is needed: the tests start the Chrome that is installed and
give the page [Unworn](https://github.com/jasonbhalla/unworn) as its WebXR device.

```bash
npm install     # installs unworn, the only dependency
npm test
```

```text
ok 1 - the app draws on the headset
ok 2 - the trigger lights the cube the controller points at
ok 3 - the wearer turns to a cube and lights it by clicking where they see it
ok 4 - a second pull of the trigger puts a cube out
ok 5 - the app reported no errors
```

It needs Node 22.12 or newer and Chrome, Chromium or Edge. The tests take about a second on a
desktop machine.

## What is here

| File                         | What it is                                                                                       |
| ---------------------------- | ------------------------------------------------------------------------------------------------ |
| `app/`                       | The app under test: three cubes, written straight against WebXR and WebGL. A trigger lights one. |
| `test/app.test.js`           | The tests, for Node's own test runner (`node --test`). Any runner will do.                       |
| `.github/workflows/test.yml` | Runs the tests on GitHub and keeps the pictures of what the wearer saw.                          |

## How a test goes

```js
import { HeadsetPage, readPixels } from 'unworn';

const page = await HeadsetPage.open({ url, device: 'virtual-reality' });
await page.enterXR(); // presses the app's own "Enter VR" button

await page.command('look_at', { target: [-1.5, 1.4, 0] }); // the wearer turns their head
const picture = readPixels(await page.screenshot()); // what they see through the lens
const green = picture.find((r, g, b) => g > 60 && g > 2 * r && g > 2 * b); // the green cube in it
await page.command('click', { pixel: green.pixel }); // the trigger, on what is seen at that pixel

await page.evaluate('app.cubes[1].lit'); // ask the app what happened
```

- The wearer is driven with commands: `look`, `look_at`, `walk`, `point`, `click`, `press`,
  `thumbstick` and more. [Driving the headset](https://github.com/jasonbhalla/unworn/blob/main/docs/driving.md)
  lists them all.
- A point is given in the coordinates of the app's own WebXR reference space, or with no
  coordinates at all, as a pixel of the picture of what the wearer sees. `readPixels()` reads that
  picture, and the `locate` command turns a point into its pixel. (What the wearer looks straight
  at is not in the middle of the picture: the picture is the left eye's.)
- Simulated time moves only while a command runs, so a test gives the same frames on a fast
  machine and a slow one.
- `test-results/` holds the pictures the tests saved. The workflow uploads them, so a failing run
  can be looked at.

## Use it for your own app

1. Copy `test/app.test.js` and `package.json`'s `unworn` line into your project (or copy the whole
   folder and replace `app/`).
2. Point `HeadsetPage.open` at your app: the address of your development server, or keep the few
   lines that serve a folder.
3. Give your tests something to read. This app keeps its state on `window.app`; yours may already
   have something, and `page.evaluate()` runs any JavaScript in the page.
4. For an app that sees the room (`immersive-ar`), open with `device: 'mixed-reality'`: the
   headset then stands in a simulated living room, with a floor, walls and a table for hit tests.
5. Copy `.github/workflows/test.yml` to `.github/workflows/` at the top of your repository.

A coding agent can do the same from a shell with the `unworn` command, one step at a time:
`npx unworn open http://localhost:5173/ --enter`, `npx unworn screenshot --out view.png`,
`npx unworn click --pixel 480,525`. `npx unworn --help` lists the commands.
