# Contributing to Unworn

Contributions are welcome, now, while the project is young: this is when a contributor shapes it
most. Code, tests, measurements from real devices, corrections to the mathematics, documentation,
demo scenes, bug reports and questions all count.

You do not need a headset. Everything runs in a browser and in Node.

## Ways to help

- **Try it and tell us what broke or confused you.** Open an issue; a screenshot and your browser
  version are enough.
- **Check an algorithm.** Every stage is meant to be the real method, implemented from the
  literature. If you know one of these areas (visual-inertial odometry, reprojection, lens optics,
  hand tracking, meshing) and something is wrong, simplified without saying so, or could be shown
  better, that is one of the most valuable reports we can get.
- **Bring measurements.** Lens distortion profiles, display timings, camera and IMU noise figures
  for real devices, with their source, make the device profiles honest.
- **Pick up a stage.** The [roadmap](README.md#roadmap) lists what is planned and what is open.
  Comment on an issue (or open one) before starting something large so that two people do not
  build the same thing.
- **Test your own WebXR app against it** and report where Unworn behaves differently from a real
  device. [docs/driving.md](docs/driving.md) shows how to open a page on the simulated headset
  from a shell; reports from `<model-viewer>` and @react-three/xr pages, and from Linux and
  Windows, are especially useful, since those have not been tried yet. A library that is not in
  [`compat/`](compat/README.md) yet can be added there with a page and a test.

## Getting set up

Requires Node 22.12 or newer.

```bash
git clone https://github.com/jasonbhalla/unworn.git
cd unworn
npm install
npm run dev      # the explorer, at http://localhost:4200
npm test         # unit tests
npm run check    # types, formatting and tests
```

The unit tests need no browser and no GPU: the simulation, the headset's timing and its
measurements are plain TypeScript, and only drawing uses WebGL. `npm run test:browser` runs the
end-to-end tests, which open a small WebXR page in headless Chrome (or Chromium, or Edge) and need
one of them installed.

## How the code is organised

```
src/math/       vectors, rotations, poses, dense linear algebra, seeded random numbers
src/sim/        the simulated world, wearer and hardware (the truth)
src/display/    lens model and device profiles
src/headset/    the runtime: app loop, compositor timing, tracker interface, measurements
src/tracking/   image processing and visual-inertial odometry
src/webxr/      the WebXR Device API, written from the specifications, on an abstract device
src/browser/    Unworn in a web page: the headset as the page's WebXR device
src/control/    the commands that drive the wearer and the headset (look, walk, click, status…)
cli/            the `unworn` command and MCP server: starts Chrome and puts Unworn into a page
src/gl/         WebGL2 drawing: the room, the compositor's passes, the wearer's view
site/           the explorer (the page you open) and example apps (site/examples/)
compat/         pages written with other WebXR libraries, and tests that run them on the headset
docs/           how each stage works, and the conventions everything shares
```

Folders appear as their stage is built. [docs/architecture.md](docs/architecture.md) explains how
the parts fit together and where each kind of change goes. [docs/conventions.md](docs/conventions.md)
defines the coordinate frames, units, naming and time base; please read it before touching
geometry.

## Ground rules for code

- **The headset never reads the truth.** The simulator knows where the head really is; tracking,
  mapping and the compositor must work from sensor data only. This separation is what makes the
  project honest.
- **Real methods, stated plainly.** If a stage is a stand-in or simplifies the method it is named
  after, say so in the code and in the README. Cite the paper or source you implemented from.
- **No copied code from incompatible licences.** Unworn is MIT. Implement from papers and
  specifications; do not port GPL or non-commercial code. Dependencies must have licences
  compatible with MIT, and the core in `src/` has none at run time: propose one in an issue first.
- **Deterministic by default.** Randomness comes from `Rng` with a seed; simulated time comes from
  the scheduler, never the wall clock.
- **Tests sit next to the code** as `*.test.ts`. Numerical code is tested against something
  independent: an analytic result, a finite difference, a conservation law or known data.
- TypeScript in strict mode, formatted with Prettier (`npm run format`).

## Pull requests

1. Fork, branch from `main`, and keep the change focused.
2. Add or update tests, and run `npm run check`.
3. Describe what changed and how you verified it. For anything visual, a screenshot or short clip
   helps a great deal.
4. By contributing you agree that your contribution is licensed under the [MIT License](LICENSE).

AI-assisted contributions are welcome (much of this project is written with AI coding tools). You
are responsible for what you submit: run it, read it and be able to explain it.

## Conduct

Be kind and assume good faith. See the [Code of Conduct](CODE_OF_CONDUCT.md).
