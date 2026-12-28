/**
 * What the tests of the tracking cameras' pictures run inside the browser: it
 * is built into one script by the test (cli/tracking-cameras.browser.ts) and
 * leaves `window.cameraLab`.
 *
 * Two things are measured here, where the WebGL context is:
 *
 * - whether a picture agrees with the lens model it was drawn for. The room
 *   has a calibration target on its far wall, a 9 × 9 chequerboard. Where its
 *   inner corners are in the room is known; the lens model says where each
 *   must appear in the picture; and where it does appear is found in the
 *   picture itself, to a few hundredths of a pixel.
 * - how well the headset tracks its own head from the pictures.
 */

import { mixedRealityHeadset } from '../../src/display/profile.js';
import { createContext } from '../../src/gl/gl.js';
import {
  TrackingCameraRenderer,
  sensorValue,
  type SensorNoise,
} from '../../src/gl/tracking-cameras.js';
import { Headset } from '../../src/headset/headset.js';
import type { VioHeadTracker } from '../../src/headset/vio-tracker.js';
import { pose, quat, v3, type Pose } from '../../src/math/index.js';
import { FisheyeCamera, PinholeCamera } from '../../src/sim/camera-model.js';
import { NS_PER_MS } from '../../src/sim/clock.js';
import { createLivingRoom } from '../../src/sim/room.js';
import { textureLayer } from '../../src/sim/textures.js';
import type { TrackingExposure } from '../../src/sim/tracking-sensors.js';
import type { HandAction } from '../../src/sim/hands.js';
import type { WearerAction } from '../../src/sim/wearer.js';
import { VERTEX_STRIDE, type World } from '../../src/sim/world.js';
import type { CameraModel, GrayImage } from '../../src/tracking/types.js';

const gl = createContext(document.createElement('canvas'));
const worlds = new Map<number, { world: World; cameras: TrackingCameraRenderer }>();

/** One room and one renderer for each seed, kept: a room's textures take a moment to upload. */
function roomOf(seed: number) {
  let entry = worlds.get(seed);
  if (!entry) {
    const world = createLivingRoom(seed);
    entry = { world, cameras: new TrackingCameraRenderer(gl, world, { noise: null }) };
    worlds.set(seed, entry);
  }
  return entry;
}

// ---- the calibration target

/** The chequerboard on the far wall: where its print is in the room, and what is printed on it. */
interface Target {
  /** The print's corners at texture coordinates (0, 0), (1, 0) and (0, 1), in the room. */
  origin: number[];
  right: number[];
  down: number[];
  /** The inner corners of the board, in the room: where four squares meet. */
  corners: number[][];
  /** The print's texels as light (0 to 1), `size` a side, row by row. */
  size: number;
  light: Float32Array;
}

let target: Target | null = null;

