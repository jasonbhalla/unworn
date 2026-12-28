# Visual-inertial odometry

How the headset knows where it is.

The tracker in `src/tracking/vio/` takes the two things a headset measures about its own motion,
inertial samples (gyroscope and accelerometer) and features followed through the images of its
cameras, and turns them into the pose of the head: position and orientation, several hundred
times a second, with an honest statement of how uncertain they are. It is a Multi-State Constraint
Kalman Filter (MSCKF), the family of estimators that inside-out headset tracking grew from. This
page explains it for an engineer who has not built one, states every equation as implemented, and
reports what was measured.

```ts
import { Vio } from './src/tracking/vio/index.js';
import { CONSUMER_MEMS_IMU } from './src/sim/imu.js';

const vio = new Vio({ cameras, imuNoise: CONSUMER_MEMS_IMU, pixelNoise: 1 });

vio.addImu(sample); // every inertial sample, in time order
vio.addFeatureFrame(frame); // every frame of tracked features, whenever it is ready

if (vio.initialized) {
  const now = vio.state(); // pose, velocity, biases at the newest IMU sample
  const soon = vio.predict(displayTimeNs); // extrapolated to when the display lights
  const P = vio.poseCovariance(); // 6×6: rotation, then position
}
```

Frames, units and names follow [conventions.md](conventions.md): metres, radians, +Y up, −Z
forward, quaternions `[x, y, z, w]`, poses named `aFromB`, time in integer nanoseconds.

## The idea

An inertial sensor measures how fast the head turns and how hard it is pushed. Integrate the first
and you have orientation; integrate the second twice and you have position. This is fast and has
no delay, but it drifts: a constant error of 0.05 m/s² in the accelerometer, small for a consumer
part, becomes 2.5 centimetres after one second and 2.5 metres after ten.

A camera does not drift. A corner of a picture frame seen from two places constrains how the head
moved between them. But cameras are slow (30 frames a second), late (finding features takes
time), and blind when the image blurs or the wall is blank.

The filter combines them. Between camera frames it integrates the inertial samples and lets its
uncertainty grow. At each frame it uses the features to pull the estimate back, and in doing so
learns the sensor's biases, which makes the next stretch of integration better.

The obvious way to use a feature is to add its 3D position to the list of things being estimated.
The cost of a Kalman filter grows with the cube of that list, and a headset sees hundreds of
features. The MSCKF's idea is to keep no features at all. It remembers instead the last dozen
poses of the head. When a feature has been seen from several of those poses, it is triangulated on
the spot, and the feature's own position is then eliminated algebraically from its measurement
equations. What remains is a constraint between the poses that saw it. The cost is linear in the
number of features.

## What is estimated

The tracker's frame is `local`: gravity-aligned (+Y up), with its origin where the IMU was when
tracking started and its heading the heading of the headset at that moment.

| Symbol     | Meaning                                           | Size |
| ---------- | ------------------------------------------------- | ---- |
| `q`, `R`   | orientation of the IMU, `localFromImu`            | 3    |
| `p`        | position of the IMU in `local`                    | 3    |
| `v`        | velocity of the IMU in `local`                    | 3    |
| `bg`       | gyroscope bias                                    | 3    |
| `ba`       | accelerometer bias                                | 3    |
| `q_j, p_j` | the IMU pose at the time of each of N past frames | 6 N  |

The covariance is that of the error state `[δθ, δp, δv, δbg, δba, δθ_1, δp_1, …]`, 15 + 6N
numbers (87 with the default window of 12). Errors are true minus estimated, except orientation,
whose error is a small rotation vector applied on the left, in the local frame:

    R_true = exp(δθ) R_estimated

With this choice a heading error is always the Y component of `δθ`, whatever way the headset is
facing, and the Jacobians below depend on the orientation estimate much less than with the more
common error in the IMU's own frame. That matters for consistency (below). `poseCovariance()`
returns the 6×6 block for `[δθ, δp]`, propagated to the newest IMU sample.

## Starting up

`StaticInitializer` waits for half a second in which the headset is at rest. Then:

- The mean accelerometer reading points up, which gives roll and pitch. Heading cannot be
  measured by these sensors, so it is set to zero; position is set to zero. These four numbers
  define `local`, and their initial variance is nominal (10⁻⁸).
