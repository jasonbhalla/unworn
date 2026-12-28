import { describe, expect, it } from 'vitest';
import { pose, quat, Rng, type Pose } from '../../math/index.js';
import type { GrayImage } from '../types.js';
import { GridCornerDetector } from './detector.js';
import {
  DEFAULT_LUCAS_KANADE_OPTIONS,
  LucasKanade,
  TrackStatus,
  type LucasKanadeOptions,
} from './lk.js';
import { ImagePyramid } from './pyramid.js';
import {
  PinholeCamera,
  ProceduralTexture,
  blankImage,
  fillRect,
  insideImage,
  mapPixel,
  mappingJacobian,
  median,
  noiseImage,
  percentile,
  renderPlane,
  type RenderOptions,
} from './testing/index.js';

const texture = new ProceduralTexture({ seed: 7 });
const plane = { texture, worldFromPlane: pose.identity(), tileSize: 6 };
const camera = PinholeCamera.fromFov(640, 480, Math.PI / 2);
const DEPTH = 2;
const metresPerPixel = DEPTH / camera.fx;
const poseA = pose.pose([0, 0, DEPTH]);
const LOG = false;

function pyramidOf(image: GrayImage, levels = 4, padding = 12): ImagePyramid {
  const pyramid = new ImagePyramid(image.width, image.height, levels, padding);
  pyramid.build(image);
  return pyramid;
}

/** Corners of `image`, as (u, v) pairs, with room for a window of half-size `halfWindow`. */
function cornersOf(image: GrayImage, count = 150, halfWindow = 7): Float64Array {
  const detector = new GridCornerDetector(image.width, image.height, { border: halfWindow + 2 });
  const out = new Float64Array(2 * count);
  const n = detector.detect(image, out, 0, count, out);
  return out.slice(0, 2 * n);
}

interface Outcome {
  /** Error of every feature reported Ok, pixels. */
  errors: number[];
  /** Features whose true position leaves room for the window in the second image. */
  trackable: number;
  /** Of those, how many were reported Ok. */
  tracked: number;
  status: Uint8Array;
  to: Float64Array;
  residual: Float32Array;
}

/**
 * Track the corners of the reference view into a view from `poseB` and
 * compare with where the plane says they went.
 */
function trackTo(
  poseB: Pose,
  options: {
    lk?: Partial<LucasKanadeOptions>;
    render?: RenderOptions;
    renderA?: RenderOptions;
    guess?: 'none' | 'rotation' | 'truth+2';
    warps?: boolean;
    bidirectional?: boolean;
    topLevel?: number;
  } = {},
): Outcome {
  const a = renderPlane(plane, camera, poseA, options.renderA ?? {});
  const b = renderPlane(plane, camera, poseB, options.render ?? {});
  const lk = new LucasKanade(options.lk);
  const from = cornersOf(a, 150, lk.options.halfWindow);
  const n = from.length / 2;
  const truth = new Float64Array(2 * n);
  const to = new Float64Array(2 * n);
  const warps = new Float64Array(4 * n);
  const uv = new Float64Array(2);
  const map = (u: number, v: number, out: Float64Array): boolean =>
    mapPixel(plane, camera, poseA, u, v, camera, poseB, out);
  // What a gyroscope would predict: the rotation alone.
  const rotationOnly = pose.pose(poseA.p, poseB.q);
  for (let k = 0; k < n; k++) {
    const u = from[2 * k];
    const v = from[2 * k + 1];
    if (!map(u, v, uv)) throw new Error('test scene: a corner misses the plane');
    truth[2 * k] = uv[0];
    truth[2 * k + 1] = uv[1];
    if (options.guess === 'rotation') {
      mapPixel(plane, camera, poseA, u, v, camera, rotationOnly, uv);
      to[2 * k] = uv[0];
      to[2 * k + 1] = uv[1];
    } else if (options.guess === 'truth+2') {
      to[2 * k] = truth[2 * k] + 2;
      to[2 * k + 1] = truth[2 * k + 1] - 1.5;
    }
    if (options.warps) {
      mappingJacobian(
        (x, y, out) => mapPixel(plane, camera, poseA, x, y, camera, rotationOnly, out),
        u,
        v,
        warps,
        4 * k,
      );
    }
  }
  const status = new Uint8Array(n);
  const residual = new Float32Array(n);
  const request = {
    count: n,
    from,
    to,
    useInitialGuess: options.guess !== undefined && options.guess !== 'none',
    warps: options.warps ? warps : null,
    status,
    residual,
    topLevel: options.topLevel,
    maxForwardBackwardError: 0.5,
  };
  const pa = pyramidOf(a, 4, lk.border);
  const pb = pyramidOf(b, 4, lk.border);
  if (options.bidirectional) lk.trackBidirectional(pa, pb, request);
  else lk.track(pa, pb, request);
  const errors: number[] = [];
  let trackable = 0;
  let tracked = 0;
  for (let k = 0; k < n; k++) {
    const visible = insideImage(camera, truth[2 * k], truth[2 * k + 1], lk.border + 1);
    if (visible) trackable++;
    if (status[k] !== TrackStatus.Ok) continue;
    if (visible) tracked++;
    errors.push(Math.hypot(to[2 * k] - truth[2 * k], to[2 * k + 1] - truth[2 * k + 1]));
  }
  return { errors, trackable, tracked, status, to, residual };
}