function targetOf(world: World): Target {
  if (target) return target;
  // The print: the one quad that carries the chequerboard texture.
  const layer = textureLayer('checkerboard');
  const v = world.mesh.vertices;
  const quad: { p: number[]; uv: number[] }[] = [];
  for (let i = 0; i < v.length; i += VERTEX_STRIDE) {
    if (v[i + 8] === layer) quad.push({ p: [v[i], v[i + 1], v[i + 2]], uv: [v[i + 6], v[i + 7]] });
  }
  if (quad.length !== 4)
    throw new Error(`expected one chequerboard print, found ${quad.length / 4}`);
  const at = (u: number, w: number) => quad.find((c) => c.uv[0] === u && c.uv[1] === w)!.p;
  const origin = at(0, 0),
    right = at(1, 0),
    down = at(0, 1);
  // Where one square ends and the next begins, read off the texture itself: its squares
  // change between two texels, and that boundary is the edge the picture shows.
  const { size, layers } = world.textures;
  const texels = layers[layer];
  const dark = (x: number, y: number) => texels[(y * size + x) * 4] < 128;
  const edges = (along: 'x' | 'y'): number[] => {
    const out: number[] = [];
    // Along the middle of the first row (or column) of squares, which starts dark.
    const across = Math.round(size * 0.12);
    for (let k = 1; k < size; k++) {
      const a = along === 'x' ? dark(k - 1, across) : dark(across, k - 1);
      const b = along === 'x' ? dark(k, across) : dark(across, k);
      if (a !== b) out.push(k / size);
    }
    // Nine squares: ten edges. The first and last are the board's outer edge against its
    // white margin, not a place where four squares meet.
    if (out.length !== 10) throw new Error(`expected 10 edges of squares, found ${out.length}`);
    return out.slice(1, 9);
  };
  const corners: number[][] = [];
  for (const w of edges('y')) {
    for (const u of edges('x')) {
      corners.push(
        [0, 1, 2].map((k) => origin[k] + (right[k] - origin[k]) * u + (down[k] - origin[k]) * w),
      );
    }
  }
  // The texture is stored in sRGB; the renderer lights what it decodes to.
  const light = new Float32Array(size * size);
  for (let i = 0; i < light.length; i++) {
    const c = texels[i * 4] / 255;
    light[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }
  target = { origin, right, down, corners, size, light };
  return target;
}

/**
 * The target as a lens images it, computed here on the processor and sharing nothing
 * with the renderer: for each of 4 × 4 places in each pixel, the lens model gives the
 * direction it looks along, the ray is followed to the print, and the print's texture is
 * read there (between four texels, as a graphics card reads it). Only the pixels of
 * `box` (x0, y0, x1, y1) are filled. Lighting is left out: it is nearly even over the
 * print, and where four squares meet does not depend on it.
 */
function referencePicture(
  t: Target,
  model: CameraModel,
  worldFromCamera: Pose,
  box: [number, number, number, number],
): GrayImage {
  const image: GrayImage = {
    width: model.width,
    height: model.height,
    data: new Uint8Array(model.width * model.height),
  };
  const e1 = [0, 1, 2].map((k) => t.right[k] - t.origin[k]);
  const e2 = [0, 1, 2].map((k) => t.down[k] - t.origin[k]);
  const normal = [
    e1[1] * e2[2] - e1[2] * e2[1],
    e1[2] * e2[0] - e1[0] * e2[2],
    e1[0] * e2[1] - e1[1] * e2[0],
  ];
  const l1 = e1[0] ** 2 + e1[1] ** 2 + e1[2] ** 2,
    l2 = e2[0] ** 2 + e2[1] ** 2 + e2[2] ** 2;
  const eye = worldFromCamera.p;
  const toPrint =
    (t.origin[0] - eye[0]) * normal[0] +
    (t.origin[1] - eye[1]) * normal[1] +
    (t.origin[2] - eye[2]) * normal[2];
  const texel = (x: number, y: number) =>
    t.light[Math.min(t.size - 1, Math.max(0, y)) * t.size + Math.min(t.size - 1, Math.max(0, x))];
  const direction = v3.vec3();
  const world = v3.vec3();
  const N = 4;
  for (let y = Math.max(0, box[1]); y < Math.min(model.height, box[3]); y++) {
    for (let x = Math.max(0, box[0]); x < Math.min(model.width, box[2]); x++) {
      let sum = 0;
      for (let sy = 0; sy < N; sy++) {
        for (let sx = 0; sx < N; sx++) {
          model.unproject(x + (sx + 0.5) / N, y + (sy + 0.5) / N, direction);
          quat.rotate(worldFromCamera.q, direction, world);
          const along =
            toPrint / (world[0] * normal[0] + world[1] * normal[1] + world[2] * normal[2]);
          const px = eye[0] + along * world[0] - t.origin[0],
            py = eye[1] + along * world[1] - t.origin[1],
            pz = eye[2] + along * world[2] - t.origin[2];
          const u = (px * e1[0] + py * e1[1] + pz * e1[2]) / l1,
            w = (px * e2[0] + py * e2[1] + pz * e2[2]) / l2;
          // Off the print: its frame, a middling grey.
          if (!(along > 0 && u >= 0 && u <= 1 && w >= 0 && w <= 1)) {
            sum += 0.2;
            continue;
          }
          const fx = u * t.size - 0.5,
            fy = w * t.size - 0.5;
          const x0 = Math.floor(fx),
            y0 = Math.floor(fy);
          const ax = fx - x0,
            ay = fy - y0;
          sum +=
            (texel(x0, y0) * (1 - ax) + texel(x0 + 1, y0) * ax) * (1 - ay) +
            (texel(x0, y0 + 1) * (1 - ax) + texel(x0 + 1, y0 + 1) * ax) * ay;
        }
      }
      image.data[y * model.width + x] = Math.round(255 * Math.pow(sum / (N * N), 1 / 2.2));
    }
  }
  return image;
}

/**
 * Where four squares of a chequerboard meet near (u, v): the point q for which every
 * brightness gradient g at p around it is at right angles to q − p, by least squares
 * (Förstner & Gülch 1987; the method of OpenCV's cornerSubPix). The window is centred on
 * the current estimate, reading the picture between pixels, and the step is repeated
 * until it no longer moves. Returns null if the window leaves the picture or it does not settle.
 */
function refineCorner(
  picture: Smoothed,
  u: number,
  v: number,
  half: number,
): [number, number] | null {
  const { width, height, data } = picture;
  // The picture as a function of position: pixel (x, y) has its centre at (x + 0.5, y + 0.5).
  const at = (x: number, y: number): number => {
    const fx = x - 0.5,
      fy = y - 0.5;
    const x0 = Math.floor(fx),
      y0 = Math.floor(fy);
    const ax = fx - x0,
      ay = fy - y0;
    const i = y0 * width + x0;
    return (
      (data[i] * (1 - ax) + data[i + 1] * ax) * (1 - ay) +
      (data[i + width] * (1 - ax) + data[i + width + 1] * ax) * ay
    );
  };
  let cx = u,
    cy = v;
  const sigma = half / 2;
  for (let iteration = 0; iteration < 40; iteration++) {
    if (cx < half + 3 || cy < half + 3 || cx > width - half - 3 || cy > height - half - 3)
      return null;
    let a = 0,
      b = 0,
      c = 0,
      bx = 0,
      by = 0;
    for (let dy = -half; dy <= half; dy += 0.5) {
      for (let dx = -half; dx <= half; dx += 0.5) {
        const x = cx + dx,
          y = cy + dy;
        const gx = (at(x + 1, y) - at(x - 1, y)) / 2;
        const gy = (at(x, y + 1) - at(x, y - 1)) / 2;
        const w = Math.exp(-(dx * dx + dy * dy) / (2 * sigma * sigma));
        a += w * gx * gx;
        b += w * gx * gy;
        c += w * gy * gy;
        bx += w * (gx * gx * dx + gx * gy * dy);
        by += w * (gx * gy * dx + gy * gy * dy);
      }
    }
    const det = a * c - b * b;
    if (!(det > 1e-9)) return null;
    const sx = (c * bx - b * by) / det,
      sy = (a * by - b * bx) / det;
    cx += sx;
    cy += sy;
    if (Math.hypot(sx, sy) < 1e-4) return [cx, cy];
  }
  return null;
}

interface Smoothed {
  width: number;
  height: number;
  data: Float32Array;
}

/**
 * A picture made ready for finding corners in, inside `box` only: its values turned back
 * into light (undoing the sensor's response curve), then blurred by a Gaussian of `sigma`
 * pixels. In light, a corner where four squares meet looks the same turned half round,
 * which is what the search relies on; the response curve bends that. And these pictures
 * are sharper than a lens leaves them: an edge goes from dark to light within one pixel.
 * Spread over a few pixels, it is placed more finely.
 */
function smooth(image: GrayImage, sigma: number, box: [number, number, number, number]): Smoothed {
  const { width, height } = image;
  const out = new Float32Array(width * height);
  const x0 = Math.max(0, box[0]),
    y0 = Math.max(0, box[1]),
    x1 = Math.min(width, box[2]),
    y1 = Math.min(height, box[3]);
  const radius = Math.ceil(3 * sigma);
  const kernel: number[] = [];
  let total = 0;
  for (let k = -radius; k <= radius; k++) {
    kernel.push(sigma > 0 ? Math.exp(-(k * k) / (2 * sigma * sigma)) : 1);
    total += kernel[kernel.length - 1];
  }
  const light = new Float32Array(256);
  for (let value = 0; value < 256; value++) light[value] = 255 * Math.pow(value / 255, 2.2);
  const rows = new Float32Array(width * height);
  const clampX = (x: number) => Math.min(width - 1, Math.max(0, x));
  const clampY = (y: number) => Math.min(height - 1, Math.max(0, y));
  for (let y = clampY(y0 - radius); y <= clampY(y1 + radius - 1); y++) {
    for (let x = x0; x < x1; x++) {
      let sum = 0;
      for (let k = -radius; k <= radius; k++)
        sum += kernel[k + radius] * light[image.data[y * width + clampX(x + k)]];
      rows[y * width + x] = sum / total;
    }
  }
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      let sum = 0;
      for (let k = -radius; k <= radius; k++)
        sum += kernel[k + radius] * rows[clampY(y + k) * width + x];
      out[y * width + x] = sum / total;
    }
  }
  return { width, height, data: out };
}

