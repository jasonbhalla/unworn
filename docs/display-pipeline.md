# The display pipeline

How a picture gets from an app to the wearer's eye, what each stage is for, and how Unworn
measures whether it worked. Frames, units and naming follow [conventions.md](conventions.md).

## The problem

A headset shows virtual things that are meant to stay put in the room. The head moves all the
time, at up to a few hundred degrees a second, and everything in the chain takes time: the app
needs milliseconds to draw, cameras need milliseconds to deliver video, and the panel shows each
image a little after it was made. A picture that is 20 ms old when the head turns at 200 degrees a
second is 4 degrees out of place. People notice a fraction of that.

The display pipeline is the set of tricks that hide the delay. Unworn runs all of them on one
simulated clock, with a simulated wearer whose true head pose is known at every instant, so each
trick can be switched off and the damage measured.

## One refresh

Times are for the default profile (`mixedRealityHeadset`): a 90 Hz panel, so a refresh every
11.1 ms.

```
 refresh n                                               refresh n+1
    |                                                        |
    |  app renders (5 ms)        compositor (3 ms before)    |  panel lit (1.2 ms flash)
    |===========>                         |=================>|--*--
    ^ pose predicted for *                ^ pose predicted again for *
```

1. **The app is woken at a refresh** and asked to draw. It is given a prediction of where the head
   will be at the moment its frame's light reaches the eye (`*`), about 13 ms ahead, and draws the
   virtual content for that pose into an eye buffer slightly wider than the lens can show.
2. **The see-through cameras film the room.** Each video frame comes out of the camera pipeline a
   fixed time after it was exposed (12 ms in the default profile).
3. **The compositor runs just before the next refresh** (3 ms before). It takes the newest finished
   app frame and the newest video frame and asks the tracker again for the head pose at `*`, now
   only 4.6 ms ahead and so much better known. Then, for every pixel of the panel:
   - **Lens correction.** It works out which direction that pixel will be seen in through the
     lens, separately for red, green and blue, since the lens bends each colour a little
     differently.
   - **Reprojection.** It turns that direction from the newly predicted head pose back to the pose
     each layer was drawn or filmed at, and looks the colour up there. Both layers are thereby
     redrawn as if made for the newest pose.
4. **The panel lights up**, either for a short flash in each refresh (low persistence) or for the
   whole refresh.

The stages are switches on `Headset.switches`:

| Switch              | Off means                                                          | What you see                                                                   |
| ------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| `prediction`        | Poses are the latest known, not predicted to the moment of display | The whole picture trails the head by the remaining delay                       |
| `reprojection`      | The app's frame is shown as drawn                                  | Virtual objects slide and judder when the head turns, worse if the app is slow |
| `videoReprojection` | The camera video is shown as filmed                                | The room itself swims when the head turns                                      |
| `lensCorrection`    | The image is not pre-distorted                                     | Straight lines bow inward; the picture stretches toward the edges              |
| `chromaCorrection`  | One correction for all colours                                     | Red and blue fringes that grow toward the edges                                |
| `lowPersistence`    | The panel stays lit for the whole refresh                          | Everything smears while the head turns                                         |

## The lens

The lens is a radially symmetric magnifier with pincushion distortion and lateral chromatic
aberration ([`src/display/lens.ts`](../src/display/lens.ts)). A point on the panel at radius `ρ`
from the lens axis (in units where an ideal lens would show it at a tangent angle of `ρ`) is seen
at

```
t_c(ρ) = ρ (1 + k1 ρ² + k2 ρ⁴) (1 + a_c + b_c ρ²)        c ∈ {red, green, blue}
```

The compositor needs the inverse, panel radius from viewing angle, which has no closed form; it is
found by Newton's method, on the CPU for measurement and in the fragment shader for drawing, from
the same expressions. The coefficients in the device profiles are plausible values chosen for
illustration, not measurements of any product. Measured profiles are very welcome.

## Reprojection

Reprojection here is rotational ("timewarp"): the layer is treated as infinitely far away and
turned by the head's rotation between the pose it was made for and the newest predicted pose,

```
d_layer = R(layer ← display) d_display
```

Rotation is what matters most, because the head rotates quickly and a rotation moves everything by
the same angle. It does not correct for the head's translation, which shifts near things more than
far ones, so near objects still show a small error when the head moves sideways. Correcting that
needs depth (positional reprojection) and is not implemented yet.

For passthrough the video is reprojected the same way, from the pose the tracker reported at
exposure. The cameras are modelled at the eye positions; real devices mount them a few centimetres
in front and must also correct for that offset, which needs depth as well and is also not
implemented yet.

The missing correction for position is what limits passthrough here. The simulated wearer's head
turns about the top of the neck, 8 cm behind the eyes and 7.5 cm below them, so a head shake at 190
degrees a second carries the cameras sideways at up to 0.27 m/s. The video is 20 to 30 ms old when
it is shown, by which time the cameras have travelled several millimetres, and the room appears
where it was seen from, not where the eyes now are: about 5 arcminutes off for a point 2 m away.
Virtual content is not affected in the same way, because the app draws for the predicted pose,
position included; on a device without cameras the same shake leaves 0.6 arcminutes.

## What the eye sees

The wearer's view is drawn the way an eye would see it, not by copying the panel to the screen. An
eye fixed on a point in the room counter-rotates as the head turns, so light emitted by the panel
at different moments of its lit interval lands on different places on the retina. The view samples
the lit interval at several instants, places each sample where the head truly was at that instant,
and averages. A 1.2 ms flash stays sharp; an 11 ms lit panel smears by the angle the head turned in
that time.

Drawing is lazy. The headset tracks which frames exist, the pose each was made for and when it is
shown, without touching the GPU; an image is drawn only when something looks at it. Simulated time
can therefore run far faster than real time when only the measurements are wanted.

## Measuring registration

"Registration" is how well a virtual object stays on the real thing it is pinned to. The simulator
knows the truth, so it can be measured exactly, for a probe point 20 cm above the table:

1. Where the app drew the probe, as a direction in the pose it rendered for.
2. Where that direction ends up for the eye after reprojection and the lens: the _shown_ direction
   of the virtual point when the panel is lit.
3. Where the real point is at that instant, using the wearer's true head pose. For passthrough, the
   reference is where the _video_ shows the real point (after the video's own reprojection), since
   that is what the virtual object must line up with; the difference between the video and reality
   is reported separately as the room's lag.

The angle between the shown direction and the reference is the registration error, reported in
arcminutes and as millimetres at the object's distance. The same bookkeeping gives the ages of the
app frame, the video frame and the final pose when their light reaches the eye, the app's frame
rate, and how many refreshes showed a repeated app frame.

This is a measurement only the simulator can make. Nothing in the headset's own software reads the
true pose, with one labelled exception: until the real tracker lands, head tracking is a stand-in
that returns it (`GroundTruthTracker`). The numbers therefore describe the display path alone.

## Not modelled yet

- Positional reprojection and depth; the offset between passthrough cameras and eyes.
- Rolling scan-out (the panel is treated as lighting all rows at once).
- Eye movement other than fixation on the world, and eye relief or pupil swim in the lens model.
- Variable app frame times, missed compositor deadlines, and GPU contention between app and
  compositor.