/** A camera pose that moves the image content by (du, dv) pixels. */
function shifted(du: number, dv: number): Pose {
  return pose.pose([-du * metresPerPixel, dv * metresPerPixel, DEPTH]);
}

function report(name: string, o: Outcome): void {
  if (LOG) {
    console.log(
      `${name}: median ${median(o.errors).toFixed(4)} p90 ${percentile(o.errors, 0.9).toFixed(4)} max ${Math.max(...o.errors).toFixed(3)} tracked ${o.tracked}/${o.trackable}`,
    );
  }
}

describe('LucasKanade accuracy', () => {
  const shifts: [number, number][] = [
    [0.3, 0.2],
    [1.7, -0.6],
    [5.25, 3.5],
    [-11.4, 7.3],
    [19.6, -8.2],
  ];

  it('recovers sub-pixel shifts up to 20 pixels with no prior: median error under 0.05 px', () => {
    for (const [du, dv] of shifts) {
      const o = trackTo(shifted(du, dv));
      report(`shift (${du}, ${dv})`, o);
      expect(median(o.errors)).toBeLessThan(0.05);
      expect(percentile(o.errors, 0.9)).toBeLessThan(0.15);
      expect(o.tracked).toBeGreaterThanOrEqual(0.95 * o.trackable);
    }
  });

  it('stays under 0.15 px with noise of 2 grey levels in both images', () => {
    for (const [du, dv] of shifts) {
      const rng = new Rng(100 + Math.round(du * 10));
      const o = trackTo(shifted(du, dv), {
        renderA: { noiseSigma: 2, rng },
        render: { noiseSigma: 2, rng },
      });
      report(`noise 2, shift (${du}, ${dv})`, o);
      expect(median(o.errors)).toBeLessThan(0.15);
      expect(o.tracked).toBeGreaterThanOrEqual(0.93 * o.trackable);
    }
  });

  it('follows an 80-pixel motion when the rotation is supplied, and not without it', () => {
    // The head turns by 0.25 rad: the image moves by about 80 pixels at the
    // centre and more towards the sides. It also moves 2 cm.
    const turned = pose.pose([0.02, -0.01, DEPTH - 0.01], quat.fromYawPitchRoll(0.25, 0.03, 0.02));
    const withGyro = trackTo(turned, { guess: 'rotation', warps: true });
    report('80 px with rotation', withGyro);
    expect(median(withGyro.errors)).toBeLessThan(0.05);
    expect(withGyro.tracked).toBeGreaterThanOrEqual(0.9 * withGyro.trackable);

    const rng = new Rng(77);
    const noisy = trackTo(turned, {
      guess: 'rotation',
      warps: true,
      renderA: { noiseSigma: 2, rng },
      render: { noiseSigma: 2, rng },
    });
    report('80 px with rotation, noise 2', noisy);
    expect(median(noisy.errors)).toBeLessThan(0.15);
    expect(noisy.tracked).toBeGreaterThanOrEqual(0.85 * noisy.trackable);

    // Without the prediction the motion is beyond what four levels can find.
    const blind = trackTo(turned);
    report('80 px without rotation', blind);
    const correct = blind.errors.filter((e) => e < 1).length;
    expect(correct).toBeLessThan(0.5 * blind.trackable);
  });

  it('ignores a change of exposure, contrast and vignetting between the images', () => {
    const change = { gain: 1.3, offset: -25, vignetting: 0.3 };
    const o = trackTo(shifted(4.3, -2.6), { render: change });
    report('gain-bias on changed brightness', o);
    expect(median(o.errors)).toBeLessThan(0.05);
    expect(o.tracked).toBeGreaterThanOrEqual(0.9 * o.trackable);
    // Comparing raw intensities loses many of the features on the same pair
    // and is several times less accurate on the rest.
    const raw = trackTo(shifted(4.3, -2.6), { render: change, lk: { brightness: 'none' } });
    report('none on changed brightness', raw);
    expect(raw.tracked).toBeLessThan(0.7 * o.tracked);
    expect(median(raw.errors)).toBeGreaterThan(3 * median(o.errors));
    // An offset alone is handled by 'bias'.
    const bias = trackTo(shifted(4.3, -2.6), {
      render: { offset: 30 },
      lk: { brightness: 'bias' },
    });
    report('bias on offset', bias);
    expect(median(bias.errors)).toBeLessThan(0.05);
    expect(bias.tracked).toBeGreaterThanOrEqual(0.9 * bias.trackable);
  });

  it('tracks through a roll when the template is pre-warped by the predicted rotation', () => {
    const rolled = pose.pose([0.01, 0.005, DEPTH], quat.fromYawPitchRoll(0, 0, 0.35));
    const warped = trackTo(rolled, { guess: 'rotation', warps: true });
    report('roll 0.35 with warp', warped);
    expect(median(warped.errors)).toBeLessThan(0.05);
    expect(warped.tracked).toBeGreaterThanOrEqual(0.9 * warped.trackable);
    const unwarped = trackTo(rolled, { guess: 'rotation' });
    report('roll 0.35 without warp', unwarped);
    expect(unwarped.tracked).toBeLessThan(0.5 * warped.tracked);
  });

  it('works with other window sizes', () => {
    for (const halfWindow of [3, 5, 10]) {
      const o = trackTo(shifted(5.25, 3.5), { lk: { halfWindow } });
      report(`window ${2 * halfWindow + 1}`, o);
      expect(median(o.errors)).toBeLessThan(halfWindow === 3 ? 0.1 : 0.05);
      expect(o.tracked).toBeGreaterThanOrEqual(0.85 * o.trackable);
    }
  });

  it('needs the pyramid for large motions', () => {
    const full = trackTo(shifted(19.6, -8.2));
    const fine = trackTo(shifted(19.6, -8.2), { topLevel: 0 });
    report('20 px, level 0 only', fine);
    expect(fine.errors.filter((e) => e < 1).length).toBeLessThan(0.3 * full.tracked);
    // …but level 0 alone refines a guess that is a couple of pixels off.
    const refined = trackTo(shifted(19.6, -8.2), { topLevel: 0, guess: 'truth+2' });
    report('20 px, level 0 from a near guess', refined);
    expect(median(refined.errors)).toBeLessThan(0.05);
    expect(refined.tracked).toBeGreaterThanOrEqual(0.9 * refined.trackable);
  });

  it('reports a residual near the noise level for good matches', () => {
    const rng = new Rng(5);
    const o = trackTo(shifted(3.3, 1.2), {
      renderA: { noiseSigma: 3, rng },
      render: { noiseSigma: 3, rng },
    });
    const residuals = Array.from(o.residual).filter((_, k) => o.status[k] === TrackStatus.Ok);
    // Two images with noise 3 differ by 3·√2 ≈ 4.2 grey levels, plus interpolation error.
    expect(median(residuals)).toBeGreaterThan(2.5);
    expect(median(residuals)).toBeLessThan(6.5);
  });
});