function pictureUrl(image: GrayImage, marks: number[][] = []): string {
  const k = 2;
  const small = document.createElement('canvas');
  small.width = image.width;
  small.height = image.height;
  const context = small.getContext('2d')!;
  const pixels = context.createImageData(image.width, image.height);
  const words = new Uint32Array(pixels.data.buffer);
  for (let i = 0; i < words.length; i++) words[i] = 0xff000000 | (image.data[i] * 0x010101);
  context.putImageData(pixels, 0, 0);
  const canvas = document.createElement('canvas');
  canvas.width = image.width * k;
  canvas.height = image.height * k;
  const big = canvas.getContext('2d')!;
  big.imageSmoothingEnabled = false;
  big.drawImage(small, 0, 0, canvas.width, canvas.height);
  big.strokeStyle = '#ff3b30';
  for (const [u, v] of marks) {
    big.beginPath();
    big.arc(u * k, v * k, 5, 0, 2 * Math.PI);
    big.stroke();
  }
  return canvas.toDataURL('image/png');
}

const LENSES: Record<string, () => CameraModel> = {
  // What the device profiles have: an ideal pinhole, 100° wide.
  pinhole: () => PinholeCamera.fromFov(640, 480, (100 * Math.PI) / 180),
  // The same with the distortion of a wide lens: barrel, and a little decentring.
  distorted: () => {
    const f = 320 / Math.tan((50 * Math.PI) / 180);
    return new PinholeCamera({
      width: 640,
      height: 480,
      fx: f,
      fy: f * 1.01,
      cx: 323.4,
      cy: 236.7,
      k1: -0.24,
      k2: 0.06,
      p1: 0.0012,
      p2: -0.0008,
    });
  },
  // A fisheye, 150° wide.
  fisheye: () => FisheyeCamera.fromFov(640, 480, (150 * Math.PI) / 180, { k1: -0.02, k2: 0.004 }),
  // The first lens with its principal point a third of a pixel away: (0.3, −0.2). A picture
  // drawn for the first must not pass for one of this.
  'pinhole, off by a third of a pixel': () => {
    const ideal = PinholeCamera.fromFov(640, 480, (100 * Math.PI) / 180);
    return new PinholeCamera({
      width: 640,
      height: 480,
      fx: ideal.fx,
      fy: ideal.fy,
      cx: ideal.cx + 0.3,
      cy: ideal.cy - 0.2,
    });
  },
  // The ideal pinhole again, in a wrapping that hides what it is: the renderer then draws
  // it the way it draws any lens, from the cube, and the two pictures can be compared.
  'pinhole as any lens': () => {
    const model = PinholeCamera.fromFov(640, 480, (100 * Math.PI) / 180);
    return {
      width: model.width,
      height: model.height,
      project: (point, out) => model.project(point, out),
      unproject: (u, v, out) => model.unproject(u, v, out),
      projectJacobian: (point, out) => model.projectJacobian(point, out),
    } as CameraModel;
  },
};

