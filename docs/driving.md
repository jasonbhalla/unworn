# Driving the headset: scripts, the command line and MCP

Unworn can run a WebXR page with nobody at the controls. A script, a command in a shell or a coding
agent opens the page on the simulated headset, moves the wearer's head and hands, and reads back
what the app showed, as pictures and as numbers. No headset, no changes to the page.

There are four ways in, and they offer the same commands:

| Way in                                          | For                                                                  |
| ----------------------------------------------- | -------------------------------------------------------------------- |
| [The `unworn` command](#the-command-line)       | a shell, a CI job, an agent that runs shell commands                 |
| [The MCP server](#the-mcp-server)               | an agent that uses tools through the Model Context Protocol          |
| [`import … from 'unworn'`](#in-a-test-suite)    | a test suite in Node (Vitest, Jest, `node:test`)                     |
| [`attach(page)`](#with-playwright-or-puppeteer) | a test that already drives a browser with Playwright or Puppeteer    |
| [`window.unworn` in the page](#in-the-page)     | a page that loads the headset itself, with a script tag or a bundler |

The first three start a browser themselves and need Chrome, Chromium or Edge on the machine; all
but the last need Node 22.12 or newer. Nothing is
downloaded: the browser is found where it is installed (also one that Playwright or Puppeteer
installed), or named with the environment variable `CHROME_PATH`. They are tested on macOS, Linux
and Windows: the end-to-end tests run on Linux and Windows in continuous integration, where Chrome
draws in software, and on macOS with a graphics card during development.

Until the first release on npm, install it from the repository, into the project whose page you
want to run:

```bash
npm install --save-dev github:jasonbhalla/unworn     # then: npx unworn <command>
```

(npm writes the address into `package-lock.json` as `git+ssh://…`; `npm ci` still fetches it over
HTTPS on a machine with no SSH key for GitHub.) Or run it with nothing installed
(`npx -y github:jasonbhalla/unworn <command>`), or build it from a checkout:

```bash
git clone https://github.com/jasonbhalla/unworn.git
cd unworn
npm install          # also builds dist/cli.mjs and dist/unworn.js
npm link             # optional: makes the `unworn` command available everywhere
```

Below, `unworn` stands for whichever of these you use: `npx unworn`,
`npx -y github:jasonbhalla/unworn`, plain `unworn` after `npm link`, or
`node /path/to/unworn/dist/cli.mjs`.

## A first run

With a WebXR page being served somewhere, say at `http://localhost:5173/`:

```bash
unworn open http://localhost:5173/ --enter     # open it on a mixed-reality headset; click its XR button
unworn screenshot --out view.png               # what the wearer sees now
unworn click --pixel 480,520                   # pull the trigger on what is seen at that pixel of the picture
unworn look --yaw 30                           # turn the head 30° to the left
unworn click --target 0,1.3,-1                 # or aim at a point, in the page's coordinates
unworn status                                  # where the head and hands are, the session, the timing
unworn close
```

Every command prints its result as JSON and returns when what it asked for has happened. A wrong
argument is answered with a sentence that says what to change, and exit code 2.

This repository has a page to try it on: `npm run dev`, then
`unworn open http://localhost:4200/examples/three/ --enter`.

## How it behaves

**The page is not changed.** Unworn is put into the page before any of its scripts run, as its
WebXR device: `navigator.xr`, sessions, views, controllers. The page starts its session the way it
always does, and `enter_xr` clicks its own button, as a person would.

**Time moves only while a command runs.** The simulation has its own clock. `look`, `walk`, `click`
and the rest let it run for as long as the motion takes (a head does not turn in no time) and stop
it again; `wait` lets it run for a given time. Between commands nothing moves, however long the gap.
The page is woken for every frame of the display in that time, 90 a second on the headsets, each
with the head pose a device would predict for it. `performance.now()` in the page reads the same
clock, so an app that times its animation with it moves in step.

**The page's timers wait for the same clock.** For as long as a session runs, `setTimeout`,
`setInterval`, `Date.now()` and `new Date()` in the page follow simulated time too. A door that the
app closes three seconds after a click closes during the `wait --ms 3000` that follows, at its exact
instant between two frames, however fast or slow the machine is; an error its timer throws comes
back with that command. A timer with no delay still runs at once. Before a session starts and after
it ends they are the browser's own, so a page loads as it always does; a timer that is still waiting
when the session ends goes on in real time. What takes real time is not made faster: a file that is
still on its way arrives when it arrives, so wait for it in your own script before the next command.
`--page-time real` on `open` (`pageTime: 'real'` in a script) leaves all of the page's clocks alone.
Not on the simulated clock: `requestAnimationFrame` of the window (the session has its own),
`requestIdleCallback`, timers in workers and in frames inside the page, CSS animations, and video
and audio.

**The same commands give the same run.** The wearer's sway, the sensors' noise and the hands'
tremor come from a seed, not from chance, and nothing depends on how fast the machine is. Two runs
of the same commands on the same page give the same poses, the same frames and, on the same
machine, the same pictures (the test suite checks this). `--seed` changes the run.

**A controller is aimed at what is seen.** `point --pixel 385,700` and `click --pixel 385,700` take
a pixel of the picture `screenshot` gives of the wearer's view, counted from its top left corner.
The wearer holds the controller out along their line of sight through that pixel, as when aiming
down a sight, so the controller's ray meets whatever is seen there, at any distance. No coordinates
are needed, and it does not matter how the app arranges its scene. The pixel is counted in the
picture as it would be taken now, with the width and the eye of the last one taken (960 wide and
the left eye if none was): take the picture, read the pixel, click. The result repeats the
picture's size, to check against the picture the pixel was read from.

**The middle of the view is not the middle of the picture.** The picture is one eye's, and an eye
sits to one side of the head and sees further outward than toward the nose: a thing the wearer looks
straight at is to the right of the middle of the left eye's picture (at x = 542 of 960 on the two
headsets, for a thing 1.5 m away). So "look at it, then click the middle" misses a small thing.
`look_at` says where its target is in the picture (`target.pixel` in its result), `locate --target
x,y,z` says it for any point without moving anything, and both go straight into `click --pixel`. A
pixel in the black part of the picture, outside what the lens shows, is aimed along all the same,
and the result says in a `note` that the wearer sees nothing there.

**Points are in the page's WebXR coordinates.** A point given to a command, and every position in a
result, is in the WebXR reference space the page asked for (`local-floor` for three.js, A-Frame and
Babylon.js by default): the coordinates in which the page is given the head and the controllers.
In an app that leaves its camera where WebXR puts it, these are the coordinates of its scene too,
and `--target 0,1.3,-1` means what `new Vector3(0, 1.3, -1)` means there. An app that puts its
camera in a group and moves the group (a camera rig, a dolly, a teleport) has scene coordinates
that differ by the group's position and rotation: take that away from a point of the scene, or aim
with `--pixel`. A point that turns out to be behind the wearer is pointed at all the same, and the
result says so in a `note`. `--space world` gives a point in the simulated room, and `--space local`
or `local-floor` names a reference space whatever the page uses. Lengths are metres, angles
degrees; positive yaw turns left, positive pitch looks up. A page that moves its reference space, as a teleport does, is followed: a point is read in the
space as the page uses it now, and results name it `local-floor, moved by the page`.

**The wearer is a body, not a camera.** The head turns about the neck with limits on how fast, the
hands hang from shoulders and reach only an arm's length, and walking stops short of walls and
furniture: `walk` says so with `"blocked": true` and names what was in the way (`"blockedBy": "the
table"`). The room is solid on every device, also on `virtual-reality`, whose wearer sees nothing of
it; a walk goes in a straight line, and `room` gives the footprint of each thing that stands on the
floor, to plan a way round. To put the head somewhere, walk there.

**Errors come to you.** What the page writes to its console as an error, and what it throws, is
added to the result of whichever command was running (`pageErrors`); `console` returns the log.

**A press says what it sent.** `click`, `press` and `release` list the WebXR events the page was
given for them (`"events": ["selectstart", "select", "selectend"]`), so a click that changes
nothing can be told apart from a click that never arrived.

## The commands

`unworn tools` prints all of them with every argument, and `unworn tools --json` prints the same as
JSON Schema.

| Command              | What it does                                                                                                                                                                                                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `open`               | Open a page in a browser of its own, with the simulated headset as its WebXR device. `--device mixed-reality`, `virtual-reality` or `glasses`; `--input controllers`, `hands` or `gaze-pinch`; `--enter` also starts the session.                                   |
| `close`              | Close the page and the browser.                                                                                                                                                                                                                                     |
| `enter_xr`           | Start the page's XR session by clicking its button, found by its name or its words; `--text` or `--selector` names another.                                                                                                                                         |
| `exit_xr`            | End the session from the device's side.                                                                                                                                                                                                                             |
| `status`             | The session, head, what the wearer is looking at, the kind of input, hands (what each holds, its shape, whether the headset tracks it), eyes, tracking error, registration, timing, stage switches and the room, as numbers.                                        |
| `room`               | The simulated room in the page's coordinates: its named places, its flat surfaces (floor, walls, table tops) as rectangles, and the footprint on the floor of everything the wearer must walk round (`furniture`).                                                  |
| `locate`             | Where a point is in the picture of the wearer's view: `--target x,y,z` gives its pixel, whether the wearer can see that place, how far it is, and what of the room is in front of it. Nothing moves.                                                                |
| `wait`               | Let simulated time pass.                                                                                                                                                                                                                                            |
| `look`               | Turn the head by an angle: `--yaw` (left is positive) and `--pitch` (up is positive), in degrees.                                                                                                                                                                   |
| `look_at`            | Turn the head to look at a point: `--target x,y,z`. The result says what of the room is then in the middle of the view, and at which pixel of the picture the point is (`target.pixel`).                                                                            |
| `walk`               | Walk in a straight line by a distance (`--forward`, `--right`) or to a point on the floor (`--to x,z`). Stopped short, the result says by what (`blockedBy`).                                                                                                       |
| `set_height`         | Crouch or stand: `--eye-height 1.05`, metres above the floor.                                                                                                                                                                                                       |
| `shake_head`         | Shake or nod quickly (`--axis yaw` or `pitch`), and report how well content stayed in place.                                                                                                                                                                        |
| `point`              | Aim a controller, or an empty hand, at what is seen at a pixel of the wearer's view (`--pixel x,y`) or at a point (`--target x,y,z`), and keep it there.                                                                                                            |
| `reach`              | Move a hand to a point (`--target x,y,z`), as far as the arm reaches. An empty hand keeps the way it points, so a held pinch is carried.                                                                                                                            |
| `rest_hand`          | Lower a hand, or hold it ready (`--ready`): a controller in front of the body, an empty hand up where the headset's cameras see it.                                                                                                                                 |
| `click`              | Press a control and let go; with `--pixel` or `--target`, aim there first. The trigger is WebXR's `select`. With hands as input it is a pinch, aimed with the hand's ray (`hands`) or with the eyes (`gaze-pinch`). The result lists the events the page was given. |
| `press`, `release`   | Hold a control down, and let go: for dragging. With hands as input, hold a pinch and open it.                                                                                                                                                                       |
| `thumbstick`         | Tilt a thumbstick and hold it: `--x` and `--y`, from −1 to 1. Controllers only.                                                                                                                                                                                     |
| `hand_shape`         | Give an empty hand a shape: `--shape open`, `relaxed`, `pinch`, `point` or `fist`.                                                                                                                                                                                  |
| `look_eyes`          | Turn the eyes without turning the head: to a point (`--target x,y,z`), to what is seen at a pixel (`--pixel x,y`), or by angles in the head (`--yaw`, `--pitch`).                                                                                                   |
| `set_input`          | Change the kind of input while a session runs: `--input controllers`, `hands` or `gaze-pinch`.                                                                                                                                                                      |
| `set_stages`         | Switch stages of the headset's display path on or off (reprojection, lens correction…).                                                                                                                                                                             |
| `set_app_frame_time` | Set how long the app is taken to need for a frame, to see it at a low frame rate.                                                                                                                                                                                   |
| `screenshot`         | A picture: `--view wearer` (through the lens), `app` (the frame the page drew), `outside` (the simulated room with the wearer in it) or `page` (the browser window).                                                                                                |
| `record_start`       | Start recording a video of the wearer's view (or `--view app`, `outside`), in simulated time.                                                                                                                                                                       |
| `record_stop`        | End the recording: `--out run.webm` saves a video, `--out run.webp` an animated picture; a film strip of the run is saved beside it as `run.png`.                                                                                                                   |
| `evaluate`           | Run JavaScript in the page and return its value: `unworn evaluate "app.state"`.                                                                                                                                                                                     |
| `console`            | What the page wrote to its console, and its errors.                                                                                                                                                                                                                 |

`enter_xr` looks first for the buttons that three.js, A-Frame and Babylon.js make (checked with
three.js r188, A-Frame 1.8.0 and Babylon.js 9.40.0) and for the name `<model-viewer>` gives its
own (not yet checked), then for any button whose words say "enter", "start" or the like with "VR", "AR" or "XR". A page
often makes its button a moment after it has loaded, so it keeps looking for five seconds
(`--wait-ms`); when it finds none, it lists the buttons that are on the page.

`screenshot --view outside` shows the simulated room from above, the wearer in it, where the headset
is looking and where the controllers point. It shows nothing of what the page draws. On a device
that sees the room (mixed reality, glasses) it tells where the wearer stands among the furniture
that the app's content is laid over; on a virtual-reality headset the wearer sees none of that
room, the picture says so in a `note`, and the wearer's view is the picture to go by.

`screenshot --view wearer` on a device that sees the room shows that room the way the device
delivers it: video from its cameras, moved to where the eyes are with the depth it measured. Edges
of near things wobble in it and thin things fray, as they do in real see-through headsets, and the
round outline and the coloured rim are the lens. None of that is the page's doing. For exactly
what the page drew, and nothing else, use `--view app`.

### Recording a run

```bash
unworn record_start                       # --view wearer (default), app or outside; --width 640; --fps 30
unworn look --yaw 90
unworn click --pixel 385,700
unworn record_stop --out run.webm         # writes run.webm, and run.png: a film strip of the run
```

End the name in `.webp` and the run is saved as an animated picture, which a README, an issue or a
pull request shows moving, where it shows a video file only as a link:

```bash
unworn record_stop --out run.webp         # --animation-fps 15; --animation-width as recorded
```

![An animated picture of a run of six seconds on the simulated headset: the wearer clicks at a block on the table, turns to the sofa, clicks again, walks forward and turns back](images/run.webp)

![A film strip: eight frames of a run of 5.6 seconds, each marked with its time. The wearer clicks at a block on the table, turns to the sofa, clicks again, walks forward and turns back](images/film-strip.jpg)

The video's frames are taken as simulated time passes, 30 for each second of it. So it plays at
the speed of the simulated headset however slowly the machine drew it (a machine with no graphics
card still gives a smooth video in real time), and the time between commands is not in it. It is
a WebM file (VP9), encoded by the browser itself.

The film strip is one picture of frames spread evenly over the run, each marked with its time
(`--strip-frames 8`). It is the run for a reader that takes pictures and not videos: a coding
agent, a test report. Through the MCP server, `record_stop` returns the film strip as a picture,
and saves the run only if `out` is given.

The animated picture is made from the video: it is played back through the browser's decoder, and
every second frame (for 15 a second) is compressed as a WebP picture by the browser and put into
an animated WebP file. It plays without end, and its last frame stays for a second before it
starts again. The pictures are compressed one by one, so it is larger than the video: the one
above, 480 pixels wide and six seconds long, is 1.8 MB.

A recording holds at most 3600 frames (two minutes at 30 a second) and says so if it was cut. The
video has been played in Chrome, and the animated picture read back by Chrome and by libwebp;
other players have not been tried.

### When a click does nothing

The commonest fault to chase in a WebXR app is a trigger that has no effect. A way to take it
apart, one command at a time:

```bash
unworn screenshot --out before.png        # find the thing in the picture: say it is at pixel 385,700
unworn point --pixel 385,700              # aim there, without pressing
unworn screenshot --out aimed.png         # the controller's ray, if the app draws one, ends on the thing
unworn click                              # press: "events" lists what the page was given
unworn evaluate "app.state"               # what the app made of it (whatever state the page exposes)
unworn screenshot --out after.png
```

If `events` has `select` in it and the app did nothing, the page was told and the fault is in what
it did with the event: most often a ray built from the controller's position in the wrong
coordinates. If `events` is empty, no session is running or the control is not the one the app
listens for (`--button squeeze`).

### Hands and eyes as input

A headset is opened with one of three kinds of input: `--input controllers` (the default), `hands`
or `gaze-pinch`. The commands stay the same, so one script tests a page on all three.

- With `hands`, each empty hand is an input source with a ray along its index finger. `click` aims
  that ray and pinches thumb and index finger; `press` and `release` hold the pinch.
- With `gaze-pinch`, the page has no input source until a pinch. `click --pixel` and
  `click --target` turn the eyes there and pinch: the page gets a `transient-pointer` whose ray
  starts between the eyes, for as long as the pinch lasts. While a pinch is held, `reach` moves
  its ray with the hand.
- The headset tracks a hand only while its tracking cameras see it. `status` says so for each
  hand (`tracked`), and a command that pinches with a hand the headset does not see says so in a
  `note`. `click` and `press` hold an unseen hand up first.

```bash
unworn open http://localhost:5173/ --input hands --enter
unworn click --pixel 480,520          # a pinch, with the right hand's ray on what is seen there
unworn set_input --input gaze-pinch   # the same page, with the eyes and a pinch
unworn click --pixel 480,520
```

[hand-input.md](hand-input.md) has what a page receives in each kind, and where each rule comes
from.

On a device that sees the room, `status` and every command that moves the head report `gaze`: the
point of the room in the middle of the wearer's view, its distance, and the name of the surface if
it is one of the room's named ones (`"surface": "table"`). `room` lists those surfaces and where
they are. Both are the truth about the simulated room, in the page's coordinates, so they are what
to hold an app's answer against: an AR app that puts a thing where the wearer looks should put it
at `gaze.point`, and a thing placed on the table should be at the height of the table's `center`.
`look_at` ends with its target within a few tenths of a degree of the middle of the view (a head
that is held still still moves a little), and says how far off it ended in `target.offCentre`.

`status` reports, among the rest, `registration`: how far a virtual point pinned to the room is
shown from its place, as an angle at the eye in arcminutes, over the last second. It is the measure
of how steady the app's content looks to the wearer, and what `set_stages` and `set_app_frame_time`
change. It is measured at a point on the room's table while the wearer can see it, and otherwise at
the point of the room in the middle of their view (`measuredAt` says where).

## The command line

`unworn open` starts a small background process that keeps the browser, and each later command
hands it one request over a local socket (a file only this user can reach; nothing listens on the
network). `unworn close` ends it, and it ends by itself after half an hour of no use.

- A command belongs to the project folder it is run in: the nearest folder at or above the working
  directory that holds a `.git`, else the nearest with a `package.json`. Each project has a
  browser of its own, so two jobs or agents at work in different projects on one machine never
  reach each other's page, and `cd` inside a project changes nothing. `--session <name>`, before
  or after any command, names a session instead (the environment variable `UNWORN_SESSION` does
  it for a whole shell): to keep several pages apart inside one project, or to reach one page
  from several folders. A command that finds no page says which sessions have one.
- What it writes outside the project is in the system's temporary folder, under `unworn-<user>/`
  (the socket, and a log of the background process) and `unworn-chrome-…/` (the browser's
  profile). `unworn close` removes all three; the log stays only if the background process died,
  to say why.
- `--some-name` is the argument `someName`. A point is three numbers with commas: `--target 0,1.3,-1`.
  `--json '{"yaw": 30}'` gives all the arguments at once.
- `--headed` on `open` shows the browser window, with the wearer's view over the page, to watch a
  run. `--clock realtime` lets time follow the clock while watching.
- `--depth-texture raw` on `open` is for a page that reads WebXR depth in a shader as the Depth
  Sensing Module describes it; the default suits three.js. See
  [webxr.md](webxr.md#the-simulated-headsets-depth).
- A page served over plain http from a name other than this machine's own (`http://web:3000/` in
  a container, an address on the local network) is treated as a secure context all the same.
  WebXR exists only in secure contexts, so a page that uses it is one where it is deployed; this
  keeps what such a page uses besides WebXR working under test.
- `--render-scale 0.5` on `open` asks the page for smaller frames, and `--software` draws in
  software even where there is a graphics card: see the next section.

### On a machine with no graphics card

Most continuous-integration machines have none, and the browser then draws in software. The
simulation costs the same there; what costs is the page's own drawing, at 1280 × 1280 pixels an
eye, 90 times for every simulated second. `--render-scale` shrinks the frames the page is asked
for (the device's size times that factor), which is the lever to pull. Three simulated seconds of a
small WebXR page (`wait --ms 3000`), on one desktop machine:

| Drawing                         | Real time |
| ------------------------------- | --------: |
| Graphics card                   |    0.09 s |
| Software, full size             |     2.7 s |
| Software, `--render-scale 0.5`  |     0.8 s |
| Software, `--render-scale 0.25` |     0.3 s |

A CI machine is several times slower than that at drawing in software. This repository's own
browser tests run at a quarter of the size for that reason.

Two things are done differently where nobody watches (a browser with no window): of the frames a
page draws, only those that can still be on the display when a command returns are copied into the
headset, and where handing the page's canvas over to the browser is slow, the page's own tasks
(messages, work that waits on a promise) get their turn less often than after every frame. Neither
changes what the commands report.

`--software` draws the page's WebGL in software on a machine that has a graphics card, to get the
pictures a machine without one gets. (The times above are for no graphics card at all, which is
slower than this switch alone.)

If the browser will not start, the message carries the browser's own words. In a container, Chrome
often cannot set up its sandbox; in one that you trust, `UNWORN_CHROME_ARGS=--no-sandbox` passes
that switch (or any others) to the browser.

## The MCP server

`unworn mcp` serves the same tools over the [Model Context Protocol](https://modelcontextprotocol.io/)
on standard input and output. For clients that are set up with a JSON file:

```json
{
  "mcpServers": {
    "unworn": {
      "command": "npx",
      "args": ["-y", "github:jasonbhalla/unworn", "mcp"]
    }
  }
}
```

and for Claude Code: `claude mcp add unworn -- npx -y github:jasonbhalla/unworn mcp`. From a
checkout, the command is `node` with the arguments `/path/to/unworn/dist/cli.mjs` and `mcp`.

Each tool is one of the commands above, with the same arguments. `open` returns the id of the page,
and every other tool takes an optional `page` to say which one; left out, it is the page opened
last. `screenshot` returns the picture as an image. A tool that cannot do what was asked answers
with `isError` and a sentence that says what to change.

The server is written against the specification with no SDK
([`cli/mcp.ts`](../cli/mcp.ts)) and speaks both forms of the protocol: revision 2026-07-28, where
every request carries its version and `server/discover` describes the server, and the revisions
from 2024-11-05 to 2025-11-25, which open with `initialize`. It has been tried with the client of
the official TypeScript SDK (`@modelcontextprotocol/sdk` 1.32): connecting, listing the tools,
calling them, pictures and errors.

## In the page

A page can carry the headset itself and be driven from inside, with the same commands. (A test
that drives a browser with Playwright or Puppeteer has `attach(page)` for this:
[see below](#with-playwright-or-puppeteer).) Load `dist/unworn.js` before the page's own scripts:

```html
<script src="unworn.js" data-clock="manual" data-device="mixed-reality"></script>
```

or, with a bundler, `import { install } from './dist/unworn.mjs'` and call
`install({ clock: 'manual' })` before the app asks for `navigator.xr`. Then, in the page:

```js
await unworn.command('look', { yaw: 30 });
await unworn.command('click', { target: [0, 1.3, -1] });
const status = await unworn.command('status');
const picture = unworn.screenshot({ view: 'wearer' }); // a data URL
await unworn.startRecording({ width: 640 }); // …commands… then:
const run = await unworn.stopRecording(); // { video: Uint8Array (WebM), strip: data URL, seconds… }
unworn.commands; // every command with the JSON Schema of its arguments
```

`unworn.headset` is the whole simulated headset, for anything the commands do not reach: the
wearer, the hands, the tracker, every measurement. Options of `install()` are documented in
[`src/browser/unworn.ts`](../src/browser/unworn.ts).

Without `clock: 'manual'`, time follows the display, the wearer's view is shown over the page during
a session, and the mouse and keyboard move the wearer: the mouse points the right controller and
clicks its trigger (the right hand and a pinch with `input: 'hands'`; the eyes and a pinch with
`input: 'gaze-pinch'`), right-drag or the arrow keys look around, W A S D walk, Esc ends the
session.

## In a test suite

The command line and the MCP server are thin layers over one class, `HeadsetPage`, and the package
exports it for Node. A test in any runner (Vitest, Jest, `node:test`, Playwright Test) opens the
page on the simulated headset and drives it:

```ts
import { afterAll, beforeAll, expect, test } from 'vitest';
import { HeadsetPage, type Status } from 'unworn';

let page: HeadsetPage;

beforeAll(async () => {
  page = await HeadsetPage.open({ url: 'http://localhost:5173/', device: 'virtual-reality' });
  await page.enterXR(); // clicks the page's own XR button
});
afterAll(() => page.close());

test('the trigger switches the cube that is pointed at', async () => {
  const shot = await page.screenshot(); // { data: PNG bytes, width, height }
  // …find the cube in the picture, or know where it is…
  const click = await page.command<{ events: string[] }>('click', { pixel: [385, 700] });
  expect(click.events).toContain('select');
  expect(await page.evaluate('app.state.switched')).toBe(1);

  const status = await page.command<Status>('status');
  expect(status.session?.framesSubmitted).toBeGreaterThan(0);
  expect(page.newErrors()).toEqual([]); // nothing thrown or logged as an error by the page
});
```

`HeadsetPage.open()` takes the options of `unworn open` (`device`, `tracking`, `features`, `input`,
`seed`, `clock`, `pageTime`, `renderScale`, `headless`, the window's `width` and `height`…), and the
page has `enterXR()`, `exitXR()`, `command(name, arguments)` for every command in the table above,
`screenshot()`, `startRecording()` and `stopRecording()` (the video and the film strip as buffers,
and with `{ animation: true }` the animated picture too), `evaluate()` for JavaScript in the page,
`logs()` and `newErrors()` for what the page reported, and `close()`. `readPixels(picture)` reads a
picture that `screenshot()` gave into pixels: `at(x, y)` is the colour there, and `find(test)` the
middle of the pixels of a colour (`picture.find((r, g, b) => r > 180 && g < 80 && b < 80)?.pixel`),
to click on a thing by how it looks. `commands` is the list of commands with the JSON Schema of
their arguments. The module is an ES module with type declarations, has no dependencies, and starts
the Chrome, Chromium or Edge that is installed, over the Chrome DevTools Protocol. On a machine with
no graphics card, pass `renderScale: 0.25` ([see above](#on-a-machine-with-no-graphics-card)).

The same simulated headset can also be loaded by the page itself:
`import { install } from 'unworn/browser'`, or the script `unworn/unworn.js`
([In the page](#in-the-page)).

[`examples/`](../examples) has two whole projects of this kind to copy, each with a workflow that
runs its tests on GitHub and keeps the pictures of what the wearer saw:
[`three-vite-vitest`](../examples/three-vite-vitest), a three.js app built with Vite and tested with
Vitest, and [`test-a-webxr-app`](../examples/test-a-webxr-app), a page written straight against
WebXR with tests for Node's own test runner.

The end-to-end tests of this repository use the class the same way:
[`cli/end-to-end.browser.ts`](../cli/end-to-end.browser.ts) opens a small WebXR page, turns the
head, clicks, and checks the colours in the pictures.

## With Playwright or Puppeteer

A test suite that already drives a browser keeps its browser, its page and its ways: `attach(page)`
puts the simulated headset into the pages that `page` loads from then on, and returns the means to
drive it.

```ts
import { chromium } from 'playwright';
import { attach } from 'unworn';

const browser = await chromium.launch();
const page = await browser.newPage();
const headset = await attach(page, { device: 'virtual-reality' }); // before the page is loaded
await page.goto('http://localhost:5173/');

await headset.enterXR(); // clicks the page's own XR button
await headset.command('look', { yaw: 30 });
const picture = await headset.screenshot(); // what the wearer sees: { data: PNG bytes, width, height }
await headset.command('click', { pixel: [480, 520] });

await page.evaluate(() => app.state.switched); // the page is Playwright's as before
```

With Puppeteer it is the same but for the first lines (`puppeteer.launch()`, `browser.newPage()`).
`attach()` takes the options of `HeadsetPage.open()` that are about the headset (`device`,
`tracking`, `features`, `input`, `clock`, `seed`, `renderScale`, `depthTexture`, `pageTime`), and
`overlay: true` to watch in a browser with a window. What it returns has `command()`, `enterXR()`,
`exitXR()`, `screenshot()`, `startRecording()`, `stopRecording()` and `presenting()`, as
`HeadsetPage` has; the page's console, its errors and its own screenshots stay with the driver. Call
it before the page is loaded, since a page asks for `navigator.xr` as it starts; a command sent to a
page that was loaded earlier says so.

The page needs WebGL 2. Where the browser has no graphics card (continuous integration), Chrome
draws WebGL in software only when it is started with `--enable-unsafe-swiftshader`
(`chromium.launch({ args: ['--enable-unsafe-swiftshader'] })`), which `HeadsetPage` and the
`unworn` command do themselves.

[`cli/attach.browser.ts`](../cli/attach.browser.ts) runs the same steps with both libraries
(playwright-core 1.66 and puppeteer-core 26.3, with Chrome); other browsers that Playwright starts
have not been tried.

## What is simulated, and what is not

The page is given what a device would give it: poses that are predictions for the moment the frame
will be shown, frames at the display's rate, controllers or empty hands on arms. With `--tracking
vio` the head pose comes from the headset's own tracker, working from simulated cameras and an
inertial sensor, and carries its error (millimetres, and tenths of a degree); the default gives the
page the exact pose, which is what a test of an app usually wants. With `--features images` as well,
the tracker finds the points it follows in pictures that those cameras take of the room, which costs
about 10 ms of real time for each exposure with a graphics card and about ten times that without;
`status` says which is in use (`tracking.features`). [The README](../README.md#what-works-today)
lists the stand-ins that remain, and [docs/webxr.md](webxr.md) what the WebXR layer does and does
not offer.

Not there yet: the wearer's hands in the camera video and the depth image, hand tracking from the
headset's own camera images (the joints come from a labelled stand-in), and starting a session on a
page that has no button to click (use `evaluate` to call the page's own code).
