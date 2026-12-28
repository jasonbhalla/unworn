# The WebXR layer

`src/webxr/` is an implementation of the [WebXR Device API](https://www.w3.org/TR/webxr/) that
talks to an emulated device instead of a physical one. A page that uses WebXR (through three.js,
A-Frame, Babylon.js, `<model-viewer>` or the API directly) sees `navigator.xr`, `XRSession`,
`XRFrame` and the rest, and is given poses, views and input by whatever implements the `XRRuntime`
interface in [`src/webxr/runtime.ts`](../src/webxr/runtime.ts).

The layer is written from the specifications: the WebXR Device API, and the Gamepads, Augmented
Reality, Hand Input, Hit Test, DOM Overlays and Depth Sensing modules. It has no run-time
dependencies, and it runs in Node as well as in a browser, which is how its tests run. The only
WebGL calls it makes are clearing the session's canvas before each frame and filling the textures
of depth sensing.

## Using it

```ts
import { installWebXR } from './src/webxr/index.js';

const uninstall = installWebXR(window, runtime, { requireUserActivation: false });
// navigator.xr, XRSession, XRWebGLLayer, XRRigidTransform, ... now come from this layer.
// Later: end any session and put back whatever was there before.
uninstall();
```

Install it before the page's own scripts run: libraries often look for `navigator.xr` once, when
they load, and three.js looks for `XRWebGLBinding` when its renderer is constructed.

`installWebXR(target, runtime, options?)`:

- defines `navigator.xr` as an own property of `target.navigator` (browsers keep the native getter
  on `Navigator.prototype`, so this shadows it), creating `navigator` if `target` has none;
- defines the interface objects listed below as globals on `target`, replacing native ones;
- replaces a native `XRWebGLBinding` with the layer's own, which has depth sensing and nothing of
  the WebXR Layers API (libraries look for `createProjectionLayer` on its prototype to decide
  whether layers can be used, and do not find it), and removes the native `XRMediaBinding` global
  while installed;
- replaces `makeXRCompatible()` on `WebGLRenderingContext` and `WebGL2RenderingContext`, when
  those exist, with one that resolves at once (and rejects with `InvalidStateError` for a lost
  context). A native one is replaced too, since it would look for a physical device;
- returns `uninstall()`, which ends running sessions and restores every property it touched.

`createXRSystem(runtime, options?)` makes the `XRSystem` object without touching any global.

| Option                  | Default                                               | Meaning                                                                                                                                                                                                                                                                                   |
| ----------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `requireUserActivation` | `false`                                               | Reject `requestSession()` with `SecurityError` unless there is a user gesture, as a browser does. Off by default so that scripts and tests can start a session directly.                                                                                                                  |
| `hasUserActivation`     | `navigator.userActivation.isActive` of `target`       | How to tell whether there is a user gesture.                                                                                                                                                                                                                                              |
| `requireXRCompatible`   | `false`                                               | Make `new XRWebGLLayer()` throw `InvalidStateError` for an immersive session unless the context was made XR compatible, as a browser does.                                                                                                                                                |
| `onError`               | `reportError()`, or a rethrow from a new task         | Receives exceptions thrown by the page's frame callbacks.                                                                                                                                                                                                                                 |
| `onReferenceSpace`      | none                                                  | Called with the type and the session's mode each time a session gives the page a reference space. Not part of WebXR: for a tool that wants to speak the page's coordinates.                                                                                                               |
| `onViewerPose`          | none                                                  | Called each time the page asks a frame for the viewer's pose, with the reference space it asked in: its type, its pose in the device's tracking origin and its origin offset. Not part of WebXR: for a tool that wants to speak the coordinates the page draws in, also after a teleport. |
| `onInputSourceEvent`    | none                                                  | Called with the event's type and the hand after the page has been given a `select` or `squeeze` event, or the start or end of one. Not part of WebXR: for a tool that presses a control and wants to say what the page was sent.                                                          |
| `scheduleInlineFrame`   | `requestAnimationFrame` of `target`, or a 16 ms timer | Schedules one frame of an inline session; returns a function that cancels it.                                                                                                                                                                                                             |

## What is implemented

### Interfaces

| Interface                                                                                              | Status      | Notes                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------ | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `XRSystem` (`navigator.xr`)                                                                            | Implemented | `isSessionSupported`, `requestSession`, `devicechange`. One immersive session at a time; any number of inline sessions.                                                                                                                                                                                                             |
| `XRSession`                                                                                            | Implemented | Frame loop, render state, reference spaces, input sources, `end`, visibility, `enabledFeatures`, `frameRate`, `supportedFrameRates`, `updateTargetFrameRate`, `environmentBlendMode`, `interactionMode`, `domOverlayState`, `depthUsage`, `depthDataFormat`, `depthType`, `depthActive`, `pauseDepthSensing`, `resumeDepthSensing`. |
| `XRRenderState`                                                                                        | Partial     | `depthNear`, `depthFar`, `inlineVerticalFieldOfView`, `baseLayer`, `passthroughFullyObscured`. No `layers` attribute.                                                                                                                                                                                                               |
| `XRFrame`                                                                                              | Implemented | `session`, `predictedDisplayTime`, `getViewerPose`, `getPose`, `getJointPose`, `fillJointRadii`, `fillPoses`, `getHitTestResults`, `getHitTestResultsForTransientInput`, `getDepthInformation`.                                                                                                                                     |
| `XRSpace`, `XRReferenceSpace`, `XRBoundedReferenceSpace`                                               | Implemented | All five reference space types, `getOffsetReferenceSpace`, `boundsGeometry`, the `reset` event.                                                                                                                                                                                                                                     |
| `XRRigidTransform`                                                                                     | Implemented | Constructor validation, `position`, `orientation`, `matrix`, `inverse`.                                                                                                                                                                                                                                                             |
| `XRPose`, `XRViewerPose`                                                                               | Implemented | `transform`, `emulatedPosition`, `linearVelocity`, `angularVelocity`, `views`.                                                                                                                                                                                                                                                      |
| `XRView`, `XRViewport`                                                                                 | Implemented | `eye`, `index`, `projectionMatrix`, `transform`, `requestViewportScale`. `recommendedViewportScale` is always `null`; `isFirstPersonObserver` is always `false`.                                                                                                                                                                    |
| `XRLayer`, `XRWebGLLayer`                                                                              | Partial     | The framebuffer is the page's canvas (`framebuffer` is `null`), cleared before each frame, see below. `fixedFoveation` is always `null`. `getViewport`, `getNativeFramebufferScaleFactor`, `framebufferScaleFactor`.                                                                                                                |
| `XRInputSource`, `XRInputSourceArray`                                                                  | Implemented | `handedness`, `targetRayMode`, `targetRaySpace`, `gripSpace`, `profiles`, `gamepad`, `hand`, `skipRendering`; `inputSources` and `trackedSources`.                                                                                                                                                                                  |
| `Gamepad` of an input source                                                                           | Implemented | `id` `''`, `index` −1, `connected`, `timestamp`, `mapping` (`'xr-standard'` or `''`), live `buttons` and `axes`, `hapticActuators[0].pulse()`. `vibrationActuator` is `null`.                                                                                                                                                       |
| `XRHand`, `XRJointSpace`, `XRJointPose`                                                                | Implemented | The 25 joints in specification order, as a read-only map.                                                                                                                                                                                                                                                                           |
| `XRRay`                                                                                                | Implemented | Both constructor forms, `origin`, `direction`, `matrix`.                                                                                                                                                                                                                                                                            |
| `XRHitTestSource`, `XRTransientInputHitTestSource`, `XRHitTestResult`, `XRTransientInputHitTestResult` | Partial     | Hit tests are answered by the runtime. `XRHitTestResult.createAnchor` is not provided.                                                                                                                                                                                                                                              |
| `XRDepthInformation`, `XRCPUDepthInformation`                                                          | Implemented | `width`, `height`, `normDepthBufferFromNormView`, `rawValueToMeters`, `projectionMatrix`, `transform`; `data`, `getDepthInMeters`. See [Depth sensing](#depth-sensing).                                                                                                                                                             |
| `XRWebGLDepthInformation`                                                                              | Partial     | `texture`, `textureType`, `imageIndex`. The texture is an ordinary texture of the page's context, not an opaque one. Has three members that are not in the specification: `isValid`, `depthNear`, `depthFar`.                                                                                                                       |
| `XRWebGLBinding`                                                                                       | Partial     | The constructor and `getDepthInformation(view)` only. Nothing of the WebXR Layers API.                                                                                                                                                                                                                                              |
| `XRSessionEvent`, `XRInputSourceEvent`, `XRInputSourcesChangeEvent`, `XRReferenceSpaceEvent`           | Implemented | Constructible by pages. Every event target supports `addEventListener` and its `on<event>` attributes.                                                                                                                                                                                                                              |

Events fired: on a session `end`, `visibilitychange`, `inputsourceschange`,
`trackedsourceschange`, `selectstart`, `select`, `selectend`, `squeezestart`, `squeeze`,
`squeezeend`, `frameratechange`; on a reference space `reset`; on `navigator.xr` `devicechange`.

### Features

A feature is granted to a session when its name is in the table as granted, the page asked for it
(or it is a default), and the runtime lists it in `supportedFeatures(mode)`. A required feature
that cannot be granted rejects `requestSession()` with `NotSupportedError`; an optional one is
left out of `session.enabledFeatures`.

| Feature descriptor                                                                                                                                               | Granted                 | Notes                                                                                                                                     |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `viewer`                                                                                                                                                         | Always                  | Default for every mode.                                                                                                                   |
| `local`                                                                                                                                                          | Always for immersive    | Default for immersive modes. For an inline session, only when the runtime implements `inlineFrame` and lists it.                          |
| `local-floor`                                                                                                                                                    | If the runtime lists it | The tracking origin lowered by `originHeightAboveFloor()`. Inline: as for `local`.                                                        |
| `bounded-floor`                                                                                                                                                  | If the runtime lists it | Immersive only. `requestReferenceSpace('bounded-floor')` is rejected with `NotSupportedError` while `bounds()` is `null`.                 |
| `unbounded`                                                                                                                                                      | If the runtime lists it | Immersive only. The same origin as `local`.                                                                                               |
| `hand-tracking`                                                                                                                                                  | If the runtime lists it | Immersive only. Without it `inputSource.hand` is `null`.                                                                                  |
| `hit-test`                                                                                                                                                       | If the runtime lists it | `requestHitTestSource` and `requestHitTestSourceForTransientInput`.                                                                       |
| `dom-overlay`                                                                                                                                                    | If the runtime lists it | Immersive only, and only with `domOverlay.root`. The root is passed to the runtime; `domOverlayState` is set. No `beforexrselect`.        |
| `tracked-sources`                                                                                                                                                | If the runtime lists it | Immersive only. Fills `session.trackedSources`.                                                                                           |
| `depth-sensing`                                                                                                                                                  | If the runtime lists it | Immersive only, and only with a `depthSensing` dictionary that the device can meet. See [Depth sensing](#depth-sensing).                  |
| `anchors`, `plane-detection`, `mesh-detection`, `light-estimation`, `layers`, `camera-access`, `secondary-views`, `inline-stereo`, `space-warp`, `body-tracking` | Never                   | Recognised as feature names, so they take part in negotiation, but their APIs are not implemented: optional is dropped, required rejects. |
| Any other string                                                                                                                                                 | Never                   | Unknown names are treated the same way.                                                                                                   |

## What is not implemented

- The WebXR Layers API (projection and quad layers, `renderState.layers`). `XRWebGLBinding`
  exists for depth sensing only: it has no `createProjectionLayer`, `getViewSubImage` or any other
  method of that API. `updateRenderState({ layers: [layer] })` with a single `XRWebGLLayer` is
  accepted and treated as `baseLayer`; more than one is rejected with `NotSupportedError`.
- Anchors, plane and mesh detection, light estimation, raw camera access, body tracking,
  secondary views.
- WebGPU sessions, and with them the WebGPU form of depth sensing (`XRGPUDepthInformation`).
- The `beforexrselect` event of the DOM Overlays module, and any display of the overlay: the root
  element is only handed to the runtime.
- `XRPermissionStatus`, the `xr-spatial-tracking` permissions policy, and user consent prompts.
- The `visibilitymaskchange` event.
- `XRSession.isSystemKeyboardSupported` is always `false`.

## How frames, canvases and spaces work

### The framebuffer is the page's canvas

`XRWebGLLayer.framebuffer` is `null`, which WebGL takes to mean the canvas, so a page draws both
eyes into its own canvas side by side. When a layer is created for an immersive session the canvas
is resized to `runtime.framebufferSize()` times the layer's `framebufferScaleFactor` (clamped to
0.05–4), and `framebufferWidth` and `framebufferHeight` report the canvas's drawing buffer.
`getViewport(view)` returns the runtime's viewport for the view, scaled to that buffer. When the
session ends, the canvas gets back the size it had. If the page itself resizes the canvas during
the session, the layer sizes it again at the next frame and restores the page's newer size at the
end.

Before the callbacks of each frame of an immersive session, the layer clears the canvas's drawing
buffer: colour to (0, 0, 0, 0), depth to 1, stencil to 0. The specification requires this of a
device's framebuffer whatever `preserveDrawingBuffer` says, and renderers count on it: three.js
does not clear at all while depth sensing is on. The clear goes to the canvas whatever
framebuffer the page left bound, with the scissor test, rasterizer discard and the write masks
set aside; all of that, and the clear values, are put back before the callbacks run. A frame in
which no callback is waiting is not cleared, and neither is the canvas of an inline session,
which is the page's own.

### Reference spaces

There is one tracking origin, the runtime's. `local` and `unbounded` are that origin;
`local-floor` and `bounded-floor` are the origin lowered by `originHeightAboveFloor()`; `viewer` is
the head. `getOffsetReferenceSpace()` composes offsets. Poses are computed from the frame's data
each time they are asked for.

### The frame loop

A frame is everything that happens inside one call of `hooks.onFrame(frame)` by the runtime, in
this order:

1. The canvas of the base layer is fitted to the device's framebuffer size.
2. Input sources are compared with the previous frame: actions on sources that have gone are
   ended, `inputsourceschange` is fired, then `selectstart`, `select`, `selectend` and the squeeze
   events for changes of `selecting` and `squeezing`.
3. If the session has a base layer and is not hidden, and callbacks registered with
   `requestAnimationFrame()` are waiting, the canvas of an immersive session is cleared and the
   callbacks run, each with the frame's time and one `XRFrame` that is active only until they
   return. Callbacks registered during the frame run in the next one. An exception in a callback
   is reported and does not stop the others.
4. If any callback ran, `runtime.submit()` is called with the canvas and the viewports that were
   used.
5. Changes requested with `updateRenderState()` are applied.

Step 5 follows the order of the specification's "XR animation frame" algorithm: a new base layer
becomes active at the end of a frame, so the frame callbacks first run in the frame after that.

Inline sessions are not driven by the runtime. They ask the page's display for a frame
(`scheduleInlineFrame`) when there is something to draw, have a single view that fills the canvas
with the field of view of `inlineVerticalFieldOfView`, and never call `submit()`.

## Depth sensing

The [WebXR Depth Sensing Module](https://immersive-web.github.io/depth-sensing/) tells a page how
far away the real world is in each view, so that it can hide virtual things behind real ones.
It is implemented from the Editor's Draft of 25 August 2026. The device supplies depth images
through two optional members of the runtime interface (see [Supplying depth](#supplying-depth));
the layer converts them to whatever the page was granted.

### Asking for it

```js
const session = await navigator.xr.requestSession('immersive-ar', {
  requiredFeatures: ['depth-sensing'],
  depthSensing: {
    usagePreference: ['cpu-optimized', 'gpu-optimized'],
    dataFormatPreference: ['luminance-alpha', 'float32'],
  },
});
// On a device that offers all of these:
session.depthUsage; // 'cpu-optimized'
session.depthDataFormat; // 'luminance-alpha'
```

`depth-sensing` is granted to an immersive session when the runtime lists the feature, its
`depthSupport(mode)` returns an offer, the page passed a `depthSensing` dictionary, and the
module's "find supported configuration combination" finds a usage and a data format in the offer.
Otherwise a required `depth-sensing` rejects `requestSession()` with `NotSupportedError` and an
optional one is left out. A `depthSensing` dictionary without `usagePreference` or
`dataFormatPreference`, or with a value outside the enumerations, rejects with `TypeError`.

How a configuration is chosen, for the kind of depth, the usage and the data format in turn:

- a list with exactly one entry is taken as it stands, and the search fails if the device
  cannot deliver it;
- from a longer list, the first entry that the device can combine with what is already chosen;
- for an empty list, or a longer one with nothing the device supports, the device's own
  preference: the first fitting entry of the runtime's `usages`, `dataFormats` and `types`.

The draft's step for a longer list says to "continue to the next entry" when a preference is not
supported; that is read here as moving on to the next preference of the list.

`depthTypeRequest` is a request the device may ignore. It is honoured when the runtime names the
kinds of depth it delivers; when a search with it fails, the search is repeated without it; and
when the runtime names no kinds, it is ignored and `session.depthType` is `null`. The layer does
no smoothing of its own.

`depthUsage`, `depthDataFormat`, `depthType` and `depthActive` throw `InvalidStateError` on a
session without the feature. `pauseDepthSensing()` and `resumeDepthSensing()` work inside a
`requestAnimationFrame` callback (`InvalidStateError` elsewhere, `NotSupportedError` without the
feature). While depth sensing is paused, both `getDepthInformation()` methods return `null` and
the runtime is not asked for images; it is not told about the pause in any other way.

### Reading depth in script

With `'cpu-optimized'`, `frame.getDepthInformation(view)` returns an `XRCPUDepthInformation`, or
`null` when depth sensing is paused or the device has no image for that view in this frame. It
throws, in the module's order: `NotSupportedError` without the feature; `InvalidStateError` when
the frame is not active or is not the frame of a `requestAnimationFrame` callback (the frame of an
input event is not), when the view is of another frame, and when the usage is `'gpu-optimized'`.

- `data` is an `ArrayBuffer` of `width × height` values, row by row, **the top row of the image
  first**, so `normDepthBufferFromNormView` is the identity. Read it as a `Uint16Array` for
  `'luminance-alpha'` and `'unsigned-short'`, as a `Float32Array` for `'float32'`. It is a copy,
  made once per view and frame.
- A value times `rawValueToMeters` is the distance in metres from the plane through the eye at
  right angles to the view direction (not the length of the ray). 0 means no reading.
- 16-bit readings from the device are passed on in the device's unit. Readings a device gives as
  floats are converted to whole millimetres for the 16-bit formats (`rawValueToMeters` 0.001,
  kept within 1–65535, so nothing beyond 65.535 m); for `'float32'` they are passed on as they
  are.
- `getDepthInMeters(x, y)` takes normalised view coordinates (origin at the top left of the view,
  y down) and throws `RangeError` outside 0–1.
- `data` and `getDepthInMeters()` throw `InvalidStateError` once the callback has returned. The
  module attaches that rule to the depth values; `width`, `height`, `rawValueToMeters`,
  `normDepthBufferFromNormView`, `projectionMatrix` and `transform` stay readable.

### Reading depth in a shader

With `'gpu-optimized'`, depth comes as a texture from an `XRWebGLBinding`:

```js
const binding = new XRWebGLBinding(session, gl);

function onFrame(time, frame) {
  session.requestAnimationFrame(onFrame);
  const pose = frame.getViewerPose(referenceSpace);
  for (const view of pose ? pose.views : []) {
    const depth = binding.getDepthInformation(view); // null: no depth for this view now
    if (depth) gl.bindTexture(gl.TEXTURE_2D, depth.texture);
    // ...
  }
}
```

The constructor throws `InvalidStateError` for a session that has ended or is not immersive, and
for a lost context. `getDepthInformation(view)` throws, in the module's order: `InvalidStateError`
for a view of another session; `NotSupportedError` without the feature; `InvalidStateError` when
the usage is `'cpu-optimized'`, and outside the animation frame the view came from. It returns
`null` when depth sensing is paused, the device has no image, the context is lost, or the texture
needs WebGL 2 and the context is WebGL 1.

A browser hands out a texture that lives in its compositor. The emulated device has only
numbers, so the binding creates a texture in the page's own context, one per view, and fills it
at the first `getDepthInformation()` for that view in each frame:

| Data format         | Texture                                | In a shader                                                                                        |
| ------------------- | -------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `'luminance-alpha'` | `LUMINANCE_ALPHA`, `UNSIGNED_BYTE`     | Low byte in luminance, high byte in alpha: `dot(texel.ra, vec2(255.0, 65280.0))` is the raw value. |
| `'float32'`         | `R32F`, WebGL 2 only                   | `texel.r` is the raw value.                                                                        |
| `'unsigned-short'`  | `R16UI`, WebGL 2 only (a `usampler2D`) | `texel.r` is the raw value.                                                                        |

- The raw value times `rawValueToMeters` is the distance in metres; 0 means no reading.
- The texture has nearest filtering and clamps at its edges.
- Rows run bottom-up, as in any WebGL texture, so `normDepthBufferFromNormView` flips y: view
  coordinate (x, y) samples the texture at (x, 1 − y). In a fragment shader that is simply the
  fragment's position within the view's viewport, as a fraction of its size.
- `textureType` is `'texture'` and `imageIndex` is `null`.
- `texture` throws `InvalidStateError` once the callback has returned; the other members stay
  readable.

Filling a texture means binding it and setting pixel-store parameters. Before
`getDepthInformation()` returns, the binding puts back what it changed: the texture bound on the
active unit, `UNPACK_ALIGNMENT`, `UNPACK_FLIP_Y_WEBGL`, `UNPACK_PREMULTIPLY_ALPHA_WEBGL`, and in
WebGL 2 the row length, skip and image height parameters and the pixel unpack buffer. It does not
change the active texture unit. A renderer that caches WebGL state is therefore not misled.

Where this differs from the module:

- The texture is an ordinary one, not opaque. Nothing stops a page from changing or deleting it
  (a deleted one is made again), and it remains a valid texture after the frame.
- `XRWebGLDepthInformation` has three members the module does not define, because three.js reads
  them: `isValid` (true inside the animation frame the object came from), and `depthNear` and
  `depthFar` (the session's clip distances in that frame).
- `imageIndex` of an array texture is the view's index; the module says 0 for the left eye and 1
  for the right, which is the same thing for a device whose views come in that order.

### Depth-buffer textures

three.js r188 does not read the texture as the module describes it. Its occlusion shader samples
a `sampler2DArray`, layer 0 for the left half of the framebuffer and layer 1 for the right, and
writes the red channel straight to `gl_FragDepth`: it expects one array texture whose texels are
depth-buffer values, not distances. A runtime can ask for exactly that by declaring
`textureEncoding: 'depth-buffer'` in `depthSupport()`. `'gpu-optimized'` sessions then get:

- one `R32F` `TEXTURE_2D_ARRAY` with a layer per view, in the order of the views. It stays the
  same texture object for the life of the binding, and every layer is refilled once per frame
  when any view is asked for, because three.js asks for the first view only and keeps the first
  texture it is given;
- texels that hold what a depth buffer would hold for the real surface under the view's
  projection: with distance `d` and the session's `depthNear` `n` and `depthFar` `f` in that
  frame, `v = f (d − n) / (d (f − n))`, kept within 0–1, and 1 where there is no reading, so that
  nothing is hidden there. Back to metres: `d = n f / (f − v (f − n))`;
- `textureType` `'texture-array'`, `imageIndex` the view's index, and `depthNear` and `depthFar`
  giving `n` and `f`;
- `rawValueToMeters` 1. No factor turns such a value into metres; 1 leaves it as it is, and is
  what Quest Browser gives with its depth-buffer values according to PlayCanvas's engine
  ([playcanvas/engine#10373](https://github.com/playcanvas/engine/pull/10373)); it has not been
  measured for this project. Babylon.js multiplies every texel by the factor before it compares
  it with `gl_FragCoord.z`;
- rows bottom-up as above, and yet the identity for `normDepthBufferFromNormView`. The renderers
  that read an array texture do not give the transform a normalised view coordinate (y down), but
  the fragment's position in the view as WebGL counts it (y up), which is already where to
  sample: Babylon.js 9.40.0 and the shader in
  [PlayCanvas's manual](https://developer.playcanvas.com/user-manual/xr/ar/depth-sensing/) do so,
  and three.js uses no transform. That those renderers are right on a Quest is taken from their
  code, not from a measurement of the matrix a Quest gives;
- when a view has no image, a layer of 1 and `null` from `getDepthInformation()` for that view;
  when no view has one, or depth sensing is paused, a texture refilled with 1, so that a renderer
  that kept it stops hiding things;
- images resampled (nearest cell) to the size of the first view that has one, when the views'
  images differ in size;
- `null` on a WebGL 1 context.

`session.depthDataFormat` is `'float32'` in this encoding unless the page insists on another
format that the runtime lists; the texture is `R32F` either way. Reading in script is not
affected.

This encoding is not in the module. A page that reads depth textures as the module describes
gets the wrong numbers from a runtime that declares it, so it is the runtime's choice: `'raw'`
(the default) for pages that follow the module, `'depth-buffer'` for three.js and Babylon.js.
PlayCanvas reads either kind: it takes a view's `depthNear` and `depthFar` as the sign of
depth-buffer values.

### Occlusion with three.js

Checked with three.js r188 (`WebGLRenderer`, `ARButton`). It needs four things:

1. A runtime that declares `textureEncoding: 'depth-buffer'`.
2. The layer installed before `new WebGLRenderer()`.
3. A session with the feature and `'gpu-optimized'`:

   ```js
   document.body.appendChild(
     ARButton.createButton(renderer, {
       optionalFeatures: ['depth-sensing'],
       depthSensing: { usagePreference: ['gpu-optimized'], dataFormatPreference: [] },
     }),
   );
   ```

4. In Chrome, one line in the animation loop:

   ```js
   renderer.setAnimationLoop(() => {
     const occluder = renderer.xr.getDepthSensingMesh();
     if (occluder) occluder.material.colorWrite = false;
     renderer.render(scene, camera);
   });
   ```

The fourth is between three.js and the browser. three.js draws a mesh over the whole view whose
fragment shader writes only `gl_FragDepth`. Chrome 159 refused that draw while colour writes were
enabled (`GL_INVALID_OPERATION: glDrawElements: Active draw buffers with missing fragment shader
outputs`), and then nothing was hidden; with colour writes off the draw is accepted and the mesh
does its work.

What else three.js r188 relies on, all of which the layer provides:

- `XRWebGLBinding` exists and has no `createProjectionLayer`; `session.enabledFeatures` includes
  `'depth-sensing'` and `session.depthUsage` is `'gpu-optimized'`.
- The depth information has a true `isValid` and a `texture`. Its `depthNear` and `depthFar`
  replace the camera's near and far planes when they differ from the render state's; the layer
  reports the render state's own, so the page's planes stay in force.
- The framebuffer is cleared before every frame: with depth sensing on, three.js neither clears
  nor draws its background.
- The views lie side by side at equal size, the first in the bottom-left corner of the
  framebuffer, which is how its shader tells the eyes apart. That is up to the runtime's
  viewports.

### Depth that is not lined up with the view

A depth sensor rarely sits at the eye. A runtime may hand over an image together with the
sensor's field of view and pose instead of an image lined up with the view.

- With `matchDepthView: true` (the default) the layer reprojects the image into each view. Every
  reading becomes a point in space, the point is seen from the eye, and the nearest point that
  lands in a cell wins. A reading covers as many cells as its own cell spans in the new image,
  up to 8 each way; a crack one cell wide between two filled cells takes the farther of them;
  cells the sensor could not see stay 0. The result has the size and number type of the
  device's image. This is a splat, not a reconstruction of surfaces: edges are as coarse as the
  cells, and what the sensor could not see behind a near object is a hole.
- With `matchDepthView: false` the image is passed on untouched, and `projectionMatrix` and
  `transform` of the depth information are the sensor's: the projection of its field of view
  with the session's clip distances, and its pose in the reference space the view was asked in.
  The page reprojects.

When the image is lined up with the view, `projectionMatrix` and `transform` are the view's own.

### The simulated headset's input

`HeadsetRuntime` gives a page one of three kinds of input, by what the headset was made with
(`install({ input })`, `unworn open --input`):

- `controllers` (the default): two `tracked-pointer` sources with `xr-standard` gamepads.
  `hand-tracking` is not among the device's features.
- `hands`: two `tracked-pointer` sources with the profiles `generic-hand` and
  `generic-hand-select`, a ray along the index finger, a grip in the palm, a gamepad of one
  button, and `select` from a pinch of thumb and index finger. With `hand-tracking` granted,
  `hand` has the 25 joints. A hand the tracking cameras do not see keeps its source, with `null`
  poses.
- `gaze-pinch`: no source until a pinch, then a `transient-pointer` for as long as it lasts, its
  ray from between the eyes to where they looked when it began, fixed in the grip at the pinching
  fingers. With `hand-tracking` granted, the two hands come first in `inputSources`, for their
  poses only.

The joints and the line of sight come from labelled stand-ins: the true hand, while a tracking
camera sees more than half of its joints, and the true eyes. [hand-input.md](hand-input.md) gives
every property, the source of each rule, and what is not modelled.

### The simulated headset's depth

The mixed-reality headset has a depth sensor with each of its see-through cameras, and
`HeadsetRuntime` (`src/headset/xr-runtime.ts`) hands the sensor's images to pages:

- `depth-sensing` is offered to `immersive-ar` sessions on that device. A session that hides the
  room (`immersive-vr`) is given no depth, and the virtual-reality headset and the glasses have no
  depth sensor.
- An image is 128 × 128 readings in whole millimetres, as the sensor measured them: with noise
  that grows with the square of the distance (2 mm up close, 12 mm at 2 m, 42 mm at 4 m), and no
  reading nearer than 0.2 m or farther than 8 m. Only the room is measured: the wearer's hands
  and controllers are not in it yet.
- It is the image that came with the newest camera frame the camera pipeline had delivered when
  the page's frame began, so it is 12 to 23 ms old and was taken from where the camera was then.
  It is handed over with the pose the head tracker gave the sensor for that moment, and the layer
  reprojects it into the page's views as described above. With the headset's own tracker
  (`tracking: 'vio'`) that pose carries the tracker's error.
- The device prefers `'gpu-optimized'` and `'unsigned-short'`. Every usage and data format can be
  asked for.
- Images are made only for frames in which the page reads depth. The two of a frame take about
  1.5 ms on one desktop machine: three simulated seconds of the three.js example run in half a
  second with depth sensing, and in a tenth without.
- A depth texture is a [depth-buffer texture](#depth-buffer-textures), which is what three.js
  reads, unless Unworn is told to hand out the module's kind: `install({ depthTexture: 'raw' })`,
  `data-depth-texture="raw"` on the script tag, or `unworn open --depth-texture raw`.

## The runtime interface

`XRRuntime` is the only thing the layer knows about the device. It uses no DOM types, so a runtime
can be written and tested in Node. Poses are `{ p, q }` objects as in
[conventions.md](conventions.md): `originFromViewer` maps points of the head into the tracking
origin.

| Member                                                         | Purpose                                                                                                                                                |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `supportsMode(mode)`                                           | Whether `immersive-vr` or `immersive-ar` sessions can run.                                                                                             |
| `supportedFeatures(mode)`                                      | The feature descriptors the device can grant for a mode.                                                                                               |
| `environmentBlendMode(mode)`, `interactionMode?(mode)`         | Reported by the session's attributes of the same names.                                                                                                |
| `views(mode)`                                                  | Per view: eye, field of view as tangents, viewport, and the eye's pose in the head. Asked every frame.                                                 |
| `framebufferSize(mode)`, `nativeFramebufferScaleFactor?(mode)` | The recommended size of the canvas for all views together, and the factor to native resolution.                                                        |
| `originHeightAboveFloor()`, `bounds()`                         | Where the floor is, and the play area (or `null`).                                                                                                     |
| `frameRate()`, `supportedFrameRates()`, `setFrameRate?(rate)`  | Behind `frameRate`, `supportedFrameRates` and `updateTargetFrameRate()`.                                                                               |
| `hitTest(origin, direction, entityTypes)`                      | Cast a ray given in the tracking origin; return hit poses nearest first, +Y along the surface normal.                                                  |
| `startSession(mode, hooks, info)`                              | An immersive session begins. `hooks` is how the runtime calls back; `info` has the granted features, the DOM overlay root and the depth configuration. |
| `submit(frame, submission)`                                    | The page has drawn a frame: the canvas, its size, the viewports used, and the depth range.                                                             |
| `endSession()`                                                 | The page ended the session.                                                                                                                            |
| `inlineFrame?(time)`                                           | Head pose and inputs for a frame of an inline session.                                                                                                 |
| `hapticPulse?(inputId, intensity, durationMs)`                 | Vibrate a controller.                                                                                                                                  |
| `depthSupport?(mode)`                                          | What the device offers for depth sensing: usages, data formats, optionally kinds of depth and the texture encoding; or `null`.                         |
| `depthImage?(frame, viewIndex)`                                | The depth image for one view of a frame, or `null`.                                                                                                    |
| `setDeviceChangeListener?(listener)`                           | Lets the runtime announce that the device changed, which ends sessions and fires `devicechange`.                                                       |

The hooks the runtime calls during a session:

| Hook                               | When                                                                                                     |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `onFrame(frame)`                   | Once per display frame, with the time, the predicted display time, the head pose and every input source. |
| `onEnd()`                          | The device ended the session. `endSession()` is not called in return.                                    |
| `onVisibility(state)`              | The session became `visible`, `visible-blurred` or `hidden`.                                             |
| `onReset(oldOriginFromNewOrigin?)` | The tracking origin jumped; fires `reset` on the page's reference spaces.                                |

### Supplying depth

A device that senses depth lists `'depth-sensing'` in `supportedFeatures(mode)` and implements two
members:

```ts
depthSupport(mode) {
  return {
    usages: ['cpu-optimized', 'gpu-optimized'], // preferred first
    dataFormats: ['luminance-alpha', 'float32', 'unsigned-short'], // preferred first
    // types: ['smooth', 'raw'],        // only if the device tells them apart
    // textureEncoding: 'depth-buffer', // see "Depth-buffer textures"
  };
}

depthImage(frame, viewIndex) {
  return { width, height, data, rawValueToMeters: 0.001 };
}
```

The device gives its images in one form and the layer produces every usage and data format from
it, so a device can offer them all. The image:

- `data` is a `Uint16Array` or a `Float32Array` of `width × height` readings, row by row, **row 0
  at the bottom of the image**, each row from left to right.
- A reading times `rawValueToMeters` is the distance in metres from the plane through the eye (or
  sensor) at right angles to its forward axis, not the length of the ray: a wall faced squarely
  reads the same everywhere. 0, or anything that is not a positive finite number, means no
  reading.
- Without `sensor`, the image is lined up with the view it was asked for: taken from that view's
  pose in this frame and covering exactly its field of view, at any resolution.
- With `sensor: { fov, originFromSensor }`, the image is as a sensor saw it: `fov` holds the
  tangents of its half-angles like a view's, and `originFromSensor` is its pose in the tracking
  origin when the image was taken, with +X right, +Y up, looking along −Z.

`depthImage` is called at most once per frame and view, from inside `onFrame`, only when the page
asks for depth and depth sensing is not paused. The image must stay unchanged until `onFrame`
returns, so the views of a frame need arrays of their own; after that the arrays may be reused.
An image that is not well formed makes the page's `getDepthInformation()` throw an `Error` that
names `XRRuntime.depthImage()`.

`info.depth` of `startSession()` holds what the session was granted (`usage`, `dataFormat`,
`type`, `matchDepthView`), or `null`. It is for information: the layer does the converting and
the lining up.

### Things a runtime has to get right

- Keep calling `onFrame` every display frame, also when the page draws nothing: render state
  changes are applied at the end of a frame, and input events are fired from frames.
- Call `onFrame` from the top of a task, not from inside a page callback or another hook. A frame
  delivered while one is being processed is ignored, as are frames delivered before `startSession`
  returns.
- Read the image inside `submit()`. It is called synchronously, after the page's callbacks, while
  the canvas still holds the frame. Use `submission.viewports`, not the viewports of `views()`: the
  page may have asked for a smaller framebuffer or viewport.
- An input source keeps its identity for as long as its `id` and its fixed properties
  (handedness, target ray mode, profiles, whether it has a grip, a gamepad and its button count, a
  hand) stay the same. Report loss of tracking with `null` poses, and for a hand with `null` joint
  poses in a `hand` that is still present; setting `hand` itself to `null` makes it a different
  input source.
- A source that disappears while `selecting` is treated by its kind: a transient one (`screen`,
  `transient-pointer`) completes the action (`select`, then `selectend`), a tracked one is
  disconnected (`selectend` only). Reporting `selecting: false` on a source that stays completes
  the action; the only way an action ends without completing is the two cases above or the session
  losing input focus.
- `hooks.onVisibility`, `onEnd` and `onReset` called during a frame take effect when it ends.

## Known deviations from a browser

- **No user gesture needed** by default, and no permission prompt. Set `requireUserActivation` to
  get the `SecurityError` a browser would throw.
- **`XRWebGLLayer.framebuffer` is `null`** for immersive sessions; a browser provides an opaque
  framebuffer. Consequences: the canvas is resized during the session; `antialias` reports the
  antialiasing of the context, not the `antialias` requested for the layer; the `depth`,
  `stencil` and `alpha` members of `XRWebGLLayerInit` have no effect; `ignoreDepthValues` is
  always `true`. The canvas is cleared before each frame as an opaque framebuffer is, with one
  gap: if the page has set the draw buffer of the canvas to `NONE`, its colour is not cleared.
- **A canvas without an alpha channel hides the real world.** This follows from the last point.
  A browser's layer has an alpha channel of its own unless it is made with `alpha: false`; here a
  WebGL context created with `alpha: false` leaves nothing see-through, so in a session whose
  blend mode is `'alpha-blend'` the page's picture covers the room. `new pc.Application(canvas)`
  of PlayCanvas and three.js's `WebGLRenderer` without `alpha: true` create such contexts. The
  layer writes a warning to the console when it is made on one.
- **Depth textures are ordinary textures** of the page's context, filled from script once per
  frame, and `XRWebGLDepthInformation` has the extra members `isValid`, `depthNear` and
  `depthFar`. With a runtime that declares the `'depth-buffer'` texture encoding, the texture is
  not what the module describes at all. See [Depth sensing](#depth-sensing).
- **Depth data is never withheld or coarsened.** The module lets a browser block or limit depth
  for privacy; the layer passes on what the device gives.
- **XR compatibility is not enforced** unless `requireXRCompatible` is set. `makeXRCompatible()`
  never loses the context.
- **The viewer pose is `null` while tracking is lost.** A browser may keep reporting the last
  known pose with `emulatedPosition` set; a runtime that wants this passes that pose itself.
- **Poses are not limited or quantized.** The specification lets a browser limit `local` poses to
  about 15 m of the origin and round `boundsGeometry`; neither is done.
- **While `visible-blurred`**, input sources stay listed and report no poses, and no select or
  squeeze events fire; actions in progress when focus is lost are ended with `selectend` /
  `squeezeend`.
- **Inline sessions** are hidden while an immersive session is running and visible otherwise; the
  visibility of the document is not followed.
- **Events are dispatched synchronously** inside the runtime's frame instead of from queued
  tasks; the `end` event and the promise of `end()` settle in microtasks. `isTrusted` is `false`
  on every event.
- **The gamepad** of an input source is not an instance of the browser's `Gamepad`, and the
  browser's `Gamepad`, `GamepadButton` and `GamepadHapticActuator` globals are left alone.
- **`depthNear` and `depthFar`** are limited only by `depthNear ≥ 0`; `inlineVerticalFieldOfView`
  is kept within 0.01–3.13 rad.
- **An action of a source that stays listed cannot be cancelled.** A runtime tells the layer only
  whether an input source is selecting, so a `selectend` without a `select` comes only when the
  source is removed. The simulated headset therefore completes the select of a hand that it loses
  in the middle of a pinch.
- **Objects come from the realm that loaded the layer.** Installed into another window (an
  iframe), `error instanceof DOMException` and similar checks made in that window see objects of
  the installing realm.
- **Feature names of unimplemented modules are never granted**, even when the runtime lists them.

## Checked against

The automated tests cover the layer itself. As a manual check, three.js r188 (`WebXRManager` with
`VRButton` and `ARButton`, controllers, hands with `hand-tracking`, and a viewer-space hit test)
has been run unmodified against the layer in Chrome, with a minimal runtime that delivers frames
from `requestAnimationFrame`: entering and leaving VR and AR, stereo rendering into the canvas,
controller and select events, hand joints, hit test results, a session ended by the device, and
restoring the page afterwards.

A-Frame, Babylon.js and PlayCanvas are checked by tests, with the simulated headset as the device:
a page written with each, as its documentation describes, is opened in headless Chrome and driven
with the command-line tool's commands. The pages, the tests and what they found are in
[`compat/`](../compat/README.md).

| Library           | Checked                                                                                                                                                                                                                                                                                                                                                                                                 | Not checked, or not working                                                                                                                                                                                                                                                                                                 |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A-Frame 1.8.0     | VR and AR sessions from its own buttons, on `local-floor`; the scene in both eyes; a click through `cursor="rayOrigin: xrselect"`; `ar-hit-test` placing a thing on the floor; `hide-on-enter-ar`.                                                                                                                                                                                                      | `laser-controls` do not take up a controller that has only generic profiles, as the simulated ones do ([why](../compat/README.md#what-does-not-work)). Hand tracking, anchors, DOM overlay and layers: not checked.                                                                                                         |
| Babylon.js 9.40.0 | VR and AR sessions from the button of `createDefaultXRExperienceAsync()`, on `local-floor`; the scene in both eyes; controllers with trigger, squeeze and thumbstick, held where the hands are; pointer selection; teleportation (an offset reference space); `WebXRHitTest`; `WebXRDepthSensing` in script, and as a texture that hides what is behind the room; the end of the session by the device. | Hand tracking (the feature does not attach: the device grants no `hand-tracking`), near interaction, anchors, plane detection, DOM overlay, layers, WebGPU: not checked.                                                                                                                                                    |
| PlayCanvas 2.25.0 | VR and AR sessions from `camera.camera.startXr()`, on `local-floor`, with a WebGL 2 device; the scene in both eyes; the input sources of `app.xr.input` with their grip, ray, select and squeeze events and gamepad; picking along an input source's ray; `app.xr.hitTest`; depth sensing in script (`getDepth()`), and as a texture read by the shader of PlayCanvas's manual; the end of the session. | In AR, a canvas without an alpha channel (`new pc.Application(canvas)`) hides the room ([why](../compat/README.md#what-does-not-work)). Hands, anchors, plane and mesh detection, light estimation, image tracking, DOM overlay, camera access, a WebGPU device, and the XR scripts that ship with the engine: not checked. |

The three pages were run with the headset's default input, two controllers, which grants no
`hand-tracking`. None of them has been run with hands or with the eyes and a pinch
(`--input hands`, `--input gaze-pinch`) yet; three.js r188 has, in
[`cli/hands.browser.ts`](../cli/hands.browser.ts).

`<model-viewer>` and the Immersive Web samples have not been run against it yet.

Depth sensing was checked in headless Chrome 159 (WebGL through ANGLE's SwiftShader backend) with
a minimal runtime that hands over fixed depth images:

- three.js r188, set up as in [Occlusion with three.js](#occlusion-with-threejs), hid a plane
  exactly where it lay behind the real surface, in both eyes, with the edges on the expected
  pixel columns and rows; it stopped hiding when depth sensing was paused or the device had no
  image, and kept hiding at the right distances after the camera's near and far planes were
  changed. No WebGL error was raised. Without the `colorWrite` line, Chrome refused the occlusion
  draw as described there.
- The textures of all three data formats (WebGL 2) and of `'luminance-alpha'` (WebGL 1) were read
  back through a shader and matched the device's images; the depth-buffer texture matched values
  computed from the views' projection matrices; and the WebGL state listed above was the same
  before and after `getDepthInformation()`, starting from a state chosen to be awkward.
- The clear before each frame was seen to reset colour, depth and stencil of the canvas and to
  leave the page's state as it was, in WebGL 1 and 2.

With the simulated headset as the device, in Chrome with a graphics card and without one: the
three.js example in `site/examples/three/` hides its blocks where the room's table, sofa and desk
are in front of them, and the end-to-end tests (`cli/end-to-end.browser.ts`) read the distance of
the wall the wearer faces in script, within 10 cm at 3.9 m, and hide a cube that a page draws
beyond that wall by drawing the depth texture into the depth buffer.

Babylon.js 9.40.0 was checked the same way with the simulated headset
([`compat/`](../compat/README.md)): with `'gpu-optimized'` depth its materials hide a box behind
the room's far wall and show one in front of it, and a sheet drawn 3 m away is cut out along the
table and the plant that stand in front of it; with `'cpu-optimized'` depth it reads the distance
of the wall in script. PlayCanvas 2.25.0, given the depth texture, drew through the shader of its
manual the same distances at five points of the view as its `getDepth()` gave in script in a
`'cpu-optimized'` session, within 15 cm, and the right way up.

Not run: other browsers, a comparison with the depth of a physical headset, and reading depth
with any library other than three.js, Babylon.js and PlayCanvas.

## Tests

```sh
npx vitest run src/webxr
```

The tests run in Node against `FakeRuntime` ([`src/webxr/testing/fake-runtime.ts`](../src/webxr/testing/fake-runtime.ts)),
a scripted device, and a stand-in for a WebGL context
([`src/webxr/testing/fake-gl.ts`](../src/webxr/testing/fake-gl.ts)) that keeps the textures it
is given and the state the layer must put back. They cover feature negotiation and its
rejections, reference space mathematics (view and projection matrices against hand-computed
values), the frame lifecycle, input events and their order, hand joints, hit tests and rays, layer
sizing and restoring, the clear before each frame, inline sessions, installing and uninstalling,
and depth sensing: the choice of a configuration, depth values and errors in script, reprojection,
the textures of every format, and the WebGL state around them.