/** Where the camera stands and how it is turned: yaw, pitch and roll in radians. */
interface View {
  p: [number, number, number];
  ypr: [number, number, number];
}

/**
 * A place to see the target from: `distance` metres from its middle, round to the right
 * of it by `azimuth` and above it by `elevation` (radians), facing it but for a turn of
 * (`yaw`, `pitch`) that puts it off the middle of the picture, and rolled.
 */
function viewOf(
  t: Target,
  distance: number,
  azimuth: number,
  elevation: number,
  yaw: number,
  pitch: number,
  roll: number,
): View {
  const middle = [0, 1, 2].map((k) => (t.right[k] + t.down[k]) / 2);
  return {
    p: [
      middle[0] + distance * Math.sin(azimuth) * Math.cos(elevation),
      middle[1] + distance * Math.sin(elevation),
      middle[2] + distance * Math.cos(azimuth) * Math.cos(elevation),
    ],
    ypr: [azimuth + yaw, -elevation + pitch, roll],
  };
}

const VIEWS: Record<string, (t: Target) => View> = {
  // Straight at the target from 1.1 m: in the middle of the picture, its edges along the pixels.
  frontal: (t) => viewOf(t, 1.1, 0, 0, 0, 0, 0),
  // From 0.6 m, 36° round to the right and below, the camera rolled: the target slanted.
  oblique: (t) => viewOf(t, 0.6, 0.63, -0.25, 0.1, 0.05, 0.3),
  // From 0.6 m, turned 35° away, so that the target reaches from near the middle to a
  // corner of the picture: where a lens distorts most, and, for a lens drawn from a cube,
  // across the edges between its faces.
  wide: (t) => viewOf(t, 0.6, 0.2, -0.1, 0.55, 0.3, -0.2),
};

export interface ModelCheck {
  /** Inner corners of the target that the lens model puts inside the picture, and how many were found. */
  expected: number;
  found: number;
  /**
   * Distance between where a corner is found in the picture and where the model puts it,
   * pixels. This includes the error of finding a corner in a picture this sharp, which
   * depends on how the board's edges fall on the pixels.
   */
  rmsPixels: number;
  maxPixels: number;
  /** The mean offset, which a picture shifted against its model would show. */
  meanU: number;
  meanV: number;
  /**
   * Distance between where a corner is found in the picture and where the same search
   * finds it in the reference picture, computed on the processor through the lens model:
   * the error of finding is the same in both, and what is left is the renderer's.
   */
  referenceRmsPixels: number;
  referenceMaxPixels: number;
  /** How far from the middle of the picture the corners lie, pixels: least and most. */
  nearest: number;
  farthest: number;
  picture?: string;
  reference?: string;
}

