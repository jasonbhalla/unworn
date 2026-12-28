/**
 * The tracking cameras' pictures, in a real browser: that a picture agrees
 * with the lens model it was drawn for, that the headset tracks its own head
 * from the pictures, and that a run can be repeated.
 *
 * Needs Chrome, Chromium or Edge, and the built files (`npm run test:browser`
 * builds them first).
 *
 * `UNWORN_CAMERA_REPORT=1 npm run test:browser -- tracking-cameras --silent=false`
 * prints the figures these tests measure, and checks two more lenses and
 * views. `UNWORN_CAMERA_REPORT=measurements` also runs the measurements
 * quoted in docs/feature-tracking.md ("On the headset's own cameras") and
 * prints them, which takes a quarter of an hour with a graphics card. With
 * `UNWORN_CAMERA_PICTURES=<directory>` the pictures looked at are saved there.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLivingRoom } from '../src/sim/room.js';
import { HeadsetPage } from './page.js';
import { decodePng, isGreen, isRed, share } from './testing/png.js';
import type { CameraLab, ModelCheck, RunOptions } from './testing/tracking-cameras-page.js';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const bundle = readFileSync(here('../dist/unworn.js'), 'utf8');
const fixture = readFileSync(here('./testing/app.html'));

const REPORT = !!process.env.UNWORN_CAMERA_REPORT;
const MEASURE = process.env.UNWORN_CAMERA_REPORT === 'measurements';
const PICTURES = process.env.UNWORN_CAMERA_PICTURES;
const log = (text: string) => {
  if (REPORT) console.log(text);
};
const save = (name: string, dataUrl: string | undefined) => {
  if (!PICTURES || !dataUrl) return;
  mkdirSync(PICTURES, { recursive: true });
  writeFileSync(join(PICTURES, name), Buffer.from(dataUrl.split(',')[1], 'base64'));
};

let server: Server;
let url: string;

beforeAll(async () => {
  // What runs in the page (cli/testing/tracking-cameras-page.ts), as one script.
  const built = await build({
    root: here('..'),
    configFile: false,
    logLevel: 'warn',
    publicDir: false,
    build: {
      write: false,
      target: 'es2022',
      minify: false,
      lib: {
        entry: here('./testing/tracking-cameras-page.ts'),
        formats: ['es'],
        fileName: () => 'tracking-cameras-page.js',
      },
    },
  });
  const outputs = (Array.isArray(built) ? built : [built]) as { output: { code?: string }[] }[];
  const script = outputs[0].output[0].code ?? '';

  server = createServer((request, response) => {
    const path = request.url?.split('?')[0];
    if (path === '/') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(
        '<!doctype html><meta charset="utf-8"><title>Tracking cameras</title>' +
          '<script type="module" src="/tracking-cameras-page.js"></script>',
      );
    } else if (path === '/tracking-cameras-page.js') {
      response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      response.end(script);
    } else if (path === '/app.html') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(fixture);
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(() => {
  server.close();
});

const f = (value: number, digits = 2) => value.toFixed(digits);
const describeCheck = (name: string, check: ModelCheck) =>
  `${name}  corners ${check.found}/${check.expected}, ${f(check.nearest, 0)} to ${f(check.farthest, 0)} px from the centre;  ` +
  `against the model: rms ${f(check.rmsPixels, 3)} px, max ${f(check.maxPixels, 3)}, mean (${f(check.meanU, 3)}, ${f(check.meanV, 3)});  ` +
  `against the reference picture: rms ${f(check.referenceRmsPixels, 3)} px, max ${f(check.referenceMaxPixels, 3)}`;

describe("the tracking cameras' pictures", () => {
  let page: HeadsetPage;
  /** Call a function of `cameraLab` in the page. */
  const lab = async <K extends keyof CameraLab>(
    name: K,
    ...args: Parameters<CameraLab[K]>
  ): Promise<ReturnType<CameraLab[K]>> =>
    (await page.evaluate(
      `cameraLab.${name}(${args.map((a) => JSON.stringify(a)).join(', ')})`,
      600_000,
    )) as ReturnType<CameraLab[K]>;

  beforeAll(async () => {
    // The page's own clock stays real: the lab times its work with it.
    page = await HeadsetPage.open({ url, bundle, clock: 'realtime' });
    await page.evaluate(
      'new Promise((resolve) => { const wait = () => (window.cameraLab ? resolve(true) : setTimeout(wait, 20)); wait(); })',
    );
    log(`WebGL renderer: ${await lab('renderer')}`);
  });
  afterAll(() => page.close());

  // Each lens, with the target in the middle of the picture, slanted, and out towards a
  // corner. An ideal pinhole is drawn in one perspective view; the others from a cube.
  it.each([
    ['pinhole', 'frontal'],
    ['pinhole', 'oblique'],
    ['pinhole', 'wide'],
    ['distorted', 'frontal'],
    ['distorted', 'wide'],
    ['fisheye', 'oblique'],
    ['fisheye', 'wide'],
    ...(REPORT
      ? [
          ['distorted', 'oblique'],
          ['fisheye', 'frontal'],
        ]
      : []),
  ])('shows the room where the %s lens model puts it (%s view)', async (lens, view) => {
    const check: ModelCheck = await lab('modelCheck', { lens, view, picture: !!PICTURES });
    save(`model-${lens}-${view}.png`, check.picture);
    save(`model-${lens}-${view}-reference.png`, check.reference);
    log(describeCheck(`${lens.padEnd(9)} ${view.padEnd(7)}`, check));
    // Most of the target's 64 inner corners are in the picture, and all of those are found.
    expect(check.expected).toBeGreaterThanOrEqual(50);
    expect(check.found).toBe(check.expected);
    // Each is where the lens model puts it, to a small fraction of a pixel, with no common
    // offset. The bound is the accuracy of finding a corner in a picture this sharp.
    expect(check.rmsPixels).toBeLessThan(0.08);
    expect(check.maxPixels).toBeLessThan(0.16);
    expect(Math.hypot(check.meanU, check.meanV)).toBeLessThan(0.02);
    // And where the same search finds it in a picture of the target made on the processor,
    // ray by ray through the lens model: the error of finding is common to both.
    expect(check.referenceRmsPixels).toBeLessThan(0.05);
    expect(check.referenceMaxPixels).toBeLessThan(0.1);
  });

  it('can tell a picture from one for a lens a third of a pixel off', async () => {
    const check = await lab('modelCheck', {
      lens: 'pinhole',
      against: 'pinhole, off by a third of a pixel',
      view: 'wide',
    });
    log(describeCheck('pinhole against one (0.3, -0.2) px off, wide', check));
    expect(check.found).toBe(check.expected);
    // The model's principal point is (0.3, −0.2) px from the picture's: every corner is
    // found that far from where the model puts it.
    expect(check.meanU).toBeCloseTo(-0.3, 1);
    expect(check.meanV).toBeCloseTo(0.2, 1);
    expect(check.rmsPixels).toBeGreaterThan(0.3);
    expect(check.referenceRmsPixels).toBeGreaterThan(0.3);
  });

  it('draws a lens the same from the cube as directly', async () => {
    // The ideal pinhole both ways, with the target across the edge between two faces of
    // the cube: what differs is the cube and nothing else, the error of finding included.
    for (const view of REPORT ? ['wide', 'frontal', 'oblique'] : ['wide']) {
      const check = await lab('pathCheck', view);
      log(
        `direct against cube, ${view}: ${check.corners} corners apart by rms ${f(check.rmsPixels, 3)} px, ` +
          `max ${f(check.maxPixels, 3)} px; pictures differ by ${f(check.meanDifference, 2)} grey levels on average, ` +
          `${check.maxDifference} at most`,
      );
      expect(check.corners).toBeGreaterThanOrEqual(50);
      expect(check.rmsPixels).toBeLessThan(0.04);
      expect(check.maxPixels).toBeLessThan(0.08);
      expect(check.meanDifference).toBeLessThan(1);
    }
  });

  it('holds with one sample a pixel and with noise, less finely', async () => {
    const cases: [string, string, 'one sample a pixel' | 'noise'][] = [
      ['pinhole', 'frontal', 'one sample a pixel'],
      ['distorted', 'frontal', 'one sample a pixel'],
      ['fisheye', 'wide', 'one sample a pixel'],
      ['pinhole', 'frontal', 'noise'],
      ['fisheye', 'wide', 'noise'],
    ];
    for (const [lens, view, what] of cases) {
      const check = await lab(
        'modelCheck',
        what === 'noise'
          ? { lens, view, noise: { fullWell: 4000, readNoise: 5 } }
          : { lens, view, supersample: 1 },
      );
      log(describeCheck(`${lens} ${view}, ${what}:`, check));
      expect(check.found).toBe(check.expected);
      expect(check.rmsPixels).toBeLessThan(0.1);
      expect(check.maxPixels).toBeLessThan(0.25);
      expect(Math.hypot(check.meanU, check.meanV)).toBeLessThan(0.03);
    }
  });

  it('gives the sensor its noise: seeded, and of the size stated', async () => {
    const noise = await lab('noiseCheck');
    log(
      `noise over ${noise.pixels} pixels in the middle of the range: mean ${f(noise.mean, 3)}, ` +
        `sd ${f(noise.sd, 2)} grey levels; same key again: ${noise.repeatDiffers} pixels differ; ` +
        `another key: ${f(100 * noise.otherKeySame, 1)} % the same; without noise, another key: ${noise.cleanDiffers} differ; ` +
        `against the processor's arithmetic: ${f(100 * noise.twinDiffers, 1)} % differ by one level, ${noise.twinFar} by more`,
    );
    expect(noise.pixels).toBeGreaterThan(50_000);
    // About two grey levels, as the full well and the read noise give, and no brighter or
    // darker on average. (The mean is taken against a picture without noise that is itself
    // rounded to whole levels, half levels upward, which accounts for a tenth of a level.)
    expect(noise.sd).toBeGreaterThan(1.5);
    expect(noise.sd).toBeLessThan(3);
    expect(Math.abs(noise.mean)).toBeLessThan(0.3);
    // The shader and `sensorValue` are the same arithmetic: computed here from the picture
    // without noise, whose light is known to within its rounding, no pixel is more than
    // one level away.
    expect(noise.twinFar).toBe(0);
    expect(noise.twinDiffers).toBeLessThan(0.4);
    // The same exposure drawn twice is the same picture, bit for bit; another key, another noise.
    expect(noise.repeatDiffers).toBe(0);
    expect(noise.otherKeySame).toBeLessThan(0.4);
    // Without noise the key changes nothing.
    expect(noise.cleanDiffers).toBe(0);
  });

  // A turn of the head and a walk across the room, on pictures with one sample a pixel so
  // that it is quick where the browser draws in software.
  const course: RunOptions['phases'] = [
    { name: 'start', actions: [], seconds: 1 },
    {
      name: 'turn',
      actions: [{ type: 'lookBy', yaw: 1.2, pitch: -0.25, seconds: 1.2 }],
      seconds: 1.3,
    },
    { name: 'walk', actions: [{ type: 'walkTo', x: 1.0, z: 0.9 }], seconds: 2 },
  ];

  it('lets the headset track its own head through a turn and a walk', async () => {
    const run = await lab('run', {
      seed: 1,
      supersample: 1,
      phases: course,
      measure: true,
      picture: !!PICTURES,
    });
    save('tracked-left-camera.png', run.picture);
    for (const phase of run.phases) {
      log(
        `${phase.name.padEnd(5)} position off by at most ${f(phase.maxPositionMm, 1)} mm (rms ${f(phase.rmsPositionMm, 1)}), ` +
          `orientation ${f(phase.maxOrientationDeg)}°, head moved ${f(phase.travelled)} m`,
      );
    }
    log(
      `${run.exposures} exposures, ${f(run.featuresPerImage, 0)} features a picture (fewest ${run.fewestFeatures}); ` +
        `pixel error ${f(run.measured!.coreRmsPixels, 3)} px (core), ${f(100 * run.measured!.outlierFraction, 1)} % beyond 2 px; ` +
        `${f(run.wallMs / 1000, 1)} s of real time: draw ${f(run.drawMs)} ms, read ${f(run.readMs)} ms, track ${f(run.trackMs)} ms an exposure`,
    );
    expect(run.features).toBe('images');
    const [start, turn, walk] = run.phases;
    expect(start.tracking).toBe(true);
    // The head really turned and the wearer really walked.
    expect(turn.travelled).toBeGreaterThan(0.08);
    expect(walk.travelled).toBeGreaterThan(0.7);
    // Within 30 mm and 1.5° of the truth throughout, a second after switching on.
    for (const phase of [turn, walk]) {
      expect(phase.tracking).toBe(true);
      expect(phase.maxPositionMm).toBeLessThan(30);
      expect(phase.maxOrientationDeg).toBeLessThan(1.5);
    }
    // A picture for every exposure (30 a second for 4.3 s), each with plenty of features in it.
    expect(run.exposures).toBeGreaterThanOrEqual(128);
    expect(run.frames).toBeGreaterThanOrEqual(126);
    expect(run.featuresPerImage).toBeGreaterThan(120);
    expect(run.fewestFeatures).toBeGreaterThan(80);
    // No id was given to a second point.
    expect(run.reusedIds).toBe(0);
    expect(run.retiredIds).toBeGreaterThan(50);
    // The features stay on their points of the room.
    expect(run.measured!.coreRmsPixels).toBeLessThan(0.5);
    expect(run.measured!.outlierFraction).toBeLessThan(0.12);
  });

  it('gives the same run for the same seed, on the same machine', async () => {
    // On pictures half the size each way, for speed: what is tested is that nothing in
    // the chain from the graphics card to the filter differs from one run to the next.
    const short: RunOptions = { supersample: 1, cameraScale: 0.5, phases: course.slice(0, 2) };
    const a = await lab('run', { ...short, seed: 4 });
    const b = await lab('run', { ...short, seed: 4 });
    const other = await lab('run', { ...short, seed: 5, phases: course.slice(0, 1) });
    for (const run of [a, b, other]) {
      log(
        `set up in ${f(run.setUpMs, 0)} ms, ran ${run.exposures} exposures in ${f(run.wallMs, 0)} ms: ` +
          `draw ${f(run.drawMs)} ms, read ${f(run.readMs)} ms, track ${f(run.trackMs)} ms an exposure`,
      );
    }
    expect(a.exposures).toBeGreaterThanOrEqual(68);
    expect(a.phases.every((phase) => phase.tracking)).toBe(true);
    // Every picture the same, bit for bit, and so every pose the tracker came to.
    expect(b.phases.map((phase) => phase.pictureHash)).toEqual(
      a.phases.map((phase) => phase.pictureHash),
    );
    expect(b.phases.map((phase) => phase.pose)).toEqual(a.phases.map((phase) => phase.pose));
    expect(b.filter).toEqual(a.filter);
    // Another seed: another room, other noise, another run.
    expect(other.phases[0].pictureHash).not.toBe(a.phases[0].pictureHash);
    expect(other.phases[0].pose).not.toEqual(a.phases[0].pose);
  });
});