- The mean gyroscope reading is the gyroscope bias.
- The accelerometer bias is left at zero with a prior (`accelBiasSigma`, 0.1 m/s² by default). At
  rest a bias cannot be told apart from a tilt: a bias `δba` tilts the first estimate by
  `δθ = e_y × (R δba) / g`. The initial covariance contains exactly this cross-correlation, so
  that when motion later reveals the bias, the filter corrects the tilt with it.

"At rest" means: the scatter of the samples beyond what sensor noise explains, the change of
their mean between the two halves of the window, the mean rate, and the difference between the
mean specific force and gravity are all under limits (`VioInitOptions`). The limits pass the sway
of a person standing or sitting still and refuse walking, turning and nodding;
`diagnostics().initFailure` says which test failed. There is no initialisation from motion: a
headset that is never still does not start.

## Between frames: inertial propagation

With `ω_m`, `a_m` the measured rate and specific force and `g = (0, −9.80665, 0)`:

    R' = R [ω_m − bg]×        v' = R (a_m − ba) + g        p' = v        bg' = 0        ba' = 0

The mean is integrated with fourth-order Runge–Kutta, taking the measurements to vary linearly
between consecutive samples. With a noise-free IMU this reproduces the test trajectory (7.2 m
of path, rotation up to 194°/s) over ten seconds to 0.13 mm at 500 Hz, 0.03 mm at 1000 Hz and
0.008 mm at 2000 Hz: second order in the sample period, the order of the linear interpolation.

The error state obeys

    δθ' = −R δbg − R n_g
    δv' = −[R (a_m − ba)]× δθ − R δba − R n_a
    δp' = δv
    δbg' = n_wg        δba' = n_wa

For one step from `t₀` to `t₁ = t₀ + Δt` the transition matrix Φ is the identity plus these
blocks (`R̄ = ½(R₀ + R₁)`):

    Φ_θ,bg = −Δt R̄                      Φ_v,ba = −Δt R̄              Φ_p,v = Δt I
    Φ_v,θ  = −[v₁ − v₀ − g Δt]×          Φ_p,θ  = −[p₁ − p₀ − v₀ Δt − ½ g Δt²]×
    Φ_p,ba = −Δt² (2R₀ + R₁) / 6
    Φ_v,bg = [v₁ − v₀ − g Δt]× (2R₀ + R₁) Δt / 6        Φ_p,bg = [v₁ − v₀ − g Δt]× R̄ Δt² / 6

`Φ_v,θ` and `Φ_p,θ` are exact: `v₁ − v₀ − g Δt` is the integral of `R a` over the step, whatever
the motion. The bias blocks hold the specific force constant within the step. Against central
differences of the integrator, Φ agrees to 10⁻⁸ over one step and to 2·10⁻⁶ over half a second of
fast motion.

The process noise `Q` of a step is the integral of the continuous noise through Φ, in closed form,
with `R` and the specific force held constant across the step; it has every cross term (for
example `Q_θθ = (σ_g² Δt + σ_wg² Δt³/3) I` and `Q_θv = (σ_g² Δt/2 + σ_wg² Δt³/8) [Δv]×`). Steps
compose as `Φ ← Φ_step Φ`, `Q ← Φ_step Q Φ_stepᵀ + Q_step`, so a frame interval is applied to the
covariance once, as `P ← Φ P Φᵀ + Q`, however many IMU samples it spans. A Monte Carlo test
(3000 simulated sensors, 0.3 s) checks that the predicted covariance matches the scatter.

## At each camera frame

### 1. Clone the pose

The IMU pose at the frame's time is appended to the window. Its error is, at that moment, a copy
of the IMU pose error, so the covariance is extended by duplicating rows and columns.

### 2. File the observations

A `FeatureFrame` lists `(id, camera, u, v)`: feature `id` was seen at pixel `(u, v)` in that
camera. The same id in two cameras is a stereo match; the same id in later frames is the same
physical point. Each pixel is converted to normalised image coordinates through the camera model
(`x = X/−Z` right, `y = −Y/−Z` down, for a point `(X, Y, Z)` in the camera frame), so the filter
works with any lens, and is stored in its feature's track. Observations more than `maxViewAngle`
(80°) off the optical axis are dropped, since the normalised plane is singular at 90°.