/** Two lenses that are the same lens, drawn in the renderer's two ways: how far the pictures differ. */
export interface PathCheck {
  /** Corners found in both pictures, and the distance between the two findings of each, pixels. */
  corners: number;
  rmsPixels: number;
  maxPixels: number;
  /** Difference between the two pictures, grey levels: mean of the absolute value, and the largest. */
  meanDifference: number;
  maxDifference: number;
}

interface ModelCheckOptions {
  lens: string;
  /** One of the views by name, or where the camera is and how it is turned. */
  view: string | View;
  /** Half the width of the window a corner is found in, pixels. Default: what the squares allow, up to 5. */
  window?: number;
  /** The lens model the picture is checked against, when it is not the one it was drawn for. */
  against?: string;
  /** The blur before corners are found, pixels. Default 1. */
  blur?: number;
  supersample?: number;
  noise?: SensorNoise | null;
  picture?: boolean;
}

function modelCheck(options: ModelCheckOptions): ModelCheck {
  return measureModel(options).check;
}

/** The ideal pinhole drawn directly and drawn from the cube, in the same view. */
function pathCheck(view: string): PathCheck {
  const direct = measureModel({ lens: 'pinhole', view });
  const cube = measureModel({ lens: 'pinhole as any lens', view });
  let sumSq = 0,
    max = 0,
    corners = 0;
  direct.corners.forEach((a, i) => {
    const b = cube.corners[i];
    if (!a || !b) return;
    const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
    corners++;
    sumSq += d * d;
    max = Math.max(max, d);
  });
  let sum = 0,
    largest = 0;
  const x = direct.image.data,
    y = cube.image.data;
  for (let i = 0; i < x.length; i++) {
    const d = Math.abs(x[i] - y[i]);
    sum += d;
    largest = Math.max(largest, d);
  }
  return {
    corners,
    rmsPixels: Math.sqrt(sumSq / Math.max(1, corners)),
    maxPixels: max,
    meanDifference: sum / x.length,
    maxDifference: largest,
  };
}

function measureModel(options: ModelCheckOptions): {
  check: ModelCheck;
  /** Where each predicted corner was found, or null. */
  corners: ([number, number] | null)[];
  image: GrayImage;
} {
  const { world, cameras } = roomOf(1);
  const drawn = LENSES[options.lens]();
  const board = targetOf(world);
  const view = typeof options.view === 'string' ? VIEWS[options.view](board) : options.view;
  const worldFromCamera = pose.pose(view.p, quat.fromYawPitchRoll(...view.ypr));
  cameras.supersample = options.supersample ?? 3;
  cameras.noise = options.noise ?? null;
  const image: GrayImage = {
    width: drawn.width,
    height: drawn.height,
    data: new Uint8Array(drawn.width * drawn.height),
  };
  cameras.capture(
    {
      index: 0,
      tNs: 0,
      key: 12345,
      cameras: [{ model: drawn, worldFromCamera }],
      worldFromHead: worldFromCamera,
      wearer: null,
    },
    [image],
  );

  // What the picture is held against: the lens model, and nothing of the renderer.
  const model = options.against ? LENSES[options.against]() : drawn;
  const uv = new Float64Array(2);
  const predicted: number[][] = [];
  for (const corner of board.corners) {
    if (!model.project(pose.inverseTransformPoint(worldFromCamera, corner), uv)) continue;
    if (uv[0] < 8 || uv[1] < 8 || uv[0] > model.width - 8 || uv[1] > model.height - 8) continue;
    predicted.push([uv[0], uv[1]]);
  }
  // The window: a little under half a square, measured between neighbouring corners.
  let spacing = Infinity;
  const box: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < predicted.length; i++) {
    box[0] = Math.min(box[0], predicted[i][0]);
    box[1] = Math.min(box[1], predicted[i][1]);
    box[2] = Math.max(box[2], predicted[i][0]);
    box[3] = Math.max(box[3], predicted[i][1]);
    for (let j = i + 1; j < predicted.length; j++) {
      spacing = Math.min(
        spacing,
        Math.hypot(predicted[i][0] - predicted[j][0], predicted[i][1] - predicted[j][1]),
      );
    }
  }
  const half = options.window ?? Math.max(2, Math.min(5, Math.floor(spacing * 0.42)));
  const blur = options.blur ?? 1;
  const around = half + 8 + Math.ceil(3 * blur);
  const region: [number, number, number, number] = [
    Math.floor(box[0]) - around,
    Math.floor(box[1]) - around,
    Math.ceil(box[2]) + around,
    Math.ceil(box[3]) + around,
  ];
  const reference = referencePicture(board, model, worldFromCamera, [
    region[0] - around,
    region[1] - around,
    region[2] + around,
    region[3] + around,
  ]);
  const smoothImage = smooth(image, blur, region);
  const smoothReference = smooth(reference, blur, region);

  let found = 0,
    sumSq = 0,
    max = 0,
    meanU = 0,
    meanV = 0,
    referenceSq = 0,
    referenceMax = 0,
    nearest = Infinity,
    farthest = 0;
  const marks: number[][] = [];
  const referenceMarks: number[][] = [];
  const corners: ([number, number] | null)[] = [];
  for (const [u, v] of predicted) {
    corners.push(null);
    // Started a good part of a pixel away from the answer, so that the answer is the picture's.
    const corner = refineCorner(smoothImage, u + 0.8, v - 0.6, half);
    const ideal = refineCorner(smoothReference, u + 0.8, v - 0.6, half);
    if (!corner || !ideal) continue;
    const du = corner[0] - u,
      dv = corner[1] - v;
    // Settled on some other corner: counted as not found.
    if (Math.hypot(du, dv) > 0.4 * spacing) continue;
    if (Math.hypot(ideal[0] - u, ideal[1] - v) > 0.4 * spacing) continue;
    corners[corners.length - 1] = corner;
    found++;
    sumSq += du * du + dv * dv;
    max = Math.max(max, Math.hypot(du, dv));
    meanU += du;
    meanV += dv;
    const apart = Math.hypot(corner[0] - ideal[0], corner[1] - ideal[1]);
    referenceSq += apart * apart;
    referenceMax = Math.max(referenceMax, apart);
    const r = Math.hypot(u - model.width / 2, v - model.height / 2);
    nearest = Math.min(nearest, r);
    farthest = Math.max(farthest, r);
    marks.push(corner);
    referenceMarks.push(ideal);
  }
  const n = Math.max(1, found);
  const check: ModelCheck = {
    expected: predicted.length,
    found,
    rmsPixels: Math.sqrt(sumSq / n),
    maxPixels: max,
    meanU: meanU / n,
    meanV: meanV / n,
    referenceRmsPixels: Math.sqrt(referenceSq / n),
    referenceMaxPixels: referenceMax,
    nearest,
    farthest,
    picture: options.picture ? pictureUrl(image, marks) : undefined,
    reference: options.picture ? pictureUrl(reference, referenceMarks) : undefined,
  };
  return { check, corners, image };
}

