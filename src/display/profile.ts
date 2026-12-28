/**
 * A device profile: the numbers that describe one headset's display, optics,
 * timing and tracking sensors.
 *
 * The profiles here are generic: plausible values for a class of device, not
 * measurements of a particular product. Profiles measured from real hardware,
 * with their sources, are welcome contributions.
 */

import { CONSUMER_MEMS_IMU } from '../sim/imu.js';
import type { ImuNoiseModel } from '../tracking/types.js';
import { GREEN, lensDistort, type LensModel } from './lens.js';

/**
 * How the wearer sees the real world.
 * - `passthrough`: cameras film it and the panel shows the video (most mixed-reality headsets).
 * - `optical`: straight through a transparent combiner, with the display's light added (glasses).
 * - `none`: not at all (a virtual-reality headset).
 */
export type SeeThrough = 'passthrough' | 'optical' | 'none';

/** Tangents of the half-angles of a field of view. All positive for an ordinary frustum. */
export interface FovTangents {
  left: number;
  right: number;
  up: number;
  down: number;
}

/**
 * A depth sensor: a coarse image of how far away things are, in the manner of
 * a time-of-flight camera.
 */
export interface DepthSensorModel {
  /** Readings across and down the image. */
  width: number;
  height: number;
  /** The nearest and farthest distance it can measure, metres. Outside them there is no reading. */
  minRange: number;
  maxRange: number;
  /** Standard deviation of a reading's error at zero distance, metres. */
  noiseBase: number;
  /** How fast that error grows: this times the distance squared is added to it (per metre). */
  noiseQuadratic: number;
}

/** A camera the head tracker sees the room through. */
export interface TrackingCamera {
  name: string;
  /**
   * Where the camera is in the head's frame (origin midway between the eyes):
   * position in metres and orientation as a quaternion. It looks along its −Z.
   */
  position: [number, number, number];
  orientation: [number, number, number, number];
  /** Image size, pixels. */
  width: number;
  height: number;
  /** Horizontal field of view, radians. */
  fov: number;
  lens: 'pinhole' | 'fisheye';
}

/**
 * Where the panel sits behind the lens, for one eye: how far the panel extends
 * from the lens axis in each direction, in units of the lens focal length (ρ).
 */
export interface PanelExtent {
  left: number;
  right: number;
  up: number;
  down: number;
}

export interface DeviceProfile {
  name: string;
  seeThrough: SeeThrough;
  /** Distance between the wearer's pupils that the device is set for, m. */
  ipd: number;

  display: {
    refreshHz: number;
    /** Panel pixels per eye. */
    width: number;
    height: number;
    lens: LensModel;
    /** Panel extent for the left eye; the right eye's is its mirror image. */
    extent: PanelExtent;
    /** Delay from the start of a refresh to the panel lighting up, ms. */
    scanoutLatencyMs: number;
    /** How long the panel stays lit in each refresh, ms. */
    persistenceMs: number;
    /** For `optical`: fraction of the world's light that reaches the eye. */
    transmittance: number;
    /**
     * Light the display gives off where it shows black, as a fraction of white.
     * It matters for `optical` devices, whose display adds to the world and
     * cannot darken it: the display's field shows as a faint glow.
     */
    blackLevel: number;
  };

  /** The image each app frame is rendered into, per eye. */
  eyeBuffer: {
    width: number;
    height: number;
    /** Extra field of view rendered beyond what the lens shows, as a fraction: room for reprojection. */
    margin: number;
  };

  compositor: {
    /** How long before each refresh the compositor takes its final pose and composes, ms. */
    leadMs: number;
  };

  /** The video see-through cameras (for `passthrough`). */
  passthrough: {
    rateHz: number;
    width: number;
    height: number;
    /** From mid-exposure to the frame being ready for the compositor, ms. */
    latencyMs: number;
    /**
     * Where each camera sits relative to the eye it serves, in the eye's frame,
     * metres: no camera can be where the eye is. The sideways part is mirrored
     * for the right eye.
     */
    cameraOffset: [number, number, number];
    /**
     * The depth sensor that tells the compositor how far away each part of the
     * video is, so that it can show the room as the eye would see it; null for none.
     */
    depth: DepthSensorModel | null;
  };

  /** The sensors the head tracker works from. */
  tracking: {
    /** The inertial sensor: where it is in the head's frame, and how noisy it is. */
    imu: {
      position: [number, number, number];
      orientation: [number, number, number, number];
      noise: ImuNoiseModel;
    };
    cameras: TrackingCamera[];
    /** Exposures a second; the cameras expose together. */
    rateHz: number;
    /** From mid-exposure to the features of a frame reaching the tracker, ms. */
    latencyMs: number;
  };
}

/**
 * A forward-facing pair of tracking cameras `baseline` metres apart, on the
 * front of a device whose face is `forward` metres in front of the eyes.
 */
function stereoPair(baseline: number, forward: number, fovDegrees: number): TrackingCamera[] {
  const camera = (name: string, x: number): TrackingCamera => ({
    name,
    position: [x, -0.01, -forward],
    orientation: [0, 0, 0, 1],
    width: 640,
    height: 480,
    fov: (fovDegrees * Math.PI) / 180,
    lens: 'pinhole',
  });
  return [camera('left', -baseline / 2), camera('right', baseline / 2)];
}

