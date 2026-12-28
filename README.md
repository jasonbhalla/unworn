# Unworn

**A complete AR/VR headset in software, running in a browser tab.** Head and hand tracking, room mapping, display and lenses, each built from scratch and open to explore. Switch a part off and see what breaks.

> **Status: early, and moving.** What works today is the display pipeline: a simulated wearer in a
> simulated room, see-through cameras, an app drawing virtual objects, and a compositor with pose
> prediction, reprojection and lens correction feeding a panel behind a lens, all on one simulated
> clock, with every stage switchable and its effect measured. The head tracker's estimator is
> written and measured, and not yet connected: head tracking in the explorer still reads the
> simulator's true head pose, a labelled stand-in. See [what works today](#what-works-today) and the
> [roadmap](#roadmap).

## The idea

A headset is a stack of hard problems that have to work together: knowing where your head is, finding your hands, mapping the room, bending the picture to suit the lenses, and redrawing it in time as you move. On a real device all of it is hidden.

Unworn is being built to put the whole stack in the open:

- **See how a headset works.** Every stage is a real implementation you can read, watch and take apart. Turn off reprojection and the picture smears when the head turns; turn off lens correction and straight lines bend.
- **Test AR/VR apps with no headset.** Point a WebXR app at Unworn in place of a device and it runs as if someone were wearing one.
- **Built for automation.** A command-line tool and a programming interface, so that test scripts and coding agents can move the head and hands, walk through a room, and read back what the app showed.
- **Nothing to install to try it.** It runs in a browser tab.

## What works today

```bash
git clone https://github.com/jasonbhalla/unworn.git
cd unworn
npm install
npm run dev      # then open http://localhost:4200
```

![The explorer: the wearer's view through the lens, switches for each stage of the headset, and live measurements](docs/images/explorer.jpg)

The wearer looks around the room, shakes their head and walks round the table on their own; drag
the view to look around yourself, and use W A S D to walk. Switch a stage off on the left and watch
the picture, and the numbers on the right, come apart. The buttons under the view shake or nod the
head and slow time down to a twentieth, and the menu at the top changes the device: a mixed-reality
headset, a virtual-reality headset or see-through glasses. The small picture in the corner shows the
room from outside, with the wearer in it: click it to swap the two views, then drag to move the
camera.

For scripts, the headset is on `window.headset` in the page, for example
`headset.switches.videoReprojection = false` and `headset.registration`.

What each stage is for, measured. The wearer shakes their head at up to 190 degrees a second. The
first number is how far a virtual object lands from the real point it is pinned to; the second is
how far the room shown by the cameras is from where the room really is. Both are angles at the eye
in arcminutes (60 to a degree; the full moon is about 30 across).

| Configuration                              | Virtual object off its mark | Room off from reality |
| ------------------------------------------ | --------------------------: | --------------------: |
| Every stage on                             |                        5.3′ |                  5.3′ |
| No pose prediction                         |                        2.4′ |                   31′ |
| No reprojection of the camera video        |                        127′ |                  127′ |
| App at 30 frames a second                  |                        3.0′ |                  5.3′ |
| App at 30 frames a second, no reprojection |                         74′ |                  5.3′ |

The 5′ left with every stage on (3 mm at the object's distance of 2 m) are one effect. A head turns
about the top of the neck, not about the eyes, so a shake carries the cameras sideways; the video is
corrected for the head's rotation, and not yet for its change of position, which needs depth. On
the virtual-reality headset, which has no cameras to wait for, the same shake leaves 0.6′.

These numbers isolate the display path: they are measured with perfect head tracking (the stand-in),
and a real tracker adds its own error. They come from the test suite
([`src/headset/headset.test.ts`](src/headset/headset.test.ts)), which runs the whole pipeline with no
browser and no GPU; [docs/display-pipeline.md](docs/display-pipeline.md) explains each stage and how
the measurement is made.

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

Two things are not done. The features in these runs are simulated tracks, not yet found in rendered
images, and the filter is not yet connected to the headset in the explorer.
[docs/visual-inertial-odometry.md](docs/visual-inertial-odometry.md) derives every step, lists the
limits (a single camera at rest, no map, starting only from rest) and gives the command that
reproduces each number.

## Roadmap

- [x] **Display pipeline.** Wearer and room simulation, passthrough video, app frames, pose
      prediction, reprojection, lens distortion and chromatic aberration correction, low
      persistence, device profiles (mixed-reality headset, virtual-reality headset, see-through
      glasses), registration and latency measurement.
- [ ] **Depth-based reprojection.** Correct the camera video for the head's change of position
      and for cameras that are not at the eyes.
- [ ] **Explorer.** Done: switches for every stage, live measurements, scripted head motion, slow
      motion, three devices, the room seen from outside with the wearer and their hands in it. To
      come: a timeline of each frame's journey, both eyes side by side.
- [ ] **Sensors.** Done: a simulated inertial unit with white noise and wandering bias; pinhole and
      fisheye camera models. To come: tracking cameras that see the room, with realistic exposure
      and timing.
- [ ] **Head tracking.** Done: the visual-inertial odometry filter, measured on simulated feature
      tracks. To come: finding and following features in the cameras' images, and the tracker
      running inside the headset in place of the stand-in. In progress.
- [ ] **WebXR device.** Point a WebXR app at Unworn in place of a headset.
- [ ] **Automation.** A command-line tool and a tool server for scripts and coding agents: move the
      head and hands, walk through a room, read back what was shown and how well it held.
- [ ] **Room mapping** and **hand tracking.**

Help is welcome on every line of this list, including the ones in progress.

## Contributing

Contributions are welcome now, while the project is young and a contributor can shape it most:
code, tests, measurements from real devices, corrections to the algorithms, ideas and questions.
You do not need a headset. Start with [CONTRIBUTING.md](CONTRIBUTING.md); the shared conventions
(frames, units, naming) are in [docs/conventions.md](docs/conventions.md).

```bash
git clone https://github.com/jasonbhalla/unworn.git
cd unworn
npm install
npm test
```

## License

[MIT](LICENSE)