Pixel noise is isotropic in the image, not on the normalised plane. Each observation therefore
carries a 2×2 whitening matrix `W = (1/σ_px) ∂pixel/∂(x, y)`, from the camera's own projection
Jacobian at the measured point; `W` times a residual on the normalised plane has unit covariance.

### 3. Choose the tracks to use

A track is used once, with every observation it has in the window, and then forgotten (if the
feature is still in view, a new track starts). Tracks are used when

- the feature was not seen in this frame: the track has ended;
- the oldest pose in the window is about to be removed, for tracks that include it;
- fewer than `minFeaturesPerUpdate` (2) tracks are due for those reasons: the longest live tracks
  make up the number, so that the filter is corrected at every frame even when nothing leaves
  view. A live track that cannot be triangulated yet is left alone to gather more baseline. The
  number is kept small on purpose: a track used early is a track used over a short baseline, and
  measured drift grows with it.

At most `maxFeaturesPerUpdate` (40) tracks go into one update, longest first.

### 4. Triangulate

For each chosen track the feature's position is found from its observations and the poses in
the window, in two stages: the point closest to all the rays (a 3×3 linear solve), then
Levenberg–Marquardt on the whitened reprojection error, parametrised by inverse depth in the
first camera that saw it: the point is `(α, β, −1)/ρ` in that camera's frame. In those variables
the projection into every other camera is `R (α, β, −1)ᵀ + ρ t`, nearly linear even when depth
is poorly known. A track is refused if its rays spread by less than `minParallax` (0.2°), if the
point is behind a camera or outside the depth limits, or if the inverse depth is uncertain by
more than `maxRelativeDepthSigma` (25 %).

### 5. Linearise

For an observation by camera `c` from clone `j`, with `(R_c, p_c)` the camera's pose in the IMU
frame and `f` the feature, the point in the camera frame is

    X = R_cᵀ (R_jᵀ (f − p_j) − p_c)

and the whitened residual is `r = W (z − ẑ(X))`. With `D = ∂ẑ/∂X` and `G = W D R_cᵀ R_jᵀ`:

    ∂r/∂f = G        ∂r/∂δp_j = −G        ∂r/∂δθ_j = G [f − p_j]×

For the whole track: `r = H_x δx + H_f δf + noise`, where `H_x` has one 2×6 block per
observation and `H_f` is `2M × 3` for `M` observations. A test compares each block with central
differences of the measurement model (agreement to 10⁻⁷ relative).

### 6. Eliminate the feature

`δf` is the error of a triangulation made with the very poses being corrected, so it is
correlated with `δx` and cannot be treated as noise. The MSCKF removes it: with `A` a basis of the
left null space of `H_f` (`Aᵀ H_f = 0`, `2M − 3` columns),

    Aᵀ r = Aᵀ H_x δx + noise

still has unit noise and no longer mentions the feature. `A` is never formed here. With `Q₁` an
orthonormal basis of the range of `H_f` (three columns, by Gram–Schmidt), `A Aᵀ = I − Q₁ Q₁ᵀ`.

### 7. Gate

Before a feature is used, its projected residual is tested against what the filter expects:
`γ = (Aᵀr)ᵀ (Aᵀ(H_x P H_xᵀ + I)A)⁻¹ (Aᵀr)` should be a chi-square variable with `2M − 3` degrees of
freedom. It is computed without `A` from the identity

    γ = rᵀC⁻¹r − (H_fᵀC⁻¹r)ᵀ (H_fᵀC⁻¹H_f)⁻¹ (H_fᵀC⁻¹r),        C = H_x P H_xᵀ + I

and compared with the 95 % quantile. A feature that fails loses its worst observation and is
tried again, up to twice (one bad match should not cost a long track); then it is rejected. This
is what removes mismatches and points on moving things.

### 8. Stack and compress

The projected equations of all features are stacked into one system `r_o = H_o δx + noise`. With
40 features and a dozen poses that is around a thousand rows on 72 unknowns. The Kalman update
needs only `H_oᵀH_o` and `H_oᵀr_o`, so these are what is accumulated, feature by feature:

    Λ += H_xᵀ (I − Q₁Q₁ᵀ) H_x        b += H_xᵀ (I − Q₁Q₁ᵀ) r

