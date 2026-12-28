# Notes for coding agents

Unworn is a headset simulated in software: a deterministic simulation of the hardware (wearer, room,
sensors, display, lens) and a real runtime on top of it (tracking, compositor), in TypeScript, with
no run-time dependencies. [README.md](README.md) says what works today.

## Using Unworn to test a WebXR app

If you are here to run or test a WebXR page and not to change Unworn, this is all you need. It
needs Node 22.12 or newer and Chrome, Chromium or Edge; nothing is downloaded.

```bash
npm install                                               # in this repository: builds dist/cli.mjs
node dist/cli.mjs open http://localhost:5173/ --enter     # the page under test; clicks its XR button
node dist/cli.mjs screenshot --out view.png               # --view wearer | app | outside | page
node dist/cli.mjs click --pixel 480,520                   # pull the trigger on what is seen at that pixel of the picture
node dist/cli.mjs look --yaw 30                           # degrees; positive turns left
node dist/cli.mjs click --target 0,1.3,-1                 # or aim at a point: metres, in the page's WebXR reference space
node dist/cli.mjs set_input --input hands                 # or gaze-pinch (also: open --input hands): the same commands pinch
node dist/cli.mjs status                                  # JSON: session, head, hands, timing
node dist/cli.mjs close
```

- From another project, with no checkout: `npm install --save-dev github:jasonbhalla/unworn`, then
  `npx unworn <command>` in place of `node dist/cli.mjs <command>`; or, with nothing installed,
  `npx -y github:jasonbhalla/unworn <command>`.
- `node dist/cli.mjs tools --json` lists every command with a JSON Schema of its arguments;
  `node dist/cli.mjs <command> --help` describes one.
- `node dist/cli.mjs mcp` is the same set of commands as an MCP server on standard input and output.
- Simulated time moves only while a command runs. Use `wait --ms 500` to let an animation play.
- Results are JSON on standard output. A mistake is a sentence on standard error with exit code 2;
  errors thrown by the page come back in the result as `pageErrors`.
