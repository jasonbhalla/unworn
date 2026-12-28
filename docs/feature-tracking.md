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
was measured with and without it, and lists what it cannot do.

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

## What it cannot do

- **Tested on synthetic images only.** Every number on this page comes from rendered views of
  textured planes: anti-aliased, with optional lens blur, noise, gain, offset and vignetting. There
  is no motion blur, no rolling shutter, no reflections, and no depth edges in those images. A
  patch that straddles the edge of a near object is not a flat piece of the world and will not
  behave like one.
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

runs the module's 146 tests in under 20 seconds; they assert everything stated above with some
margin. To see the measured figures, set `const LOG = true` at the top of `lk.test.ts`,
`anchor.test.ts`, `ransac.test.ts`, `stereo.test.ts` or `feature-tracker.test.ts` and add
`--silent=false`. The test images come from `src/tracking/image/testing/`: a procedural texture, a
pinhole and a fisheye camera, and a renderer of textured planes that also gives the true position of
every pixel in any other view.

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