// ---- the sensor's noise

function exposureAt(
  index: number,
  key: number,
): { exposure: TrackingExposure; images: GrayImage[] } {
  const model = LENSES.pinhole();
  const worldFromCamera = pose.pose([0.2, 1.6, 1.2], quat.fromYawPitchRoll(0.2, -0.25, 0));
  return {
    exposure: {
      index,
      tNs: 0,
      key,
      cameras: [{ model, worldFromCamera }],
      worldFromHead: worldFromCamera,
      wearer: null,
    },
    images: [{ width: 640, height: 480, data: new Uint8Array(640 * 480) }],
  };
}

function noiseCheck() {
  const { cameras } = roomOf(1);
  cameras.supersample = 2;
  const take = (key: number, noise: SensorNoise | null | undefined) => {
    const { exposure, images } = exposureAt(0, key);
    cameras.noise = noise === undefined ? { fullWell: 4000, readNoise: 5 } : noise;
    cameras.capture(exposure, images);
    return images[0].data;
  };
  const clean = take(1, null);
  const a = take(1, undefined),
    again = take(1, undefined),
    other = take(2, undefined);
  // In the middle of the range (not clipped): how far the noisy picture is from the clean one.
  let n = 0,
    sum = 0,
    sumSq = 0,
    differ = 0,
    same = 0;
  for (let i = 0; i < clean.length; i++) {
    if (a[i] !== again[i]) differ++;
    if (a[i] === other[i]) same++;
    if (clean[i] < 60 || clean[i] > 220) continue;
    const d = a[i] - clean[i];
    n++;
    sum += d;
    sumSq += d * d;
  }
  let cleanDiffer = 0;
  const cleanAgain = take(7, null);
  for (let i = 0; i < clean.length; i++) if (clean[i] !== cleanAgain[i]) cleanDiffer++;
  // The same arithmetic on the processor, from the clean picture: a pixel's light is known
  // from its clean value to within the rounding, so the two agree to within one grey level.
  const twinNoise = { fullWell: 4000, readNoise: 5 };
  let twinOff = 0,
    twinFar = 0,
    twinSum = 0;
  for (let j = 0; j < 480; j++) {
    for (let i = 0; i < 640; i++) {
      const value = clean[j * 640 + i];
      if (value < 60 || value > 220) continue;
      const twin = sensorValue(Math.pow(value / 255, 2.2), i, j, 640, 1, twinNoise);
      const d = a[j * 640 + i] - twin;
      twinSum += d;
      if (d !== 0) twinOff++;
      if (Math.abs(d) > 1) twinFar++;
    }
  }
  return {
    /** Against the same arithmetic on the processor: pixels that differ, by more than one level, and the mean difference. */
    twinDiffers: twinOff / n,
    twinFar,
    twinMean: twinSum / n,
    pixels: n,
    mean: sum / n,
    sd: Math.sqrt(sumSq / n - (sum / n) ** 2),
    // The same key twice: how many pixels differ. Another key: what fraction is the same.
    repeatDiffers: differ,
    otherKeySame: same / clean.length,
    cleanDiffers: cleanDiffer,
  };
}

