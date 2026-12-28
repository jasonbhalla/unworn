# The WebXR layer

`src/webxr/` is an implementation of the [WebXR Device API](https://www.w3.org/TR/webxr/) that
talks to an emulated device instead of a physical one. A page that uses WebXR (through three.js,
A-Frame, Babylon.js, `<model-viewer>` or the API directly) sees `navigator.xr`, `XRSession`,
`XRFrame` and the rest, and is given poses, views and input by whatever implements the `XRRuntime`
interface in [`src/webxr/runtime.ts`](../src/webxr/runtime.ts).

The layer is written from the specifications: the WebXR Device API, and the Gamepads, Augmented
Reality, Hand Input, Hit Test and DOM Overlays modules. It has no run-time dependencies and no
WebGL code of its own, and it runs in Node as well as in a browser, which is how its tests run.

## Using it

```ts
import { installWebXR } from './src/webxr/index.js';

const uninstall = installWebXR(window, runtime, { requireUserActivation: false });
// navigator.xr, XRSession, XRWebGLLayer, XRRigidTransform, ... now come from this layer.
// Later: end any session and put back whatever was there before.
uninstall();
```

Install it before the page's own scripts run: libraries often look for `navigator.xr` once, when
they load.

`installWebXR(target, runtime, options?)`:

- defines `navigator.xr` as an own property of `target.navigator` (browsers keep the native getter
  on `Navigator.prototype`, so this shadows it), creating `navigator` if `target` has none;
- defines the interface objects listed below as globals on `target`, replacing native ones;
- removes the native `XRWebGLBinding` and `XRMediaBinding` globals while installed, because
  libraries take their presence to mean the WebXR Layers API can be used with the session;
- replaces `makeXRCompatible()` on `WebGLRenderingContext` and `WebGL2RenderingContext`, when
  those exist, with one that resolves at once (and rejects with `InvalidStateError` for a lost
  context). A native one is replaced too, since it would look for a physical device;
- returns `uninstall()`, which ends running sessions and restores every property it touched.

`createXRSystem(runtime, options?)` makes the `XRSystem` object without touching any global.

| Option                  | Default                                               | Meaning                                                                                                                                                                  |
| ----------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `requireUserActivation` | `false`                                               | Reject `requestSession()` with `SecurityError` unless there is a user gesture, as a browser does. Off by default so that scripts and tests can start a session directly. |
| `hasUserActivation`     | `navigator.userActivation.isActive` of `target`       | How to tell whether there is a user gesture.                                                                                                                             |
| `requireXRCompatible`   | `false`                                               | Make `new XRWebGLLayer()` throw `InvalidStateError` for an immersive session unless the context was made XR compatible, as a browser does.                               |
| `onError`               | `reportError()`, or a rethrow from a new task         | Receives exceptions thrown by the page's frame callbacks.                                                                                                                |
| `scheduleInlineFrame`   | `requestAnimationFrame` of `target`, or a 16 ms timer | Schedules one frame of an inline session; returns a function that cancels it.                                                                                            |

## What is implemented

### Interfaces

| Interface                                                                                              | Status      | Notes                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------ | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `XRSystem` (`navigator.xr`)                                                                            | Implemented | `isSessionSupported`, `requestSession`, `devicechange`. One immersive session at a time; any number of inline sessions.                                                                                                     |
| `XRSession`                                                                                            | Implemented | Frame loop, render state, reference spaces, input sources, `end`, visibility, `enabledFeatures`, `frameRate`, `supportedFrameRates`, `updateTargetFrameRate`, `environmentBlendMode`, `interactionMode`, `domOverlayState`. |
| `XRRenderState`                                                                                        | Partial     | `depthNear`, `depthFar`, `inlineVerticalFieldOfView`, `baseLayer`, `passthroughFullyObscured`. No `layers` attribute.                                                                                                       |
| `XRFrame`                                                                                              | Implemented | `session`, `predictedDisplayTime`, `getViewerPose`, `getPose`, `getJointPose`, `fillJointRadii`, `fillPoses`, `getHitTestResults`, `getHitTestResultsForTransientInput`.                                                    |
| `XRSpace`, `XRReferenceSpace`, `XRBoundedReferenceSpace`                                               | Implemented | All five reference space types, `getOffsetReferenceSpace`, `boundsGeometry`, the `reset` event.                                                                                                                             |
| `XRRigidTransform`                                                                                     | Implemented | Constructor validation, `position`, `orientation`, `matrix`, `inverse`.                                                                                                                                                     |
| `XRPose`, `XRViewerPose`                                                                               | Implemented | `transform`, `emulatedPosition`, `linearVelocity`, `angularVelocity`, `views`.                                                                                                                                              |
| `XRView`, `XRViewport`                                                                                 | Implemented | `eye`, `index`, `projectionMatrix`, `transform`, `requestViewportScale`. `recommendedViewportScale` is always `null`; `isFirstPersonObserver` is always `false`.                                                            |
| `XRLayer`, `XRWebGLLayer`                                                                              | Partial     | The framebuffer is the page's canvas (`framebuffer` is `null`), see below. `fixedFoveation` is always `null`. `getViewport`, `getNativeFramebufferScaleFactor`, `framebufferScaleFactor`.                                   |
| `XRInputSource`, `XRInputSourceArray`                                                                  | Implemented | `handedness`, `targetRayMode`, `targetRaySpace`, `gripSpace`, `profiles`, `gamepad`, `hand`, `skipRendering`; `inputSources` and `trackedSources`.                                                                          |
| `Gamepad` of an input source                                                                           | Implemented | `id` `''`, `index` −1, `connected`, `timestamp`, `mapping` (`'xr-standard'` or `''`), live `buttons` and `axes`, `hapticActuators[0].pulse()`. `vibrationActuator` is `null`.                                               |
| `XRHand`, `XRJointSpace`, `XRJointPose`                                                                | Implemented | The 25 joints in specification order, as a read-only map.                                                                                                                                                                   |
| `XRRay`                                                                                                | Implemented | Both constructor forms, `origin`, `direction`, `matrix`.                                                                                                                                                                    |
| `XRHitTestSource`, `XRTransientInputHitTestSource`, `XRHitTestResult`, `XRTransientInputHitTestResult` | Partial     | Hit tests are answered by the runtime. `XRHitTestResult.createAnchor` is not provided.                                                                                                                                      |
| `XRSessionEvent`, `XRInputSourceEvent`, `XRInputSourcesChangeEvent`, `XRReferenceSpaceEvent`           | Implemented | Constructible by pages. Every event target supports `addEventListener` and its `on<event>` attributes.                                                                                                                      |

Events fired: on a session `end`, `visibilitychange`, `inputsourceschange`,
`trackedsourceschange`, `selectstart`, `select`, `selectend`, `squeezestart`, `squeeze`,
`squeezeend`, `frameratechange`; on a reference space `reset`; on `navigator.xr` `devicechange`.

### Features

A feature is granted to a session when its name is in the table as granted, the page asked for it
(or it is a default), and the runtime lists it in `supportedFeatures(mode)`. A required feature
that cannot be granted rejects `requestSession()` with `NotSupportedError`; an optional one is
left out of `session.enabledFeatures`.

| Feature descriptor                                                                                                                                                                | Granted                 | Notes                                                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `viewer`                                                                                                                                                                          | Always                  | Default for every mode.                                                                                                                   |
| `local`                                                                                                                                                                           | Always for immersive    | Default for immersive modes. For an inline session, only when the runtime implements `inlineFrame` and lists it.                          |
| `local-floor`                                                                                                                                                                     | If the runtime lists it | The tracking origin lowered by `originHeightAboveFloor()`. Inline: as for `local`.                                                        |
| `bounded-floor`                                                                                                                                                                   | If the runtime lists it | Immersive only. `requestReferenceSpace('bounded-floor')` is rejected with `NotSupportedError` while `bounds()` is `null`.                 |
| `unbounded`                                                                                                                                                                       | If the runtime lists it | Immersive only. The same origin as `local`.                                                                                               |
| `hand-tracking`                                                                                                                                                                   | If the runtime lists it | Immersive only. Without it `inputSource.hand` is `null`.                                                                                  |
| `hit-test`                                                                                                                                                                        | If the runtime lists it | `requestHitTestSource` and `requestHitTestSourceForTransientInput`.                                                                       |
| `dom-overlay`                                                                                                                                                                     | If the runtime lists it | Immersive only, and only with `domOverlay.root`. The root is passed to the runtime; `domOverlayState` is set. No `beforexrselect`.        |
| `tracked-sources`                                                                                                                                                                 | If the runtime lists it | Immersive only. Fills `session.trackedSources`.                                                                                           |
| `anchors`, `plane-detection`, `mesh-detection`, `depth-sensing`, `light-estimation`, `layers`, `camera-access`, `secondary-views`, `inline-stereo`, `space-warp`, `body-tracking` | Never                   | Recognised as feature names, so they take part in negotiation, but their APIs are not implemented: optional is dropped, required rejects. |
| Any other string                                                                                                                                                                  | Never                   | Unknown names are treated the same way.                                                                                                   |

## What is not implemented

- The WebXR Layers API (`XRWebGLBinding`, projection and quad layers, `renderState.layers`).
  `updateRenderState({ layers: [layer] })` with a single `XRWebGLLayer` is accepted and treated as
  `baseLayer`; more than one is rejected with `NotSupportedError`.
- Anchors, plane and mesh detection, depth sensing, light estimation, raw camera access, body
  tracking, secondary views.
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
3. If the session has a base layer and is not hidden, the callbacks registered with
   `requestAnimationFrame()` run, each with the frame's time and one `XRFrame` that is active only
   until they return. Callbacks registered during the frame run in the next one. An exception in
   a callback is reported and does not stop the others.
4. If any callback ran, `runtime.submit()` is called with the canvas and the viewports that were
   used.
5. Changes requested with `updateRenderState()` are applied.

Step 5 follows the order of the specification's "XR animation frame" algorithm: a new base layer
becomes active at the end of a frame, so the frame callbacks first run in the frame after that.

Inline sessions are not driven by the runtime. They ask the page's display for a frame
(`scheduleInlineFrame`) when there is something to draw, have a single view that fills the canvas
with the field of view of `inlineVerticalFieldOfView`, and never call `submit()`.

## The runtime interface

`XRRuntime` is the only thing the layer knows about the device. It uses no DOM types, so a runtime
can be written and tested in Node. Poses are `{ p, q }` objects as in
[conventions.md](conventions.md): `originFromViewer` maps points of the head into the tracking
origin.

| Member                                                         | Purpose                                                                                                                       |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `supportsMode(mode)`                                           | Whether `immersive-vr` or `immersive-ar` sessions can run.                                                                    |
| `supportedFeatures(mode)`                                      | The feature descriptors the device can grant for a mode.                                                                      |
| `environmentBlendMode(mode)`, `interactionMode?(mode)`         | Reported by the session's attributes of the same names.                                                                       |
| `views(mode)`                                                  | Per view: eye, field of view as tangents, viewport, and the eye's pose in the head. Asked every frame.                        |
| `framebufferSize(mode)`, `nativeFramebufferScaleFactor?(mode)` | The recommended size of the canvas for all views together, and the factor to native resolution.                               |
| `originHeightAboveFloor()`, `bounds()`                         | Where the floor is, and the play area (or `null`).                                                                            |
| `frameRate()`, `supportedFrameRates()`, `setFrameRate?(rate)`  | Behind `frameRate`, `supportedFrameRates` and `updateTargetFrameRate()`.                                                      |
| `hitTest(origin, direction, entityTypes)`                      | Cast a ray given in the tracking origin; return hit poses nearest first, +Y along the surface normal.                         |
| `startSession(mode, hooks, info)`                              | An immersive session begins. `hooks` is how the runtime calls back; `info` has the granted features and the DOM overlay root. |
| `submit(frame, submission)`                                    | The page has drawn a frame: the canvas, its size, the viewports used, and the depth range.                                    |
| `endSession()`                                                 | The page ended the session.                                                                                                   |
| `inlineFrame?(time)`                                           | Head pose and inputs for a frame of an inline session.                                                                        |
| `hapticPulse?(inputId, intensity, durationMs)`                 | Vibrate a controller.                                                                                                         |
| `setDeviceChangeListener?(listener)`                           | Lets the runtime announce that the device changed, which ends sessions and fires `devicechange`.                              |

The hooks the runtime calls during a session:

| Hook                               | When                                                                                                     |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `onFrame(frame)`                   | Once per display frame, with the time, the predicted display time, the head pose and every input source. |
| `onEnd()`                          | The device ended the session. `endSession()` is not called in return.                                    |
| `onVisibility(state)`              | The session became `visible`, `visible-blurred` or `hidden`.                                             |
| `onReset(oldOriginFromNewOrigin?)` | The tracking origin jumped; fires `reset` on the page's reference spaces.                                |

Things a runtime has to get right:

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
  always `true`.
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
restoring the page afterwards. A-Frame, Babylon.js, `<model-viewer>` and the Immersive Web samples
have not been run against it yet.

## Tests

```sh
npx vitest run src/webxr
```

The tests run in Node against `FakeRuntime` ([`src/webxr/testing/fake-runtime.ts`](../src/webxr/testing/fake-runtime.ts)),
a scripted device, and a stand-in for a WebGL context. They cover feature negotiation and its
rejections, reference space mathematics (view and projection matrices against hand-computed
values), the frame lifecycle, input events and their order, hand joints, hit tests and rays, layer
sizing and restoring, inline sessions, and installing and uninstalling.
