# How Unworn is put together

A map of the code for someone who wants to read it, change it or add to it. The other documents
in this folder go deep into one part each; this one says how the parts fit.

## Two halves and one clock

Unworn is two programs that share a clock.

- **The simulator** (`src/sim/`) is the world as it truly is: a room, a wearer whose head and hands
  move through it, and the hardware of a headset (an inertial sensor, tracking cameras, a depth
  sensor, see-through cameras, a panel behind a lens). It knows exactly where everything is at
  every instant.
- **The headset** (`src/headset/`, `src/tracking/`) is the software of a device: it is given what
  the sensors measured, with their noise and their delay, and has to work out where the head is,
  wake the app, and put a picture on the panel in time. It does not know the truth.

The rule that keeps them apart: code in `src/headset/` and `src/tracking/` never reads the
simulator's truth. Where a part of a real headset is not built yet, a **stand-in** takes its place
that does read the truth, and it says so in its name and wherever its output is shown
(`GroundTruthTracker` in `src/headset/tracker.ts` is the plainest example). Because the truth is
there beside the estimate, everything can be measured: how far a virtual object lands from the
real point it is pinned to, how far the tracker has drifted.

Both run on one clock that counts whole nanoseconds (`src/sim/clock.ts`). Nothing reads the time
of day. The inertial sensor samples, a camera exposes, the app wakes, the compositor runs and the
panel lights at exact instants in a queue of events (`Scheduler`), and whoever owns the queue
decides how fast it runs: in step with a person watching, slowed twenty times to see one refresh
of the display, or as fast as the machine can for a test. The same inputs give the same run, to
the last bit, which is what makes the tests exact and a recorded run repeatable.

```mermaid
flowchart TB
  subgraph sim["The simulator: truth (src/sim)"]
    world["Room and wearer (head, hands)"]
    sensors["Sensors: inertial, tracking cameras, depth, see-through cameras"]
    panel["Panel and lens"]
  end
  subgraph headset["The headset: estimate (src/headset, src/tracking)"]
    tracker["Head tracker"]
    app["The app: a WebXR page, or built-in content"]
    compositor["Compositor: prediction, reprojection, lens correction"]
  end
  world --> sensors
  sensors -->|"measurements, late and noisy"| tracker
  tracker -->|"predicted pose"| app
  app -->|"frame"| compositor
  tracker -->|"pose at display time"| compositor
  sensors -->|"camera video, depth"| compositor
  compositor -->|"picture"| panel
```

## A frame, from the app to the eye

`src/headset/headset.ts` runs this for every refresh of the display, and its header comment tells
it in full:

1. The app is woken with a prediction of where the head will be when its frame is seen, and
   draws both eyes for that pose. Drawing takes time, so the frame is ready later.
2. Meanwhile the see-through cameras film the room, and the depth sensor measures it.
3. Just before the panel lights, the compositor takes the newest app frame and video frame, asks
   the tracker once more where the head will be, re-aims each for that pose (reprojection),
   moves the video to where the eye would see it (depth correction), bends the result to cancel
   the lens, and hands it to the panel.
4. The panel lights, briefly or for the whole refresh. The head has kept moving all the while.

Every stage has a switch (`headset.switches`), and the headset keeps the numbers that show what
the stage is for (`headset.registration`, `headset.timing`).
[display-pipeline.md](display-pipeline.md) explains each stage and how the error is measured.

The headset itself computes with poses, times and geometry only, and needs no graphics card: the
whole pipeline runs in Node, which is how the unit tests measure it. The pictures are drawn by
`src/gl/` (WebGL 2): the room as a camera or an eye would see it, the compositor's passes as
shaders, and the views that people look at.

## The folders