`H_xᵀH_x` is block diagonal and the projection is a rank-three correction, so the tall matrix
`H_o` never exists. The paper compresses `H_o` by a QR factorisation, `H_o = Q [T; 0]`, and
updates with the triangular `T` and residual `Qᵀr_o`. `T` is also the Cholesky factor of `Λ`, and
that is how it is obtained here: `Λ = W Wᵀ` by Cholesky with diagonal pivoting (pivoting because
`Λ` is rank deficient: the constraints say nothing about a common shift or turn of all the poses),
and `r_c` from `W r_c = b`. The compressed measurement is `r_c = [0 Wᵀ] δx + noise` with as many
rows as `Λ` has rank. Forming `Λ` squares the condition number, which a QR would not; the
whitened Jacobians here are well scaled, and a test checks the whole update against a textbook
reference (dense Jacobians by numerical differentiation, null spaces by Householder QR, every row
stacked, the plain Kalman formulas): the corrections agree to 10⁻⁵ and the covariances to 10⁻⁶,
relative.

### 9. Update

With `H = [0 Wᵀ]`: `S = H P Hᵀ + I = L Lᵀ`, `K = P Hᵀ S⁻¹`, `δx = K r_c`, and the covariance in
Joseph form, `P ← (I − K H) P (I − K H)ᵀ + K Kᵀ`, kept exactly symmetric. The correction is
applied to the IMU state and to every clone (`R ← exp(δθ) R`, the rest by addition). An update
that would leave a variance non-positive or not finite is discarded.

Right after a frame, the covariance is singular by construction: the newest clone is an exact
copy of the IMU pose. It is positive semi-definite, and positive definite on everything else.

### 10. Retire a pose

The window keeps the newest `recentFrames` (4) poses whatever happens. The pose that has just
left that group stays only as a keyframe: if the head has moved 5 cm or turned 5° since the
keyframe before it, or 0.3 s have passed. Otherwise it is removed, and tracks lose the
observation made from it. When there are more than `windowSize` (12) poses, the oldest keyframe
goes, after the tracks that include it have been used (step 3). Removing a pose from a Gaussian
is exact: its rows and columns are deleted.

The effect is that the window spans a fixed amount of motion, not a fixed amount of time. A head
moving at walking pace keeps roughly every second or third frame; a head at rest keeps a keyframe every third of a
second, so its window reaches back about two and a half seconds and tracks are compared across
that span instead of across 0.4 s. `recentFrames = windowSize − 1` gives the classic sliding window of the paper.

## Consistency: what the filter must not learn

Nothing a camera and an IMU measure depends on where the origin is or which way is north: move
the whole scene and the trajectory, or turn them together about the vertical, and every
measurement is unchanged. The estimator can therefore never reduce its uncertainty about absolute
position and heading. A standard extended Kalman filter does anyway. Each Jacobian is evaluated
at the best estimate of the moment, the estimates change between one use and the next, and the
small mismatch makes the linearised system look as if heading were observable. The filter gains
confidence it has no right to, and its heading and position errors grow beyond what it reports
(Huang, Mourikis and Roumeliotis 2010; Li and Mourikis 2013).

The remedy used here is first-estimate Jacobians. Wherever a Jacobian depends on a state that
appears in more than one linearisation, the first estimate of that state is used every time:

- The lever arm `[f − p_j]×` in `∂r/∂δθ_j` uses the clone's position as it was when cloned, before
  any update. (The residual itself uses the current estimates.)
- The first propagation step after an update uses, for `v₀` and `p₀` in `Φ_v,θ` and `Φ_p,θ`, the
  values before that update.

With the rotation error defined in the local frame, these are the only places where the unobservable
directions meet an estimate, and with the two rules the turn-about-gravity direction
`[e_y; e_y × p; e_y × v; 0; 0; e_y; e_y × p_1; …]` is in the null space of every measurement
Jacobian and is carried to itself by every Φ, exactly. Tests check both (to 10⁻¹²).

**Measured.** Just after initialisation the filter is told that its heading is unknown to one
radian (57.3°), and then tracks for 12 seconds. Features cannot say which way is north, so the
heading uncertainty must still be 57.3° at the end. With first-estimate Jacobians it reads
57.296° and the heading has not moved (error 0.19°). With `firstEstimateJacobians: false` the
filter reports 1.7°: it believes it has learned its heading from features to within a thirtieth
of what it was told, and has turned its estimate by 21° on the strength of it. With
first-estimate Jacobians the injected uncertainty changes nothing else: the run drifts by less
than 0.5 % of its path, as it does without the injection.

