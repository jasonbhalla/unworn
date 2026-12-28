# Unworn

**A complete AR/VR headset in software, running in a browser tab.** Head and hand tracking, room mapping, display and lenses, each built from scratch and open to explore. Switch a part off and see what breaks.

<p align="center">
  <img src="docs/images/tour.webp" width="440" alt="The explorer's guided tour. The wearer of the simulated headset looks at a virtual globe above a real table and shakes their head. A card names the part of the headset that is switched off, and a number says how far the picture is off: without pose prediction the picture trails the head, without reprojection the globe jumps, without camera reprojection the room swims, without lens correction straight lines bow. With everything back on, the globe holds still.">
</p>
<p align="center"><sub>The explorer's guided tour: one part of the headset switched off at a time. Frames of the page a tenth of a second apart, seven of the tour's eleven steps.</sub></p>

> **Status: early, and moving.** What works today: the display pipeline (a simulated wearer in a
> simulated room, see-through cameras, and a compositor with pose prediction, reprojection and lens
> correction feeding a panel behind a lens, all on one simulated clock, with every stage switchable
> and its effect measured), a WebXR device, so that an unmodified WebXR app runs on the simulated
> headset, and a command-line tool and MCP server that open a WebXR page on it in headless
> Chrome and drive the wearer. The headset's own head tracker runs too, from a simulated inertial sensor and
> tracking cameras. In a browser it can work as a device does, finding the points it follows in
> pictures that its cameras take of the room; by default, and always in Node, those points are
> projected from the room (a stand-in). The explorer starts with perfect tracking (the simulator's true head
> pose) and has a menu to switch to the real tracker. See [what works today](#what-works-today) and
> the [roadmap](#roadmap).

## The idea

A headset is a stack of hard problems that have to work together: knowing where your head is, finding your hands, mapping the room, bending the picture to suit the lenses, and redrawing it in time as you move. On a real device all of it is hidden.

Unworn is being built to put the whole stack in the open:

- **See how a headset works.** Every stage is a real implementation you can read, watch and take apart. Turn off reprojection and the picture smears when the head turns; turn off lens correction and straight lines bend.
- **Test AR/VR apps with no headset.** Point a WebXR app at Unworn in place of a device and it runs as if someone were wearing one.
- **Built for automation.** A command-line tool, an MCP server and a programming interface, so that test scripts and coding agents can move the head and hands, walk through a room, and read back what the app showed.
- **Nothing to install to try it.** It runs in a browser tab.

## What works today

There are two ways in.

**Test your own WebXR page** on the simulated headset, from your project's folder. Nothing is
cloned and the page is not changed:

```bash
npm install --save-dev github:jasonbhalla/unworn   # not on npm yet: this installs it from here
npx unworn open http://localhost:5173/ --enter     # your page, on a mixed-reality headset; clicks its XR button
npx unworn screenshot --out view.png               # what the wearer sees
npx unworn click --pixel 480,520                   # pull the trigger on what is seen at that pixel
npx unworn record_start                            # record what follows…
npx unworn look --yaw 40
npx unworn record_stop --out run.webp              # …as an animated picture (or run.webm, a video)
npx unworn close
```

<img src="docs/images/run.webp" width="360" alt="A run recorded by the tool, as the wearer sees it through the lens of the simulated headset: a room with a table, a sofa and a bookcase, and the blocks of a three.js app floating in it. The wearer clicks at a block, turns to the sofa, clicks again, walks forward and turns back.">

_Recorded this way on [the three.js example](site/examples/three/main.ts) of this repository, with
a click, a turn, another click, a few steps and a turn back between `record_start` and
`record_stop`. The room is the simulated one; the blocks are the app's._

It needs Node 22.12 or newer and Chrome, Chromium or Edge. [More on this
below](#drive-it-from-a-shell-a-test-or-a-coding-agent), and all of it in
[docs/driving.md](docs/driving.md). For a test suite, [examples/](examples) has two whole projects
to copy, each an app, tests that run it on the simulated headset, and a workflow that runs them on
GitHub: [a three.js app built with Vite and tested with Vitest](examples/three-vite-vitest), and [a
page written straight against WebXR, tested with Node's own test runner](examples/test-a-webxr-app).

**See the headset itself at work** in the explorer:

```bash
git clone https://github.com/jasonbhalla/unworn.git
cd unworn
npm install
npm run dev      # then open http://localhost:4200
```

![The explorer: the wearer's view through the lens, switches for each stage of the headset, and live measurements](docs/images/explorer.jpg)

The wearer looks around the room, shakes their head and walks round the table on their own; drag
the view to look around yourself, and use W A S D to walk. Switch a stage off on the left and watch
the picture, and the numbers on the right, come apart. **Take the tour**, at the top, does it for
you: it switches the parts off one at a time, moves the wearer's head so that the effect shows, and
says what to look at (`?tour` in the address starts it with the page). The buttons under the view shake or nod the
head and slow time down to a twentieth, and the menu at the top changes the device: a mixed-reality
headset, a virtual-reality headset or see-through glasses. The small picture in the corner shows the
room from outside, with the wearer in it: click it to swap the two views, then drag to move the
camera. The Head tracking menu swaps perfect tracking for the headset's own tracker: a thumbnail
then shows the points its cameras follow, the view from outside marks them in the room, and the
tracker's error appears in the picture and in the numbers beside it.

For scripts, the headset is on `window.headset` in the page, for example
`headset.switches.videoReprojection = false` and `headset.registration`.

What each stage is for, measured. The wearer shakes their head at up to 190 degrees a second. The
first number is how far a virtual object lands from the real point it is pinned to; the second is
how far the room shown by the cameras is from where the room really is. Both are angles at the eye
in arcminutes (60 to a degree; the full moon is about 30 across).

| Configuration                              | Virtual object off its mark | Room off from reality |
| ------------------------------------------ | --------------------------: | --------------------: |
| Every stage on                             |                        0.1′ |                  0.6′ |
| No depth correction of the camera video    |                         18′ |                   18′ |
| No pose prediction                         |                        1.7′ |                   26′ |
| No reprojection of the camera video        |                        126′ |                  126′ |
| App at 30 frames a second                  |                        2.4′ |                  0.6′ |
| App at 30 frames a second, no reprojection |                         74′ |                  0.6′ |

With every stage on, the object is nearer its mark than the room is to reality: the app's frame and
the camera video are both re-aimed for the same predicted pose just before they are shown, so what
is left of the prediction's error moves them together. On the virtual-reality headset, where there
is no video and the object is judged against the real room, the same shake leaves 0.6′.

**Depth correction** is what holds the room in place when the head does more than turn. No camera
can be where the eye is: these sit 47 mm away, in front of the eyes and a little below. A head
turns about the top of the neck, so a shake carries them sideways, and a walk carries them 25 mm
in the time the video takes to reach the eye. Turning the picture cannot make up for any of that,
because near things shift more than far ones. So a depth sensor measures how far away each part of
the video is (128 × 128 readings a frame, with noise that grows to 12 mm at 2 m), and the
compositor moves each part to where the eye will see it:

| The wearer            | Without depth correction | With it |
| --------------------- | -----------------------: | ------: |
| stands still          |                      11′ |  < 0.1′ |
| shakes their head     |                      18′ |  < 0.1′ |
| walks at 1 m a second |                      21′ |  < 0.1′ |

These are how far the virtual object is off its mark. Without the correction the room is off from
reality by the same amounts; with it, by 0.6′ in the shake and under 0.1′ otherwise. The depth
image is in the explorer under "Along the way", and the correction is a switch like the others.

These numbers isolate the display path: they are measured with perfect head tracking (the stand-in),
and a real tracker adds its own error ([below](#the-head-tracker)). They come from the test suite
([`src/headset/headset.test.ts`](src/headset/headset.test.ts)), which runs the whole pipeline with no
browser and no GPU; [docs/display-pipeline.md](docs/display-pipeline.md) explains each stage and how
the measurement is made.

### Run a WebXR app on it

Unworn implements the [WebXR Device API](https://www.w3.org/TR/webxr/), so a page written for a
real headset runs on the simulated one. With `npm run dev` running, open
`http://localhost:4200/examples/three/`: an ordinary three.js app
([`site/examples/three/main.ts`](site/examples/three/main.ts)) whose only added lines are

```ts
import { install } from '../../../src/browser/unworn.js';

install({ device: 'mixed-reality' }); // or 'virtual-reality', or 'glasses'
```

![A three.js WebXR app running on the simulated headset: its blocks and cones appear in the room, seen through both lenses. One block is sunk into the table and another is behind a desk's leg](docs/images/three-example.jpg)

Press the page's own "START XR" button. The headset wakes the app for every frame with a predicted
head pose, takes the picture it draws, and puts it through the same compositor, reprojection and
lens as everything else; what you see is what the wearer would see through the lenses. Move the
mouse to point the right controller and click for its trigger (with `install({ input: 'hands' })`
the mouse points the right hand and a click pinches; with `'gaze-pinch'` the mouse turns the eyes);
right-drag or the arrow keys look around, W A S D walk, Esc ends the session. A mixed-reality
headset offers `immersive-ar` and `immersive-vr`, with the app's picture laid over the camera video
or over black; the glasses add its light to the room, inside their small field of view. In AR on the
mixed-reality headset the example asks for depth sensing, and three.js hides the parts of its blocks
that are behind or inside the room's furniture, going by what the simulated depth sensor measured.

`install()` returns the object that is also `window.unworn`: commands for a script
(`await unworn.command('look', { yaw: 30 })`, `unworn.screenshot()`), the whole headset underneath
them (`unworn.headset`: the wearer's head and hands, every switch, the measurements) and, with
`install({ clock: 'manual' })`, a clock that moves only while a command runs, so a run sees the
same frames every time. A page with no build step loads the same thing with one script tag,
`<script src="unworn.js"></script>`; `npm run build:lib` writes that file to `dist/`.

What the app gets: both eyes' views and projection, `viewer`, `local`, `local-floor`,
`bounded-floor` and `unbounded` reference spaces, input of one of three kinds, chosen with
`install({ input })` or `unworn open --input`: two controllers with trigger, squeeze, thumbstick and
buttons as `xr-standard` gamepads with `select` and `squeeze` events (the default); tracked hands,
each with the 25 joints of the WebXR Hand Input Module, a ray along the index finger and `select`
from a pinch; or the eyes and a pinch, a `transient-pointer` that lasts as long as the pinch, with
its ray where the eyes looked ([docs/hand-input.md](docs/hand-input.md) says where each rule comes
from); hit tests against the room's floor, walls and table, and in AR on the mixed-reality headset
the depth of the room (WebXR depth sensing, to read in script or in a shader), as its depth sensor
measured it. Hit tests, controller poses, hand joints and the eyes' line of sight come from the
simulator's knowledge of the room and the wearer (labelled stand-ins, until the headset maps the
room and tracks controllers, hands and eyes itself); a hand is tracked only while the tracking
cameras see it. Not offered yet: anchors, planes, layers.

Checked with three.js r188, A-Frame 1.8.0, Babylon.js 9.40.0, PlayCanvas 2.25.0 and a page written
straight against WebXR and WebGL, in Chrome. A page written with each of the three libraries is run
by tests in [`compat/`](compat/README.md), in VR and in AR; its README lists what does not work with
each (A-Frame's `laser-controls`). `<model-viewer>` and @react-three/xr have not been tried yet:
reports and fixes are welcome. Unworn is not on npm or a CDN yet: `npm install
github:jasonbhalla/unworn` installs it from this repository. [docs/webxr.md](docs/webxr.md) lists
every interface and feature, what is not implemented, and where the layer differs from a browser.

### Drive it from a shell, a test or a coding agent

The `unworn` command opens a WebXR page on the simulated headset in headless Chrome, with nothing
added to the page, and drives the wearer:

```bash
npx unworn open http://localhost:5173/ --enter     # your page; clicks its "Enter XR" button
npx unworn screenshot --out view.png               # what the wearer sees
npx unworn click --pixel 480,520                   # pull the trigger on what is seen at that pixel
npx unworn look --yaw 30                           # turn the head
npx unworn look_at --target 0,-0.9,-1.9            # or look at a point: says what of the room is there
npx unworn click --target 0,1.3,-1                 # aim at a point, in the page's coordinates
npx unworn walk --forward 1                        # walk; stops at the furniture
npx unworn status                                  # head, gaze, hands, session, timing: as JSON
npx unworn close
```

![Commands in a shell, and the two pictures they produced: the wearer's view of a three.js app in the simulated room, and the room from outside with the wearer in it](docs/images/driving.jpg)

A test suite in Node imports the same driver, with types:

```ts
import { HeadsetPage } from 'unworn';

const page = await HeadsetPage.open({ url: 'http://localhost:5173/', device: 'virtual-reality' });
await page.enterXR();
const click = await page.command<{ events: string[] }>('click', { pixel: [385, 700] });
expect(click.events).toContain('select');
expect(await page.evaluate('app.state.switched')).toBe(1);
await page.close();
```

A suite that already drives a browser with Playwright or Puppeteer keeps its own page and attaches
the headset to it: `const headset = await attach(page)` before the page is loaded, then the same
`enterXR()`, `command()` and `screenshot()`
([docs/driving.md](docs/driving.md#with-playwright-or-puppeteer)).

`unworn mcp` serves the same commands to an agent as a
[Model Context Protocol](https://modelcontextprotocol.io/) server:

```json
{
  "mcpServers": {
    "unworn": { "command": "npx", "args": ["-y", "github:jasonbhalla/unworn", "mcp"] }
  }
}
```

What makes it fit for tests and agents:

- **Click what you see.** `click --pixel 385,700` takes a pixel of the wearer's picture: the wearer
  holds the controller out along their line of sight through it, so its ray meets whatever is seen
  there, at any distance. No coordinates, whatever the app does with its scene. On a device with
  hands the hand's ray is laid along that line and the hand pinches; on one with the eyes and a
  pinch the eyes turn to what is seen there. `locate --target x,y,z` says at which pixel a point is,
  and in a test `readPixels()` finds a thing in the picture by its colour.
- **Or give a point**, in the WebXR reference space the page draws in: the coordinates in which the
  page gets the head and the controllers, and those of its scene unless it moves its camera rig.
- **The room is known.** On a device that sees the room, results say what of it is in the middle
  of the wearer's view (`"gaze": { "surface": "table", "point": […] }`), and `room` lists its
  surfaces in the page's coordinates: the truth to hold an AR app's hit tests and placements
  against.
- **Time moves only while a command runs**, and everything random comes from a seed: the same
  commands give the same poses and the same frames however fast the machine is, and on one machine
  the same pictures.
- **The wearer is a body**: the head turns as fast as a neck does, the hands reach as far as an arm,
  and walking stops at the furniture. The app is woken for every frame of the display with a
  predicted pose, as on a device.
- **A run can be recorded**: a video in simulated time, which plays at the headset's speed however
  slowly the machine drew it; an animated picture that a pull request shows moving; and a film
  strip of the run in one picture, for a reader that takes pictures and not videos.
- **It answers in sentences.** A wrong argument, a missing button or an error thrown by the page
  comes back saying what happened and what to change, and a click lists the WebXR events the page
  was given for it.
- **Pictures from three places**: through the lens, the app's own frame, and the room from outside.

It needs Node 22.12 or newer and Chrome, Chromium or Edge, on macOS, Linux or Windows; it
downloads nothing and has no dependencies. [docs/driving.md](docs/driving.md) has every command, the MCP details and the ways to
use it from an existing browser test. The tests behind this section run a real browser
([`cli/end-to-end.browser.ts`](cli/end-to-end.browser.ts), `npm run test:browser`).

### The head tracker

The headset's own head tracker is a visual-inertial odometry filter (a multi-state constraint Kalman
filter), written from the papers, in [`src/tracking/vio/`](src/tracking/vio/). It takes inertial
samples and features followed through the cameras' images, and gives the pose of the head several
hundred times a second together with how uncertain it is. It works with one camera, a stereo pair or
a ring of fisheye cameras.

Measured in simulation on a minute of natural head motion (44 m of path, turns of up to 200 degrees
a second), with a stereo pair of cameras at 30 frames a second, a consumer-grade inertial sensor at
1000 Hz and one pixel of noise on every feature: the position estimate ends 5 mm from the truth
(0.012 % of the path) and the orientation 0.12° off. Over 20 other random runs the worst is 32 mm
and 0.6°, and the uncertainty the filter reports matches its real error. A frame costs 1.4 ms in
Node.

[docs/visual-inertial-odometry.md](docs/visual-inertial-odometry.md) derives every step, lists the
limits (a single camera at rest, no map, starting only from rest) and gives the command that
reproduces each number.

The features come from the tracker's eyes, in [`src/tracking/image/`](src/tracking/image/): corners
found with FAST and spread over the image, followed from frame to frame with pyramidal
Lucas–Kanade starting from where the gyroscope says they went, held in place over long tracks by
re-aligning each with the patch from the frame it was first seen in, matched between the cameras
of a stereo pair, and checked against the motion of the camera so that points on moving things are
thrown out. On a 60-frame stereo sequence of rendered images the positions it reports are off by
0.04 pixels (median), and a stereo frame with 150 features in each camera takes 4.3 ms in Node.
[docs/feature-tracking.md](docs/feature-tracking.md) explains each step, what was measured with
and without it, and what it cannot do. It has been measured on rendered views of textured planes
and, inside the simulated headset, on pictures of the room taken by the headset's own cameras; not
yet on images from a real camera.

**In the headset.** `new Headset({ tracking: 'vio' })`, or the Head tracking menu in the explorer
(`?tracker=vio`), runs the filter as the headset's head tracker
([`src/headset/vio-tracker.ts`](src/headset/vio-tracker.ts)). An inertial sensor rides on the
wearer's head and reports what a real one would, 1000 times a second, with its noise and biases; a
stereo pair of tracking cameras exposes 30 times a second, and what they follow reaches the filter
15 ms later. The tracker needs the head still for half a second to start, shows no
virtual content until it has, and from then on every pose the compositor and the app use is its
own estimate, so its error is in the picture and in the measurements.

Measured with the virtual-reality profile, over three seeds: it starts 0.5 to 0.8 s after
switch-on; in the first seconds it is off by 5 to 20 mm and up to 0.5°, because the tilt of the
head and the accelerometer's bias cannot be told apart until the head has turned; after the wearer
has looked around, orientation is within 0.2°; through a shake and a walk round the room the worst
position error is 11 to 37 mm; standing still for 30 s it wanders by up to 36 mm, since odometry
has no map to hold on to. A virtual object 2 m away is then 5 to 15′ off its mark during a shake,
against 0.6′ with perfect tracking: the tracker, not the display path, is now what moves it. Keeping
landmarks in the filter's state is the next step for that.

**From camera pictures.** With `features: 'images'` (`?tracker=vio&features=images` or the Head
tracking menu in the explorer, `--features images` on the command line) the tracking cameras take
a picture of the room at every exposure, drawn with WebGL through each camera's own lens model and
given sensor noise, with the wearer's own arms and hands in view, and the feature tracker finds
and follows its points in them: about 147 in each picture, placed to 0.26 px. Measured with the
mixed-reality profile over five seeds, the position error is then 3.4 to 5.9 mm (root mean square)
while standing, looking around, shaking the head and walking round the room, against 5.5 to
18.7 mm with emulated features on the same runs. An exposure costs about 10 ms of real time with a
graphics card and about ten times that where the browser draws in software, and a run then repeats
exactly on one machine, not from one graphics card to another. Looking up at the bare ceiling
leaves the tracker nothing to follow: its position drifts by more than half a metre in eight
seconds, and it does not yet report that it is lost.
[docs/feature-tracking.md](docs/feature-tracking.md#on-the-headsets-own-cameras) has the
measurements.

Without that choice, which is the default and the only way in Node, one stand-in remains in what
the tracker senses, and the code names it: the camera features are projected from points scattered
over the room's surfaces, hidden when something is in the way and given pixel noise
([`src/sim/emulated-front-end.ts`](src/sim/emulated-front-end.ts)). Either way, the tracker's
frame is lined up with the room once, when tracking starts, so that the demo's content has a place
to be.

## Roadmap

- [x] **Display pipeline.** Wearer and room simulation, passthrough video, app frames, pose
      prediction, reprojection, depth correction, lens distortion and chromatic aberration
      correction, low persistence, device profiles (mixed-reality headset, virtual-reality headset, see-through
      glasses), registration and latency measurement.
- [ ] **Depth.** Done: see-through cameras mounted away from the eyes, a simulated depth sensor,
      a compositor that moves each part of the camera video by its distance to where the eye
      would see it, and the depth image offered to apps through WebXR depth sensing, so that real
      things can hide virtual ones. To come: correcting the app's own frames for position; the
      wearer's hands in the camera video and in the depth image.
- [ ] **Explorer.** Done: switches for every stage, live measurements, scripted head motion, slow
      motion, three devices, the room seen from outside with the wearer and their hands in it, a
      choice between perfect tracking and the headset's own tracker with what it follows. To come:
      a timeline of each frame's journey, both eyes side by side.
- [ ] **Sensors.** Done: an inertial sensor on the wearer's head with white noise and wandering
      bias; pinhole and fisheye camera models; tracking cameras described in each device profile;
      ray casting against the room; tracking camera images drawn from the room through each
      camera's lens model, with sensor noise. To come: motion blur, rolling shutter and exposure
      control in those images.
- [ ] **Head tracking.** Done: the visual-inertial odometry filter; finding and following features
      in camera images; the filter running inside the headset on its simulated sensors, with
      camera features either projected from the room or, in a browser, found by the feature
      tracker in the headset's own camera images. To come: landmarks kept in a map so that the
      head holds still at rest and comes back to the same place (in progress), knowing when
      tracking is lost, tests on recorded data sets.
- [ ] **WebXR device.** Done: the WebXR Device API with the gamepad, augmented-reality, hit-test and
      hand-input modules, written from the specifications; the headset as its device; hands, and the
      eyes with a pinch, as input beside controllers ([docs/hand-input.md](docs/hand-input.md)); a
      three.js example; a single file to load with one script tag; checked with A-Frame, Babylon.js
      and PlayCanvas ([`compat/`](compat/README.md)); a framebuffer of the layer's own, with the
      alpha, depth, stencil and antialiasing the layer asks for, as the WebXR specification
      describes it (WebGL 2). To come: checks against `<model-viewer>` and the Immersive Web
      samples, anchors and planes.
- [ ] **Automation.** Done: commands that move the head and hands, walk through the room and read
      back what was shown, as a command-line tool, an MCP server, a library for Node test suites and
      a page interface, driving headless Chrome with reproducible time; aiming a controller, a hand
      or the eyes at what is seen; what of the room the wearer is looking at; recording a run as a
      video, an animated picture and a film strip. To come: a package on npm, rooms of your own.
- [ ] **Room mapping** and **hand tracking.** Done for hands: a skeleton of 25 joints with five
      shapes, a stand-in tracker that gives the true joints while a tracking camera sees the hand,
      and the pinch, ray and grip worked out from the joints. To come: finding the joints in the
      headset's own camera images.

Help is welcome on every line of this list, including the ones in progress.

## Related projects

Unworn is one of several ways to work on XR without a headset on, and the others may suit you
better:

- [Immersive Web Emulation Runtime](https://github.com/meta-quest/immersive-web-emulation-runtime)
  (IWER) is a WebXR runtime in TypeScript that emulates a headset in the page, with poses and input
  set directly; the Immersive Web Emulator browser extension is built on it. The
  [Immersive Web SDK](https://developers.meta.com/horizon/documentation/iwsdk/ai/) builds on it
  too, and its development server includes an MCP server with which a coding agent drives the
  emulated headset, or a Quest plugged into the computer. Reach for these when you build with that
  SDK, or when direct control of poses and input is what you need.
- [ILLIXR](https://github.com/ILLIXR/ILLIXR) is a modular open-source XR system and research
  testbed in native code, whose components (tracking, reprojection, audio and others) can be
  swapped.
- [Monado](https://monado.freedesktop.org/) is an open-source OpenXR runtime for real devices.

What Unworn adds is the device beneath the API, in a browser tab: simulated sensors, a tracker that
works from them, a compositor with real timing, a lens. An app run on it gets poses that are
predictions, frames that can arrive late, and a picture that goes through reprojection and the
lens; every one of those stages can be switched off, measured and read; and time is simulated, so
a run repeats exactly. It takes a WebXR page by its address, whatever the page was built with.

## Contributing

Contributions are welcome now, while the project is young and a contributor can shape it most:
code, tests, measurements from real devices, corrections to the algorithms, ideas and questions.
You do not need a headset. Start with [CONTRIBUTING.md](CONTRIBUTING.md);
[docs/architecture.md](docs/architecture.md) is a map of the code and says where each kind of change
goes, and the shared conventions (frames, units, naming) are in
[docs/conventions.md](docs/conventions.md).

```bash
git clone https://github.com/jasonbhalla/unworn.git
cd unworn
npm install
npm test
```

Coding agents: [AGENTS.md](AGENTS.md) and [llms.txt](llms.txt) are written for you.

## License

[MIT](LICENSE)