describe('a WebXR page on a headset that tracks from its cameras’ pictures', () => {
  let page: HeadsetPage;
  beforeAll(async () => {
    page = await HeadsetPage.open({
      url: `${url}app.html`,
      bundle,
      renderScale: 0.25,
      device: 'virtual-reality',
      tracking: 'vio',
      features: 'images',
    });
    // One sample a pixel: quick where the browser draws in software.
    await page.evaluate('window.unworn.trackingCameras.supersample = 1');
  });
  afterAll(() => page.close());

  it('tracks from the pictures, and still draws what the wearer sees', async () => {
    expect(await page.evaluate('window.unworn.headset.tracker.features')).toBe('images');
    const session = await page.enterXR();
    expect(session.mode).toBe('immersive-vr');
    const before = (await page.command('status')) as Record<string, any>;
    expect(before.tracking.standIn).toBe(false);
    expect(before.tracking.tracking).toBe(true);
    expect(before.tracking.positionErrorMm).toBeLessThan(30);
    expect(
      await page.evaluate('window.unworn.headset.tracker.frontEnd.tracker.stats(0).live'),
    ).toBeGreaterThan(100);

    await page.command('look', { yaw: 90 });
    const after = (await page.command('status')) as Record<string, any>;
    expect(after.tracking.tracking).toBe(true);
    expect(after.tracking.positionErrorMm).toBeLessThan(30);
    expect(after.tracking.orientationErrorDeg).toBeLessThan(1);
    // The pictures are drawn with the same WebGL context as the wearer's view, in between
    // its frames, and must leave it as they found it: the page's own drawing still comes
    // out, with the green cube that is to the wearer's left now ahead.
    const picture = decodePng((await page.screenshot({ view: 'app' })).data);
    expect(share(picture, isGreen)).toBeGreaterThan(0.01);
    expect(share(picture, isRed)).toBe(0);
  });
});