In ordinary operation the heading variance at start is nominal and the effect is far smaller.
Over six one-minute runs in this small room the two settings are indistinguishable: NEES 1.61
(position) and 2.34 (orientation) with first-estimate Jacobians, 1.62 and 2.35 without, and a
reported heading sigma of 0.351° against 0.350°. Corrections to clone positions are fractions of
a millimetre here, so the mismatch between linearisation points is small; it grows with the size
of the corrections and the length of the run.

**Consistency in ordinary operation** is measured by the normalised estimation error squared
(NEES): the squared error divided by the reported covariance, which averages 3 for a
three-dimensional quantity if the covariance is right, and more if the filter is overconfident.
Over 24 seeds of 20 s the tracker's NEES averages 2.94 for position and 3.29 for orientation
(expected 3), and 1.13 for heading alone (expected 1); over 20 seeds of 60 s, 2.81, 3.30 and
1.19. In this simulation, the reported covariance can be believed.

## Time: frames arrive late

The filter can only use a frame at the instant the frame was exposed, and frames arrive after
that. So:

- Every IMU sample newer than the filter's state is kept in a ring buffer.
- When a frame arrives, the filter integrates the buffered samples up to the frame's time
  (interpolating the last one), clones, updates, and is then "at" that frame.
- The estimate for now, `state()`, is the filter's state integrated forward through the samples
  that arrived since. Each new IMU sample advances it by one Runge–Kutta step; after each frame it
  is recomputed from the corrected state. `poseCovariance()` is propagated the same way, on
  demand.
- `predict(tNs)` extrapolates from the newest sample with the angular velocity (in the headset's
  frame) and the acceleration (in `local`) held constant: `q ⊗ exp(ω Δt)`,
  `p + v Δt + ½ a Δt²`. It goes at most `maxPrediction` (0.1 s) either way and returns the time
  it actually predicted for.
- A frame whose time is ahead of the newest IMU sample waits until the IMU stream reaches it
  (`status: 'deferred'`). A frame not newer than the filter's state is refused (`'stale'`). If no
  frame arrives for half a second, the filter moves on by inertial data alone, staying
  `maxFrameDelay` (0.25 s) behind the present, so that a frame later than that is lost.
- IMU samples that are not newer than the last one, or not finite, are dropped and counted.

## Measured

Everything here is simulation (`src/tracking/vio/testing/`): an analytic head trajectory with
exact derivatives, one second at rest and then wandering over ±1.5 m at 0.76 m/s on average
(peak 1.8 m/s) while looking around, with a four-second burst of fast side-to-side turning (peak 200°/s) in the long
sequences; 1200 landmarks on the walls, floor and ceiling of a 5 × 4 × 2.6 m room; a stereo pair
of 640 × 480, 90° pinhole cameras 10 cm apart; an IMU at 1000 Hz with the `CONSUMER_MEMS_IMU`
noise model and switch-on biases of 0.07 m/s² and 0.3°/s; frames at 30 Hz delivered 20 ms late,
about 150 features per camera with 1 px of Gaussian noise. The image front end is emulated: a
landmark keeps its id while it stays in view and gets a new one when it returns, so there is no
loop closure. Real images, real feature tracking, rolling shutter, calibration error and
time-offset error are not in these numbers. Errors are measured after aligning `local` to the
world once, at start, by a translation and a turn about the vertical.

| Sequence (stereo unless said)                     | Path   | Final position error                      | Final orientation / tilt          |
| ------------------------------------------------- | ------ | ----------------------------------------- | --------------------------------- |
| 60 s, seed 1                                      | 44.3 m | 5.4 mm (0.012 % of path)                  | 0.119° / 0.016°                   |
| 60 s, 20 other seeds: rms (worst)                 | 44 m   | 17.7 mm (32.0 mm); 0.036 % mean (0.073 %) | 0.372° (0.605°) / 0.034° (0.061°) |
| 30 s, IMU at 500 Hz                               | 22.0 m | 8.2 mm (0.037 %)                          | 0.108° / 0.016°                   |
| 30 s, 0.5 px noise                                | 22.5 m | 3.3 mm (0.015 %)                          | 0.088° / 0.028°                   |
| 20 s, one camera                                  | 14.2 m | 5.3 mm (0.037 %)                          | 0.130° / 0.021°                   |
| 20 s, four 130° fisheye cameras, 80 features each | 14.2 m | 6.8 mm (0.048 %)                          | 0.033° / 0.027°                   |
| 20 s at rest, 3 seeds (rms)                       | 0      | 5.3 mm                                    | heading 0.06° / tilt 0.36°        |
| 20 s swaying a few centimetres, 3 seeds (rms)     | —      | 6.5 mm                                    | heading 0.14° / tilt 0.17°        |

