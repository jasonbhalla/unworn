# Conventions

Every part of Unworn uses the same conventions. A stage that needs a different one (for example a
paper's notation) converts at its boundary and says so.

## Coordinates and units

- Right-handed frames. **+Y is up, −Z is forward, +X is right**: the convention of WebXR and
  OpenGL. This holds for the world, the head, each eye, each tracking camera and each hand joint.
- Metres, radians, seconds. Gravity is 9.80665 m/s² along −Y of the world.
- Angles of the head are yaw (about +Y, positive to the left), pitch (about +X, positive up) and
  roll (about +Z), applied in that order.

## Rotations and poses

- Quaternions are stored `[x, y, z, w]` and follow Hamilton's convention: `rotate(q, v)` is
  `q v q*`, and `mul(a, b)` applies `b` first.
- A pose named **`aFromB`** maps a point expressed in frame `b` to frame `a`:
  `p_a = rotate(aFromB.q, p_b) + aFromB.p`. Its position is the origin of `b` seen from `a`.
  Poses chain by matching the inner names: `compose(worldFromHead, headFromCamera)` is
  `worldFromCamera`.
- 3×3 matrices are row-major and are used for mathematics. 4×4 matrices are column-major and are
  used only to talk to the GPU.

## Frames

| Frame    | Origin                                              | Notes                                                              |
| -------- | --------------------------------------------------- | ------------------------------------------------------------------ |
| `world`  | A fixed point on the floor of the simulated room    | The truth. Only the simulator may read it.                         |
| `head`   | Midway between the wearer's eyes                    | Rigidly attached to the device.                                    |
| `eye`    | Centre of an eye's pupil                            | Left and right; offset from `head` by half the IPD.                |
| `camera` | Optical centre of a tracking camera                 | Looks down its own −Z.                                             |
| `imu`    | The inertial sensor                                 | Axes aligned with `head` unless a profile says otherwise.          |
| `local`  | Where the tracker believed the head was at start-up | What apps see. It drifts against `world`; that drift is the point. |

## Images

- Pixel coordinates have their origin at the **top-left corner of the top-left pixel**, `u` to the
  right and `v` down. The centre of the first pixel is (0.5, 0.5).
- A direction `(x, y, z)` in a camera frame has normalised image coordinates
  `(x / −z, −y / −z)`: first to the right, second down. Lens models act on these.
- Tracking images are 8-bit greyscale, row-major, top row first.

## Time

- Timestamps are **integer nanoseconds** of simulated time, in variables named `…Ns`. Durations
  used in dynamics are floating-point seconds.
- The simulation is a discrete-event one. Nothing inside it reads the wall clock, so a run is
  reproduced exactly by its configuration and seed (see `src/math/rng.ts` for the one caveat).

## Truth and estimate

The simulator knows where everything really is; the headset must work it out from its sensors. Code
keeps the two apart: values read from the simulator are named `true…` or live under `truth`, and
nothing in the headset's own software (tracking, mapping, the compositor) is allowed to read them.
Comparing the two is how errors are measured and shown.