- To aim a controller at something, prefer `--pixel x,y` (a pixel of the picture `screenshot`
  gives of the wearer's view) to `--target`: it needs no coordinates. A `--target` is in the WebXR
  reference space, which is not the app's scene when the app moves its camera rig.
- `click` lists the WebXR events the page was given (`events`). `point`, then `screenshot`, then
  `click` shows the aim before the press.
- To see a motion and not only its end: `record_start`, the commands, `record_stop --out run.webm`.
  Beside the video it writes `run.png`, a film strip: frames of the run side by side, each marked
  with its time. `--out run.webp` gives an animated picture, which a pull request shows moving.
- On a device that sees the room, `status` and the commands that move the head report `gaze` (the
  point of the room in the middle of the wearer's view, and the surface's name), and `room` lists
  the room's surfaces: the truth to hold an AR app's placement against.
- Commands belong to the project folder they are run in (the nearest with a `.git` or a
  `package.json`), each with a browser of its own. `--session <name>` (or `UNWORN_SESSION`) names
  one instead: needed only for two agents in the same folder.
- What the wearer looks straight at is not in the middle of the picture (the picture is the left eye's): `look_at` gives the pixel its target is at (`target.pixel`), and `locate --target x,y,z` gives it for any point. Either goes into `click --pixel`.
- `screenshot --view outside` shows the simulated room, the wearer and their controllers or hands
  from above, and nothing of what the page draws.
- The headset's input is `controllers` (the default), `hands` or `gaze-pinch` (`open --input`, or
  `set_input` later). `click`, `press` and `release` do the right thing on each: the trigger, a
  pinch aimed with the hand's ray, or a pinch aimed with the eyes. `hand_shape` and `look_eyes` set
  a hand's shape and where the eyes look; `status` says what each hand holds and whether the
  headset tracks it. A hand is tracked only while the tracking cameras see it, and a result's
  `note` says when it is not. [docs/hand-input.md](docs/hand-input.md) says what a page receives.

[docs/driving.md](docs/driving.md) is the full guide.

## Commands

Requires Node 22.12 or newer.

```bash
npm install
npm run check        # types, formatting and tests: run before proposing a change
npm test             # unit tests only (Vitest, Node, no browser or GPU needed)
npm run test:browser # end-to-end tests in a real headless browser (needs Chrome, Chromium or Edge)
npm run dev          # the explorer at http://localhost:4200
npm run format       # Prettier
```

Run one test file with `npx vitest run src/headset/headset.test.ts`.

## Where things are

```
src/math/       vectors, quaternions, poses, linear algebra, seeded random numbers
src/sim/        the truth: clock and scheduler, the wearer, the room
src/display/    lens model, device profiles
src/headset/    the runtime: app loop, compositor timing, tracker interface, measurement
src/tracking/   sensor data types, image processing, visual-inertial odometry
src/webxr/      the WebXR Device API, on an abstract device (no DOM or WebGL needed)
src/browser/    Unworn in a web page: installs the headset as the page's WebXR device
src/control/    the commands that drive the wearer and the headset (look, walk, click, status…)
cli/            the `unworn` command and MCP server: starts Chrome, puts Unworn into a page
src/gl/         WebGL2 drawing
site/           the explorer page, and example apps in site/examples/
compat/         pages written with A-Frame, Babylon.js and PlayCanvas, and tests that run them
examples/       projects to copy: a WebXR app, its tests on the simulated headset, a workflow
                (three-vite-vitest: three.js, Vite, Vitest; test-a-webxr-app: no bundler, node --test)
docs/           conventions.md (read first), architecture.md (how the parts fit and where a change
                goes), and one document per stage
```

## Rules that matter here

- Read [docs/conventions.md](docs/conventions.md) before touching geometry: frames, units, the
  `aFromB` naming of poses, row-major `Mat3` and column-major `Mat4`, integer-nanosecond time.
- The headset never reads the truth. Code under `src/headset/` and `src/tracking/` may use sensor
  data only; the simulator's true poses are for the simulator and for measurement. A stand-in that
  breaks this is named as one in the code and in the README.
- Deterministic: randomness comes from `Rng` with a seed, time from the `Scheduler`. Never
  `Math.random()` or the wall clock in `src/`.
- Implement methods from papers and specifications and cite them. Do not port GPL or
  non-commercial code. No new run-time dependencies in `src/` without an issue first.
- Tests sit beside the code as `*.test.ts` and check numerical code against something independent:
  an analytic result, a finite difference, a conservation law.
- Do not claim what is not built. If you add or change behaviour, update the README and the
  matching file in `docs/` in the same change.

## Driving the headset from a script

The headset is a plain TypeScript object that needs no browser. From a test file (Vitest resolves
the TypeScript sources directly; [`src/headset/headset.test.ts`](src/headset/headset.test.ts) is a
worked example):

```ts
import { Headset } from './src/headset/headset.js';
import { mixedRealityHeadset } from './src/display/profile.js';
import { createLivingRoom } from './src/sim/room.js';

const headset = new Headset({ profile: mixedRealityHeadset, world: createLivingRoom() });
headset.switches.videoReprojection = false;
headset.wearer.enqueue({ type: 'shake', axis: 'yaw', amplitude: 0.35, hz: 1.5, cycles: 6 });
headset.advance(1_700_000_000); // nanoseconds of simulated time
console.log(headset.registration, headset.timing);
```

In the explorer page the same object is `window.headset`, so a browser automation script can drive
it with `page.evaluate`.

A new command for scripts and agents is one entry in `src/control/commands.ts`: a name, a
description, a schema for its arguments and a function. The command-line tool, the MCP server and
`unworn.command()` in the page all pick it up from there; add a row for it in `docs/driving.md`.