The orientation error is almost all heading, which nothing can correct; tilt, which gravity
corrects, stays below a tenth of a degree. During the first two or three seconds of motion the
tilt error is larger (up to 0.7° in these runs) while the accelerometer bias is being separated
from tilt; the reported uncertainty covers it. After 30 s the bias estimates are within
3·10⁻⁴ rad/s (gyroscope) and 0.002 m/s² (accelerometer) of the truth. At rest the tilt error
stays at what the accelerometer bias made it at start, since nothing then distinguishes the two.

Robustness, each on an 18 s sequence, with the estimate and every variance checked finite and
positive after every frame:

| Disturbance                                    | What happens                                                                                                       |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| No frames at all for 2 s                       | Position sigma 6.7 → 35.5 mm, error 10.0 → 24.9 mm; velocity error 0.020 → 0.005 m/s 3 s later; final error 8.3 mm |
| Every feature lost for 1.5 s (empty frames)    | Position sigma 9.5 → 17.5 mm; final error 11.4 mm, 0.18°                                                           |
| One camera of the pair dark for 5 s            | Error 5.0 → 8.0 mm across the outage; final error 7.9 mm, 0.07°                                                    |
| 30 % of observations mismatched for 4 s        | Final error 14.7 mm, 0.23° (clean run: 8.1 mm, 0.18°); worst on the way 35.5 mm                                    |
| Duplicate, out-of-order and non-finite samples | Dropped and counted; the estimate is bit-for-bit that of the clean run                                             |
| Frames 0, 20, 50, 100 ms late                  | Final error 14.8, 14.8, 14.8, 15.1 mm                                                                              |

Prediction (rms error of the predicted pose against the truth at the predicted time, including
the fast-turning burst): 5.37 mm / 0.110° for now, 5.39 mm / 0.118° for 22 ms ahead, 5.43 mm /
0.252° for 50 ms ahead.

Speed, in Node on one core of an Apple M-series desktop (measured inside the test suite, with
other tests running beside it): 1.4 ms per frame on average for a stereo frame of 300 observations
with a window of 12 poses (99th percentile 3.3 ms, worst 3.4 ms); 0.1 µs to advance the present
pose by one IMU sample; 1.0 µs for one step of covariance propagation, which the filter does in
bulk when a frame arrives (about 33 steps a frame at 1000 Hz). Nothing is allocated per IMU
sample. Per frame, the tracker allocates small objects only: the report, the new clone and new
feature tracks.

Run `UNWORN_VIO_REPORT=1 npx vitest run src/tracking/vio --silent=false` to print these numbers
on your machine; add `UNWORN_VIO_LONG=1` for the long runs. The same seed gives the same result
bit for bit.

## Limits

- **One camera needs motion.** A single camera gets depth only from parallax. With the head at
  rest no feature can be triangulated, nothing corrects the inertial integration, and the
  position estimate runs away (measured: 23 m after 30 s, with a reported sigma far larger still). With only the sway of a person standing, features
  triangulate poorly and the filter becomes overconfident (measured over 4 seeds of 30 s: 70 mm
  position error, NEES 10.6 for position and 5.1 for orientation where 3 is honest). Two cameras with
  overlapping views do not have this problem. Features too far or too still to triangulate are
  not used at all, although they could still correct rotation.
- **Odometry, not a map.** Nothing is remembered once it leaves the window. Position and heading
  drift without bound, slowly; coming back to the same place does not correct them. At rest the
  estimate random-walks (table above) where a tracker that kept landmarks in its state would hold
  still.
- **It starts only from rest**, and assumes the accelerometer bias is within its prior.
- **Calibration is taken as given**: camera intrinsics, camera-to-IMU poses and the time offset
  between camera and IMU are not estimated. Global shutter is assumed.
