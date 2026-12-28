# Feature tracking

How the headset's cameras turn into measurements.

The head tracker cannot use a camera image directly. What it uses is a few hundred small,
distinctive points in each image, **features**, and where each of them is in every frame for as long
as it stays in view. The code in `src/tracking/image/` produces exactly that: from each synchronised
set of camera images it returns the pixel position of every feature it is following, with an id that
stays the same from frame to frame and is shared by the cameras that see the same point. The
[visual-inertial filter](visual-inertial-odometry.md) takes it from there.

Everything here is written from the published papers, in TypeScript, with no dependencies. This page
explains each step for an engineer who has not built a tracker, says what each step is for and what
was measured with and without it, and lists what it cannot do. Its last part,
[On the headset's own cameras](#on-the-headsets-own-cameras), runs the tracker inside the simulated
headset, on pictures that the headset's cameras take of the room.

```ts
import { FeatureTracker } from './src/tracking/image/index.js';

const tracker = new FeatureTracker({
  cameras, // RigCamera[]: each camera's model and its pose on the rig
  stereoPairs: [[0, 1]], // which cameras see the same part of the world
});

// Every frame: one image per camera, and (if there is a gyroscope) how the
// rig turned since the previous frame.
const frame = tracker.process(tNs, [leftImage, rightImage], prevImuFromCurrImu);
vio.addFeatureFrame(frame); // { tNs, observations: { id, camera, u, v }[] }

// For drawing and for debugging.
for (const f of tracker.features(0)) draw(f.u, f.v, f.history, f.age, f.stereo);
const { tracked, detected, lost, lostMotion, live } = tracker.stats(0);
```

Frames, units and names follow [conventions.md](conventions.md): pixel coordinates start at the
top-left corner of the top-left pixel, so the centre of the first pixel is (0.5, 0.5); cameras look
down −Z; `prevImuFromCurrImu` is a quaternion `[x, y, z, w]` that maps a direction in the IMU frame
at this image to the IMU frame at the previous one.

## One frame

```
              gyroscope ──────┬───────────────────────────────┐
                              ▼                               ▼
 images ─► pyramids ─► follow features ─► re-align with ─► motion ─► stereo ─► detect  ─► stereo
                       frame to frame     anchors          check     check     corners    match
```

For every camera, in this order:

1. Build an **image pyramid**: the image at full, half, quarter and eighth resolution (section 1).
2. **Follow** each feature of the previous frame into this one with pyramidal Lucas–Kanade,
   starting from where the gyroscope says it went (section 4).
3. **Re-align** each result with the feature's _anchor_, the patch from the frame in which it was
   first seen, so that positions do not creep (section 5). A result the anchor does not confirm is
   tracked back into the previous image and kept only if it returns to where it started
   (section 6).
4. **Motion check**: throw out the matches that no motion of the camera explains (section 7).
5. **Stereo check**: a feature that two cameras share is placed in the second camera by the first
   camera's anchor, and dropped there if the pair no longer fits the rig's geometry (section 8).
6. **Detect** new corners where the image has room (sections 2 and 3).
7. **Match** each feature that only one camera has into the cameras that overlap it, along its
   epipolar curve (section 8).

## 1. The image pyramid

`pyramid.ts`

Every level is the one below it smoothed with the filter [1 4 6 4 1] / 16 in each direction and
reduced to half the size (Burt & Adelson 1983). A 640×480 image gives 320×240, 160×120 and 80×60.

**Why.** The tracker of section 4 finds a patch by sliding downhill on the difference between two
patches, and it only finds the bottom if it starts within a few pixels of it. A feature that moved
20 pixels moved 2.5 pixels at the eighth-size level, so the search starts there and each level
hands its answer to the next, finer one.

**Without it.** With features moved 20 pixels and the search at full resolution only, 0 of 136 were
found. With four levels: 134 of 136, to 0.020 px (median).

## 2. Finding corners: FAST

`fast.ts`

A good feature is a patch that looks different when moved in any direction. A flat area looks the
same wherever it is moved; an edge looks the same when moved along itself; a corner, a blob or a
line end does not.

FAST (Rosten & Drummond 2006) tests each pixel against the ring of 16 pixels at radius 3 around it.
The pixel is a corner if 9 neighbours in a row on the ring are all brighter than it by more than a
threshold, or all darker. A straight edge puts at most 8 in a row, so edges fail the test.

Two cheap comparisons of opposite ring pixels reject most pixels before the full test. Each corner
gets a **score**: the largest threshold at which it would still pass. Of two adjacent corners only
the one with the higher score is kept (non-maximum suppression over 3×3 pixels).

**Tested.** The detector agrees with a literal implementation of the definition at every pixel of
textured images, for several thresholds. It finds the four corners of squares at any angle and the
corners of triangles, and nothing on flat fields, brightness ramps or straight edges. Shift the
image by whole pixels and it finds exactly the same corners. Shift it by a fraction of a pixel and
it finds 74 % of them again within 1.5 px; add noise of 2 grey levels and it finds 95 % again.
Corners close to the threshold come and go.

## 3. Choosing which corners

`detector.ts`

A textured image has thousands of FAST corners, crowded where the texture is strongest. The filter
wants a fixed, small number of features, spread over the whole image: a pose is poorly determined by
features that all sit in one place.

`GridCornerDetector` divides the image into cells (40 px for 150 features on 640×480) and takes the
strongest corner of each cell, no closer than 16 px to a feature that is already there and no closer
than 12 px to the image edge. A second corner per cell is taken only while the total is below three
quarters of the number asked for, which fills in when part of the image has no texture. In a cell
where nothing passes the threshold of 20 grey levels, the threshold is lowered to 10 and then 7, so
that dim parts of the image still give features.

Most of its speed comes from not looking. Cells that already hold a feature are not scanned. Cells
with room are visited emptiest neighbourhood first and the visit stops once there are enough
candidates. A cell that had nothing is skipped for three frames, unless the tracker has fewer than
half the features it wants, in which case every cell is searched: tracking starts, or recovers, in
the first frame that has something to see.

**Measured.** Asked for one feature per cell on a textured image, every cell gets one. In steady
tracking, detection takes 0.2 ms per camera per frame; the first frame, which scans the whole
image, is the slowest of a run (9.7 ms for the whole stereo frame against 4.3 ms later).

## 4. Following a feature: Lucas–Kanade

`lk.ts`, `patch.ts`

Take the 15×15 pixel patch around the feature in the previous image. Somewhere in the new image is
a patch that looks the same. Lucas & Kanade (1981) find it by least squares: write the difference
between the two patches as a function of the shift between them, approximate it with the patch's
brightness gradients, solve a 2×2 system for the shift that makes the difference smallest, move
there and repeat. A few iterations give the position to a few hundredths of a pixel, because every
one of the 225 pixels contributes to the answer.

The 2×2 matrix is the patch's _structure tensor_. It can be inverted only if the patch has
gradients in two directions, which is the corner condition of section 2 in another form; a patch
that fails it is reported as `LowTexture`.

How it is done here:

- **Coarse to fine** over the pyramid (Bouguet 2000), as in section 1.
- **In the inverse form** (Hager & Belhumeur 1998; Baker & Matthews 2004). The gradients and the
  2×2 matrix come from the old patch, so they are computed once per level; each iteration only
  reads 225 interpolated pixels of the new image.
- **Brightness changes are ignored.** Auto-exposure, vignetting and the difference between two
  cameras change a patch's brightness and contrast without moving it. The patch's mean and its
  contrast pattern are projected out of the gradients (the treatment of linear appearance change in
  Baker & Matthews), so a change of gain or offset cannot pull the estimate.
- **The gyroscope gives the starting point.** A head turns fast: 200 °/s is 6.7° between two frames
  at 30 Hz, almost 40 px on a 640-pixel, 90° camera. But the gyroscope measured that rotation. Each
  feature's direction is turned by it and projected again, and the search starts there. What is left
  for the search is the part of the motion that comes from the head _moving_, which is small.
- **The patch is pre-warped** when the rotation changes its appearance. If the head rolls, the patch
  turns; near the edge of a wide lens it also stretches. The 2×2 Jacobian of the gyroscope's
  pixel-to-pixel map is applied to the patch before matching.

Each feature ends with a status: `Ok`, or the reason it must not be used (`OutOfBounds`,
`LowTexture`, `NotConverged`, `HighResidual` when the aligned patches still differ, and
`ForwardBackward`, section 6).

**Measured** (one image pair, 640×480, textured wall 2 m away, about 140 features):

| Case                                                              | Followed   | Median error                     |
| ----------------------------------------------------------------- | ---------- | -------------------------------- |
| Shifts from 0.4 to 21 px, no gyroscope                            | 98–99 %    | 0.018–0.023 px                   |
| The same with noise of 2 grey levels in both images               | 99–100 %   | 0.030–0.036 px                   |
| 80 px (a turn of 0.25 rad), started from the gyroscope's rotation | 113 of 115 | 0.021 px                         |
| 80 px, no gyroscope                                               | 4 of 115   | all four wrong                   |
| Roll of 0.35 rad, patch pre-warped                                | 125 of 127 | 0.017 px                         |
| Roll of 0.35 rad, not pre-warped                                  | 48 of 127  | 2.1 px                           |
| Gain 1.3, offset −25, vignetting: brightness ignored              | 142 of 143 | 0.035 px                         |
| The same, brightness not ignored                                  | 79 of 143  | 0.18 px                          |
| Window of 7 / 11 / 15 / 21 px                                     |            | 0.043 / 0.025 / 0.020 / 0.018 px |

## 5. Not drifting: anchor patches

`anchor.ts`

Tracking frame to frame compares each image with the one before it. Two things go wrong over a long
track.

First, each step's error is inherited by every later step. Second, and worse: the tracker of
section 4 estimates a shift, but between two frames a patch also turns a little and changes size a
little. Fitting a pure shift to that is slightly biased, and the bias has the same sign for as long
as the motion continues. The feature creeps steadily away from the point it started on. A filter
that is told its measurements have independent errors of a fraction of a pixel is then fed errors
that are neither independent nor small.

The cure is to remember what the feature looked like when it was first seen. Each feature keeps the
15×15 patch of its first frame, its **anchor**. In every later frame, after the frame-to-frame step
has said roughly where the feature is, the image is aligned with the anchor under an _affine_ warp:
six parameters, a shift plus a 2×2 matrix, which is what a small flat piece of the world does in the
image as the camera turns, approaches and moves sideways. The position that comes out refers to the
same pixels of the same first image every time, so its error does not accumulate. Shi & Tomasi
(1994) made this comparison to decide whether a feature was still the same feature; here the
alignment also corrects the position. The algorithm is the inverse-compositional one of Baker &
Matthews (2004): everything that depends only on the anchor, including the inverse of a 6×6 matrix,
is computed once when the anchor is made.

Three ways in which the image may differ from the anchor without the feature having moved are kept
out of the estimate: a brightness offset, a contrast change, and a **difference in sharpness**. The
last one matters more than it sounds. The anchor is read at whole pixels and is as sharp as the
image. The current image is read between pixels, where interpolation blurs it; it may show the patch
larger or smaller, which changes how sharp the lens's blur looks in the anchor's terms; it may be
out of focus. An affine fit explains a blurrier patch as a slightly larger one, and a wrong size
moves the centre of any patch whose detail is not centred. So the blur that interpolation is known
to add is applied to the anchor, sample by sample, and whatever difference in sharpness remains is
ignored like a brightness change (to first order it is a multiple of the anchor's Laplacian, which
is projected out).

An anchor is replaced, and counted as `reanchored`, when the alignment fails, when it disagrees
with the frame-to-frame result by more than 1.5 px, or when the patch is seen at less than half or
more than twice its original size. The feature then continues from the frame-to-frame position,
provided the check of section 6 passes, with a new anchor taken there. Its id does not change.

**Measured.** The reference sequence is 60 frames from a stereo pair of 640×480 cameras (90° wide,
10 cm apart) that sways, bobs, moves in and out and turns about all three axes in front of a
textured wall 2 m away, with image noise of 1 grey level. Per frame the head moves up to 5 cm and
turns up to 1°, so features move up to about 12 px; the wall is seen from 1.7 to 2.3 m and rolled by
±0.15 rad. The error of a feature is the distance between where the tracker says it is and where the
point of the wall it was first detected on really is. Medians, in pixels, by the number of frames
the feature has been followed:

| Frames followed                     | 1     | 5     | 10    | 20    | 30    | 40    | 59    | All   |
| ----------------------------------- | ----- | ----- | ----- | ----- | ----- | ----- | ----- | ----- |
| With anchors (default)              | 0.037 | 0.038 | 0.038 | 0.034 | 0.038 | 0.051 | 0.039 | 0.039 |
| With anchors, no gyroscope          | 0.037 | 0.040 | 0.039 | 0.035 | 0.041 | 0.048 | 0.039 | 0.039 |
| Frame to frame only, with gyroscope | 0.031 | 0.074 | 0.098 | 0.209 | 0.419 | 0.455 | 0.111 | 0.147 |
| Frame to frame only, no gyroscope   | 0.063 | 0.286 | 0.602 | 1.182 | 1.471 | 1.053 | 0.114 | 0.593 |

With anchors, a feature followed for 59 frames is as accurate as one followed for one. Without them
the error grows with the length of the track, to half a pixel with the gyroscope's pre-warp and to a
pixel and a half without it. It falls again towards the end only because this camera path returns to
where it began: the bias follows the motion, and motion that is undone undoes it. That is the
signature of a systematic error, not of noise. With anchors, 95 % of all sightings are within
0.17 px, and 31 anchors were replaced in 18 000 feature-frames.

Alignment with an anchor, on its own (about 120 features, one image pair):

| Change between the anchor and the image                          | Median error     |
| ---------------------------------------------------------------- | ---------------- |
| Shift by a fraction of a pixel                                   | 0.025–0.032 px   |
| Roll of 0.1 / 0.4 rad                                            | 0.027 / 0.018 px |
| 5 % / 20 % closer                                                | 0.027 / 0.026 px |
| Camera turned 0.2 rad sideways                                   | 0.028 px         |
| Noise of 2 grey levels in both images                            | 0.066 px         |
| Gain 1.3, offset −25                                             | 0.054 px         |
| Lens blur of 0.7 px, patch 1.25× larger: sharpness ignored / not | 0.035 / 0.149 px |
| Lens blur of 0.7 px, patch 0.8× the size: ignored / not          | 0.021 / 0.100 px |
| Image out of focus (1 px) against a sharp anchor: ignored / not  | 0.071 / 0.439 px |

The whole tracker under harder conditions:

| Sequence                                                                | Median error | 95 %     |
| ----------------------------------------------------------------------- | ------------ | -------- |
| Reference                                                               | 0.039 px     | 0.174 px |
| Lens blur of 0.7 px                                                     | 0.046 px     | 0.219 px |
| Lens blur of 0.7 px, sharpness not ignored                              | 0.062 px     | 0.311 px |
| Lens blur of 0.7 px, noise of 2 grey levels, twice the motion per frame | 0.098 px     | 0.512 px |
| Two fisheye cameras (122° wide), twice the motion per frame, 12 frames  | 0.027 px     | 0.109 px |

With lens blur, features followed for more than 25 frames are within 0.056 px (median) when the
difference in sharpness is ignored and 0.092 px when it is not: the patch is seen from 1.7 to 2.3 m,
so it changes size against its anchor, and with it how sharp it looks.

## 6. The forward-backward check

Lucas–Kanade always returns _something_. A cheap test of whether it is right (Kalal, Mikolajczyk &
Matas 2010): track the result back into the previous image. If that does not land within 0.5 px of
where the feature started, the match is dropped.

A position that the anchor has confirmed has already been compared with the feature's original
appearance, so by default only the results that no anchor vouches for are checked this way
(`forwardBackward: 'unconfirmed'`). Checking every feature (`'always'`) gave the same accuracy on
the reference sequence (0.039 px), dropped 57 features instead of 11, and took 5.2 ms per frame
instead of 4.3.

## 7. The motion check: two-point RANSAC with the gyroscope

`ransac.ts`

A match can pass every test above and still be wrong for the tracker's purpose: it may be on
something that moves (a hand, a person, a door), or have jumped to a patch that looks alike. What
exposes it is geometry. A point that stands still, seen from two positions of a camera, must lie
on a particular line in the second image, its _epipolar line_; the line depends only on how the
camera moved. Matches that are off their lines are wrong.

The camera's motion is not known at this stage, so it is found from the matches themselves by
RANSAC (Fischler & Bolles 1981): guess the motion from the smallest possible random sample of
matches, count how many matches agree, repeat, keep the best guess and the matches that agree with
it.

The size of the sample decides everything. A general camera motion needs five matches (or eight,
with a linear method), and a sample helps only if _every_ match in it is right. With 35 % of the
matches wrong, a sample of eight is clean 3 % of the time and about 140 samples are needed to be
99 % sure of having drawn a clean one. But a headset has a gyroscope: the rotation between the two
frames is known, and only the direction of the translation is left, which **two** matches determine
(Troiani, Martinelli, Laugier & Scaramuzza 2014). A sample of two is clean 42 % of the time and nine
samples are enough.

With the rotation removed, each match gives the normal of its epipolar plane, n = f₁ × f₂ (the two
directions to the point). The translation is perpendicular to every such normal, so two matches give
t ∝ n₁ × n₂. A match agrees if its direction lies within 1.5 px of the plane that t and its first
direction span, and if the point is in front of the camera, which also rejects matches that slid
the wrong way along their line.

Two cases need care:

- **The head turned but hardly moved.** Then there is no translation to find and every correct
  match is where the rotation alone puts it. A translation is believed only if at least five
  matches with measurable parallax agree with it, and at least half of all that have parallax;
  otherwise the matches that the rotation alone explains are kept.
- **Almost nothing survived.** After a frame in which fewer than a fifth of a camera's features
  could be followed, the survivors are more likely to have locked on to something similar than to
  be right. With the rotation known they are tested like any others; without it they are dropped.

Without a rotation the fallback is the **eight-point** method (Longuet-Higgins 1981): the 3×3 matrix
of the epipolar constraint is found linearly from eight matches. It needs at least 12 matches to be
attempted.

**Measured** (150 matches, points 0.5 to 6 m away, the camera moved 5 cm and turned a few degrees,
0.3 px of noise on every match, threshold 1.5 px; averages over 40 random scenes):

| Case                                              | Wrong matches removed | Right matches kept |
| ------------------------------------------------- | --------------------- | ------------------ |
| Two-point, 20 % of matches wrong by 5–50 px       | 94.2 %                | 99.9 %             |
| Two-point, 35 % wrong                             | 95.5 %                | 99.7 %             |
| Two-point, head only turned (no translation)      | 97.9 %                | 100 %              |
| Two-point, translation of 2 mm                    | 97.0 %                | 100 %              |
| Two-point, all points on one plane                | 95.3 %                | 100 %              |
| Two-point, gyroscope rotation off by 1 mrad       | 94.7 %                | 99.8 %             |
| Two-point, wrong by only 3–5 px                   | 67.1 %                | 99.8 %             |
| Eight-point (no gyroscope), 20 % wrong by 5–50 px | 91.5 %                | 99.2 %             |
| Eight-point, all points on one plane              | 86.2 %                | 100 %              |
| Eight-point, head only turned                     | 85.2 %                | 100 %              |

The wrong matches that survive are the ones that happen to lie along their own epipolar line: no
test of this kind can see them. The check costs 0.01 ms per frame.

In the whole tracker: a 200 px textured square slides across a wall at 7 px per frame while the
camera moves. Nineteen features sit on it. With the motion check and the gyroscope none of them is
reported and all 99 features on the wall are kept; with the check switched off all nineteen are
reported as if they were part of the room.

## 8. Stereo: the same point in two cameras

`geometry.ts`, `stereo.ts`

A point seen by two cameras at once fixes its own distance, which is what gives the tracker real
scale from the first frame. So a feature of one camera is looked for in every camera whose view
overlaps (`stereoPairs`), and when it is found both carry the same id.

The cameras' positions on the rig are known, so the feature can only be on one curve in the other
image: where the points along its line of sight appear, from the nearest depth considered (0.25 m)
out to infinity. For an ordinary lens that curve is a straight line; for a fisheye it bends, and
nothing here assumes otherwise: the geometry is computed from directions, through each camera's own
model.

1. **Search.** Walk the curve at the smallest pyramid level, comparing a 7×7 patch at each step by
   normalised cross-correlation. Keep the best place, and a second one if it is nearly as good.
2. **Refine** each candidate with Lucas–Kanade down to full resolution, forwards and backwards.
3. **Check** that the refined match is within 1.5 px of the epipolar curve and gives a depth beyond
   the nearest allowed. If two different places both pass, one is taken only if it fits clearly
   better; otherwise the feature is left unmatched and tried again five frames later.
4. **Place** the second camera's feature by aligning its image with the _first camera's anchor_.
   The two cameras see the surface from different angles, so the patch looks slightly different in
   each, by an amount that depends on the surface's distance and tilt, which are not known. A pure
   shift is biased by that. The affine alignment of section 5 estimates the difference instead of
   assuming it, and the two positions then refer to the same piece of the world.

In every later frame both cameras follow their feature on their own, and then step 4 is repeated and
the pair is checked against the geometry again. If it fails, the second camera's feature is dropped
(`lostStereo`) and the first carries on alone.

If a match lands on a feature that the other camera had already found by itself, the two are the
same point: the older track keeps its id and the younger one takes it over (`lostDuplicate`).

**Measured** (first frame, noise of 1 grey level, about 140 features):

| Wall                | Pairs | Median error in the second camera | 95 %     | Without anchors |
| ------------------- | ----- | --------------------------------- | -------- | --------------- |
| 0.5 m away          | 137   | 0.031 px                          | 0.163 px | 0.124 px        |
| 1 m                 | 140   | 0.028 px                          | 0.158 px | 0.117 px        |
| 2 m                 | 144   | 0.026 px                          | 0.119 px | 0.120 px        |
| 3.5 m               | 145   | 0.030 px                          | 0.089 px | 0.117 px        |
| 5 m                 | 147   | 0.031 px                          | 0.149 px | 0.106 px        |
| 1 m, turned 0.5 rad | 134   | 0.037 px                          | 0.150 px | 0.122 px        |
| 2 m, turned 0.5 rad | 145   | 0.033 px                          | 0.146 px | 0.095 px        |
| 5 m, turned 0.5 rad | 148   | 0.028 px                          | 0.125 px | 0.101 px        |

In every case at least 96 % of the features whose point the second camera can see are paired. The
last column is the same match made without anchors, by shifting the first camera's patch, deformed
as for a surface that faces the camera.

The largest single error in any of these cases is 0.86 px: no false match survives. Over the
reference sequence the second camera's features are within 0.039 px (median) and 143 of the 150
features per camera are shared, on average.

A 640×480 pinhole camera paired with a 320×240 fisheye that is toed in and rolled: 89 pairs,
0.083 px (median, in pixels of the small image). Any number of cameras can be paired: with a small
fisheye added above the stereo pair and paired with one of its cameras, 47 features carry the same
id in all three images after ten frames, and the features that cameras share are within 0.042 px
(median).

The epipolar test alone, on 2000 simulated matches of points 0.3 to 10 m away with 0.3 px of noise,
a fifth of them moved 5 to 50 px in a random direction: 94.4 % of the false ones removed for a
side-by-side pair and 96.7 % for a pinhole with a skewed fisheye, and every true one kept. Again the
survivors are the ones displaced along the line.

In the whole tracker: one camera's image is replaced by a view from 3.75 cm higher, which puts every
feature 6 px off its epipolar line while it still looks exactly like the feature. Of 145 pairs, 143
are dropped by the stereo check in that frame and none is left at the end of it.

## Ids, counters and what there is to draw

- An **id** is given to a feature when it is first detected and is not used again for another
  feature until `reset()`. The cameras of a stereo pair report the same id for the same point.
- `features(camera)` returns, for each feature, its position, its age in frames, whether another
  camera shares it, its recent positions (a trail, 30 by default) and the 2×2 deformation of its
  patch since the anchor.
- `stats(camera)` counts, for the last frame: features tracked, detected and matched from another
  camera, features lost and by which test (`lostOutOfBounds`, `lostLowTexture`, `lostNotConverged`,
  `lostResidual`, `lostForwardBackward`, `lostMotion`, `lostStereo`, `lostDuplicate`), anchors
  replaced, and the number alive.
- `timings` gives the milliseconds spent in each step, if the tracker was given a clock.
- The output is deterministic: the same images and the same seed give the same features, ids and
  positions, bit for bit.

On the reference sequence the tracker never has fewer than 150 features per camera (the number asked
for). Of the 414 features lost over the 60 frames in both cameras, 366 left the image, 25 no longer
had enough texture in their window, 11 failed the forward-backward check, 7 did not converge, 3 were
duplicates and 2 no longer matched.

## Speed

One call of `process` for a stereo pair of 640×480 images, in Node 22 on one core of an Apple
M-series desktop, averaged over frames 10 to 59 of the reference sequence:

| Features per camera | Pyramids | Tracking | Anchors | Motion check | Stereo | Detection | Total      |
| ------------------- | -------- | -------- | ------- | ------------ | ------ | --------- | ---------- |
| 60                  | 0.71     | 0.79     | 0.30    | 0.01         | 0.20   | 0.20      | **2.2 ms** |
| 150 (default)       | 0.72     | 1.98     | 0.76    | 0.01         | 0.49   | 0.39      | **4.3 ms** |
| 300                 | 0.71     | 3.91     | 1.56    | 0.03         | 1.01   | 0.93      | **8.2 ms** |
| 150, one camera     | 0.35     | 0.97     | 0.37    | 0.01         | —      | 0.30      | **2.0 ms** |

At the default, the slowest of those frames took 5.4 ms and the first frame of a run 9.7 ms.

Frame-to-frame tracking dominates: about 7 µs per feature, most of it reading 15×15 interpolated
pixels a few times at each of four pyramid levels. The pyramids are a fixed cost per image; all the
rest grows with the number of features. Anchors pay for themselves: with them switched off, every
feature needs the forward-backward pass, and the frame takes 5.0 ms.

All working memory is allocated when the tracker is made. A frame allocates only the list of
observations it returns and a few small objects.

## On the headset's own cameras

Sections 1 to 8 were measured on rendered views of textured planes. Inside the simulated headset the
tracker can be given what a device gives it instead: pictures of a furnished room, taken by the
headset's two tracking cameras while the wearer stands, looks around and walks, with the wearer's
own body and hands in view. The head tracker then finds what it follows in those pictures, and no
point is handed to it. This section says how the pictures are made, how far they can be trusted, and
what was measured with them.

It is a choice, made where the head tracker is chosen:

| Where            | How                                                                                                               |
| ---------------- | ----------------------------------------------------------------------------------------------------------------- |
| A page           | `install({ tracking: 'vio', features: 'images' })`, or `data-tracking="vio" data-features="images"` on the script |
| The explorer     | "Own tracker, from camera pictures" in the Head tracking menu, or `?tracker=vio&features=images`                  |
| The command line | `unworn open <url> --tracking vio --features images`                                                              |
| Code             | `new Headset({ tracking: 'vio', sensors: { images: new TrackingCameraRenderer(gl, world) }, … })`                 |

The other choice, and the default, is **emulated** features: points scattered over the room's
surfaces are projected through the camera model, dropped when something hides them, and given 0.7 px
of Gaussian noise (`src/sim/emulated-front-end.ts`). No picture is drawn, so it needs no graphics
card, and in Node it is the only choice. `tracker.features` says which of the two a headset runs on,
`'images'` or `'emulated'`.

### How a picture is made

The pictures are the simulator's work, drawn from where the cameras truly are. The tracker receives
pictures, inertial samples and the calibration, and never a true pose.

At each exposure (30 a second on the devices described today, all cameras at the same instant)
`TrackingSensors` in `src/sim/tracking-sensors.ts` asks a `TrackingImageSource` for one 8-bit grey
picture from each camera, 640 × 480, as seen at the middle of the exposure. The pictures reach the
head tracker `latencyMs` later (15 or 20 ms), stamped with the time of the exposure. There
`ImageFrontEnd` (`src/tracking/image/front-end.ts`) adds up the gyroscope's samples between the two
latest exposures, less the bias the filter estimates at that moment, gives that rotation and the
pictures to `FeatureTracker` with the two cameras as a stereo pair, and hands the frame that comes
back to the filter.

The simulation itself has no graphics code: whoever has a WebGL context hands the source in. When
the simulation is advanced by many milliseconds in one call, every exposure in that span still gets
its own picture, drawn and read back at that exposure's simulated time before the simulation goes
on, so the order of events never depends on how fast the graphics card is.

`TrackingCameraRenderer` (`src/gl/tracking-cameras.ts`) is that source for WebGL2. It makes a
picture in two steps.

1. **The lens.** For an ideal pinhole lens, which is what the device profiles have today, the room
   is drawn once in perspective with the camera's own focal lengths and principal point. For any
   other lens (a pinhole with distortion, a fisheye) the room is drawn onto the faces of a cube
   around the camera, and each sample of the picture looks up the cube along the direction that the
   lens model itself gives for that place in the image (`CameraModel.unproject`, tabulated at the
   corners of the pixels). Only the part of each face that the lens looks at is drawn, fine enough
   that the smallest pixel on that face spans as many texels as it has samples; a pixel that spans
   more takes more samples, so that no texel is passed over.
2. **The sensor.** Each pixel averages the samples that fall on its area, three along each side by
   default. The light becomes electrons (4000 at full scale) with shot noise and 5 electrons of read
   noise, is clipped at full scale, and is encoded in 8 bits with a response curve of exponent
   1/2.2. That comes to about two grey levels of noise over most of the range.

The room is drawn by the renderer that draws every other view of it: textured surfaces, sunlight
through the window with its shadows, two lamps. The wearer's body, arms, hands and controllers are
in the pictures, as a device's cameras see them.

What the pictures leave out, so that it is not taken for something modelled: motion blur (the
exposure is an instant), rolling shutter (every row is exposed at the same moment), exposure control
(the exposure is fixed; the window and the lamps are clipped to white), vignetting, the blur of the
lens (the only blur is the pixel's own area), defective pixels and fixed-pattern noise. Surfaces
have no reflections or highlights, and nothing in the room moves but the wearer.

### Does a picture agree with the lens model?

The tracker is calibrated with a `CameraModel`. If the renderer put a point of the room a fraction
of a pixel away from where that model puts it, every measurement would carry the difference, so it
is tested directly, in a browser (`cli/tracking-cameras.browser.ts`).

The far wall of the room has a chequerboard print, whose 64 inner corners are at known places in the
room. A camera is put in front of it in three ways: straight on from 1.1 m; from 0.6 m, to one side
and rolled; and from 0.6 m with the print pushed into a corner of the picture, where a lens distorts
most. It is given three lenses: the ideal pinhole of the device profiles (100° wide); a pinhole with
radial and tangential distortion (k1 −0.24, k2 0.06, p1 0.0012, p2 −0.0008, the principal point off
centre); and a 150° fisheye. Each corner is projected through the lens model, and looked for in the
picture as the point where the grey level's gradient is everywhere at right angles to the line
towards that point (Förstner and Gülch's corner point), after the picture is turned back into
linear light and blurred by one pixel.

Finding a corner in a picture this sharp has an error of its own. To take it out, the same search
is run on a reference picture of the print that is computed on the processor, with sixteen rays
through every pixel, each sent along the direction the lens model gives: no part of the renderer is
in it. The distance between the two findings of a corner is the renderer's error and little else.

Root mean square (and largest) distance in pixels, with a graphics card, three samples along a
pixel's side and no noise:

| Lens          | View        | Corners | Found against the model | Found against the reference |
| ------------- | ----------- | ------- | ----------------------- | --------------------------- |
| Ideal pinhole | straight on | 64      | 0.010 (0.024)           | 0.015 (0.027)               |
|               | oblique     | 64      | 0.028 (0.061)           | 0.010 (0.036)               |
|               | in a corner | 60      | 0.018 (0.036)           | 0.006 (0.018)               |
| Distorted     | straight on | 64      | 0.030 (0.053)           | 0.025 (0.057)               |
|               | oblique     | 64      | 0.026 (0.053)           | 0.019 (0.044)               |
|               | in a corner | 64      | 0.021 (0.050)           | 0.011 (0.033)               |
| Fisheye       | straight on | 64      | 0.026 (0.042)           | 0.026 (0.053)               |
|               | oblique     | 64      | 0.040 (0.077)           | 0.021 (0.051)               |
|               | in a corner | 64      | 0.023 (0.043)           | 0.011 (0.030)               |

The test holds every row to 0.08 px (0.16 px at most) against the model and to 0.05 px (0.1 px)
against the reference. In one view four corners fall outside the pinhole's picture. The corners lie
from 3 px to 319 px from the middle of the picture. The mean offset, which is what a picture shifted
against its model would show, is below 0.015 px along either axis in every row. A browser that
draws in software (SwiftShader) gives the same root mean squares to within 0.003 px.

As a check that the test can see what it looks for, the pinhole picture is also held against a
model whose principal point is (0.3, −0.2) px away: the mean offset found is (−0.301, 0.201) px, the
shift to a thousandth of a pixel. And the ideal pinhole is drawn both ways, directly and through
the cube: the corners of the two pictures are 0.006 to 0.025 px apart (rms), and the pictures
differ by 0.2 grey levels on average.

With one sample a pixel the agreement is 0.024 to 0.041 px against the model, and with the sensor's
noise switched on 0.026 to 0.030 px.

### Noise, and running it twice

The noise of a pixel is computed from a hash of the pixel's place and of a key that the seed and
the exposure's number give, in whole numbers, so it is the same on every machine and in every run
with the same seed. Measured in
the browser over the 286 000 pixels of a picture that are in the middle of the range: a standard
deviation of 2.04 grey levels; the same exposure drawn again differs in no pixel; and no pixel is
more than one grey level from what the same arithmetic gives on the processor (`sensorValue`), one
in four being one level away, where the two round a drawn value differently. The mean is 0.14 of a
grey level below the picture without noise, which is rounding too.

The drawing underneath is the graphics card's, and two graphics cards need not round a pixel the
same way. So a run with pictures is **repeatable on one machine, not from one machine to another**:
the same seed in the same browser on the same graphics card gives the same pictures, the same
features and the same poses, bit for bit. A test asserts it: two runs of 2.3 s are compared by a
hash of every picture, by the pose the tracker ends with and by the filter's counters, and a third
with another seed must differ. The measurements of this section were also run twice, in separate
browser processes, and printed the same digits. On another machine the same seed gives a run that
differs as two seeds do: the 4.3 s run of the browser test is off by at most 7.4 mm during its walk
with the graphics card of the test machine, and by 13.7 mm with software rendering. Emulated
features, and everything else in the simulation, are the same everywhere.

### Tracking the head from the pictures

The mixed-reality headset, switched on with the wearer standing in the room; after 1.5 s, in which
the tracker starts, four motions one after another: standing for 10 s; looking around for 8 s, in
six turns of 57° to 143° that take 1 to 1.5 s each; a shake of the head for 8 s (±20° at 1.5 Hz
from side to side, then ±14° at 1.2 Hz up and down); and a walk of 12 s round the room. The same
wearer, sensors and seeds with emulated features and with pictures. Position error of the head
tracker in millimetres, root mean square over the motion (and largest), sampled every 10 ms:

| Features | Seed | Standing       | Looking around | Shake           | Walk            |
| -------- | ---- | -------------- | -------------- | --------------- | --------------- |
| Emulated | 1    | 4.4 (11.7)     | 7.0 (10.5)     | 9.0 (16.0)      | 7.8 (12.2)      |
|          | 2    | 6.3 (16.7)     | 7.6 (11.5)     | 14.2 (19.8)     | 20.8 (28.2)     |
|          | 3    | 7.1 (24.4)     | 6.1 (9.3)      | 7.9 (12.9)      | 16.4 (23.9)     |
|          | 4    | 3.6 (10.2)     | 4.6 (10.6)     | 6.0 (9.7)       | 8.0 (12.1)      |
|          | 5    | 5.4 (15.7)     | 7.8 (12.0)     | 17.3 (25.2)     | 30.3 (38.6)     |
|          | all  | **5.5** (24.4) | **6.7** (12.0) | **11.7** (25.2) | **18.7** (38.6) |
| Pictures | 1    | 3.8 (10.7)     | 3.1 (6.9)      | 3.1 (5.1)       | 4.5 (7.6)       |
|          | 2    | 3.3 (11.6)     | 2.5 (4.6)      | 3.5 (6.5)       | 4.6 (6.3)       |
|          | 3    | 5.8 (22.7)     | 4.5 (7.9)      | 5.7 (7.7)       | 6.9 (10.8)      |
|          | 4    | 3.0 (15.1)     | 2.7 (6.0)      | 2.1 (4.6)       | 6.1 (9.0)       |
|          | 5    | 2.7 (7.3)      | 3.6 (8.0)      | 3.6 (4.9)       | 6.8 (9.3)       |
|          | all  | **3.9** (22.7) | **3.4** (8.0)  | **3.8** (7.7)   | **5.9** (10.8)  |

The largest orientation error over the five seeds is 0.65°, 0.70°, 0.32° and 0.58° with emulated
features and 0.47°, 0.75°, 0.11° and 0.17° with pictures.

The tracker does better on the pictures than on the stand-in for them, because the stand-in is
pessimistic about how exactly a feature is followed (next part). With the emulated features' noise
set to 0.26 px, where it is 0.7 px by default, the same runs give 2.9, 3.5, 6.1 and 10.4 mm: that
accounts for the difference while standing and looking around, and for about two thirds of it in
the shake and the walk. What makes up the rest was not traced; the pictures do give the filter more
to work with, 147 features in a picture against about 120.

### What it follows, and how exactly

Over those five runs, 39.5 s each:

- **147 or 148 features in each picture** on average, of the 150 the tracker aims for, and never
  fewer than 125.
- **Tracks last 21 to 23 frames on average, and half of them three frames or fewer.** A run follows
  8500 to 9300 different points, the longest for 681 frames (22.7 s). The short ones are corners
  that the tracker's own checks drop almost at once, a new corner being found in their place each
  time; the room's long straight edges supply them without end.
- **A sighting is 0.13 to 0.14 px from its point** (median distance), and 0.25 to 0.27 px along one
  axis in the root mean square for the 96 % of sightings that are within 2 px. The simulator
  measures this without help from the tracker: for every track of five frames or more it finds the
  one fixed point of the room that fits the whole track best, with the cameras where they truly
  were, and takes what is left over (`FeatureTruth` in `src/sim/tracking-sensors.ts`).
- **3.6 to 4.3 % of sightings are more than 2 px off**, on 7 to 8 % of the tracks. These are
  features that are not one point of the room: on a straight edge, along which a feature can slide;
  on the outline of one thing in front of another; on the wearer. The parts below show the share
  rising with each of them.
- **No id is used for a second point.** An id is a counter that only goes up. A point that leaves
  the view and comes back gets a new id: the tracker does not recognise places.

The emulated features have Gaussian noise of 0.7 px and no outliers, so they are worse than the
real tracker for most sightings and kinder than it in the tail. The filter is told a standard
deviation for the sightings it is given. For pictures the calibration says 0.3 px
(`IMAGE_FEATURE_PIXEL_NOISE`), and the head tracker does not pass on less than 0.5 px, which leaves
room for the tail. Told 0.25, 0.5 or 0.7 px, the filter's position error over three seeds is 3.9 to
4.8 mm, 3.5 to 5.4 mm and 4.2 to 5.9 mm (rms, the four motions): no difference beyond the scatter
between seeds. Told 1 px it is 5.5 to 6.4 mm.

What the filter does with them, in each run: of some 12 000 features that came up for an update,
6500 to 6700 went into one; 3400 to 3800 had been followed for too short a time to use; for 1300 to
1400 no position could be found, which happens to a feature that slides along an edge and to one
that only one camera sees while the head is still (the two were not counted apart); and 450 to 520
failed the filter's own gate. With emulated features the same run uses 4400 and leaves out fewer
than 200.

Asking the tracker for stronger corners was tried and not adopted. With `minEigenvalue` at 4 and at
16, where it is 1, the sightings more than 2 px off fall from 3.9 % to 2.5 % and 1.4 %, but a
feature is tested against it in every frame and the detector does not know of it, so features are
dropped and found again: tracks shorten from 22 frames to 7 and 3 on average, and the position
error in the shake and the walk rises from 4.3 and 5.4 mm to 5.8 and 7.4 mm, and to 6.3 and 8.2 mm
(three seeds). Choosing corners by that measure when they are detected is the change that might
help, and was not tried.

An early measurement had a quarter of all tracks on one thin bright line: the renderer's shadows
let sunlight through along the joins of walls and ceiling. That was a fault of the picture, not a
feature of rooms, and it was corrected in the renderer (`awayFromJunctions` in
`src/gl/world-renderer.ts`); all figures here are from after it.

### Where the room is plain

A corner detector needs corners. The wearer was turned to six views and left there for eight
seconds, the head never quite still (a slow turn of ±7° and nod of ±5°, a step of 0.3 m to the side
and back), then turned back to the room. Three seeds; position error in millimetres, root mean
square (and largest) over the eight seconds:

| View                    | Features a picture | Off by more than 2 px | Pictures         | Emulated        |
| ----------------------- | ------------------ | --------------------- | ---------------- | --------------- |
| The room ahead          | 148 to 149         | 3 to 4 %              | 3.7 to 4.6 (7)   | 6.6 to 7.1 (12) |
| The floor, 75° down     | 150                | 15 to 16 %            | 2.4 to 7.5 (10)  | 2.1 to 4.0 (7)  |
| The window wall         | 128 to 141         | 14 to 15 %            | 2.4 to 3.9 (7)   | 2.4 to 5.7 (8)  |
| The top of the far wall | 71 to 73           | 17 to 22 %            | 4.3 to 8.0 (17)  | 2.2 to 4.6 (8)  |
| A bare wall from 0.6 m  | 18 to 23           | 28 to 38 %            | 8.0 to 14 (23)   | 43 to 270 (660) |
| The ceiling, 75° up     | 1                  | too few to say        | 350 to 490 (860) | 9 to 23 (49)    |

- **The ceiling is blank.** It is a plain painted surface lit by a lamp with no fitting, and a
  camera pointed at it finds nothing: one feature in a picture on average, often none. The filter
  then has only the inertial sensor, and its position runs away by 0.7 to 0.9 m in eight seconds
  while its orientation stays within 0.34°. The head tracker goes on reporting that it is tracking.
  When the room is back in view it is 47 to 215 mm from where it should be, and stays there:
  odometry has no map to come back to. The emulated features put points on the ceiling that no
  camera could find there, and so hide this.
- **A wall up close is the other way round.** The real tracker holds on to the edge of the window
  and what little else there is; the emulated features, scattered thinly over the room, leave one
  in view at that distance.
- **Straight edges are followed badly.** The fewer real corners in view, the more of the features
  are on edges: the join of wall and ceiling, the window's frame. A fifth to a third of sightings
  are then more than 2 px off, tracks are short (5 or 6 frames at the top of the wall), and the
  position error is two to three times that of the open room. The filter still tracks. (Looking
  down, the sightings that are off are on the wearer: next part.)
- Nothing was added to the room for these measurements. A lived-in room has more on its ceiling
  than this one, a light fitting at least, and less bare wall.

### The wearer in the pictures

The cameras see their wearer. Looking 75° down, the body, both arms and the controllers fill the
lower third of the picture, and 15 to 17 % of sightings are more than 2 px from any fixed point
of the room, against 2 % in the same runs with the wearer not drawn. A hand held up 0.4 m in front
of the face and waved from side to side takes 7 to 8 % of sightings with it (1 to 2 % without).
Features on the body keep their place in the picture when the wearer steps aside, which is how a
point very far away behaves, so the motion check of section 7 has no reason to drop them. How many
of them the filter then uses was not counted. The cost in tracking is small: 2.6 to 3.6 mm rms of position
error against 1.8 to 3.1 mm when looking down, 3.1 to 4.9 mm against 2.0 to 2.5 mm with the hand.
A device would mask its own controllers out of the pictures, since it knows where they are; that is
not done here.

### What it costs

Per exposure, for the two 640 × 480 pictures, on a desktop with an Apple M-series chip in headless
Chrome; with the graphics card, and with Chrome drawing in software (`--disable-gpu`, SwiftShader),
which is what a machine without one does:

| Samples along a pixel's side | Drawing and reading back, graphics card | In software | Finding and following features |
| ---------------------------- | --------------------------------------- | ----------- | ------------------------------ |
| 1                            | 1.2 ms                                  | 18 ms       | 6.8 ms                         |
| 2                            | 2.1 ms                                  | 52 ms       | 6.4 ms                         |
| 3 (default)                  | 3.4 ms                                  | 107 ms      | 6.2 ms                         |
| 4                            | 5.5 ms                                  | 193 ms      | 6.1 ms                         |

(The last column is with the graphics card; beside software rendering it is 6.9 to 7.3 ms.)

Issuing the drawing commands takes under 0.1 ms; the time is spent where the picture is fetched,
which is where the processor waits for the drawing to be done. The pictures are read back through
a buffer on the graphics card (`PIXEL_PACK_BUFFER`): reading the finished target straight into
memory took 7 ms for the same two pictures, and through the buffer 0.6 ms. Reading back later,
after a fence, would let the simulation run on while the graphics card works, but the simulation
would then no longer be a function of its seed alone, so it waits.

When time is driven by a script and nothing waits for a clock, one simulated second of the headset
with its head tracker takes 40 to 55 ms of real time with emulated features. With pictures it takes
0.33 s with the graphics card, six to eight times as long, and in software 0.8 s at one sample a
pixel and 3.5 s at three. Run at the speed of a clock, with a graphics card, the pictures take
about 0.3 s of processor time in every second.

The number of samples is a trade between that cost and how exactly features are followed. Over
three seeds of the course above:

| Samples along a pixel's side | Pixel error, core rms | Median | Position error, the four motions (mm rms) |
| ---------------------------- | --------------------- | ------ | ----------------------------------------- |
| 1                            | 0.34 px               | 0.23   | 7.9, 7.0, 10.0, 11.9                      |
| 2                            | 0.27 px               | 0.16   | 7.9, 5.6, 5.8, 6.8                        |
| 3                            | 0.26 px               | 0.14   | 4.4, 3.5, 4.3, 5.4                        |
| 4                            | 0.25 px               | 0.13   | 3.6, 3.4, 5.4, 7.0                        |

A picture with one sample a pixel is not what a sensor gives, whose pixels gather light over their
whole area: edges move in steps of a pixel, and the tracker follows the steps. Three is the default;
the browser tests use one, to be quick without a graphics card.

### What is missing

- **Motion blur, rolling shutter and exposure control**, with the other things listed under "How a
  picture is made". The shake above reaches 190°/s, which moves the middle of the picture by 30 px
  from one exposure to the next; a sensor that exposes for 4 ms, say, would smear it by 3 to 4 px.
  These pictures stay sharp.
- **Losing track.** With nothing to follow, the head tracker drifts and does not say so.
- **Recognising a place.** A point that comes back into view is a new feature with a new id. To
  give it its old id, the tracker would have to keep the patch of each feature it has let go
  together with where the filter believes the point is, be told where those points should now
  appear (from the filter's own pose), search for each patch near that place with the alignment of
  section 5, and pass the result through the same checks before reviving the id.
- **The wearer's hands are not masked out.**
- **Other lenses.** The headset was run on the ideal pinhole cameras of the device profiles only.
  Pictures through a distorted lens and a fisheye are checked against their models, as above, but
  no head was tracked through them.
- **One machine.** The cost figures are from one desktop, and no picture from a real camera has
  been through any of this.

## What it cannot do

- **Tested on rendered images only.** The numbers of sections 1 to 8 come from rendered views of
  textured planes: anti-aliased, with optional lens blur, noise, gain, offset and vignetting, and
  with no depth edges. The pictures of the headset's own cameras, in the section above, are of a
  furnished room, with depth edges, shadows and the wearer in them. Neither kind has motion blur,
  rolling shutter or reflections, and no image from a real camera has been tried. A patch that
  straddles the edge of a near object is not a flat piece of the world and will not behave like
  one.
- **Global shutter and synchronised cameras are assumed.** All images of one call are taken to be
  from the same instant.
- **The gyroscope's rotation is taken as given.** Its bias is not estimated here; the caller
  integrates the rotation between two frames. An error of 1 mrad in it made no measurable difference
  to the motion check (table in section 7).
- **Without a gyroscope, fast turns lose everything.** A turn of 80 px between frames with no
  rotation given: no feature is kept, and the tracker starts again with new ids in that frame. With
  the rotation: all of the 104 features still in view are followed, to 0.030 px.
- **Without a gyroscope, a moving object that fills the view of a flat scene is not noticed.** The
  eight-point fallback is degenerate when all points lie on one plane or the camera only turns: it
  still removes about 85 % of random wrong matches there, but in the sliding-square test all
  nineteen features on the square were kept.
- **The motion check believes the majority.** With half of the matches wrong it still removed 95 %
  of them but kept only 84 % of the right ones. If something that moves carries more features than
  the room behind it, the room may be what is thrown out.
- **A wrong match along its own epipolar line is invisible** to the motion check and to the stereo
  check, and small errors of a few pixels are caught only two times in three.
- **An anchor assumes a flat patch** and lasts while the patch is seen at between half and twice its
  first size. Each time an anchor is replaced, the feature's reference point moves by its error at
  that moment (a few hundredths of a pixel), so a track that outlives many anchors does wander,
  slowly.
- **Features stay 9 px from the image edge** (half the window plus two), and each camera follows at
  most `maxFeatures`.
- **The detector is not repeatable feature for feature.** After a shift of 1.5 px it selects 58 % of
  the same corners, under noise of 2 grey levels 83 %: where a cell holds several corners of similar
  strength, a small change picks another. Tracking does not depend on finding a feature again, only
  on following it.
- **Stereo matching needs a distinctive neighbourhood.** Where a pattern repeats along the epipolar
  line and both places fit equally well, the feature is left unmatched.

## Where this differs from the papers

- **FAST**: every pixel is tested directly (two quick rejections, then a 16-bit mask) instead of
  with the learned decision tree; the score is the largest passing threshold, not a sum of absolute
  differences.
- **Corner selection**: the strongest corner of each grid cell, with cells searched emptiest first
  and the search stopped early, rather than the strongest corners of the whole image.
- **Lucas–Kanade**: the inverse (template-gradient) form with gradients computed per patch rather
  than per image; brightness gain and offset projected out; a looser stopping rule on the coarse
  levels; the backward pass of the forward-backward check starts from the known answer at the two
  finest levels only.
- **Forward-backward**: by default applied only to results that their anchor did not confirm.
- **Anchors**: Shi & Tomasi's affine comparison is used to correct the position, not only to reject
  features; interpolation blur is compensated and a sharpness difference projected out; the 2×2
  part of the update is damped; the contrast found is carried from frame to frame.
- **Two-point RANSAC**: the idea is Troiani et al.'s, the formulation (epipolar-plane normals, the
  cross product of two of them, the depth-sign test, the rules for a head that only turned and for
  a majority) is this project's.
- **Eight-point**: used only to separate right from wrong matches, so the matrix is not forced to be
  a true essential matrix and no motion is extracted from it.
- **Stereo**: a correlation search along the epipolar curve at the coarsest level followed by
  Lucas–Kanade, rather than Lucas–Kanade from one guessed depth; the second camera's feature is then
  placed by the first camera's anchor.

## Reproducing the numbers

```sh
npx vitest run src/tracking/image
```

runs the module's 156 tests in about 20 seconds; they assert everything stated in sections 1 to 8
with some margin. To see the measured figures, set `const LOG = true` at the top of `lk.test.ts`,
`anchor.test.ts`, `ransac.test.ts`, `stereo.test.ts` or `feature-tracker.test.ts` and add
`--silent=false`. The test images come from `src/tracking/image/testing/`: a procedural texture, a
pinhole and a fisheye camera, and a renderer of textured planes that also gives the true position of
every pixel in any other view.

The section on the headset's own cameras needs a browser:

```sh
npm run test:browser -- tracking-cameras
```

runs `cli/tracking-cameras.browser.ts` in headless Chrome: that a picture agrees with its lens model
(seven of the table's nine rows, the control and the two ways of drawing), the sensor's noise, a
headset that tracks its head from the pictures through a turn of 69° and a walk of one metre
(position within 30 mm, orientation within 1.5°, more than 120 features a picture, no id used
twice), the same seed giving the same run, and a WebXR page on a headset opened with
`features: 'images'`. It takes 8 s with a graphics card and 15 s with
`UNWORN_CHROME_ARGS="--disable-gpu"` in front, which makes Chrome draw in software.

```sh
UNWORN_CAMERA_REPORT=1 npm run test:browser -- tracking-cameras --silent=false
UNWORN_CAMERA_REPORT=measurements npm run test:browser -- tracking-cameras --silent=false
```

The first prints what those tests measured, and checks the table's other two rows. The second also
runs every measurement quoted in that section and prints it, which takes a quarter of an hour with
a graphics card; add `-t "exposure costs"` for the cost table alone, which is the part to repeat in
software. With `UNWORN_CAMERA_PICTURES=<directory>` the pictures that were looked at are saved,
with the corners or the features found in them marked.

## References

- P. J. Burt and E. H. Adelson, "The Laplacian pyramid as a compact image code", IEEE Transactions
  on Communications 31(4), 1983.
- B. D. Lucas and T. Kanade, "An iterative image registration technique with an application to
  stereo vision", IJCAI 1981.
- J.-Y. Bouguet, "Pyramidal implementation of the Lucas Kanade feature tracker: description of the
  algorithm", Intel Corporation, 2000.
- G. D. Hager and P. N. Belhumeur, "Efficient region tracking with parametric models of geometry
  and illumination", IEEE Transactions on Pattern Analysis and Machine Intelligence 20(10), 1998.
- S. Baker and I. Matthews, "Lucas-Kanade 20 years on: a unifying framework", International Journal
  of Computer Vision 56(3), 2004.
- J. Shi and C. Tomasi, "Good features to track", CVPR 1994.
- E. Rosten and T. Drummond, "Machine learning for high-speed corner detection", ECCV 2006.
- Z. Kalal, K. Mikolajczyk and J. Matas, "Forward-backward error: automatic detection of tracking
  failures", ICPR 2010.
- M. A. Fischler and R. C. Bolles, "Random sample consensus: a paradigm for model fitting with
  applications to image analysis and automated cartography", Communications of the ACM 24(6), 1981.
- H. C. Longuet-Higgins, "A computer algorithm for reconstructing a scene from two projections",
  Nature 293, 1981.
- C. Troiani, A. Martinelli, C. Laugier and D. Scaramuzza, "2-point-based outlier rejection for
  camera-IMU systems with applications to micro aerial vehicles", ICRA 2014.