describe('LucasKanade forward-backward check', () => {
  it('passes good tracks and measures their consistency', () => {
    const one = trackTo(shifted(5.25, 3.5));
    const both = trackTo(shifted(5.25, 3.5), { bidirectional: true });
    report('bidirectional', both);
    expect(both.tracked).toBeGreaterThanOrEqual(0.95 * one.tracked);
    expect(median(both.errors)).toBeLessThan(0.05);
  });

  it('rejects results that do not track back to where they started', () => {
    const a = renderPlane(plane, camera, poseA);
    const b = renderPlane(plane, camera, shifted(4, 2));
    const pa = pyramidOf(a);
    const pb = pyramidOf(b);
    const lk = new LucasKanade();
    const from = cornersOf(a);
    const n = from.length / 2;
    const to = new Float64Array(2 * n);
    const status = new Uint8Array(n);
    const residual = new Float32Array(n);
    const fbError = new Float32Array(n);
    const request = {
      count: n,
      from,
      to,
      status,
      residual,
      maxForwardBackwardError: 0.5,
      forwardBackwardError: fbError,
    };
    lk.track(pa, pb, request);
    const ok = Array.from(status).filter((s) => s === TrackStatus.Ok).length;
    expect(ok).toBeGreaterThan(100);
    // Honest results pass, with a forward-backward distance of a few hundredths of a pixel.
    const honest = status.slice();
    lk.verifyBackward(pa, pb, { ...request, status: honest });
    expect(Array.from(honest).filter((s) => s === TrackStatus.Ok).length).toBeGreaterThanOrEqual(
      0.97 * ok,
    );
    expect(median(Array.from(fbError).filter(Number.isFinite))).toBeLessThan(0.1);

    // Push every second result 3 pixels off: those must be rejected, the others kept.
    const spoiled = to.slice();
    for (let k = 0; k < n; k += 2) spoiled[2 * k] += 3;
    const checked = status.slice();
    lk.verifyBackward(pa, pb, { ...request, to: spoiled, status: checked });
    let rejected = 0;
    let wrong = 0;
    let keptGood = 0;
    let good = 0;
    for (let k = 0; k < n; k++) {
      if (status[k] !== TrackStatus.Ok) {
        expect(checked[k]).toBe(status[k]);
        continue;
      }
      if (k % 2 === 0) {
        wrong++;
        if (checked[k] === TrackStatus.ForwardBackward) rejected++;
      } else {
        good++;
        if (checked[k] === TrackStatus.Ok) keptGood++;
      }
    }
    expect(rejected).toBeGreaterThanOrEqual(0.95 * wrong);
    expect(keptGood).toBeGreaterThanOrEqual(0.97 * good);

    // With a mask, only the marked features are checked.
    const masked = status.slice();
    const only = new Uint8Array(n);
    only[0] = 1;
    lk.verifyBackward(pa, pb, { ...request, to: spoiled, status: masked }, only);
    for (let k = 1; k < n; k++) expect(masked[k]).toBe(status[k]);
  });
});