- **A gap in the IMU stream** is integrated across as if the readings changed linearly; the
  uncertainty does not account for what happened in between.
- **Wide lenses**: observations more than 80° off-axis are ignored.

## Where this differs from the papers

- Rotation error on the left, in the local frame, with first-estimate Jacobians, as in Li and
  Mourikis (2013); the 2007 paper uses the error in the IMU frame and no consistency fix.
- Hamilton quaternions and `localFromImu` poses instead of the JPL convention; +Y up.
- Several cameras: clones are IMU poses and each observation goes through its camera's fixed
  extrinsics; the 2007 paper clones the pose of a single camera.
- Residuals on the normalised image plane, whitened by the camera model's pixel Jacobian, so that
  any lens model can be used; the papers assume a calibrated perspective camera with isotropic
  noise on the normalised plane.
- Compression by pivoted Cholesky of the accumulated normal matrix instead of QR of the stacked
  Jacobian (step 8); the null-space projection is applied as `I − Q₁Q₁ᵀ` instead of forming a
  null-space basis by Givens rotations.
- The chi-square gate is evaluated through an equivalent identity that avoids the projected
  Jacobian, uses a Wilson–Hilferty approximation of the quantile above two degrees of freedom
  (within 0.6 %), and retries after removing the worst observation.
- Keyframes, the time-based keyframe rule and the minimum number of features per update (steps 3
  and 10) are additions. The paper removes a third of the poses, evenly spaced, when the window
  is full.
- Propagation: Runge–Kutta on the mean with linearly interpolated measurements; Φ and Q in the
  closed forms above, with the specific force held constant within a step for the bias blocks and
  for Q.
- Triangulation follows the paper's inverse-depth Gauss–Newton, with Levenberg–Marquardt damping
  added and explicit acceptance tests (parallax, depth range, inverse-depth uncertainty).

## The parts

| File                                         | What it holds                                                                 |
| -------------------------------------------- | ----------------------------------------------------------------------------- |
| `vio.ts`                                     | `Vio`: the public class; buffering, late frames, the present pose, prediction |
| `msckf.ts`                                   | `Msckf`: the filter; cloning, tracks, Jacobians, gating, update, the window   |
| `imu-propagation.ts`                         | `integrateImu`, `ImuPropagator`: the mean, Φ and Q                            |
| `triangulation.ts`                           | `Triangulator`                                                                |
| `initializer.ts`                             | `StaticInitializer`                                                           |
| `dense.ts`, `chi-square.ts`, `imu-buffer.ts` | in-place factorisations, the gate's quantile, the IMU ring buffer             |
| `types.ts`, `config.ts`                      | configuration, outputs, diagnostics, defaults                                 |
| `testing/`                                   | the simulated room, trajectory, sensors and scoring used by the tests         |

`src/sim/imu.ts` and `src/sim/camera-model.ts` hold the simulated IMU and the pinhole and fisheye
camera models.

## References

- A. I. Mourikis and S. I. Roumeliotis, "A multi-state constraint Kalman filter for vision-aided
  inertial navigation", IEEE International Conference on Robotics and Automation, 2007.
- M. Li and A. I. Mourikis, "High-precision, consistent EKF-based visual-inertial odometry",
  International Journal of Robotics Research 32(6), 2013.
- G. P. Huang, A. I. Mourikis and S. I. Roumeliotis, "Observability-based rules for designing
  consistent EKF SLAM estimators", International Journal of Robotics Research 29(5), 2010.
- N. Trawny and S. I. Roumeliotis, "Indirect Kalman filter for 3D attitude estimation",
  University of Minnesota, Technical Report 2005-002, 2005.
- J. Civera, A. J. Davison and J. M. M. Montiel, "Inverse depth parametrization for monocular
  SLAM", IEEE Transactions on Robotics 24(5), 2008.
- J. Kannala and S. S. Brandt, "A generic camera model and calibration method for conventional,
  wide-angle, and fish-eye lenses", IEEE Transactions on Pattern Analysis and Machine
  Intelligence 28(8), 2006.
- D. C. Brown, "Decentering distortion of lenses", Photogrammetric Engineering 32(3), 1966.
- IEEE Std 952-1997, "IEEE standard specification format guide and test procedure for single-axis
  interferometric fiber optic gyros" (Annex C: the noise terms and Allan variance).
