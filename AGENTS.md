# Notes for coding agents

Unworn is a headset simulated in software: a deterministic simulation of the hardware (wearer, room,
sensors, display, lens) and a real runtime on top of it (tracking, compositor), in TypeScript, with
no run-time dependencies. [README.md](README.md) says what works today.

## Commands

Requires Node 20.19 or newer.

```bash
npm install
npm run check        # types, formatting and tests: run before proposing a change
npm test             # unit tests only (Vitest, Node, no browser or GPU needed)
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
src/gl/         WebGL2 drawing
site/           the explorer page, and example apps in site/examples/
docs/           conventions.md (read first), and one document per stage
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
it with `page.evaluate`. A command-line tool and a tool server are planned; see the roadmap in the
README.
