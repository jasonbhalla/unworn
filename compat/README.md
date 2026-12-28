# Compatibility pages

Unworn says that a WebXR page runs on the simulated headset unmodified. This folder checks that
with the libraries people write WebXR pages with. For each library there is a small page, written
the way the library's own documentation describes and with nothing of Unworn in it, and tests that
open the page with the tool, drive it as a person with a headset would, and check what the
library reports and what it draws.

It is a package of its own, so that installing Unworn does not install these libraries.

## Running it

```sh
npm ci && npm run build:lib    # in the repository's root: the tool the tests drive
cd compat
npm ci                         # the libraries, into compat/node_modules
npm test                       # opens every page in headless Chrome, about 15 s
```

To look at a page yourself, serve the folder and open a page with the tool:

```sh
npm run serve                  # http://localhost:4220/, this machine only
node ../dist/cli.mjs open http://localhost:4220/babylon/ --device virtual-reality --enter
node ../dist/cli.mjs click --target 0,1.3,-1.5
node ../dist/cli.mjs screenshot --view wearer --out babylon.png
node ../dist/cli.mjs close
```

The tests need Chrome, Chromium or Edge, as the tests in the root do. They take any free port;
`COMPAT_PORT` names one.

## The libraries

| Library                                  | Version | Licence    | Page                                    |
| ---------------------------------------- | ------- | ---------- | --------------------------------------- |
| [A-Frame](https://aframe.io/)            | 1.8.0   | MIT        | [`pages/aframe`](pages/aframe/)         |
| [Babylon.js](https://www.babylonjs.com/) | 9.40.0  | Apache-2.0 | [`pages/babylon`](pages/babylon/)       |
| [PlayCanvas](https://playcanvas.com/)    | 2.25.0  | MIT        | [`pages/playcanvas`](pages/playcanvas/) |

A-Frame's file contains three.js r184 (MIT). All three licences allow use by an MIT project. The
libraries are installed by npm and served from `node_modules`: no file of theirs is in this
repository. The versions are exact in `package.json`; to check a newer one, change it there.

`package.json` replaces one package that A-Frame depends on, `three-bmfont-text`, which A-Frame
takes from a git repository, with the package of that name from the npm registry (MIT). The pages
load A-Frame's prebuilt file, which has its dependencies inside it, so the replaced package is
never loaded; replacing it means `npm ci` needs neither git nor a key for GitHub.

## Nothing is fetched from the network

The pages load their library from `/vendor/<name>/`, which [`serve.mjs`](serve.mjs) reads from
`node_modules`. The tests start the browser so that no host name but `localhost` resolves, and
check that the page logged no error and loaded nothing from elsewhere.

What had to be said to the libraries for that:

- **A-Frame** fetches models of known controllers, and a font for `<a-text>`, from its CDN. The
  page uses neither.
- **Babylon.js** fetches three things in a session by default: a description of each controller
  from an [online repository](https://github.com/immersive-web/webxr-input-profiles), a model of
  it, and the material of the sphere it shows at a controller for touching things. The page gives
  Babylon a repository of its own (`inputOptions.customControllersRepositoryURL`,
  [`pages/babylon/controllers`](pages/babylon/controllers/)) with one description, written for
  this page from the `xr-standard` gamepad layout; draws a block of its own in each hand
  (`doNotLoadControllerMeshes`); and passes a material (`motionControllerOrbMaterial`).
  `?assets=online` leaves Babylon as it comes.
- **PlayCanvas**: nothing. The engine fetches nothing by itself. The page uses the engine's XR
  interfaces and not the XR scripts that ship beside it, of which `XrControllers` fetches
  controller models from a CDN.

Babylon.js sets up WebXR on an `http:` page only if its host name is `localhost`
([`webXREnterExitUI.ts`](https://github.com/BabylonJS/Babylon.js/blob/9.40.0/packages/dev/core/src/XR/webXREnterExitUI.ts#L123-L127)),
so the server gives its address by that name, not as `127.0.0.1`.

## What is checked

Each line is a test in [`tests/`](tests/). "Reported" is a value the library gave the page;
"drawn" is the pixels of the frame the library drew for the headset.

**A-Frame**

- VR: the session starts from A-Frame's own "enter VR" button, on `local-floor` (reported). The
  scene is upright and the right way round, each eye has its own picture, and a turn of the head
  shows what is beside the wearer (drawn).
- VR: a press of the trigger while the controller points at a box: `cursor="rayOrigin: xrselect"`
  reports a click on that box, at the point where the controller's ray met it (reported); the box
  changes colour (drawn).
- VR: `laser-controls` take up the controllers: **does not work**, see below. The test is marked
  as expected to fail.
- AR: the session starts from the "enter AR" button with `hit-test` (reported); `hide-on-enter-ar`
  hides the page's floor (drawn); `ar-hit-test` starts, finds the room, and on a select places its
  target where the controller pointed on the floor (reported, drawn).

**Babylon.js**

- VR: the session starts from the button of `createDefaultXRExperienceAsync()`, on `local-floor`
  (reported); the scene as above (drawn).
- VR: both controllers are taken up with trigger, squeeze and thumbstick; the meshes Babylon moves
  with the grip and the pointer are where the simulator has the hands, within 2 cm (reported).
- VR: a press of the trigger while the controller points at a box: Babylon's pointer selection
  picks that mesh where the ray met it (reported); the box changes colour (drawn).
- VR: the squeeze is heard; thumbstick forward and let go teleports the camera to the spot on the
  floor the controller points at (reported), by an offset reference space. After it, the tool
  gives the head at that spot, and a click by the scene's coordinates still picks the box. The
  session's end reaches the page.
- AR: the session starts with `hit-test` and `depth-sensing` (reported). `WebXRHitTest` finds the
  far wall, then the floor where the wearer looks; the depth Babylon reads in script for the
  middle of the view is the distance to the wall, within 25 cm (reported).
- AR with depth as a texture (`?depth=gpu`): a box behind the real wall is hidden and one in front
  of it is not; with depth sensing paused, both are drawn (drawn).

**PlayCanvas**

- VR: the session starts with `camera.camera.startXr()` from the page's button, on `local-floor`
  (reported); the scene as above (drawn).
- VR: both controllers are input sources of `app.xr.input`; their grip position, and the origin
  and direction of their ray, are the simulated hands', within 2 cm (reported).
- VR: a press of the trigger while the controller points at a box: the input source's ray meets
  the box's bounds on the face that looks at the wearer (reported); the box changes colour
  (drawn).
- VR: the squeeze is heard, the thumbstick is read from the input source's gamepad, and the
  session's end reaches the page (reported).
- AR: the session starts with `hit-test` and `depth-sensing` (reported), and the room is seen
  around what the app draws (the wearer's picture). `app.xr.hitTest` finds the far wall, then the
  floor where the wearer looks; `getDepth()` gives the distance to the wall for the middle of the
  view, within 25 cm (reported).
- AR with depth as a texture (`?depth=gpu`): the shader of PlayCanvas's manual, reading the
  texture PlayCanvas hands it, draws the same distances at five points of the view as `getDepth()`
  gives in script, within 15 cm, and the right way up (drawn against reported).
- AR on a canvas without an alpha channel (`?canvas=opaque`): the room is hidden. **Does not
  work**, see below; the test is marked as expected to fail. Another test checks that the page is
  told why in its console.

Run times, for the whole folder: 13 s on a machine with a graphics card, 19 s with
`UNWORN_CHROME_ARGS=--disable-gpu`, where Chrome draws in software as it does on the machines
that run the tests for every change.

## What does not work

**A canvas without an alpha channel hides the room in AR.** In a browser, an `XRWebGLLayer` made
with `alpha` (the default) has a framebuffer with an alpha channel, whatever the canvas has. On
the simulated headset the layer's framebuffer is the canvas (see "Known deviations" in
[`docs/webxr.md`](../docs/webxr.md#known-deviations-from-a-browser)), so when the WebGL context was
created with `alpha: false`, what the page leaves clear is black and not see-through. Unworn says
so in the page's console when such a layer is made. Among these libraries it shows with
PlayCanvas: `new pc.Application(canvas)` creates its context with `alpha: false` unless told
otherwise
([`application.js`](https://github.com/playcanvas/engine/blob/v2.25.0/src/framework/application.js#L206)),
where `createGraphicsDevice()`, which PlayCanvas's manual and examples use and this page does too,
creates it with an alpha channel
([`graphics-device.js`](https://github.com/playcanvas/engine/blob/v2.25.0/src/platform/graphics/graphics-device.js#L924)).
three.js creates its context without one unless the renderer is made with `alpha: true`, as its
AR examples are. A-Frame and Babylon.js create theirs with one.

**A-Frame's `laser-controls` do not take up the simulated controllers.** No `controllerconnected`
event fires, and no laser is drawn. The simulated controllers list only generic profiles
(`generic-trigger-squeeze-thumbstick` and its fallbacks). For those A-Frame uses
`generic-tracked-controller-controls`, which looks for its controller when the entity starts to
play, and after that only once another controller component has connected
([`onControllersUpdate`](https://github.com/aframevr/aframe/blob/v1.8.0/src/components/generic-tracked-controller-controls.js#L144-L147)).
In WebXR the controllers appear after the session has started, so it never finds one. Any device
whose controllers have only generic profiles meets the same code. When the component is told to
look again by hand (`checkIfControllerPresent()`), it connects and reports the buttons; A-Frame
then moves the entity with the grip and draws the laser along the grip's −Z axis, which on the
simulated controller is not the direction of the target ray that `point` aims.

A page that uses `cursor="rayOrigin: xrselect"`, which follows the session's `select` events and
the target ray, is clicked as expected; that is what the page and the second test use.

## What the libraries write to the console

None of these is an error, and all were traced to the library:

- A-Frame, in every session: `failed to set target frame rate of 72 … 72 is not one of
supportedFrameRates`. A-Frame asks for 72 Hz when the device lists 90 Hz
  ([`renderer.js`](https://github.com/aframevr/aframe/blob/v1.8.0/src/systems/renderer.js#L86-L100));
  the simulated display lists 90 Hz only.
- A-Frame, in AR: `THREE.WebGLRenderer: Can't change size while VR device is presenting.` Its
  `resize()` leaves the renderer alone while presenting only in `vr-mode`
  ([`a-scene.js`](https://github.com/aframevr/aframe/blob/v1.8.0/src/core/scene/a-scene.js#L499-L526)).
- Babylon.js: `Feature xr-hand-tracking failed to attach` (the simulated device grants no
  `hand-tracking`), and in AR `We recommend using 'unbounded' reference space type` (the page asks
  for `local-floor`).
- Babylon.js, with depth as a texture: three WebGL `INVALID_OPERATION` warnings in the first
  frame. Babylon wraps the texture it is given as a 2D texture before it notes that it is an
  array
  ([`WebXRDepthSensing.pure.ts`](https://github.com/BabylonJS/Babylon.js/blob/9.40.0/packages/dev/core/src/XR/features/WebXRDepthSensing.pure.ts#L1071-L1088)).
  The occlusion works all the same.
- PlayCanvas: nothing.

## Notes

- The simulated device's depth texture holds depth-buffer values in the layers of one texture, as
  Quest Browser's does (see "Depth-buffer textures" in
  [`docs/webxr.md`](../docs/webxr.md#depth-buffer-textures)). PlayCanvas reports that through a
  view's `depthNear` and `depthFar`. Its manual's shader draws such values with the wrong shades,
  as the manual says; the page's copy of that shader turns them into metres first, by the formula
  of PlayCanvas's API reference.
- Babylon gives its occlusion to materials made after the depth feature is enabled and before the
  session starts
  ([`WebXRDepthSensing.pure.ts`](https://github.com/BabylonJS/Babylon.js/blob/9.40.0/packages/dev/core/src/XR/features/WebXRDepthSensing.pure.ts#L651),
  [line 700](https://github.com/BabylonJS/Babylon.js/blob/9.40.0/packages/dev/core/src/XR/features/WebXRDepthSensing.pure.ts#L700)).
  The page makes its two occlusion boxes at that moment.
- Babylon's WebGL shader compares the depth texel, times `rawValueToMeters`, with `gl_FragCoord.z`
  ([lines 428 to 430](https://github.com/BabylonJS/Babylon.js/blob/9.40.0/packages/dev/core/src/XR/features/WebXRDepthSensing.pure.ts#L428-L430)):
  it expects depth-buffer values. With depth read in script (the page without `?depth=gpu`), the
  values are distances and nothing is hidden.
- A teleport moves Babylon's world with an offset reference space, and Babylon draws in such a
  space from its first frame. The tool's commands follow the space the page draws in (see
  [`docs/driving.md`](../docs/driving.md)), so `status` names the space as
  `local-floor, moved by the page`, gives the head at the spot teleported to, and points given to
  the commands stay the scene's coordinates after a teleport. Babylon scenes are left-handed: a
  point (x, y, z) of the scene is (x, y, −z) for the tool.

## Not checked

Hand tracking (the simulated device does not grant `hand-tracking`, so A-Frame's
`hand-tracking-controls`, Babylon's `WebXRHandTracking` and PlayCanvas's `inputSource.hand` have
nothing to work with), anchors, plane and mesh detection, light estimation, image tracking, DOM
overlay, camera access, WebXR layers, WebGPU, the libraries' controller models, Babylon's near
interaction, and the XR scripts that ship with PlayCanvas (`XrSession`, `XrControllers`,
`XrNavigation`, `XrMenu`, `XrManipulation`).

## Adding a library

Add it to `package.json` with an exact version, a line to `ROOTS` in `serve.mjs`, a page in
`pages/<name>/` that keeps what the library reports in `window.app`, and a test in `tests/`.
Only libraries whose licence allows use by an MIT project; add the library to the table above.
