# Hands and eyes as input

A headset is given input in one of three ways, chosen when it is made: controllers, tracked hands,
or the eyes and a pinch. This page says what is simulated for each, exactly what a WebXR page
receives, which commands drive it, and where each rule comes from.

Every statement below is marked by where it comes from:

- **specified**: a WebXR specification says so; the section is linked.
- **documented**: a public page about a shipping browser or library says so; the page is linked.
  That is that browser's choice, not a rule.
- **chosen**: neither says, or what a real device does was **not found**; the choice made here is
  stated as a choice.
- **measured**: a number read off this simulation, by the test or the command named.

Nothing here was tried on a real headset.

## Choosing the input

| Where                 | How                                                                             |
| --------------------- | ------------------------------------------------------------------------------- |
| In a page             | `install({ input: 'hands' })`                                                   |
| With one script tag   | `<script src="unworn.js" data-input="gaze-pinch"></script>`                     |
| The command line      | `unworn open http://localhost:5173/ --input hands`                              |
| A Node test           | `HeadsetPage.open({ url, input: 'gaze-pinch' })`                                |
| Playwright, Puppeteer | `attach(page, { input: 'hands' })`                                              |
| While a session runs  | `unworn set_input --input controllers` (the page sees its input sources change) |

The kinds are `controllers` (the default: nothing changes for a page or a script that says
nothing), `hands` and `gaze-pinch`. `status` reports the kind as `input`.

## What is simulated

### The hands

Each of the wearer's hands either holds a controller or is empty. An empty hand has a skeleton:

- **The joints** are the 25 of the WebXR Hand Input Module, in its order: the wrist, four of the
  thumb, five of each finger (specified:
  [skeleton joints](https://www.w3.org/TR/webxr-hand-input-1/#skeleton-joints-section)).
- **The frame of each joint** has −Z along the bone that follows the joint, away from the wrist,
  and −Y out of the palm; a fingertip has the orientation of the joint before it, and the wrist's
  −Z points to the middle of the palm (specified:
  [XRJointSpace](https://www.w3.org/TR/webxr-hand-input-1/#xrjointspace-interface)).
- **The sizes** are chosen for an adult hand; they are not taken from a set of measurements. In
  the open hand the wrist joint is 189 mm from the tip joint of the middle finger, the index
  finger is 83 mm from knuckle to tip joint, and the knuckles of the index and little fingers are
  62 mm apart (measured on the model, `src/sim/hand-model.ts`). The radius at each joint runs
  from 22 mm at the wrist to 6 mm at the tip of the little finger (chosen). A tip joint sits its
  own radius back from the end of the finger, which the module allows ("Implementations MAY
  offset the origin of the tip joint", same section as the joints).
- **Five shapes**: `open`, `relaxed`, `pinch` (thumb and index fingertips together), `point`
  (index finger straight, the others curled) and `fist`. A shape is a set of 20 joint angles
  (chosen). The tip joints of thumb and index finger are this far apart (measured):

  | Shape    | `open` | `relaxed` | `pinch` | `point` | `fist` |
  | -------- | ------ | --------- | ------- | ------- | ------ |
  | Distance | 95 mm  | 41 mm     | 8 mm    | 123 mm  | 59 mm  |

- **Moving between shapes**: every joint angle goes from its old value to its new one along a
  minimum-jerk curve, as the arms move. The time is 0.08 s plus 0.15 s for each radian the
  furthest-turning joint has to turn (chosen): 170 ms from `relaxed` to `pinch`, 324 ms from
  `open` to `fist` (measured). Bones keep their lengths throughout
  (`src/sim/hand-model.test.ts`, `src/sim/empty-hands.test.ts`).
- **The arms** move an empty hand as they move a controller: at rest by the side, held ready,
  pointing at a point, reaching to a point, lying along a line of sight. Two things differ
  (both chosen). An empty hand that is held ready or points is held up in front of the face,
  0.46 m from between the eyes, about 20° below the middle of the view and 15° to its own side,
  turned 30° thumb side up, because that is where the headset's cameras see it; a controller is
  held lower. And an empty hand that reaches keeps pointing the way it did, so that a pinch can be
  carried from one place to another.

A hand that holds a controller has the shape `fist`, and its joints can be read too
(`headset.hands.joints(hand)`), but the device does not track it as a hand.

### The eyes

The wearer's eyes have a line of sight: a direction in the head, from the point midway between
the eyes. It is straight ahead until the eyes are sent somewhere, to a direction in the head or to
a point in the room; sent to a point, they stay on it while the head moves. All chosen:

- The eyes turn 40° to either side, 30° up and 40° down, and stop there.
- A change of direction takes 0.03 s plus 0.14 s for each radian, along a minimum-jerk curve:
  100 ms for 0.5 rad (measured).
- The two eyes are not modelled apart: there is one line of sight, no vergence, no blinking, no
  drift, and no small movements while the eyes rest.

Where the eyes look changes nothing that is drawn for the wearer: not the display, not the lens
correction, not the picture `screenshot` gives.

### The headset's hand tracking: a stand-in

`RelativeTruthHandTracker` (`src/headset/hand-tracking.ts`) is to hands what the controller
tracker is to controllers: it reads the true joints relative to the true head and places them with
the head tracker's estimate of the head, so a hand is where the head tracker's error puts it and
has no error of its own. It is labelled a stand-in (`headset.handTracker.standIn` is `true`, and
its `name` says so) until the headset finds hands in its own camera images.

It models one thing about real hand tracking (chosen, as a simple rule):

> A hand is tracked while 13 or more of its 25 joints are inside the picture of one of the
> device's tracking cameras. Otherwise it is not tracked at all.

The tracking cameras are those of the device profile: two that face forward, 640 by 480 pixels,
100° wide on the headsets and 90° on the glasses. So a hand that hangs by the wearer's side is
not tracked, and a hand in front of the face is; turning the head away from a hand loses it
(`src/headset/hand-tracking.test.ts`). A tracked hand is given whole, with the joints that are
outside the picture too, and an untracked one not at all: the module wants all joints or none
(specified: "When a hand is partially obscured the user agent MUST either emulate the obscured
joints, or report null poses for all of the joints",
[XRJointSpace](https://www.w3.org/TR/webxr-hand-input-1/#xrjointspace-interface)).

Not modelled: one hand or a thing hiding the other from the cameras, error or jitter in the
joints, delay, the time a real tracker takes to find a hand again, and its failures with fast
hands, dim light or hands that touch.

### The headset's eye tracking: a stand-in

`TruthEyeTracker` (`src/headset/eye-tracking.ts`) gives the true line of sight, with no error and
no delay. It is labelled a stand-in in the same way (`headset.eyeTracker`).

### What the headset works out from the joints

These are not stand-ins. `HandInput` (`src/headset/hand-input.ts`) computes them from the joints
the tracker gives, once every simulated millisecond, and would do the same with a real tracker:

- **A pinch** begins when the tip joints of the thumb and the index finger come within 15 mm of
  each other, and ends when they are more than 25 mm apart (chosen: the two distances three.js
  r188 uses for its own `pinchstart` and `pinchend`, in `WebXRController.update`, so that a page
  that watches the joints and a page that listens for `select` agree). What distances a real
  device uses: not found.
- **The pointing ray** starts at the knuckle of the index finger (the joint
  `index-finger-phalanx-proximal`) and points the way the index finger points when it is held out
  straight: along the −Z of `index-finger-metacarpal`. The direction follows the WebXR Device
  API's default (specified: "In the absence of platform-specific guidance, the target ray SHOULD
  point in the same direction as the user's index finger if it was outstretched",
  [tracked-pointer](https://www.w3.org/TR/webxr/#dom-xrtargetraymode-tracked-pointer)); the
  starting point is chosen. Curling the index finger to pinch does not move the ray. A shipping
  browser may do otherwise: Meta's page for Quest says the target ray of a hand is an "emulated
  ray", made on the assumption that what is pointed at is in front of the user ("the target rays
  will always point in that general direction",
  [WebXR Hands](https://developers.meta.com/horizon/documentation/web/webxr-hands/)); how that
  ray is computed: not found.
- **The grip** is in the palm: midway between the wrist and the knuckle of the middle finger,
  15 mm toward the palm (chosen), with the axes the WebXR Device API gives a grip, as if the hand
  held a rod: −Z along the rod toward the thumb, +X out of the back of a right hand and −X out of
  the back of a left hand (specified:
  [gripSpace](https://www.w3.org/TR/webxr/#dom-xrinputsource-gripspace)).
- **The grip of a pinch** is midway between the tips of the thumb and the index finger, with the
  orientation of the grip in the palm (chosen).
- **How closed a pinch is**, from 0 to 1: 0 with the tips 70 mm apart or more, 1 at 15 mm or
  less (chosen).

## What a page receives

### `controllers`

As before: two `tracked-pointer` input sources with `xr-standard` gamepads (trigger, squeeze,
thumbstick, buttons), `select` and `squeeze` events. `hand` is `null`, and `hand-tracking` is not
among the features the device supports, so a session that asks for it as an optional feature
starts without it (chosen: a device that goes by its controllers does not look for hands).

### `hands`

The device supports the feature `hand-tracking`. There are always two input sources, left then
right, for as long as the session lasts:

- **`targetRayMode`** is `'tracked-pointer'` (specified:
  [tracked-pointer](https://www.w3.org/TR/webxr/#dom-xrtargetraymode-tracked-pointer)), and
  **`handedness`** is `'left'` or `'right'`.
- **`profiles`** is `['generic-hand', 'generic-hand-select']`. `generic-hand-select` is specified
  ("Physical hand input sources MUST include the input profile name of "generic-hand-select" in
  their profiles",
  [XRInputSource](https://www.w3.org/TR/webxr-hand-input-1/#xrinputsource-interface)).
  `generic-hand` is documented for Quest as one of a hand's profile ids
  ([WebXR Hands](https://developers.meta.com/horizon/documentation/web/webxr-hands/)) and is in
  the
  [input profiles registry](https://github.com/immersive-web/webxr-input-profiles/tree/main/packages/registry/profiles/generic)
  with `generic-hand-select` as its fallback. No device's own name comes before them (the
  registry has one, `oculus-hand`): chosen.
- **`hand`** is an `XRHand` of 25 joints if the session was granted `hand-tracking`, and `null`
  if not (specified: [hand](https://www.w3.org/TR/webxr-hand-input-1/#dom-xrinputsource-hand)).
  The two sources are there without the feature too (chosen; the module lets a browser withhold
  them: "The user agent MAY gate support for hand based XRInputSources based upon this feature
  descriptor").
- **`targetRaySpace`** is the pointing ray above, and **`gripSpace`** the grip in the palm.
- **`gamepad`** has the `mapping` `'xr-standard'`, one button and no axes: the layout of
  `generic-hand` in the registry, whose one button is `xr-standard-trigger`. The button's `value`
  is how closed the pinch is, and `pressed` is whether the headset counts it a pinch. (Documented
  for Quest: the pinch "is implemented in the emulated Gamepad attribute for the hand as a button
  press".)
- **`select` events**: `selectstart` when a pinch begins, `select` and `selectend` when it ends.
  WebXR leaves the primary action of an input source to the platform
  ([primary action](https://www.w3.org/TR/webxr/#primary-action)); the pinch of thumb and index
  finger is chosen. It is what PlayCanvas's manual says of browsers ("The browser reports a
  hand's pinch as its select",
  [input sources](https://developer.playcanvas.com/user-manual/xr/input-sources/)).
- **`squeeze` events**: none (chosen). The module allows a grasp to be given as the squeeze
  action or as a second button
  ([XRInputSource](https://www.w3.org/TR/webxr-hand-input-1/#xrinputsource-interface)); what a
  shipping browser does: not found.

The joints are read with `frame.getJointPose(joint, space)`, `frame.fillPoses(joints, space,
array)` and `frame.fillJointRadii(joints, array)`
(specified: [XRFrame](https://www.w3.org/TR/webxr-hand-input-1/#xrframe-interface)).

**A hand the headset does not see** keeps its input source, the same object, with nothing in it:
the poses of its ray and grip are `null`, `getJointPose` gives `null` for every joint, and
`fillPoses` and `fillJointRadii` return `false`. No `inputsourceschange` is fired. When the hand
is seen again the poses are back. This is the specified way to report a source that is not
tracked; whether a shipping browser removes the source of a lost hand instead: not found. A pinch
made out of the cameras' view sends nothing. A hand that is lost in the middle of a pinch ends its
select as if the fingers had opened: the page gets `select` and `selectend`. (WebXR also describes
a primary action that is cancelled, which fires `selectend` alone. The device tells the WebXR layer
only whether a source is selecting, so the action of a source that stays cannot be cancelled.
Chosen for the hand; a limit of that interface.)

The session option `handTracking: { frequencyHint }` is not read, which the module allows ("The
user agent MAY ignore the requested frequencyHint",
[hand tracking configuration](https://www.w3.org/TR/webxr-hand-input-1/#hand-tracking-configuration)):
the joints are given once per frame.

### `gaze-pinch`

This follows the WebXR Device API's transient input and what WebKit describes for Safari on
visionOS:

- The page has **no input source** until a pinch
  (documented:
  [Introducing Natural Input for WebXR in Apple Vision Pro](https://webkit.org/blog/15162/introducing-natural-input-for-webxr-in-apple-vision-pro/);
  specified: "Transient input sources are only present in the session's list of active XR input
  sources for the duration of the transient action",
  [transient input](https://www.w3.org/TR/webxr/#transient-input)).
- When a tracked hand begins a pinch, an input source with `targetRayMode`
  `'transient-pointer'` is added (`inputsourceschange`), then `selectstart` is fired. When the
  pinch ends, `select` and `selectend` are fired and the source is removed
  (`inputsourceschange`). Every pinch is a new input source. Both hands can pinch at once: two
  sources. (Specified, same section; the order is checked in `cli/hands.browser.ts`.)
- **`targetRaySpace`** starts between the eyes and points where the eyes look at the moment the
  pinch begins; from then on it is fixed in the grip, so it moves with the hand and no longer with
  the eyes (specified: "the targetRaySpace represents the ray to the interaction target at the
  start of the interaction. The pose for this should be static within the gripSpace",
  [transient-pointer](https://www.w3.org/TR/webxr/#dom-xrtargetraymode-transient-pointer);
  documented by WebKit: the space "begins with its origin between the user's eyes", and "a
  movement of the hand to the left will move that ray to the left as well"). Fixed in the
  grip, the ray also turns when the hand turns: a hand that is not perfectly still moves it by a
  few millimetres (measured: under 10 mm at its origin in `cli/hands.browser.ts`).
- **`gripSpace`** is the grip of the pinch above (documented: "The gripSpace represents the
  location of the user's pinching fingers at the current point in time"; its orientation: not
  found, chosen as above).
- `handedness` is that of the hand that pinches, `profiles` is empty, `gamepad` and `hand` are
  `null` (all chosen; none of the four was found for Safari. An empty list of profiles is
  allowed: "The user agent MAY choose to only report an appropriate generic input profile name or
  an empty list", [profiles](https://www.w3.org/TR/webxr/#dom-xrinputsource-profiles)).
- A hand the headset does not see cannot pinch for it. If the hand is lost while it pinches, the
  page gets `select` and `selectend` and the source is removed, as when the pinch opens.

**With `hand-tracking`.** If the session was granted `hand-tracking`, the first two input sources
are the hands, `tracked-pointer` sources that stay, with their joints, and the source of a pinch
comes after them; the hands select nothing (documented by WebKit, same page: "the first two inputs
in the inputSources list will be standard tracked-pointers supplying this joint information",
"any transient-pointer inputs will appear further down the list", "The hand inputs are supplied
for pose information only and do not trigger any events"). Here those two have the ray, grip and
profiles of the `hands` kind and no gamepad (chosen; not found for Safari). They are in
`session.inputSources`, as WebKit describes, and not in `session.trackedSources`, the list the
WebXR Device API has for sources without a primary action (chosen).

### Changing the input while a session runs

`set_input` (or `headset.setInput(kind)`) takes the controllers out of the hands or puts them back.
The page sees the old input sources removed and the new ones added in one `inputsourceschange`.
A session keeps the features it was granted when it began: one that began on a device with
controllers was not granted `hand-tracking`, so after a change to `hands` it has the two hands as
input sources without joints (`hand` is `null`), and the command's result says so. For joints,
choose the input before the session starts. A control or a pinch that is held at the moment of the
change is cancelled: the page gets `selectend` with no `select`, as WebXR specifies for an input
source that is removed in the middle of its action
([primary action](https://www.w3.org/TR/webxr/#primary-action);
`src/control/hand-commands.test.ts`).

## What three.js makes of it

Measured with three.js r188 in `cli/hands.browser.ts` (the page is `cli/testing/hands-three.html`:
`renderer.xr.getController(i)` for four controllers, `renderer.xr.getHand(i)` for two, and
`XRHandModelFactory` in its default form, spheres, which loads no model file):

- **`hands`**: both hands connect as controllers 0 and 1. `XRHandModelFactory` draws 25 spheres a
  hand, one at each joint with the radius it was given, and none for a hand that is not tracked. A
  pinch reaches the app twice: as `selectstart`, `select` and `selectend` on the controller (from
  the session's events), and as `pinchstart` and `pinchend` on the hand (three.js's own reading of
  the distance between the two tip joints).
- **`gaze-pinch` without `hand-tracking`**: a pinch connects as controller 0, selects, and
  disconnects.
- **`gaze-pinch` with `hand-tracking`**: the hands hold controllers 0 and 1, so a pinch connects as
  controller 2. An app that makes only `getController(0)` and `getController(1)` gets no select at
  all: the case WebKit's page describes under "When hand-tracking is enabled I can't select
  anything". three.js still fires `pinchstart` and `pinchend` on the hand, from the joints.

The mesh form of `XRHandModelFactory` (`'mesh'`) fetches a model and was not tried. A-Frame,
Babylon.js and PlayCanvas were not tried with hands.

## Driving it

The commands are the same on every kind of input, so one script can test a page with all three.
`unworn tools` describes every argument.

| Command                                         | With controllers                                          | With `hands`                                                                    | With `gaze-pinch`                                                                      |
| ----------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `click`                                         | Pulls the trigger.                                        | Pinches and lets go.                                                            | Pinches and lets go.                                                                   |
| `click --target` / `--pixel`                    | Aims the controller first.                                | Aims the hand's ray first.                                                      | Turns the eyes there first.                                                            |
| `press`, `release`                              | Hold a control, and let go.                               | Hold a pinch, and open it.                                                      | The same; the pinch's ray starts where the eyes look when `press` is given.            |
| `point`                                         | Aims the controller.                                      | Aims the hand's ray, held up in front of the face.                              | Moves the hand; the page has no ray from it. Aim with `look_eyes`.                     |
| `reach`                                         | Moves the hand.                                           | Moves the hand without turning it: carries a held pinch.                        | The same: the ray of a held pinch moves with the hand.                                 |
| `rest_hand`                                     | Lowers the hand; `--ready` holds it in front of the body. | Lowers it out of the cameras' view; `--ready` holds it up in front of the face. | The same.                                                                              |
| `thumbstick`, `--button` other than the trigger | As before.                                                | Answered with a sentence: hands have no such control.                           | The same.                                                                              |
| `hand_shape`                                    | Answered with a sentence.                                 | `--shape open`, `relaxed`, `pinch`, `point` or `fist`.                          | The same.                                                                              |
| `look_eyes`                                     | Turns the eyes (the page is told nothing).                | The same.                                                                       | Turns the eyes: `--target x,y,z`, `--pixel x,y`, or `--yaw` and `--pitch` in the head. |
| `set_input`                                     | `--input controllers`, `hands` or `gaze-pinch`.           |                                                                                 |                                                                                        |

There is no separate command for a pinch: `click` is a pinch that is let go, `press` and `release`
are a pinch that is held, and `hand_shape --shape pinch` closes the fingers without deciding when
they open.

```bash
unworn open http://localhost:5173/ --input hands --enter
unworn click --pixel 480,520        # aim the right hand's ray at what is seen there, and pinch
unworn press                        # pinch and hold: the page gets selectstart
unworn point --target 0.4,1.2,-1    # move the ray while pinching: a drag
unworn release                      # the page gets select and selectend
unworn hand_shape --shape fist --hand left
unworn status                       # "input": "hands"; each hand's "holds", "shape", "tracked"

unworn set_input --input gaze-pinch
unworn click --target 0,1.3,-1      # look at the point with the eyes, and pinch
unworn look_eyes --yaw 15 --pitch -5
```

What the results add:

- `status` has `input` (the kind), `eyes` (where the eyes truly look: `yaw` and `pitch` in the
  head in degrees, the line's `origin` and `direction` in the page's coordinates, `keptOn` if they
  were sent to a point, and on a device that sees the room what of the room they look at), and for
  each hand `holds` (`"controller"` or `"nothing"`), `shape` (of an empty hand), `tracked`
  (whether the headset knows where it is) and `pinching` (whether the headset sees a pinch; only
  with `hands` and `gaze-pinch`). `gaze`, which `status` had before, is the middle of the wearer's
  view and turns with the head; `eyes` is where the eyes look.
- `click`, `press`, `release` and `hand_shape` list the WebXR events the page was given
  (`"events": ["selectstart", "select", "selectend"]`) on every kind of input.
- When the headset does not see the hand that was to act, the result has a `note` that says so
  and what to do. `click` and `press` first hold an unseen hand up; `hand_shape` does not move
  the arm.
- `reach`, `point` and `rest_hand` list events too when the move sent the page any: a pinching
  hand that is lowered out of the cameras' view ends its select.
- `click --pixel` with `gaze-pinch` reports `sight`: how far away the thing at the pixel was
  taken to be. The picture is one eye's and the eyes' line starts between the two, so a distance
  is needed to know where to look: that of the room behind the pixel where the wearer sees the
  room (`"from": "room"`), and otherwise 2 m (`"from": "assumed"`, chosen). The eyes' line then
  passes a thing that is at another distance d to one side of it, by 32 mm (half the distance
  between the eyes) times the difference between 1 and d over the distance taken: 8 mm for a thing
  1.5 m away when 2 m was taken, and 32 mm for a thing 4 m away. `--target` has no such error:
  the eyes turn to the point itself.
- `look_eyes` past what eyes can turn stops at the edge and says so in a `note`.

With the default `--hold-ms 120`, a `click` with a hand is a `selectstart` 108 ms after the fingers
begin to close, and a select held for 250 ms (measured on the mixed-reality headset; the fingers
take time to close and open).

A person at the page's overlay drives the same things with the mouse: with `hands` the pointer aims
the right hand's ray and a click pinches; with `gaze-pinch` the pointer turns the eyes and a click
pinches, and the ray of a held pinch cannot be dragged with the mouse. (Tried by hand in headless
Chrome on all three kinds; no test in the suite covers the mouse.)

## Seen from outside

`screenshot --view outside` draws an empty hand from its true joints: the palm, a bone to each joint
and a ball at each joint, with the arm ending at the wrist. A hand's ray is drawn unless the hand
hangs down, as a controller's is. With `gaze-pinch` no hand ray is drawn, and the eyes' line of
sight is. The picture shows the truth of the simulation, not what the headset tracks: a hand is
drawn whether or not the cameras see it. The headset's tracking cameras, when they take pictures
(`features: 'images'`), draw the empty hands the same way, so the head tracker has them moving in
its pictures as it would on a device.

## What is a stand-in

| Part          | Stand-in                                                                                   | Would be replaced by                                    |
| ------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| Hand tracking | True joints relative to the true head, while a tracking camera has more than half in view. | Finding the joints in the tracking cameras' own images. |
| Eye tracking  | The true line of sight.                                                                    | A model of an eye tracker, with its error and delay.    |

The pinch, the pointing ray and the grips are computed by the headset from the tracker's joints
and are not stand-ins.

## Not modelled, and not tried

- Hands in the wearer's camera video and in the depth image: the wearer does not see their own
  hands on a device with passthrough, and the depth an app is given has no hands in it.
- Occlusion of a hand by the other hand, by the body or by furniture; error, jitter and delay of
  hand tracking; the time to find a hand again.
- A squeeze or grasp gesture, and any gesture but the pinch of thumb and index finger. A gesture
  that a device keeps for itself is not modelled (Meta documents one for Quest: it "reserves the
  gesture of palm pinch on both hands for system use").
- A select that is cancelled and not completed when a hand is lost.
- `session.trackedSources` for hands; `handTracking.frequencyHint`; a controller in one hand and
  nothing in the other as a kind of input (the simulator can hold it, `headset.hands.setHolding`,
  but the device has one kind of input for both hands).
- Eye vergence, blinks, small eye movements, and an eye tracker's error. Gaze is given to a page
  only as the ray of a pinch, as on the device WebKit describes; there is no input source of
  `targetRayMode` `'gaze'`.
- Hand sizes other than the one chosen.
- A real headset or a real browser's own hand input: none of this was compared with one.