describe('LucasKanade statuses', () => {
  function trackPoints(
    a: GrayImage,
    b: GrayImage,
    points: number[],
    options: Partial<LucasKanadeOptions> = {},
    guess?: number[],
  ): { status: number[]; to: number[]; residual: number[] } {
    const lk = new LucasKanade(options);
    const n = points.length / 2;
    const from = Float64Array.from(points);
    const to = guess ? Float64Array.from(guess) : new Float64Array(2 * n).fill(-7);
    const status = new Uint8Array(n);
    const residual = new Float32Array(n);
    const levels = Math.min(3, a.width >= 96 ? 3 : 2);
    lk.track(pyramidOf(a, levels), pyramidOf(b, levels), {
      count: n,
      from,
      to,
      useInitialGuess: guess !== undefined,
      status,
      residual,
    });
    return { status: Array.from(status), to: Array.from(to), residual: Array.from(residual) };
  }

  /** A grey image with one bright square whose top-left corner is at (x, y). */
  function square(x: number, y: number, size = 128): GrayImage {
    const image = blankImage(size, size, 60);
    fillRect(image, x, y, x + 30, y + 30, 200);
    return image;
  }

  it('tracks a corner of a drawn square exactly', () => {
    const r = trackPoints(square(40, 44), square(43.5, 42.25), [40.5, 44.5]);
    expect(r.status[0]).toBe(TrackStatus.Ok);
    expect(r.to[0]).toBeCloseTo(44, 1);
    expect(r.to[1]).toBeCloseTo(42.75, 1);
  });

  it('refuses flat patches and straight edges: LowTexture', () => {
    const a = square(40, 44);
    // In the middle of the square, in the background, and half-way along an edge.
    const r = trackPoints(a, a, [55.5, 59.5, 100.5, 100.5, 55.5, 44.5, 40.5, 59.5]);
    expect(r.status).toEqual([
      TrackStatus.LowTexture,
      TrackStatus.LowTexture,
      TrackStatus.LowTexture,
      TrackStatus.LowTexture,
    ]);
    // Failed features leave `to` untouched and report no residual.
    expect(r.to).toEqual(new Array(8).fill(-7));
    expect(r.residual.every(Number.isNaN)).toBe(true);
  });

  it('reports features that start or end outside the trackable area: OutOfBounds', () => {
    const a = square(40, 44);
    // Too close to the edge to cut a window.
    expect(trackPoints(a, a, [4.5, 60.5, 60.5, 125.5]).status).toEqual([
      TrackStatus.OutOfBounds,
      TrackStatus.OutOfBounds,
    ]);
    // A corner that moves out of the image.
    const gone = square(118, 44);
    const r = trackPoints(
      square(100, 44),
      gone,
      [100.5, 44.5, 130.5, 74.5],
      {},
      [140, 44.5, 160, 74.5],
    );
    expect(r.status[0]).toBe(TrackStatus.OutOfBounds);
    expect(r.status[1]).toBe(TrackStatus.OutOfBounds);
    // Guesses that are not numbers are refused, not propagated.
    expect(trackPoints(a, a, [40.5, 44.5], {}, [NaN, 10]).status[0]).toBe(TrackStatus.OutOfBounds);
    expect(trackPoints(a, a, [40.5, 44.5], {}, [Infinity, 10]).status[0]).toBe(
      TrackStatus.OutOfBounds,
    );
    expect(trackPoints(a, a, [NaN, 44.5]).status[0]).toBe(TrackStatus.OutOfBounds);
  });

  it('does not accept a patch that has become something else', () => {
    const a = renderPlane(plane, camera, poseA);
    const other = renderPlane(
      { ...plane, texture: new ProceduralTexture({ seed: 99 }) },
      camera,
      poseA,
    );
    const lk = new LucasKanade();
    const from = cornersOf(a);
    const n = from.length / 2;
    const to = new Float64Array(2 * n);
    const status = new Uint8Array(n);
    lk.track(pyramidOf(a), pyramidOf(other), {
      count: n,
      from,
      to,
      status,
      residual: new Float32Array(n),
    });
    const counts = new Array<number>(6).fill(0);
    for (const s of status) counts[s]++;
    // Nearly everything is refused, for one reason or another.
    expect(counts[TrackStatus.Ok]).toBeLessThan(0.1 * n);
    expect(counts[TrackStatus.HighResidual] + counts[TrackStatus.NotConverged]).toBeGreaterThan(
      0.6 * n,
    );
  });

  it('reports NotConverged when the iterations run out far from the answer', () => {
    // One iteration per level, and a demand for a precision it cannot reach in one.
    const r = trackPoints(square(40, 44), square(46, 44), [40.5, 44.5], {
      maxIterations: 1,
      epsilon: 1e-5,
      coarseEpsilon: 1e-5,
    });
    expect(r.status[0]).toBe(TrackStatus.NotConverged);
    const enough = trackPoints(square(40, 44), square(46, 44), [40.5, 44.5]);
    expect(enough.status[0]).toBe(TrackStatus.Ok);
    expect(enough.to[0]).toBeCloseTo(46.5, 1);
  });

  it('rejects a contrast change beyond the allowed gain', () => {
    const a = square(40, 44);
    const faint = blankImage(128, 128, 60);
    fillRect(faint, 40, 44, 70, 74, 95); // a quarter of the contrast
    expect(trackPoints(a, faint, [40.5, 44.5]).status[0]).toBe(TrackStatus.HighResidual);
    expect(trackPoints(a, faint, [40.5, 44.5], { minGain: 0.2 }).status[0]).toBe(TrackStatus.Ok);
  });

  it('never returns NaN, whatever the images', () => {
    const rng = new Rng(12);
    const images = [
      blankImage(96, 96, 0),
      blankImage(96, 96, 255),
      noiseImage(96, 96, rng),
      square(30, 30, 96),
    ];
    const points: number[] = [];
    for (let k = 0; k < 40; k++) points.push(rng.range(-5, 101), rng.range(-5, 101));
    for (const a of images) {
      for (const b of images) {
        for (const brightness of ['none', 'bias', 'gain-bias'] as const) {
          const r = trackPoints(a, b, points, { brightness });
          r.status.forEach((s, k) => {
            if (s === TrackStatus.Ok) {
              expect(Number.isFinite(r.to[2 * k]) && Number.isFinite(r.to[2 * k + 1])).toBe(true);
              expect(Number.isFinite(r.residual[k])).toBe(true);
            } else {
              expect(r.to[2 * k]).toBe(-7);
            }
          });
        }
      }
    }
  });
});