// The measurements of docs/feature-tracking.md. Not part of the ordinary run.
describe.runIf(MEASURE)('measurements', { timeout: 3_600_000 }, () => {
  let page: HeadsetPage;
  const lab = async <K extends keyof CameraLab>(
    name: K,
    ...args: Parameters<CameraLab[K]>
  ): Promise<ReturnType<CameraLab[K]>> =>
    (await page.evaluate(
      `cameraLab.${name}(${args.map((a) => JSON.stringify(a)).join(', ')})`,
      900_000,
    )) as ReturnType<CameraLab[K]>;
  beforeAll(async () => {
    page = await HeadsetPage.open({ url, bundle, clock: 'realtime' });
    await page.evaluate(
      'new Promise((resolve) => { const wait = () => (window.cameraLab ? resolve(true) : setTimeout(wait, 20)); wait(); })',
    );
  });
  afterAll(() => page.close());

  const lookAround = [
    { type: 'lookBy', yaw: 1.5, pitch: -0.2, seconds: 1 },
    { type: 'lookBy', yaw: -2.5, pitch: 0.3, seconds: 1.5 },
    { type: 'lookBy', yaw: 1.0, pitch: -0.1, seconds: 1 },
  ] as const;
  const motions: RunOptions['phases'] = [
    { name: 'start', actions: [], seconds: 1.5 },
    { name: 'standing', actions: [], seconds: 10 },
    { name: 'looking around', actions: [...lookAround, ...lookAround], seconds: 8 },
    {
      name: 'shake',
      actions: [
        { type: 'shake', axis: 'yaw', amplitude: 0.35, hz: 1.5, cycles: 6 },
        { type: 'shake', axis: 'pitch', amplitude: 0.25, hz: 1.2, cycles: 4 },
      ],
      seconds: 8,
    },
    {
      name: 'walk',
      actions: [
        { type: 'walkTo', x: 1.4, z: 1.0 },
        { type: 'walkTo', x: -1.2, z: 1.3 },
        { type: 'walkTo', x: 0.15, z: 1.35 },
      ],
      seconds: 12,
    },
  ];
  const seeds = [1, 2, 3, 4, 5];
  // Where the room puts the wearer at the start: [x, z] on the floor, facing −z.
  const start = createLivingRoom(1).start.position;
  const [startX, startZ] = start;

  it('images against emulated features, motion by motion', async () => {
    log('\nTracking error, position rms / max in mm and orientation max in degrees:');
    for (const features of ['emulated', 'images'] as const) {
      const sums = motions.map(() => ({ rms: 0, max: 0, deg: 0 }));
      for (const seed of seeds) {
        const run = await lab('run', {
          seed,
          features,
          phases: motions,
          measure: features === 'images',
        });
        log(
          `${features.padEnd(8)} seed ${seed}: ` +
            run.phases
              .slice(1)
              .map(
                (p) =>
                  `${p.name} ${f(p.rmsPositionMm, 1)}/${f(p.maxPositionMm, 1)} mm ${f(p.maxOrientationDeg)}°`,
              )
              .join(' | ') +
            `  [${f(run.wallMs / 39.5, 0)} ms of real time a simulated second]`,
        );
        const r = run.rejections;
        log(
          `         filter: ${run.filter.featuresUsed} features used; left out: ${r.tooShort} too short, ` +
            `${r.triangulation} no position, ${r.chiSquare} at the gate, ${r.overBudget} over budget`,
        );
        run.phases.forEach((p, i) => {
          sums[i].rms += p.rmsPositionMm ** 2;
          sums[i].max = Math.max(sums[i].max, p.maxPositionMm);
          sums[i].deg = Math.max(sums[i].deg, p.maxOrientationDeg);
        });
        if (run.measured) {
          const m = run.measured;
          log(
            `         ${f(run.featuresPerImage, 0)} features a picture (fewest ${run.fewestFeatures}); ` +
              `tracks: ${m.tracks}, mean ${f(m.meanTrackFrames, 1)} frames, median ${m.medianTrackFrames}, longest ${m.longestTrackFrames}; ` +
              `pixel error: core ${f(m.coreRmsPixels, 3)} px, median ${f(m.medianPixels, 3)}, 95th percentile ${f(m.p95Pixels)}, ` +
              `${f(100 * m.outlierFraction, 1)} % beyond 2 px, ${f(100 * m.outlierTrackFraction, 1)} % of tracks; ` +
              `draw ${f(run.drawMs)} read ${f(run.readMs)} track ${f(run.trackMs)} ms an exposure`,
          );
        }
      }
      log(
        `${features.padEnd(8)} all seeds: ` +
          sums
            .slice(1)
            .map(
              (s, i) =>
                `${motions[i + 1].name} rms ${f(Math.sqrt(s.rms / seeds.length), 1)} max ${f(s.max, 1)} mm ${f(s.deg)}°`,
            )
            .join(' | '),
      );
    }
  });

  it('emulated features as exact as the real ones', async () => {
    // The same course with emulated features given 0.26 px of noise, the core of what the
    // feature tracker was measured at, where they have 0.7 px by default.
    const sums = motions.map(() => ({ rms: 0, max: 0, deg: 0 }));
    for (const seed of seeds) {
      const run = await lab('run', {
        seed,
        features: 'emulated',
        emulatedPixelNoise: 0.26,
        phases: motions,
      });
      run.phases.forEach((p, i) => {
        sums[i].rms += p.rmsPositionMm ** 2;
        sums[i].max = Math.max(sums[i].max, p.maxPositionMm);
        sums[i].deg = Math.max(sums[i].deg, p.maxOrientationDeg);
      });
    }
    log(
      `\nemulated, 0.26 px of noise, all seeds: ` +
        sums
          .slice(1)
          .map(
            (s, i) =>
              `${motions[i + 1].name} rms ${f(Math.sqrt(s.rms / seeds.length), 1)} max ${f(s.max, 1)} mm ${f(s.deg)}°`,
          )
          .join(' | '),
    );
  });

  it('two settings that were tried', async () => {
    const three = [1, 2, 3];
    const course = async (options: Partial<RunOptions>) => {
      const rms = motions.map(() => 0);
      let beyond = 0,
        length = 0,
        features = 0;
      for (const seed of three) {
        const run = await lab('run', { seed, phases: motions, measure: true, ...options });
        run.phases.forEach((p, i) => (rms[i] += p.rmsPositionMm ** 2 / three.length));
        beyond += run.measured!.outlierFraction / three.length;
        length += run.measured!.meanTrackFrames / three.length;
        features += run.featuresPerImage / three.length;
      }
      return (
        `position rms ${rms
          .slice(1)
          .map((v) => f(Math.sqrt(v), 1))
          .join(' / ')} mm; ` +
        `${f(features, 0)} features a picture, tracks of ${f(length, 1)} frames, ${f(100 * beyond, 1)} % beyond 2 px`
      );
    };
    log('\nThe pixel error the filter is told (seeds 1 to 3, the whole course):');
    for (const toldPixelNoise of [0.25, 0.5, 0.7, 1]) {
      log(`${toldPixelNoise} px: ${await course({ toldPixelNoise })}`);
    }
    log('\nThe least corner strength of the feature tracker (seeds 1 to 3, the whole course):');
    for (const minEigenvalue of [1, 4, 16]) {
      log(`${minEigenvalue}: ${await course({ minEigenvalue })}`);
    }
  });

  it('plain views: the ceiling, the window, a bare wall', async () => {
    // The wearer goes somewhere and looks at something for eight seconds, the head never
    // quite still: a slow shake, a slow nod, and a step to the side and back.
    const there: RunOptions['phases'][number]['actions'] = [
      { type: 'shake', axis: 'yaw', amplitude: 0.12, hz: 0.5, cycles: 2 },
      { type: 'shake', axis: 'pitch', amplitude: 0.08, hz: 0.5, cycles: 2 },
    ];
    type Actions = RunOptions['phases'][number]['actions'];
    // Where the wearer stands, and the step to the side and back that they take there.
    const aside: [number, number] = [startX + 0.3, startZ];
    const views: { name: string; go: Actions; home: [number, number]; step: [number, number] }[] = [
      { name: 'the room ahead', go: [], home: start, step: aside },
      {
        name: 'the ceiling',
        go: [{ type: 'lookTo', yaw: 0, pitch: 1.3, seconds: 1.5 }],
        home: start,
        step: aside,
      },
      {
        name: 'the floor',
        go: [{ type: 'lookTo', yaw: 0, pitch: -1.3, seconds: 1.5 }],
        home: start,
        step: aside,
      },
      {
        name: 'the window',
        go: [{ type: 'lookTo', yaw: -Math.PI / 2, pitch: 0.1, seconds: 1.5 }],
        home: start,
        step: [startX, startZ - 0.3],
      },
      {
        name: 'the top of the far wall',
        go: [{ type: 'lookTo', yaw: 0.5, pitch: 0.7, seconds: 1.5 }],
        home: start,
        step: aside,
      },
      {
        name: 'a bare wall from 0.6 m',
        go: [
          { type: 'walkTo', x: 1.9, z: 1.6 },
          { type: 'lookTo', yaw: -Math.PI / 2, pitch: 0.25, seconds: 1.5 },
        ],
        home: [1.9, 1.6],
        step: [1.9, 1.3],
      },
    ];
    log('\nPlain views (seeds 1 to 3; eight seconds at each):');
    for (const view of views) {
      const phases: RunOptions['phases'] = [
        { name: 'start', actions: [], seconds: 1.5 },
        { name: 'go', actions: view.go, seconds: 4 },
        {
          name: 'there',
          actions: [
            ...there,
            { type: 'walkTo', x: view.step[0], z: view.step[1], speed: 0.15 },
            { type: 'walkTo', x: view.home[0], z: view.home[1], speed: 0.15 },
          ],
          seconds: 8,
        },
        // And looks back into the room from where they started.
        {
          name: 'back',
          actions: [
            { type: 'lookTo', yaw: 0, pitch: 0, seconds: 1.5 },
            { type: 'walkTo', x: startX, z: startZ },
          ],
          seconds: 5,
        },
      ];
      for (const seed of [1, 2, 3]) {
        const images = await lab('run', {
          seed,
          phases,
          measure: true,
          measurePhase: 2,
          picture: !!PICTURES && seed === 1,
        });
        const emulated = await lab('run', { seed, phases, features: 'emulated' });
        save(`plain-${view.name.replace(/[^a-z0-9]+/g, '-')}.png`, images.picture);
        const p = images.phases[2],
          e = emulated.phases[2],
          m = images.measured!;
        log(
          `${view.name.padEnd(24)} seed ${seed}: ${f(p.featuresPerImage, 0)} features a picture (fewest ${p.fewestFeatures}); ` +
            `pixel error core ${f(m.coreRmsPixels, 3)} px, ${f(100 * m.outlierFraction, 1)} % beyond 2 px, tracks of ${f(m.meanTrackFrames, 0)} frames; ` +
            `position rms ${f(p.rmsPositionMm, 1)} max ${f(p.maxPositionMm, 1)} mm, orientation max ${f(p.maxOrientationDeg)}° ` +
            `(emulated: ${f(e.featuresPerImage, 0)} features, rms ${f(e.rmsPositionMm, 1)} max ${f(e.maxPositionMm, 1)} mm, ${f(e.maxOrientationDeg)}°); ` +
            `back in the room, off by ${f(images.endPositionMm, 1)} mm (emulated ${f(emulated.endPositionMm, 1)})` +
            (p.tracking ? '' : '  TRACKING LOST'),
        );
      }
    }
  });

  it('the wearer in the pictures', async () => {
    type Phases = RunOptions['phases'];
    const begin: Phases[number] = { name: 'start', actions: [], seconds: 1.5 };
    // A point this far to the wearer's right of, above the floor and ahead of where they stand.
    const ahead = (right: number, up: number, forward: number): [number, number, number] => [
      startX + right,
      up,
      startZ - forward,
    ];
    const cases: { name: string; phases: Phases }[] = [
      {
        // Looking down at their own body and hands, the head moving a little.
        name: 'looking down at the floor',
        phases: [
          begin,
          {
            name: 'go',
            actions: [{ type: 'lookTo', yaw: 0, pitch: -1.3, seconds: 1.5 }],
            seconds: 2,
          },
          {
            name: 'there',
            actions: [
              { type: 'shake', axis: 'yaw', amplitude: 0.12, hz: 0.5, cycles: 2 },
              { type: 'shake', axis: 'pitch', amplitude: 0.08, hz: 0.5, cycles: 2 },
              { type: 'walkTo', x: startX + 0.3, z: startZ, speed: 0.15 },
              { type: 'walkTo', x: startX, z: startZ, speed: 0.15 },
            ],
            seconds: 8,
          },
        ],
      },
      {
        // A hand held up 40 cm in front of the face and moved from side to side, the head still.
        name: 'a hand waved before the face',
        phases: [
          begin,
          {
            name: 'go',
            actions: [],
            hands: [
              { hand: 'right', actions: [{ type: 'reachTo', target: ahead(0.05, 1.5, 0.4) }] },
            ],
            seconds: 2,
          },
          {
            name: 'there',
            actions: [],
            hands: [
              {
                hand: 'right',
                actions: [0, 1, 2, 3].flatMap(() => [
                  { type: 'reachTo' as const, target: ahead(-0.2, 1.55, 0.4), seconds: 1 },
                  { type: 'reachTo' as const, target: ahead(0.2, 1.45, 0.4), seconds: 1 },
                ]),
              },
            ],
            seconds: 8,
          },
        ],
      },
    ];
    log('\nThe wearer in the pictures (seeds 1 to 3; eight seconds each):');
    for (const { name, phases } of cases) {
      for (const seed of [1, 2, 3]) {
        const line: string[] = [];
        for (const wearer of [true, false]) {
          const run = await lab('run', {
            seed,
            phases,
            wearer,
            measure: true,
            measurePhase: 2,
            picture: !!PICTURES && seed === 1 && wearer,
          });
          save(`wearer-${name.replace(/[^a-z0-9]+/g, '-')}.png`, run.picture);
          const p = run.phases[2],
            m = run.measured!;
          line.push(
            `${wearer ? 'drawn' : 'not drawn'}: ${f(p.featuresPerImage, 0)} features, ` +
              `${f(100 * m.outlierFraction, 1)} % beyond 2 px, core ${f(m.coreRmsPixels, 3)} px, ` +
              `position rms ${f(p.rmsPositionMm, 1)} max ${f(p.maxPositionMm, 1)} mm, ${f(p.maxOrientationDeg)}°`,
          );
        }
        log(`${name.padEnd(30)} seed ${seed}: ${line.join(' | ')}`);
      }
    }
  });

  it('what an exposure costs', async () => {
    // Short, so that it can be run where the browser draws in software:
    // UNWORN_CHROME_ARGS="--disable-gpu" with -t "exposure costs".
    const phases = [motions[0], { ...motions[2], seconds: 4 }];
    const seconds = 5.5;
    log(`\nCost (${await lab('renderer')}), 5.5 simulated seconds of looking around:`);
    const emulated = await lab('run', { seed: 1, features: 'emulated', phases });
    log(`emulated features: ${f(emulated.wallMs / seconds, 0)} ms of real time a simulated second`);
    for (const supersample of [1, 2, 3, 4]) {
      const run = await lab('run', { seed: 1, supersample, phases });
      log(
        `pictures, ${supersample} sample${supersample > 1 ? 's' : ''} along a pixel: ` +
          `draw ${f(run.drawMs)} ms, read ${f(run.readMs)} ms, track ${f(run.trackMs)} ms an exposure; ` +
          `${f(run.wallMs / seconds, 0)} ms of real time a simulated second`,
      );
    }
  });

  it('samples a pixel: what they cost and what they buy', async () => {
    log('\nSamples along each side of a pixel (seeds 1 to 3, the whole course):');
    for (const supersample of [1, 2, 3, 4]) {
      const rms = motions.map(() => 0);
      let core = 0,
        median = 0,
        beyond = 0,
        draw = 0,
        read = 0,
        track = 0,
        real = 0;
      const seeds = [1, 2, 3];
      for (const seed of seeds) {
        const run = await lab('run', { seed, supersample, phases: motions, measure: true });
        const m = run.measured!;
        run.phases.forEach((p, i) => (rms[i] += p.rmsPositionMm ** 2 / seeds.length));
        core += m.coreRmsPixels / seeds.length;
        median += m.medianPixels / seeds.length;
        beyond += m.outlierFraction / seeds.length;
        draw += run.drawMs / seeds.length;
        read += run.readMs / seeds.length;
        track += run.trackMs / seeds.length;
        real += run.wallMs / 39.5 / seeds.length;
      }
      log(
        `${supersample}: pixel error core ${f(core, 3)} px, median ${f(median, 3)}, ${f(100 * beyond, 1)} % beyond 2 px; ` +
          `position rms ${rms
            .slice(1)
            .map((v) => f(Math.sqrt(v), 1))
            .join(' / ')} mm; ` +
          `draw ${f(draw)} read ${f(read)} track ${f(track)} ms an exposure; ` +
          `${f(real, 0)} ms of real time a simulated second`,
      );
    }
  });
});