| Folder          | What is in it                                                                                                                                                                                                                                        |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/math/`     | Vectors, quaternions, poses, matrices, a seeded random number generator. Conventions are in [conventions.md](conventions.md).                                                                                                                        |
| `src/sim/`      | The truth: the clock, the room, the wearer's head and hands, and the sensors' models.                                                                                                                                                                |
| `src/display/`  | Device profiles (the numbers of one headset's display, optics, timing and sensors) and the lens.                                                                                                                                                     |
| `src/tracking/` | The head tracker: finding and following points in camera images (`image/`, [feature-tracking.md](feature-tracking.md)) and the filter that fuses them with the inertial sensor (`vio/`, [visual-inertial-odometry.md](visual-inertial-odometry.md)). |
| `src/headset/`  | The device: the frame loop, the trackers' interfaces and their stand-ins, and the headset as a WebXR device (`xr-runtime.ts`).                                                                                                                       |
| `src/gl/`       | Everything drawn with WebGL: the room, the compositor, the wearer's view through the lens, the view from outside.                                                                                                                                    |
| `src/webxr/`    | The WebXR Device API and its modules, written from the specifications, against an interface (`runtime.ts`) that any device can implement. [webxr.md](webxr.md) lists what is there.                                                                  |
| `src/control/`  | The commands that drive the wearer and read the state: one list, used by every way in.                                                                                                                                                               |
| `src/browser/`  | What a page loads: `install()` puts the headset behind `navigator.xr` and `window.unworn`; pictures and recordings.                                                                                                                                  |
| `cli/`          | The `unworn` command, the MCP server and the library for Node: they open a page in Chrome and talk to `window.unworn`.                                                                                                                               |
| `site/`         | The explorer (the page `npm run dev` serves) and the three.js example.                                                                                                                                                                               |
| `examples/`     | A project to copy: a small WebXR app, its tests on the simulated headset, and a workflow for GitHub.                                                                                                                                                 |
| `compat/`       | Pages written with other libraries, and tests that run them on the simulated headset. A package of its own.                                                                                                                                          |

## How a WebXR page gets in

`src/webxr/` knows nothing of the simulator. It implements `navigator.xr`, sessions, reference
spaces, frames, views, input sources and the rest as the specifications describe them, and asks a
**runtime** (`XRRuntime` in `src/webxr/runtime.ts`) for what only a device knows: which sessions
it supports, the head pose for a frame, the views, the input sources, hit tests, depth.

`HeadsetRuntime` (`src/headset/xr-runtime.ts`) is that runtime for the simulated headset. While a
page has an immersive session, the page is the headset's app: woken once per frame with the
predicted pose, and its picture goes through the same compositor, lens and panel as any other.
`install()` in `src/browser/unworn.ts` makes a headset, wraps it in the runtime and installs the
WebXR layer on the page.

The same layer would serve another device: a runtime that plays back a recording, or one that
forwards to real hardware. The tests of `src/webxr/` use a small fake runtime
(`src/webxr/testing/`).

## How it is driven

```mermaid
flowchart TB
  shell["unworn command"] --> daemon["Background process, one per project folder"]
  daemon --> page["HeadsetPage (cli/page.ts)"]
  mcp["MCP server"] --> page
  lib["Node library"] --> page
  page -->|"Chrome DevTools Protocol, over a pipe"| chrome["Headless Chrome"]
  chrome --> inpage["window.unworn.command() in the page"]
  inpage --> commands["The list of commands (src/control/commands.ts)"]
```

There is one list of commands (`src/control/commands.ts`): each has a name, a description, a
schema for its arguments and a plain-data result. `window.unworn.command(name, args)` runs one in
the page. Everything outside the page reaches that same function:

- `cli/chrome.ts` finds and starts Chrome with a temporary profile and speaks the DevTools
  protocol to it over a pipe (`cli/cdp.ts`); there is no browser-automation library.
- `cli/page.ts` (`HeadsetPage`) opens a page and loads the built bundle into it before the page's
  own scripts. The commands, pictures and recordings it offers as methods are those of
  `HeadsetControls` (`cli/controls.ts`), which needs only a way to run a script in the page and to
  click it; `attach()` (`cli/attach.ts`) is the same class over a page that Playwright or
  Puppeteer drives.
- `cli/tools.ts` adds to the commands the ones that need the browser (open, enter the session,
  take a picture, record) and holds every description. The MCP server (`cli/mcp.ts`) and the
  command line (`cli/main.ts`) are two faces of that list.
- The command line keeps its browser alive between commands in a background process
  (`cli/daemon.ts`), one for each project folder.

Under the tool, simulated time moves only while a command runs (the manual clock), so the same
commands give the same frames whatever the speed of the machine.
[driving.md](driving.md) is the guide to all of it.

## Where things go

- **A device profile** (another class of headset, or one measured from real hardware):
  `src/display/profile.ts`.
- **A command**: `src/control/commands.ts`, with its schema and a test in
  `src/control/commands.test.ts`. It then exists in the page, the command line, the MCP server and
  the library at once.
- **A stage of the display pipeline, or a switch for one**: `src/headset/headset.ts` for the
  timing and geometry, `src/gl/compositor.ts` for the picture, and a measurement in
  `src/headset/headset.test.ts`.
- **A tracker** (head, controllers, hands): the interface is in `src/headset/`; the algorithm goes
  in `src/tracking/` and takes only what a sensor gives. Keep its stand-in beside it.
- **A WebXR feature**: `src/webxr/` from the specification, with the device's side added to
  `XRRuntime` and then to `src/headset/xr-runtime.ts`.
- **A check against another library**: a page and a test in `compat/`.

## Tests

- `npm run check`: types, formatting and the unit tests (Vitest). They need no browser and no
  graphics card: the headset, the tracker and the WebXR layer are tested as plain code, and the
  figures in the README come from them.
- `npm run test:browser`: the tool end to end in a real headless Chrome
  (`cli/end-to-end.browser.ts`), with small pages in `cli/testing/`.
- `npm run test:compat`: pages written with A-Frame, Babylon.js and PlayCanvas (`compat/`).
- `npm run test:example`: the project in `examples/`, run against the checkout.

Continuous integration runs all four for every change.
