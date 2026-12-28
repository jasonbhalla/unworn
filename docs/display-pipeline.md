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
   - **Depth correction.** Before that, the camera video is redrawn as the eye would see it from
     where it will be, each part moved according to its distance, which comes from a depth sensor.
4. **The panel lights up**, either for a short flash in each refresh (low persistence) or for the
   whole refresh.

The stages are switches on `Headset.switches`:

| Switch              | Off means                                                          | What you see                                                                   |
| ------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| `prediction`        | Poses are the latest known, not predicted to the moment of display | The whole picture trails the head by the remaining delay                       |
| `reprojection`      | The app's frame is shown as drawn                                  | Virtual objects slide and judder when the head turns, worse if the app is slow |
| `videoReprojection` | The camera video is shown as filmed                                | The room itself swims when the head turns                                      |
| `depthReprojection` | The camera video is turned, but taken for what the eye saw         | Near things sit out of place; the room trails behind when the head travels     |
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
far ones. For the app's frame that is a small matter, because the app draws for the predicted
pose, position included, and little is left to correct; correcting it would need the app's depth
buffer and is not implemented.

For the camera video it is not a small matter, and the next section is about it.

## Depth correction of the camera video

The video shows the room from where the cameras were when they took it. That differs from where
the eyes are when it is shown in two ways.

- **The cameras are not at the eyes.** In the default profile each sits 45 mm in front of its eye
  and 15 mm below it (`passthrough.cameraOffset`). Shown unchanged, the video puts a point 2 m
  away about 10 arcminutes out of place, and nearer things further.
- **The head travels.** The video is 20 to 30 ms old when it is shown. A head turns about the top
  of the neck, 8 cm behind the eyes and 7.5 cm below them, so a shake at 190 degrees a second
  carries the cameras sideways at up to 0.27 m/s; a walk carries them at 1 m/s, which is 25 mm in
  that time.

Both are changes of position, and a change of position `c` moves a point at distance `z` by an
angle of about `c⊥ / z`, where `c⊥` is the part of `c` across the line of sight. To undo it the
compositor has to know `z` for every part of the picture.

**The depth sensor** ([`src/sim/depth-camera.ts`](../src/sim/depth-camera.ts)) supplies it: with
each video frame, an image of 128 × 128 readings in whole millimetres along the camera's axis, 0
where there is none. A reading is the true distance with noise of standard deviation
`2 mm + 2.5 mm × (z / 1 m)²`, lost outside 0.2 to 8 m. The image is registered to the camera: it
has the same place and field of view. This is a simulated sensor in the same sense as the inertial
sensor: the truth, turned into what hardware would report.

**The correction** ([`src/gl/depth.ts`](../src/gl/depth.ts)). The compositor lays the video over a
mesh with a corner at each reading. A reading `z` at image position `(t_x, t_y)` (tangents of the
angles from the axis) is the point

```
p_camera = z (t_x, t_y, −1)
```

and the mesh is drawn from where the eye is predicted to be when the panel lights up:

```
p_eye = T(eye at display ← head at display) T(head at display ← head at exposure) T(head ← camera) p_camera
```

The middle factor comes from the tracker (the pose it reported at the exposure, and the pose it
predicts for the display); the outer two are the device's geometry. The result is the room as the
eye would see it, and it then goes through the lens correction as before, with no further turning.
A part of the video with no reading is treated as very far away, so that it is turned and nothing
more.

How good must the depth be? An error `δz` in a reading moves the point by about `c⊥ δz / z²`. With
47 mm between camera and eye and 12 mm of noise at 2 m, that is under a tenth of an arcminute:
coarse, noisy depth is enough for smooth surfaces. What it costs is at edges. Where a near thing
hides a far one, the mesh stretches from one to the other, and the video across that stretch is
smeared: the eye sees a little of what the camera could not. A thing thinner than one reading
(0.75° here) may be missed and moved with what is behind it.

Measured for a point on the table 2 m away, as "virtual object off its mark". Without the
correction the room is off from reality by the same amounts; with it, by 0.6′ in the shake (what is
left of the prediction's error) and under 0.1′ otherwise:

| The wearer            | Without depth correction | With it |
| --------------------- | -----------------------: | ------: |
| stands still          |                      11′ |  < 0.1′ |
| shakes their head     |                      18′ |  < 0.1′ |
| walks at 1 m a second |                      21′ |  < 0.1′ |

What is left with it, standing still, is the noise of the depth readings, which is drawn anew at
every exposure.

The depth image is produced twice, by two methods that agree: by casting a ray for each reading
(used by the measurement, which asks for the few readings it needs so that simulated time can run
fast) and on the GPU from the depth buffer of the rendered camera frame (used for the picture).
The noise of a reading is a hash of its position and of the exposure's number, in whole-number
arithmetic, so both get the same value. Compared in Chrome on one machine, 92 % of readings were
identical and 99 % within 2 mm; the rest lay on edges, where the two sample the scene a fraction of
a pixel apart.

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
knows the truth, so it can be measured exactly, for a probe point on the table top, under the
demo's virtual globe:

1. Where the app drew the probe, as a direction in the pose it rendered for.
2. Where that direction ends up for the eye after reprojection and the lens: the _shown_ direction
   of the virtual point when the panel is lit.
3. Where the real point is at that instant, using the wearer's true head pose. For passthrough, the
   reference is where the _video_ shows the real point (after the video's own reprojection and
   depth correction, with the depth the sensor read there), since that is what the virtual object
   must line up with; the difference between the video and reality is reported separately as the
   room's lag.

The angle between the shown direction and the reference is the registration error, reported in
arcminutes and as millimetres at the object's distance.

An error exists only for a point that can be seen. While the probe is outside the lens's field of
view or hidden behind something (the wearer has turned away, or wears glasses with a narrow view),
the point of the room in the middle of the eye's view is measured in its place, found with a ray
from the eye; `headset.registrationPoint` is the point used in the newest frame. With passthrough,
a frame in which the camera could not see the point when it took the video is left out, since the
video then has nothing to compare with. The same bookkeeping gives the ages of the
app frame, the video frame and the final pose when their light reaches the eye, the app's frame
rate, and how many refreshes showed a repeated app frame.

This is a measurement only the simulator can make. Nothing in the headset's own software reads the
true pose, with one labelled exception: until the real tracker lands, head tracking is a stand-in
that returns it (`GroundTruthTracker`). The numbers therefore describe the display path alone.

## Not modelled yet

- Positional reprojection of the app's frames.
- How a device gets a depth image registered to each camera: from one depth sensor elsewhere on
  the headset, or by matching two cameras, with the holes filled.
- The wearer's own hands and body in the camera video.
- Rolling scan-out (the panel is treated as lighting all rows at once).
- Eye movement other than fixation on the world, and eye relief or pupil swim in the lens model.
- Variable app frame times, missed compositor deadlines, and GPU contention between app and
  compositor.