/** The field of view the lens shows through the panel, for one eye. */
export function lensFov(profile: DeviceProfile, eye: 'left' | 'right'): FovTangents {
  const { lens, extent } = profile.display;
  const e = eye === 'left' ? extent : mirror(extent);
  // The panel's edge as seen through the lens, or the lens rim if that comes first.
  const edge = (rho: number) => {
    const t = lensDistort(lens, GREEN, rho);
    return lens.aperture > 0 ? Math.min(t, lens.aperture) : t;
  };
  return { left: edge(e.left), right: edge(e.right), up: edge(e.up), down: edge(e.down) };
}

/** The field of view an app renders for one eye: the lens field of view plus the margin. */
export function renderFov(profile: DeviceProfile, eye: 'left' | 'right'): FovTangents {
  const f = lensFov(profile, eye);
  const k = 1 + profile.eyeBuffer.margin;
  return { left: f.left * k, right: f.right * k, up: f.up * k, down: f.down * k };
}

export function panelExtent(profile: DeviceProfile, eye: 'left' | 'right'): PanelExtent {
  return eye === 'left' ? profile.display.extent : mirror(profile.display.extent);
}

function mirror(e: PanelExtent): PanelExtent {
  return { left: e.right, right: e.left, up: e.up, down: e.down };
}

/**
 * A mixed-reality headset with video passthrough: fast-switching LCD panels
 * behind simple lenses, about 96° across per eye, 90 Hz.
 */
export const mixedRealityHeadset: DeviceProfile = {
  name: 'Mixed-reality headset',
  seeThrough: 'passthrough',
  ipd: 0.063,
  display: {
    refreshHz: 90,
    width: 1440,
    height: 1440,
    lens: {
      k1: 0.22,
      k2: 0.24,
      chromaA: [-0.006, 0, 0.01],
      chromaB: [-0.012, 0, 0.018],
      aperture: 1.24,
    },
    // The left eye's panel reaches further toward the temple (left) than toward the nose.
    extent: { left: 0.95, right: 0.8, up: 0.9, down: 0.95 },
    scanoutLatencyMs: 1.0,
    persistenceMs: 1.2,
    transmittance: 0,
    blackLevel: 0,
  },
  eyeBuffer: { width: 1280, height: 1280, margin: 0.06 },
  compositor: { leadMs: 3.0 },
  passthrough: {
    rateHz: 90,
    width: 1024,
    height: 1024,
    latencyMs: 12,
    // In front of the eye and a little below it, on the face of the headset.
    cameraOffset: [0, -0.015, -0.045],
    // 2 mm of noise up close, 12 mm at 2 m, 42 mm at 4 m.
    depth: {
      width: 128,
      height: 128,
      minRange: 0.2,
      maxRange: 8,
      noiseBase: 0.002,
      noiseQuadratic: 0.0025,
    },
  },
  tracking: {
    imu: { position: [0.01, 0.015, -0.05], orientation: [0, 0, 0, 1], noise: CONSUMER_MEMS_IMU },
    cameras: stereoPair(0.1, 0.07, 100),
    rateHz: 30,
    latencyMs: 15,
  },
};

/** The same headset with the cameras off: virtual reality. */
export const virtualRealityHeadset: DeviceProfile = {
  ...mixedRealityHeadset,
  name: 'Virtual-reality headset',
  seeThrough: 'none',
};

/**
 * See-through glasses: the world is seen directly and a small additive display
 * floats in the middle of it. The optics are modelled as distortion-free.
 */
export const seeThroughGlasses: DeviceProfile = {
  name: 'See-through glasses',
  seeThrough: 'optical',
  ipd: 0.063,
  display: {
    refreshHz: 60,
    width: 1280,
    height: 960,
    lens: { k1: 0, k2: 0, chromaA: [0, 0, 0], chromaB: [0, 0, 0], aperture: 0 },
    extent: { left: 0.42, right: 0.42, up: 0.31, down: 0.31 },
    scanoutLatencyMs: 1.0,
    persistenceMs: 3.0,
    transmittance: 0.8,
    blackLevel: 0.012,
  },
  eyeBuffer: { width: 1280, height: 960, margin: 0.12 },
  compositor: { leadMs: 3.0 },
  passthrough: {
    rateHz: 60,
    width: 640,
    height: 480,
    latencyMs: 12,
    cameraOffset: [0, 0, 0],
    depth: null,
  },
  tracking: {
    // Cameras at the hinges of the frame, further apart than a headset's.
    imu: { position: [0.0, 0.01, -0.02], orientation: [0, 0, 0, 1], noise: CONSUMER_MEMS_IMU },
    cameras: stereoPair(0.13, 0.02, 90),
    rateHz: 30,
    latencyMs: 20,
  },
};

export const deviceProfiles = {
  'mixed-reality': mixedRealityHeadset,
  'virtual-reality': virtualRealityHeadset,
  glasses: seeThroughGlasses,
} as const;

export type DeviceProfileName = keyof typeof deviceProfiles;