// ---- the headset on its own pictures

export interface RunOptions {
  seed?: number;
  /** Where the tracker's features come from. Default `'images'`. */
  features?: 'images' | 'emulated';
  /** With emulated features: the noise given to each of them, pixels. Default 0.7. */
  emulatedPixelNoise?: number;
  /** The pixel error the filter is told to expect, in place of the head tracker's own choice. */
  toldPixelNoise?: number;
  /** The feature tracker's least corner strength (`minEigenvalue`), in place of its default of 1. */
  minEigenvalue?: number;
  /** Samples along each side of a pixel in the pictures. */
  supersample?: number;
  /** The cameras' pictures this much smaller each way than the device's (0.5: a quarter of the pixels). */
  cameraScale?: number;
  /** Whether the cameras see the wearer's own body, hands and controllers. Default true. */
  wearer?: boolean;
  /** Each phase: what the wearer does (and their hands, if anything), and for how long it is watched. */
  phases: {
    name: string;
    actions: WearerAction[];
    hands?: { hand: 'left' | 'right'; actions: HandAction[] }[];
    seconds: number;
  }[];
  /** Measure the feature tracker against the room (slower). */
  measure?: boolean;
  /** Measure it only in this phase (the first is 0). */
  measurePhase?: number;
  /**
   * Return the left camera's picture with its features drawn on it, as it is at the end
   * of the measured phase (the last, if all are measured).
   */
  picture?: boolean;
}

function fnv(hash: number, bytes: ArrayLike<number>): number {
  let h = hash;
  for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 16777619) >>> 0;
  return h;
}