describe('LucasKanade interface', () => {
  it('tracks between pyramids of different sizes when told the scale', () => {
    // The same view at half the resolution: a second camera with a smaller sensor.
    const small = new PinholeCamera(320, 240, camera.fx / 2);
    const a = renderPlane(plane, camera, poseA);
    const b = renderPlane(plane, small, shifted(6, -4));
    const lk = new LucasKanade();
    const from = cornersOf(a);
    const n = from.length / 2;
    const to = new Float64Array(2 * n);
    const truth = new Float64Array(2 * n);
    const warps = new Float64Array(4 * n);
    const uv = new Float64Array(2);
    for (let k = 0; k < n; k++) {
      mapPixel(plane, camera, poseA, from[2 * k], from[2 * k + 1], small, shifted(6, -4), uv);
      truth.set(uv, 2 * k);
      // Start a few pixels off, as a coarse search would.
      to[2 * k] = uv[0] + 1.5;
      to[2 * k + 1] = uv[1] - 1;
      warps.set([0.5, 0, 0, 0.5], 4 * k);
    }
    const status = new Uint8Array(n);
    lk.track(pyramidOf(a, 4), pyramidOf(b, 3), {
      count: n,
      from,
      to,
      useInitialGuess: true,
      warps,
      status,
      residual: new Float32Array(n),
    });
    const errors: number[] = [];
    for (let k = 0; k < n; k++) {
      if (status[k] === TrackStatus.Ok)
        errors.push(Math.hypot(to[2 * k] - truth[2 * k], to[2 * k + 1] - truth[2 * k + 1]));
    }
    if (LOG)
      console.log(
        `half-size second image: median ${median(errors).toFixed(4)} n=${errors.length}/${n}`,
      );
    expect(errors.length).toBeGreaterThan(0.7 * n);
    expect(median(errors)).toBeLessThan(0.1);
  });

  it('is deterministic and does not modify its inputs', () => {
    const a = renderPlane(plane, camera, poseA);
    const b = renderPlane(plane, camera, shifted(3.7, 2.2));
    const from = cornersOf(a);
    const n = from.length / 2;
    const run = (): { to: Float64Array; status: Uint8Array; residual: Float32Array } => {
      const lk = new LucasKanade();
      const to = new Float64Array(2 * n);
      const status = new Uint8Array(n);
      const residual = new Float32Array(n);
      lk.trackBidirectional(pyramidOf(a), pyramidOf(b), {
        count: n,
        from,
        to,
        status,
        residual,
        maxForwardBackwardError: 0.5,
      });
      return { to, status, residual };
    };
    const fromBefore = from.slice();
    const first = run();
    const second = run();
    expect(second.to).toEqual(first.to);
    expect(second.status).toEqual(first.status);
    expect(second.residual).toEqual(first.residual);
    expect(from).toEqual(fromBefore);
  });

  it('checks its options and the pyramids it is given', () => {
    expect(() => new LucasKanade({ halfWindow: 0 })).toThrow();
    expect(() => new LucasKanade({ halfWindow: 2.5 })).toThrow();
    expect(() => new LucasKanade({ minGain: 0 })).toThrow();
    expect(() => new LucasKanade({ minGain: 1.5 })).toThrow();
    const lk = new LucasKanade({ halfWindow: 7 });
    expect(lk.border).toBe(9);
    expect(lk.options).toEqual({ ...DEFAULT_LUCAS_KANADE_OPTIONS, halfWindow: 7 });
    const image = noiseImage(64, 64, new Rng(1));
    const thin = pyramidOf(image, 2, 4); // border too narrow for a 15×15 window
    const request = {
      count: 1,
      from: Float64Array.of(32, 32),
      to: new Float64Array(2),
      status: new Uint8Array(1),
      residual: new Float32Array(1),
    };
    expect(() => lk.track(thin, thin, request)).toThrow(/padding/);
    // A single-level pyramid needs no border at all.
    const flat = pyramidOf(image, 1, 2);
    expect(() => lk.track(flat, flat, request)).not.toThrow();
    // No features: nothing happens.
    expect(() => lk.track(flat, flat, { ...request, count: 0 })).not.toThrow();
  });
});
