# Changelog

Notable changes to Unworn. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions will follow [Semantic Versioning](https://semver.org/) once there is a first release.

## Unreleased

### Changed

- With the manual clock, the page's `setTimeout`, `setInterval`, `Date.now()` and `new Date()`
  follow simulated time for as long as an immersive session runs, as `performance.now()` already
  did. A timer in the app fires at its simulated instant, between the frames around it, during the
  command that carries time past it, and an error it throws is reported with that command; they
  ran on real time before, out of step with the frames. Before a session and after it they are the
  browser's own, and a timer still waiting when the session ends goes on in real time.
  `pageTime: 'real'` (`data-page-time="real"`, `unworn open --page-time real`,
  `HeadsetPage.open({ pageTime: 'real' })`, `attach(page, { pageTime: 'real' })`) leaves the
  page's clocks alone.
- `XRWebGLLayer` has a framebuffer of its own in an immersive session on a WebGL 2 context, where
  it drew into the page's canvas (`layer.framebuffer` was `null`). It has the alpha, depth, stencil
  and antialiasing the layer was made with, whatever the canvas has; it starts every frame cleared
  and can be drawn to only while a frame's callbacks run. Two things change for pages: in AR, a
  canvas created with `alpha: false` (three.js's `WebGLRenderer` without `alpha: true`,
  `new pc.Application(canvas)` of PlayCanvas) no longer hides the room; and a page that draws its
  frame to the default framebuffer and not to `baseLayer.framebuffer` shows nothing on the
  headset. A WebGL 1 context keeps the canvas as the framebuffer. See "The framebuffer of a layer"
  in `docs/webxr.md`.
- `RuntimeSubmission` has optional `canvasWidth`, `canvasHeight` and `alphaRegion`, and `XRRuntime`
  an optional `keepsPicture(frame)`. A runtime of your own must read the frame's alpha from
  `alphaRegion` when it is given, and take the picture inside `submit()`.
- `walk` that is stopped short names what was in the way (`blockedBy`: "the table", "a wall") and
  says in a `note` that a walk goes in a straight line and that the room is solid on every device.
  `room` gives the floor and the footprint of each thing that stands on it (`floor`, `furniture`),
  as corners `[x, z]`.
- `status` gives `session.appFramesPerSecond` as `null` until the session has run for a second of
  simulated time. It counted the frames of a second that had not passed yet (9 just after
  entering).
- `click`, `point` and `look_eyes` with a pixel in the black part of the picture, outside what the
  lens shows, say so in a `note`. They aimed along it without a word before.
- The commands take and give points in the reference space the page asks the viewer's pose in
  (a new option of the WebXR layer, `onViewerPose`), where they used the space the page had asked
  for last. A page that asks for several spaces is read rightly, and a space the page moves, as a
  teleport does, is followed.
- Depth textures of the `'depth-buffer'` encoding report `rawValueToMeters` 1 (was 0) and the
  identity as `normDepthBufferFromNormView` (was a flip of y), which is how Babylon.js and
  PlayCanvas read an array texture; three.js reads them as before.
- A page opened by the tool over plain http from a name other than this machine's own is treated
  as a secure context, as pages that use WebXR are where they are deployed.
- A command of the command-line tool that names no session belongs to the project folder it is
  run in (the nearest with a `.git`, else with a `package.json`), each with a browser of its own;
  it used to go to one session, `default`, shared by every command of the user. `--session` and
  `UNWORN_SESSION` name a session as before. A command that finds no page says which sessions
  have one, and a session that is closed removes its log.
- The framebuffer of an immersive session's layer (on a WebGL 1 context, its canvas) starts each
  animation frame cleared (colour, depth and stencil). The page's WebGL state is left as it was.
- Node 22.12 or newer is required (was 20.19).
- `unworn.snapshot()` in the page is now `unworn.screenshot(options)`, with a choice of view, eye,
  width and format.
- With `clock: 'manual'`, the page's `performance.now()` reads simulated time
  (`pageTime: 'real'` keeps the real clock).
- Registration is measured only at a point the wearer can see. While the point on the table is
  outside the lens's view or hidden, the point of the room in the middle of the view is measured in
  its place (`headset.registrationPoint`); it used to report an angle for a point off the display.
- The simulated wearer's head now turns about the top of the neck, so turning it carries the eyes
  and the headset sideways as on a person, and its motion has no jolts: it slows to a stop short of
  walls and furniture, and the gaze has a ceiling on angular acceleration. Measured registration
  with passthrough changes accordingly (the cameras' travel is not corrected without depth); the
  README and `docs/display-pipeline.md` have the new figures.
- The stand-in head tracker predicts with constant acceleration.
- The see-through cameras of the mixed-reality headset are no longer at the eyes: each sits 45 mm
  in front of its eye and 15 mm below it (`passthrough.cameraOffset` in the device profile).
- Registration is measured at the `tableTop` anchor itself, on the table's surface, where it was
  20 cm above it: with video passthrough the virtual point is compared with a real surface as the
  video shows it.

### Fixed

- `examples/test-a-webxr-app` clicked the middle of the picture after `look_at`, which is not
  where the looked-at thing is (the picture is the left eye's; the thing is at x = 542 of 960).
  It worked only because its cube is large. The test now finds the cube in the picture by its
  colour, and the guide says where the middle of the view is.
- Sunlight no longer leaks along the junctions of the room's walls, floor and ceiling as a thin
  bright line (the shadow map's depth bias let it through). Every view of the room changes by
  that line.
- `enter_xr` (and `open --enter`) looked for the page's XR button once, and failed on a page that
  makes its button a moment after loading: on the first visit to a development server, or while
  the page asks what is supported. It now keeps looking for five seconds (`waitMs`).
- `look_at` stopped short of its target after a turn of less than about 40 degrees (by a tenth of
  the turn, and more for shorter ones). It now ends with the target in the middle of the view,
  and says how far off it ended (`target.offCentre`).
- A missing `/favicon.ico`, which the browser asks for by itself, is no longer passed on as an
  error of the page (`pageErrors`).
- The command line's help said points are in the `local` reference space; they are in the space
  the page asked for, as each command's own help says.

### Added

- `examples/three-vite-vitest`: a second project to copy, a three.js VR app built with Vite and
  six Vitest tests that run it on the simulated headset (finding things by colour in the wearer's
  picture, a timer of the app in simulated time, turning round, walking), with a workflow.
- The `locate` command: the pixel of the picture of the wearer's view at which a point is, whether
  the wearer can see that place, how far it is and what of the room is in front of it. `look_at`
  returns the same for its target (`target.pixel`).
- `readPixels()`, exported by the package: a picture from `screenshot()` as pixels, with `at(x, y)`
  and `find(test)`, so that a test can find a thing in the picture by its colour and click it.
- Hands as input. `install({ input: 'hands' })`, `data-input="hands"` or `unworn open --input hands`:
  the wearer's hands are empty and the headset tracks them. Each is a `tracked-pointer` input
  source with the profiles `generic-hand` and `generic-hand-select`, a ray along the index finger,
  a grip in the palm, a gamepad of one button, `select` events from a pinch of thumb and index
  finger and, for a session granted `hand-tracking`, the 25 joints of the WebXR Hand Input Module
  with their radii. A hand the tracking cameras do not see is not tracked: its poses are `null`.
- The eyes and a pinch as input (`input: 'gaze-pinch'`): no input source until a pinch, then a
  `transient-pointer` for as long as it lasts, its ray from between the eyes to where they looked
  when it began, fixed in the pinching hand. With `hand-tracking` the two hands come first in
  `inputSources`, for their poses only.
- The simulated wearer has hands with joints and five shapes (open, relaxed, pinch, point, fist)
  and eyes with a line of sight. The headset has a hand tracker and an eye tracker, both labelled
  stand-ins.
- Commands `hand_shape`, `look_eyes` and `set_input`. `click`, `press`, `release`, `point`, `reach`
  and `rest_hand` work with every input, and `status` reports `input`, `eyes`, and for each hand
  `holds`, `shape`, `tracked` and `pinching`.
- The outside view draws empty hands joint by joint, and the eyes' line of sight on a device whose
  input is the eyes and a pinch. The headset's tracking cameras see the empty hands too.
- `docs/hand-input.md`: what is modelled, what a page receives for each input, and the source of
  every rule.
- Tracking camera pictures. With `features: 'images'` (an option of `install()`,
  `data-features="images"` on the script tag, `--features images` of `unworn open`, "Own tracker,
  from camera pictures" in the explorer's Head tracking menu or `?tracker=vio&features=images`),
  the headset's tracking cameras take a picture of the room at every exposure, drawn with WebGL
  through each camera's own lens model (ideal pinhole, distorted pinhole or fisheye) with shot and
  read noise, and the head tracker finds and follows its features in those pictures instead of
  being given points projected from the room. The explorer's Tracking camera thumbnail then shows
  the left camera's picture with the points being followed, and `status` says which kind of
  features is in use. Emulated features remain the default, and the only kind in Node.
  `docs/feature-tracking.md` ("On the headset's own cameras") has what was measured: agreement of
  the pictures with the lens model, tracking error against emulated features, cost, and where it
  fails.
- A guided tour in the explorer (**Take the tour**, or `?tour` in the address): it switches the
  parts of the headset off one at a time, moves the wearer's head so that each effect shows, and
  says what to look at, with the measured error beside it. It follows the device that is chosen,
  and on a narrow screen its card sits under the view.
- `attach(page)`, exported by the package: the simulated headset in a page that Playwright or
  Puppeteer already drives, with the same `enterXR()`, `command()`, `screenshot()` and recording
  as `HeadsetPage`. Tested with playwright-core 1.66 and puppeteer-core 26.3 on Chrome.
- `examples/test-a-webxr-app`: a project to copy, with a small WebXR app, tests that run it on the
  simulated headset with Node's own test runner, and a GitHub Actions workflow. `npm run
test:example` runs it against the checkout, and continuous integration does so on Linux and
  Windows.
- `docs/architecture.md`: a map of the code, and where each kind of change goes.
- The checks and the browser tests run on Windows in continuous integration, beside Linux. Two
  faults that the first Windows run found are fixed: the command-line tool could not say which
  sessions were open there, and two tests assumed `/` in paths.
- Driving the headset from outside the page. One set of commands (`src/control/`: `look`,
  `look_at`, `walk`, `point`, `reach`, `click`, `press`, `thumbstick`, `shake_head`, `wait`,
  `status`, `set_stages` and more, each with a JSON Schema for its arguments) is offered three
  ways: `unworn.command()` in the page, the `unworn` command-line tool, and an MCP server
  (`unworn mcp`). The command-line tool opens a WebXR page in headless Chrome with the simulated
  headset as its device, without changing the page, clicks the page's own XR button, and returns
  pictures of the wearer's view, the app's frame, the room from outside and the browser window.
  Simulated time moves only while a command runs, and the page's `performance.now()` follows it,
  so a run repeats exactly. The browser is driven over the DevTools debugging pipe and the MCP
  server is written against the specification (revision 2026-07-28 and the earlier revisions),
  both with no dependencies. See `docs/driving.md`.
- WebXR depth sensing. `src/webxr/` implements the WebXR Depth Sensing Module (depth read in
  script through `XRFrame.getDepthInformation()` and in a shader through `XRWebGLBinding`, all
  three data formats, depth lined up with each view), and the mixed-reality headset hands AR pages
  the images of its simulated depth sensor, noise and missing readings included. The three.js
  example uses it to hide its blocks behind the room's furniture. A depth texture holds
  depth-buffer values, which is what three.js reads; `depthTexture: 'raw'`
  (`unworn open --depth-texture raw`) gives the texture the module describes. See `docs/webxr.md`.
- `compat/`: pages written with A-Frame 1.8.0, Babylon.js 9.40.0 and PlayCanvas 2.25.0, and tests
  that run them on the simulated headset in VR and AR (sessions from each library's own button,
  controllers, picking, teleporting, hit test, depth in script and as a texture). Its README lists
  what does not work with each. A job of the continuous integration runs them.
- A console warning when an `XRWebGLLayer` with alpha is made on a canvas without an alpha channel
  in an `'alpha-blend'` session: the room is hidden here and would be seen in a browser. Only on a
  WebGL 1 context: on WebGL 2 the room is seen.
- Recording a run: `record_start` and `record_stop` (command line, MCP server), and
  `startRecording()` / `stopRecording()` in the library and in the page, give a video of the
  wearer's view, the app's frame or the room from outside. Frames are taken in simulated time, so
  the video plays at the headset's speed however slowly the machine drew it. It is a WebM file
  (VP9) encoded by the browser, written by a small WebM writer of this project's own. With it
  comes a film strip: frames spread evenly over the run in one picture, each marked with its time.
  A path that ends in `.webp` (or `{ animation: true }` in the library) gives the run as an
  animated WebP picture, which a README, an issue or a pull request shows moving: frames of the
  video, each compressed as a picture by the browser, in a container written here.
- What the wearer is looking at: on a device that sees the room, `status` and the commands that
  move the head report `gaze` (the point of the room in the middle of the view, its distance and
  the surface's name), and the new `room` command lists the room's named places and flat surfaces
  in the page's coordinates.
- A library for Node: `import { HeadsetPage } from 'unworn'` opens a WebXR page on the simulated
  headset from a test in any runner, with type declarations (`dist/types`). `unworn/browser` is
  `install()` for a page, and `unworn/unworn.js` the script for a script tag.
- Aiming at what is seen: `point --pixel x,y` and `click --pixel x,y` take a pixel of the picture
  of the wearer's view. The wearer holds the controller out along their line of sight through it
  (a new hand action, `aimAlong`), so its ray meets whatever is seen there at any distance, with
  no coordinates. `screenshot` reports the picture's width and height.
- `click`, `press` and `release` list the WebXR events the page was given (`events`), from a new
  option of the WebXR layer, `onInputSourceEvent`.
- Notes in results where a run is likely to mislead: a `--target` that is behind the wearer, a
  line of sight the arm cannot reach, and a picture of the room from outside on a device whose
  wearer sees none of that room. `status` says whether the wearer sees the room
  (`room.seenByWearer`).
- A mistyped command is answered with the nearest names.
- The command line's own options (`--session`, `--out`) may be written before the command:
  `unworn --session two look --yaw 30`.
- `recognition` for the simulated tracking cameras
  (`new Headset({ sensors: { frontEnd: { recognition: 0.7 } } })`): the chance that a point of the
  room coming back into view is reported under the feature id it had before, as a front end that
  knows a place again would report it. Off by default: a returning point is a new feature.
- `renderScale` (`unworn open --render-scale 0.5`): the size of the frames the page is asked to
  draw, as a fraction of the device's own, for browsers that draw in software.
- `dist/unworn.js`, a single file that puts Unworn on a page with one script tag, and
  `dist/unworn.mjs` for bundlers (`npm run build:lib`).
- End-to-end tests in a real browser (`npm run test:browser`).
- Depth correction of the camera video. A simulated depth sensor (`src/sim/depth-camera.ts`:
  128 × 128 readings in whole millimetres, noise that grows with distance, a range limit) gives the
  compositor a depth image with every video frame, and the compositor moves each part of the video
  to where the eye will see it (`src/gl/depth.ts`), which corrects for where the cameras are and
  for how far the head has travelled since the exposure. A new switch, `depthReprojection`, turns
  it off; the explorer shows the depth image. Standing, shaking the head or walking, a virtual
  object 2 m away is 11 to 21′ off its mark without it and 0.1′ with it.
- A WebXR device. `src/webxr/` implements the WebXR Device API (sessions, frames, reference spaces,
  views, input sources and gamepads, hit testing, hand input) from the specifications, with no
  dependencies; `HeadsetRuntime` makes the simulated headset its device; `install()` in
  `src/browser/unworn.ts` puts both on a page, with mouse and keyboard control of the wearer and a
  manual clock for scripts. An unmodified three.js app runs on it (`site/examples/three/`). See
  `docs/webxr.md`.
- The display pipeline: a simulated wearer and room, passthrough video, app frames, pose prediction,
  rotational reprojection, lens distortion and chromatic aberration correction, low persistence,
  with exact measurement of registration error and frame ages. Runs and is tested without a browser
  or a GPU.
- A view of the room from outside, with the wearer in it, the headset's field of view and the path
  of the head.
- The wearer's hands and controllers: at rest, held ready, aimed at a point or reaching to one, with
  triggers, squeeze, buttons and a thumbstick, moving as arms do. Shown in the view from outside.
- `Headset.app`: a real application can draw the app's frames in place of the built-in content.
- Controller tracking (a labelled stand-in), a switch for the passthrough video, and
  `Hands.aimAt` for pointing a controller at a moving target.
- The head tracker's estimator: a visual-inertial odometry filter (multi-state constraint Kalman
  filter) for one or several cameras, with first-estimate Jacobians, static initialisation, late
  frames used at their own time, and pose prediction. Measured in simulation; not yet connected to
  the headset. See `docs/visual-inertial-odometry.md`.
- The head tracker's image front end (`src/tracking/image/`): image pyramids, FAST corners chosen
  on a grid, pyramidal Lucas–Kanade tracking with a gyroscope prior and brightness compensation,
  anchor patches against drift, forward-backward and epipolar (two-point RANSAC) checks, and
  stereo matching for any camera models. Measured on rendered images. See
  `docs/feature-tracking.md`.
- The head tracker running inside the headset: `new Headset({ tracking: 'vio' })`. An inertial
  sensor on the wearer's head (`HeadImu`), tracking cameras in each device profile, ray casting
  against the room, landmarks on its surfaces, an emulated camera front end that reports where the
  cameras would see them (together `TrackingSensors`, the simulator's side), and `VioHeadTracker`,
  which is handed their output, feeds the filter and answers the runtime's pose queries. `Headset.trackingError` measures it against the truth. Until the tracker has
  started, app frames are not shown and a WebXR page gets no viewer pose.
- In the explorer, a Head tracking menu (`?tracker=vio`) that runs the headset's own tracker: the
  points its cameras follow as a thumbnail and as marks in the view from outside, where it believes
  the head is, and its error against the truth.
- A simulated inertial sensor with white noise and bias random walk, and pinhole
  (radial-tangential) and fisheye (Kannala–Brandt) camera models.
- Device profiles: a mixed-reality headset, a virtual-reality headset and see-through glasses.
- The explorer: a page with a switch for every stage, live measurements, scripted head motion and
  slow motion.
- The math core: vectors, quaternions, poses, dense linear algebra and seeded random numbers.