function run(options: RunOptions) {
  const seed = options.seed ?? 1;
  const setUp = performance.now();
  const world = createLivingRoom(seed);
  const cameras =
    options.features === 'emulated'
      ? null
      : new TrackingCameraRenderer(gl, world, {
          supersample: options.supersample ?? 3,
          wearer: options.wearer ?? true,
        });
  const scale = options.cameraScale ?? 1;
  const profile = {
    ...mixedRealityHeadset,
    tracking: {
      ...mixedRealityHeadset.tracking,
      cameras: mixedRealityHeadset.tracking.cameras.map((camera) => ({
        ...camera,
        width: Math.round(camera.width * scale),
        height: Math.round(camera.height * scale),
      })),
    },
  };
  const headset = new Headset({
    profile,
    world,
    seed,
    tracking: 'vio',
    sensors: cameras
      ? { images: cameras }
      : options.emulatedPixelNoise !== undefined
        ? { frontEnd: { pixelNoise: options.emulatedPixelNoise } }
        : undefined,
    tracker: {
      ...(cameras
        ? {
            frontEnd: {
              clock: () => performance.now(),
              ...(options.minEigenvalue !== undefined
                ? { tracker: { minEigenvalue: options.minEigenvalue } }
                : {}),
            },
          }
        : {}),
      ...(options.toldPixelNoise !== undefined
        ? { vio: { pixelNoise: options.toldPixelNoise } }
        : {}),
    },
  });
  const tracker = headset.tracker as VioHeadTracker;
  const sensors = headset.sensors!;
  const truth = cameras ? sensors.featureTruth : null;
  if (truth) truth.record = false;

  const retired = new Set<number>();
  let live = new Set<number>();
  let reused = 0,
    frames = 0,
    features = 0,
    fewest = Infinity,
    pictureHash = 2166136261,
    lastT = -1;
  let trackMs = 0;
  // The same counts within the present phase.
  let phaseFrames = 0,
    phaseFeatures = 0,
    phaseFewest = Infinity;
  // Why the filter left features out of its updates, summed over the frames it processed.
  const rejections = { tooShort: 0, triangulation: 0, chiSquare: 0, overBudget: 0 };
  let lastReportT = -1;
  const watch = () => {
    const report = tracker.lastFrame;
    if (report && report.tNs !== lastReportT) {
      lastReportT = report.tNs;
      rejections.tooShort += report.rejections.tooShort;
      rejections.triangulation += report.rejections.triangulation;
      rejections.chiSquare += report.rejections.chiSquare;
      rejections.overBudget += report.rejections.overBudget;
    }
    const frame = tracker.lastFeatures;
    if (!frame || frame.tNs === lastT) return;
    lastT = frame.tNs;
    truth?.observe(frame);
    const now = new Set(frame.observations.map((o) => o.id));
    for (const id of now) if (retired.has(id)) reused++;
    for (const id of live) if (!now.has(id)) retired.add(id);
    live = now;
    frames++;
    // In the left camera: the features of the feature tracker, or the emulated ones.
    const frontEnd = tracker.frontEnd;
    const inLeft = frontEnd
      ? frontEnd.tracker.stats(0).live
      : frame.observations.filter((o) => o.camera === 0).length;
    features += inLeft;
    phaseFrames++;
    phaseFeatures += inLeft;
    phaseFewest = Math.min(phaseFewest, inLeft);
    if (tracker.tracking) fewest = Math.min(fewest, inLeft);
    if (frontEnd) {
      trackMs += frontEnd.tracker.timings.total;
      pictureHash = fnv(pictureHash, frontEnd.lastImages!.images[0].data);
    }
  };

  // The left camera's last picture with what is followed in it marked: taken at the end of
  // the phase that is measured, or of the last.
  let picture: string | undefined;
  const takePicture = () => {
    if (!options.picture || !tracker.frontEnd) return;
    const image = tracker.frontEnd.lastImages!.images[0];
    picture = pictureUrl(
      image,
      tracker.frontEnd.tracker.features(0).map((f) => [f.u, f.v]),
    );
  };

  const started = performance.now();
  const phases = options.phases.map((phase, index) => {
    headset.wearer.enqueue(...phase.actions);
    for (const { hand, actions } of phase.hands ?? []) headset.hands.enqueue(hand, ...actions);
    if (truth) {
      truth.record =
        options.measure === true &&
        (options.measurePhase === undefined || options.measurePhase === index);
    }
    phaseFrames = 0;
    phaseFeatures = 0;
    phaseFewest = Infinity;
    let positionMm = 0,
      orientationDeg = 0,
      sumSq = 0,
      orientationSq = 0,
      samples = 0,
      travelled = 0;
    let last: Pose = pose.clone(headset.wearer.kinematics.worldFromHead);
    for (let t = 0; t < phase.seconds * 1000; t += 10) {
      headset.advance(10 * NS_PER_MS);
      watch();
      const e = headset.trackingError;
      if (e.tracking) {
        positionMm = Math.max(positionMm, e.positionMm);
        orientationDeg = Math.max(orientationDeg, e.orientationDeg);
        sumSq += e.positionMm ** 2;
        orientationSq += e.orientationDeg ** 2;
        samples++;
      }
      const head = headset.wearer.kinematics.worldFromHead;
      travelled += Math.hypot(head.p[0] - last.p[0], head.p[1] - last.p[1], head.p[2] - last.p[2]);
      last = pose.clone(head);
    }
    if (index === (options.measurePhase ?? options.phases.length - 1)) takePicture();
    const believed = tracker.poseAt(headset.nowNs, false);
    return {
      name: phase.name,
      // What the run had come to by the end of this phase, for comparing two runs: the
      // pose the tracker believes, and a hash of every picture of the left camera so far.
      pose: [...believed.p, ...believed.q],
      pictureHash,
      tracking: tracker.tracking,
      maxPositionMm: positionMm,
      rmsPositionMm: Math.sqrt(sumSq / Math.max(1, samples)),
      maxOrientationDeg: orientationDeg,
      rmsOrientationDeg: Math.sqrt(orientationSq / Math.max(1, samples)),
      travelled,
      // In the left camera, over this phase.
      featuresPerImage: phaseFeatures / Math.max(1, phaseFrames),
      fewestFeatures: phaseFewest,
    };
  });
  const wallMs = performance.now() - started;

  const exposures = Math.max(1, cameras?.timings.exposures ?? 0);
  const result = {
    features: tracker.features,
    phases,
    frames,
    exposures: cameras?.timings.exposures ?? 0,
    featuresPerImage: features / Math.max(1, frames),
    fewestFeatures: fewest,
    reusedIds: reused,
    retiredIds: retired.size,
    filter: tracker.vio.diagnostics().totals,
    rejections,
    /** How far the tracker's position is from the truth at the end, mm. */
    endPositionMm: headset.trackingError.positionMm,
    measured: options.measure && truth ? truth.summary() : null,
    /** Real time for the whole run, and for each exposure: drawing, reading back, feature tracking. */
    setUpMs: started - setUp,
    wallMs,
    drawMs: cameras ? cameras.timings.draw / exposures : 0,
    readMs: cameras ? cameras.timings.read / exposures : 0,
    trackMs: trackMs / Math.max(1, frames),
    picture,
  };
  cameras?.dispose();
  return result;
}

function renderer(): string {
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  return info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : 'unknown';
}

const cameraLab = { modelCheck, pathCheck, noiseCheck, run, renderer };
export type CameraLab = typeof cameraLab;
(globalThis as { cameraLab?: CameraLab }).cameraLab = cameraLab;
