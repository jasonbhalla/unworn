/**
 * The tracker end to end, on simulated sensors: accuracy, consistency,
 * robustness, timing behaviour and speed.
 *
 * Set UNWORN_VIO_REPORT=1 to print the measured numbers, and
 * UNWORN_VIO_LONG=1 to add the long runs (many seeds, a full minute each).
 */

import { describe, expect, it } from 'vitest';
import { DEG, Rng, pose, quat, v3 } from '../../math/index.js';
import { CONSUMER_MEMS_IMU } from '../../sim/imu.js';
import type { FeatureFrame, ImuSample } from '../types.js';
import {
  HeadTrajectory,
  SensorSimulation,
  alignAtStart,
  emptyTrajectorySample,
  makeRoomLandmarks,
  monoRig,
  poseError,
  quadRig,
  runTracker,
  stereoRig,
} from './testing/index.js';
import type { NaturalMotionOptions, RunResult, SimulationOptions } from './testing/index.js';
import { ImuPropagator, ImuState } from './imu-propagation.js';
import { Vio, emptyVioState } from './vio.js';

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
const REPORT = env?.UNWORN_VIO_REPORT === '1';
const LONG = env?.UNWORN_VIO_LONG === '1';
const report = (...lines: string[]) => {
  if (REPORT) for (const line of lines) console.log(line);
};

/** A head moving naturally in the test room, seen by a stereo rig, with an imperfect IMU. */
function sequence(
  seed: number,
  duration: number,
  overrides: Partial<SimulationOptions> = {},
  motion: NaturalMotionOptions = {},
): SimulationOptions {
  const rng = new Rng(seed);
  return {
    trajectory: HeadTrajectory.natural(rng.fork('trajectory'), motion),
    rig: stereoRig(),
    landmarks: makeRoomLandmarks(rng.fork('room')),
    seed,
    duration,
    frameLatency: 0.02,
    // Biases at switch-on that the tracker has to find: 5 mg-class accelerometer, 0.3°/s gyroscope.
    initialAccelBias: [0.04, -0.03, 0.05],
    initialGyroBias: [0.004, -0.003, 0.002],
    ...overrides,
  };
}

const FAST = { fastRotation: { start: 20, end: 24, peakRate: 200 * DEG } };

const describeRun = (r: RunResult): string =>
  `path ${r.pathLength.toFixed(1)} m; final: position ${(r.final.error.distance * 1e3).toFixed(1)} mm ` +
  `(${(r.driftFraction * 100).toFixed(3)} % of path), orientation ${(r.final.error.angle / DEG).toFixed(3)}°, ` +
  `tilt ${(r.final.error.tilt / DEG).toFixed(3)}°, heading ${(r.final.error.yaw / DEG).toFixed(3)}°; ` +
  `worst: position ${(r.maxPosition * 1e3).toFixed(1)} mm, orientation ${(r.maxRotation / DEG).toFixed(3)}°; ` +
  `NEES position ${r.meanPositionNees.toFixed(2)}, orientation ${r.meanRotationNees.toFixed(2)}, heading ${r.meanYawNees.toFixed(2)}; ` +
  `${(r.frameMs / r.frames).toFixed(2)} ms/frame, ${((r.imuMs / r.imuSamples) * 1e3).toFixed(2)} µs/IMU sample`;

const rms = (values: number[]) => Math.sqrt(values.reduce((s, x) => s + x * x, 0) / values.length);
const mean = (values: number[]) => values.reduce((s, x) => s + x, 0) / values.length;

describe('accuracy', () => {
  it('a minute of natural head motion with a stereo rig', () => {
    const r = runTracker({ simulation: sequence(1, 60, {}, FAST) });
    report(`[accuracy] stereo, 60 s, seed 1: ${describeRun(r)}`);
    // The sequence is what the requirement describes.
    expect(r.initializedAt).toBeCloseTo(0.5, 2);
    expect(r.pathLength).toBeGreaterThan(20);
    const truth = emptyTrajectorySample();
    let peakRate = 0;
    let peakSpeed = 0;
    for (let t = 0; t < 60; t += 0.01) {
      r.simulation.options.trajectory.sample(t, truth);
      peakRate = Math.max(peakRate, v3.length(truth.angularVelocity));
      peakSpeed = Math.max(peakSpeed, v3.length(truth.velocity));
    }
    expect(peakRate).toBeGreaterThan(180 * DEG);
    expect(peakSpeed).toBeGreaterThan(0.5);
    // Required: under 1 % of the distance, 1° of orientation, 0.3° of tilt.
    expect(r.driftFraction).toBeLessThan(0.003);
    expect(r.final.error.angle).toBeLessThan(1 * DEG);
    expect(r.final.error.tilt).toBeLessThan(0.3 * DEG);
    // Never far off on the way either.
    expect(r.maxPosition).toBeLessThan(0.1);
    expect(r.maxRotation).toBeLessThan(1.5 * DEG);
  }, 60_000);

  it('holds for other paths, a slower IMU and less pixel noise', () => {
    const cases: [string, SimulationOptions][] = [
      ['seed 2', sequence(2, 30, {}, FAST)],
      ['seed 3, IMU at 500 Hz', sequence(3, 30, { imuRate: 500 }, FAST)],
      ['seed 4, 0.5 px noise', sequence(4, 30, { pixelNoise: 0.5 }, FAST)],
    ];
    for (const [name, simulation] of cases) {
      const r = runTracker({ simulation });
      report(`[accuracy] stereo, 30 s, ${name}: ${describeRun(r)}`);
      expect(r.driftFraction, name).toBeLessThan(0.005);
      expect(r.final.error.angle, name).toBeLessThan(1 * DEG);
      expect(r.final.error.tilt, name).toBeLessThan(0.3 * DEG);
    }
  }, 60_000);

  it('finds the sensor biases', () => {
    const r = runTracker({ simulation: sequence(5, 30) });
    const state = r.vio.state();
    const gyro = v3.distance(state.gyroBias, r.simulation.imu.trueGyroBias);
    const accel = v3.distance(state.accelBias, r.simulation.imu.trueAccelBias);
    report(
      `[accuracy] bias error after 30 s: gyroscope ${gyro.toExponential(2)} rad/s, accelerometer ${accel.toFixed(4)} m/s²`,
    );
    expect(gyro).toBeLessThan(5e-4);
    expect(accel).toBeLessThan(0.03);
  }, 60_000);

  it('works with one camera while the head moves, and with four fisheye cameras', () => {
    const mono = runTracker({ simulation: sequence(6, 20, { rig: monoRig() }) });
    report(`[accuracy] one camera, 20 s: ${describeRun(mono)}`);
    expect(mono.driftFraction).toBeLessThan(0.01);
    expect(mono.final.error.angle).toBeLessThan(1 * DEG);
    const quad = runTracker({
      simulation: sequence(6, 20, { rig: quadRig(), featuresPerCamera: 80 }),
    });
    report(`[accuracy] four fisheye cameras, 20 s: ${describeRun(quad)}`);
    expect(quad.driftFraction).toBeLessThan(0.005);
    expect(quad.final.error.angle).toBeLessThan(1 * DEG);
  }, 60_000);

  it('holds still when the headset is at rest or barely moving', () => {
    const still = (seed: number, rig = stereoRig()): SimulationOptions => ({
      ...sequence(seed, 20, { rig }),
      trajectory: HeadTrajectory.stationary(pose.pose([0.3, 1.6, 0.2], [0, 0, 0, 1])),
    });
    // The sway of someone standing: a few centimetres, a few degrees.
    const sway = { translationScale: 0.03, rotationScale: 0.08 };
    const rest = [71, 72, 73].map((seed) => runTracker({ simulation: still(seed) }));
    const swaying = [71, 72, 73].map((seed) =>
      runTracker({ simulation: sequence(seed, 20, {}, sway) }),
    );
    report(
      `[accuracy] stereo at rest, 20 s, 3 seeds: final position rms ${(rms(rest.map((r) => r.final.error.distance)) * 1e3).toFixed(1)} mm, ` +
        `heading rms ${(rms(rest.map((r) => r.final.error.yaw)) / DEG).toFixed(3)}°, tilt rms ${(rms(rest.map((r) => r.final.error.tilt)) / DEG).toFixed(3)}°`,
      `[accuracy] stereo, swaying a few centimetres, 20 s, 3 seeds: final position rms ${(rms(swaying.map((r) => r.final.error.distance)) * 1e3).toFixed(1)} mm, ` +
        `heading rms ${(rms(swaying.map((r) => r.final.error.yaw)) / DEG).toFixed(3)}°, tilt rms ${(rms(swaying.map((r) => r.final.error.tilt)) / DEG).toFixed(3)}°`,
    );
    for (const r of [...rest, ...swaying]) {
      expect(r.final.error.distance).toBeLessThan(0.04);
      expect(r.final.error.angle).toBeLessThan(1 * DEG);
    }
    // At rest nothing separates accelerometer bias from tilt: the tilt error
    // stays what the bias made it at the start (0.05 m/s² is 0.3°), and the
    // filter knows it.
    for (const r of rest) expect(r.meanRotationNees).toBeLessThan(6);
  }, 60_000);

  it.runIf(LONG)(
    'long: one camera at rest is the known weak case',
    () => {
      const still: SimulationOptions = {
        ...sequence(81, 30, { rig: monoRig() }),
        trajectory: HeadTrajectory.stationary(pose.pose([0.3, 1.6, 0.2], [0, 0, 0, 1])),
      };
      const sway = { translationScale: 0.03, rotationScale: 0.08 };
      const rest = runTracker({ simulation: still });
      const swaying = [81, 82, 83, 84].map((seed) =>
        runTracker({ simulation: sequence(seed, 30, { rig: monoRig() }, sway) }),
      );
      report(
        `[long] one camera at rest, 30 s: position error ${rest.final.error.distance.toFixed(2)} m (reported sigma ${rest.final.positionSigma.toFixed(2)} m), ` +
          `orientation ${(rest.final.error.angle / DEG).toFixed(2)}°, features used ${rest.featuresUsed}`,
        `[long] one camera, swaying a few centimetres, 30 s, 4 seeds: final position rms ${(rms(swaying.map((r) => r.final.error.distance)) * 1e3).toFixed(0)} mm, ` +
          `heading rms ${(rms(swaying.map((r) => r.final.error.yaw)) / DEG).toFixed(2)}°, NEES position ${mean(swaying.map((r) => r.meanPositionNees)).toFixed(1)}, orientation ${mean(swaying.map((r) => r.meanRotationNees)).toFixed(1)}`,
      );
      expect(Number.isFinite(rest.final.error.distance)).toBe(true);
    },
    600_000,
  );

  it.runIf(LONG)(
    'long: twenty one-minute runs',
    () => {
      const runs = Array.from({ length: 20 }, (_, i) =>
        runTracker({ simulation: sequence(100 + i, 60, {}, FAST) }),
      );
      report(
        `[long] 20 seeds × 60 s, stereo: final position rms ${(rms(runs.map((r) => r.final.error.distance)) * 1e3).toFixed(1)} mm, ` +
          `worst ${(Math.max(...runs.map((r) => r.final.error.distance)) * 1e3).toFixed(1)} mm; ` +
          `drift mean ${(mean(runs.map((r) => r.driftFraction)) * 100).toFixed(3)} %, worst ${(Math.max(...runs.map((r) => r.driftFraction)) * 100).toFixed(3)} %; ` +
          `orientation rms ${(rms(runs.map((r) => r.final.error.angle)) / DEG).toFixed(3)}°, worst ${(Math.max(...runs.map((r) => r.final.error.angle)) / DEG).toFixed(3)}°; ` +
          `tilt rms ${(rms(runs.map((r) => r.final.error.tilt)) / DEG).toFixed(3)}°, worst ${(Math.max(...runs.map((r) => r.final.error.tilt)) / DEG).toFixed(3)}°; ` +
          `NEES position ${mean(runs.map((r) => r.meanPositionNees)).toFixed(2)}, orientation ${mean(runs.map((r) => r.meanRotationNees)).toFixed(2)}, heading ${mean(runs.map((r) => r.meanYawNees)).toFixed(2)}`,
      );
      for (const r of runs) {
        expect(r.driftFraction).toBeLessThan(0.005);
        expect(r.final.error.angle).toBeLessThan(1 * DEG);
        expect(r.final.error.tilt).toBeLessThan(0.3 * DEG);
      }
    },
    600_000,
  );
});

describe('consistency', () => {
  it('the reported uncertainty matches the error (NEES near 3) over several seeds', () => {
    const seeds = LONG ? Array.from({ length: 24 }, (_, i) => 200 + i) : [11, 12, 13, 14, 15, 16];
    const runs = seeds.map((seed) => runTracker({ simulation: sequence(seed, 20) }));
    const position = mean(runs.map((r) => r.meanPositionNees));
    const rotation = mean(runs.map((r) => r.meanRotationNees));
    const yaw = mean(runs.map((r) => r.meanYawNees));
    report(
      `[consistency] ${seeds.length} seeds × 20 s: NEES position ${position.toFixed(2)} (expected 3), ` +
        `orientation ${rotation.toFixed(2)} (expected 3), heading ${yaw.toFixed(2)} (expected 1)`,
    );
    // Overconfidence shows as a large NEES; a filter that is far too cautious as a small one.
    expect(position).toBeGreaterThan(1);
    expect(position).toBeLessThan(5);
    expect(rotation).toBeGreaterThan(1);
    expect(rotation).toBeLessThan(5);
    expect(yaw).toBeGreaterThan(0.3);
    expect(yaw).toBeLessThan(2.5);
  }, 120_000);

  it('first-estimate Jacobians: features teach the filter nothing about absolute heading', () => {
    // Tell the filter, just after it starts, that its heading is unknown to
    // one radian. Features cannot say which way is north, so that uncertainty
    // must still be there at the end. With plain Jacobians the filter
    // "learns" its heading from nothing, and moves it.
    const run = (firstEstimateJacobians: boolean) => {
      let injected = false;
      return runTracker({
        simulation: sequence(21, 12),
        vio: { firstEstimateJacobians },
        onEvent: (vio) => {
          if (vio.initialized && !injected) {
            injected = true;
            const filter = vio.estimator;
            filter.covariance[1 * filter.stride + 1] += 1;
          }
        },
      });
    };
    const withFej = run(true);
    const without = run(false);
    report(
      `[consistency] heading uncertainty set to 57.3° at start; after 12 s it reads ` +
        `${(withFej.final.yawSigma / DEG).toFixed(3)}° with first-estimate Jacobians (heading error ${(withFej.final.error.yaw / DEG).toFixed(3)}°) and ` +
        `${(without.final.yawSigma / DEG).toFixed(3)}° without (heading error ${(without.final.error.yaw / DEG).toFixed(2)}°)`,
    );
    expect(withFej.final.yawSigma).toBeGreaterThan(0.9999);
    expect(Math.abs(withFej.final.error.yaw)).toBeLessThan(0.5 * DEG);
    expect(without.final.yawSigma).toBeLessThan(0.2);
    // The relative motion is still right in both: only the unobservable part differs.
    expect(withFej.driftFraction).toBeLessThan(0.005);
  }, 60_000);
});

describe('robustness', () => {
  /** Run a sequence, checking after every frame that the estimate and its covariance are sane. */
  function guarded(simulation: SimulationOptions) {
    const state = emptyVioState();
    let frames = 0;
    const result = runTracker({
      simulation,
      onEvent: (vio, _t, kind) => {
        if (kind !== 'frame' || !vio.initialized) return;
        frames++;
        vio.state(state);
        const sum =
          state.localFromImu.p[0] +
          state.localFromImu.p[1] +
          state.localFromImu.p[2] +
          state.localFromImu.q[0] +
          state.localFromImu.q[3] +
          state.velocity[0] +
          state.velocity[2] +
          state.gyroBias[1] +
          state.accelBias[1];
        if (!Number.isFinite(sum)) throw new Error('estimate is not finite');
        const filter = vio.estimator;
        for (let i = 0; i < filter.dim; i++) {
          const variance = filter.covariance[i * filter.stride + i];
          if (!(variance > 0) || !Number.isFinite(variance)) {
            throw new Error(`variance ${i} is ${variance}`);
          }
        }
      },
    });
    expect(frames).toBeGreaterThan(100);
    expect(result.vio.initialized).toBe(true);
    return result;
  }
  const at = (r: RunResult, t: number) =>
    r.samples.reduce((best, s) => (Math.abs(s.t - t) < Math.abs(best.t - t) ? s : best));
  const outage = (name: string, r: RunResult, start: number, end: number) => {
    const before = at(r, start - 0.2);
    const during = at(r, end - 0.05);
    const after = at(r, end + 3);
    report(
      `[robustness] ${name}: position sigma ${(before.positionSigma * 1e3).toFixed(1)} → ${(during.positionSigma * 1e3).toFixed(1)} mm, ` +
        `error ${(before.error.distance * 1e3).toFixed(1)} → ${(during.error.distance * 1e3).toFixed(1)} mm, ` +
        `velocity error ${during.velocityError.toFixed(3)} → ${after.velocityError.toFixed(3)} m/s after 3 s; ` +
        `final position ${(r.final.error.distance * 1e3).toFixed(1)} mm, orientation ${(r.final.error.angle / DEG).toFixed(3)}°`,
    );
    return { before, during, after };
  };

  it('no frames at all for two seconds: uncertainty grows, then tracking resumes', () => {
    const r = guarded(sequence(31, 18, { frameGaps: [{ start: 8, end: 10 }] }));
    const { before, during, after } = outage('no frames for 2 s', r, 8, 10);
    expect(during.positionSigma).toBeGreaterThan(3 * before.positionSigma);
    // Inertial data alone for two seconds: centimetres, as its covariance says.
    expect(during.error.distance).toBeLessThan(0.25);
    expect(during.positionNees).toBeLessThan(20);
    // Back on features: velocity is observable again at once; position keeps the offset it gained.
    expect(after.velocityError).toBeLessThan(0.03);
    expect(r.final.error.tilt).toBeLessThan(0.3 * DEG);
    expect(r.final.error.distance).toBeLessThan(during.error.distance + 0.05);
  }, 60_000);

  it('every feature lost for a second and a half (frames arrive empty)', () => {
    const r = guarded(sequence(32, 18, { blackouts: [{ start: 8, end: 9.5, camera: 'all' }] }));
    const { before, during, after } = outage('all features lost for 1.5 s', r, 8, 9.5);
    expect(during.positionSigma).toBeGreaterThan(1.3 * before.positionSigma);
    expect(during.error.distance).toBeLessThan(0.15);
    expect(after.velocityError).toBeLessThan(0.03);
    expect(r.final.error.angle).toBeLessThan(1 * DEG);
  }, 60_000);

  it('one camera of the pair dark for five seconds', () => {
    const r = guarded(sequence(33, 18, { blackouts: [{ start: 6, end: 11, camera: 1 }] }));
    outage('one camera dark for 5 s', r, 6, 11);
    expect(r.maxPosition).toBeLessThan(0.08);
    expect(r.final.error.angle).toBeLessThan(1 * DEG);
    expect(r.driftFraction).toBeLessThan(0.01);
  }, 60_000);

  it('a burst of mismatched features', () => {
    const clean = guarded(sequence(34, 18));
    const r = guarded(sequence(34, 18, { outliers: [{ start: 6, end: 10, probability: 0.3 }] }));
    report(
      `[robustness] 30 % outliers for 4 s: final position ${(r.final.error.distance * 1e3).toFixed(1)} mm ` +
        `(clean run ${(clean.final.error.distance * 1e3).toFixed(1)} mm), orientation ${(r.final.error.angle / DEG).toFixed(3)}° ` +
        `(clean ${(clean.final.error.angle / DEG).toFixed(3)}°), worst position ${(r.maxPosition * 1e3).toFixed(1)} mm`,
    );
    expect(r.maxPosition).toBeLessThan(0.08);
    expect(r.final.error.angle).toBeLessThan(1 * DEG);
    expect(r.driftFraction).toBeLessThan(0.01);
  }, 60_000);

  it('duplicate and out-of-order samples and frames are ignored', () => {
    const simulation = sequence(35, 6);
    const run = (corrupt: boolean) => {
      const vio = new Vio({ cameras: simulation.rig, imuNoise: CONSUMER_MEMS_IMU });
      const rng = new Rng(99);
      const pastImu: ImuSample[] = [];
      const pastFrames: FeatureFrame[] = [];
      let staleReports = 0;
      for (const event of new SensorSimulation(simulation).events()) {
        if (event.kind === 'imu') {
          vio.addImu(event.sample);
          if (!corrupt) continue;
          // Copies: the simulation reuses its sample object.
          pastImu.push({
            tNs: event.sample.tNs,
            gyro: v3.clone(event.sample.gyro),
            accel: v3.clone(event.sample.accel),
          });
          if (rng.float() < 0.05) vio.addImu(event.sample); // the same sample twice
          if (rng.float() < 0.05) vio.addImu(pastImu[rng.int(pastImu.length)]); // an old one again
          if (rng.float() < 0.01) {
            vio.addImu({
              tNs: event.sample.tNs + 1,
              gyro: v3.vec3(NaN, 0, 0),
              accel: v3.vec3(0, 9.8, 0),
            });
          }
        } else {
          vio.addFeatureFrame(event.frame);
          if (!corrupt) continue;
          pastFrames.push(event.frame);
          if (rng.float() < 0.2 && vio.addFeatureFrame(event.frame).status === 'stale') {
            staleReports++;
          }
          if (rng.float() < 0.2) {
            const old = pastFrames[rng.int(pastFrames.length)];
            if (vio.addFeatureFrame(old).status === 'stale') staleReports++;
          }
        }
      }
      return { vio, staleReports };
    };
    const clean = run(false);
    const dirty = run(true);
    const totals = dirty.vio.diagnostics().totals;
    expect(totals.imuSamplesDropped).toBeGreaterThan(300);
    expect(totals.framesDropped).toBeGreaterThan(20);
    expect(dirty.staleReports).toBeGreaterThan(20);
    // Not merely survived: the estimate is bit for bit what it is without them.
    const a = clean.vio.state();
    const b = dirty.vio.state();
    expect(Array.from(b.localFromImu.p)).toEqual(Array.from(a.localFromImu.p));
    expect(Array.from(b.localFromImu.q)).toEqual(Array.from(a.localFromImu.q));
    expect(Array.from(b.accelBias)).toEqual(Array.from(a.accelBias));
    expect(Array.from(dirty.vio.poseCovariance())).toEqual(Array.from(clean.vio.poseCovariance()));
  }, 60_000);

  it('garbage observations are counted and dropped', () => {
    const simulation = sequence(36, 3);
    const vio = new Vio({ cameras: simulation.rig, imuNoise: CONSUMER_MEMS_IMU });
    let rejected = 0;
    for (const event of new SensorSimulation(simulation).events()) {
      if (event.kind === 'imu') vio.addImu(event.sample);
      else {
        const observations = [
          ...event.frame.observations,
          { id: 900001, camera: 7, u: 10, v: 10 },
          { id: 900002, camera: 0, u: NaN, v: 10 },
          { id: 900003, camera: -1, u: 10, v: 10 },
          { ...event.frame.observations[0] },
        ];
        const r = vio.addFeatureFrame({ tNs: event.frame.tNs, observations });
        if (r.status === 'processed') {
          expect(r.observationsRejected).toBe(4);
          rejected += r.observationsRejected;
        }
      }
    }
    expect(rejected).toBeGreaterThan(100);
    expect(Number.isFinite(vio.state().localFromImu.p[0])).toBe(true);
  });
});

describe('time', () => {
  it('is reproducible: the same seed gives the same estimate, bit for bit', () => {
    const a = runTracker({ simulation: sequence(41, 8) });
    const b = runTracker({ simulation: sequence(41, 8) });
    const c = runTracker({ simulation: sequence(42, 8) });
    expect(Array.from(a.vio.state().localFromImu.p)).toEqual(
      Array.from(b.vio.state().localFromImu.p),
    );
    expect(Array.from(a.vio.state().localFromImu.q)).toEqual(
      Array.from(b.vio.state().localFromImu.q),
    );
    expect(Array.from(a.vio.poseCovariance())).toEqual(Array.from(b.vio.poseCovariance()));
    expect(Array.from(a.vio.state().localFromImu.p)).not.toEqual(
      Array.from(c.vio.state().localFromImu.p),
    );
  }, 60_000);

  it('frames that arrive late are used at their own time', () => {
    const results = [0, 0.02, 0.05, 0.1].map((frameLatency) =>
      runTracker({ simulation: sequence(43, 15, { frameLatency }) }),
    );
    report(
      `[time] final position error by frame latency 0 / 20 / 50 / 100 ms: ` +
        results.map((r) => `${(r.final.error.distance * 1e3).toFixed(1)} mm`).join(' / ') +
        `; rms over the run: ` +
        results.map((r) => `${(r.rmsPosition * 1e3).toFixed(1)} mm`).join(' / '),
    );
    for (const r of results) {
      expect(r.driftFraction).toBeLessThan(0.01);
      expect(r.final.error.angle).toBeLessThan(1 * DEG);
      // The filter is one frame's latency behind; the estimate is not.
      expect(r.rmsPosition).toBeLessThan(0.03);
    }
    const late = results[3].vio;
    const d = late.diagnostics();
    expect(late.state().tNs - d.filterTimeNs).toBeGreaterThan(60e6);
    expect(late.state().tNs - d.filterTimeNs).toBeLessThan(140e6);
  }, 60_000);

  it('a frame older than the filter is refused; a frame ahead of the IMU waits', () => {
    const simulation = sequence(44, 3, { frameLatency: 0 });
    const vio = new Vio({ cameras: simulation.rig, imuNoise: CONSUMER_MEMS_IMU });
    const early = vio.addFeatureFrame({ tNs: 1, observations: [] });
    expect(early.status).toBe('not-initialized');
    let processed = 0;
    let deferred = 0;
    let last: FeatureFrame | null = null;
    const pendingImu: ImuSample[] = [];
    for (const event of new SensorSimulation(simulation).events()) {
      if (event.kind === 'imu') {
        // Hold IMU samples back by 3 ms so that frames get ahead of them.
        pendingImu.push({
          tNs: event.sample.tNs,
          gyro: v3.clone(event.sample.gyro),
          accel: v3.clone(event.sample.accel),
        });
        if (pendingImu.length > 3) vio.addImu(pendingImu.shift() as ImuSample);
        continue;
      }
      if (!vio.initialized) continue;
      const r = vio.addFeatureFrame(event.frame);
      if (r.status === 'deferred') deferred++;
      if (r.status === 'processed') processed++;
      last = event.frame;
    }
    expect(deferred).toBeGreaterThan(50);
    expect(processed).toBe(0);
    // Deferred frames were used once the IMU caught up.
    const d = vio.diagnostics();
    expect(d.totals.framesProcessed).toBeGreaterThanOrEqual(deferred - 1);
    expect(d.lastFrame?.status).toBe('processed');
    expect(d.clones.length).toBeGreaterThan(4);
    // The same frame again is stale.
    for (const sample of pendingImu) vio.addImu(sample);
    expect(vio.addFeatureFrame(last as FeatureFrame).status).toBe('stale');
  });

  it('predict extrapolates to display time, within its limit', () => {
    const simulation = sequence(45, 12, {}, FAST);
    const trajectory = simulation.trajectory;
    const truth = emptyTrajectorySample();
    const predicted = emptyVioState();
    const now = emptyVioState();
    let worldFromLocal: ReturnType<typeof alignAtStart> | null = null;
    const errors: Record<number, { position: number[]; angle: number[] }> = {};
    const horizons = [0, 0.011, 0.022, 0.05];
    for (const h of horizons) errors[h] = { position: [], angle: [] };
    const result = runTracker({
      simulation,
      onEvent: (vio, tNs, kind) => {
        if (kind !== 'imu' || !vio.initialized) return;
        if (!worldFromLocal) {
          vio.state(now);
          trajectory.sample(now.tNs * 1e-9, truth);
          worldFromLocal = alignAtStart(truth.worldFromImu, now.localFromImu);
          return;
        }
        if (tNs % 50_000_000 !== 0 || tNs < 3e9) return;
        for (const h of horizons) {
          const target = tNs + Math.round(h * 1e9);
          vio.predict(target, predicted);
          expect(predicted.tNs).toBe(target);
          trajectory.sample(target * 1e-9, truth);
          const e = poseError(worldFromLocal, truth.worldFromImu, predicted.localFromImu);
          errors[h].position.push(e.distance);
          errors[h].angle.push(e.angle);
        }
      },
    });
    report(
      `[time] prediction error (rms position / orientation) at horizon ` +
        horizons
          .map(
            (h) =>
              `${(h * 1e3).toFixed(0)} ms: ${(rms(errors[h].position) * 1e3).toFixed(2)} mm / ${(rms(errors[h].angle) / DEG).toFixed(3)}°`,
          )
          .join('; '),
    );
    // Extrapolating 22 ms (two frames of a 90 Hz display) costs little over the estimate itself.
    expect(rms(errors[0.022].position)).toBeLessThan(rms(errors[0].position) + 0.002);
    expect(rms(errors[0.022].angle)).toBeLessThan(rms(errors[0].angle) + 0.1 * DEG);
    expect(rms(errors[0.05].position)).toBeLessThan(rms(errors[0].position) + 0.01);

    // Beyond the limit the prediction stops at the limit and says so.
    const vio = result.vio;
    const head = vio.state();
    const far = vio.predict(head.tNs + 2e9);
    expect(far.tNs).toBe(head.tNs + 0.1e9);
    const back = vio.predict(head.tNs - 2e9);
    expect(back.tNs).toBe(head.tNs - 0.1e9);
    // Predicting for now is the state itself.
    const same = vio.predict(head.tNs);
    expect(Array.from(same.localFromImu.p)).toEqual(Array.from(head.localFromImu.p));
    expect(pose.difference(same.localFromImu, head.localFromImu).angle).toBeLessThan(1e-9);
  }, 60_000);
});

describe('interface', () => {
  it('reports nothing before it is initialised and starts over after reset', () => {
    const simulation = sequence(51, 3);
    const vio = new Vio({ cameras: simulation.rig, imuNoise: CONSUMER_MEMS_IMU });
    expect(vio.initialized).toBe(false);
    expect(Array.from(vio.state().localFromImu.q)).toEqual([0, 0, 0, 1]);
    expect(Array.from(vio.poseCovariance())).toEqual(new Array(36).fill(0));
    expect(vio.diagnostics().clones).toEqual([]);
    for (const event of new SensorSimulation(simulation).events()) {
      if (event.kind === 'imu') vio.addImu(event.sample);
      else vio.addFeatureFrame(event.frame);
    }
    expect(vio.initialized).toBe(true);
    const d = vio.diagnostics();
    expect(d.initialized).toBe(true);
    expect(d.clones.length).toBeGreaterThan(4);
    expect(d.clones.length).toBeLessThanOrEqual(vio.config.windowSize);
    for (let i = 1; i < d.clones.length; i++) {
      expect(d.clones[i].tNs).toBeGreaterThan(d.clones[i - 1].tNs);
    }
    expect(d.liveTracks).toBeGreaterThan(50);
    expect(d.totals.framesProcessed).toBeGreaterThan(60);
    expect(d.totals.featuresUsed).toBeGreaterThan(100);
    expect(d.lastFrame?.status).toBe('processed');
    // The pose covariance is symmetric with positive variances.
    const P = vio.poseCovariance();
    for (let i = 0; i < 6; i++) {
      expect(P[6 * i + i]).toBeGreaterThan(0);
      for (let j = 0; j < 6; j++) expect(P[6 * i + j]).toBe(P[6 * j + i]);
    }
    vio.reset();
    expect(vio.initialized).toBe(false);
    expect(vio.diagnostics().totals.framesProcessed).toBe(0);
    expect(vio.addFeatureFrame({ tNs: 5e9, observations: [] }).status).toBe('not-initialized');
  });

  it('triangulated features in the diagnostics are where the landmarks are', () => {
    const simulation = sequence(52, 6);
    const truth = emptyTrajectorySample();
    let worldFromLocal: ReturnType<typeof alignAtStart> | null = null;
    const distances: number[] = [];
    const landmarks = simulation.landmarks;
    runTracker({
      simulation,
      onEvent: (vio, _t, kind) => {
        if (!vio.initialized) return;
        if (!worldFromLocal) {
          const s = vio.state();
          simulation.trajectory.sample(s.tNs * 1e-9, truth);
          worldFromLocal = alignAtStart(truth.worldFromImu, s.localFromImu);
        }
        if (kind !== 'frame') return;
        for (const feature of vio.diagnostics().lastUpdateFeatures) {
          const world = pose.transformPoint(worldFromLocal, feature.position);
          // Distance to the nearest landmark of the room.
          let best = Infinity;
          for (let i = 0; i < landmarks.length; i += 3) {
            const d = Math.hypot(
              landmarks[i] - world[0],
              landmarks[i + 1] - world[1],
              landmarks[i + 2] - world[2],
            );
            if (d < best) best = d;
          }
          distances.push(best);
        }
      },
    });
    expect(distances.length).toBeGreaterThan(500);
    distances.sort((a, b) => a - b);
    const median = distances[distances.length >> 1];
    report(
      `[interface] triangulated features: median distance to the true landmark ${(median * 1e3).toFixed(1)} mm over ${distances.length} features`,
    );
    expect(median).toBeLessThan(0.05);
  }, 60_000);

  it('keeps yaw at zero and the origin at the start', () => {
    const simulation = sequence(53, 2, {}, { restAngles: [1.2, 0.2, -0.1] });
    const vio = new Vio({ cameras: simulation.rig, imuNoise: CONSUMER_MEMS_IMU });
    for (const event of new SensorSimulation(simulation).events()) {
      if (event.kind === 'imu') vio.addImu(event.sample);
      if (vio.initialized) break;
    }
    const s = vio.state();
    const [yaw, pitch, roll] = quat.toYawPitchRoll(s.localFromImu.q);
    expect(yaw).toBeCloseTo(0, 6);
    expect(pitch).toBeCloseTo(0.2, 1);
    expect(roll).toBeCloseTo(-0.1, 1);
    expect(v3.length(s.localFromImu.p)).toBe(0);
  });
});

describe('speed', () => {
  it('a frame of 150 features in each of two cameras costs about a millisecond', () => {
    // Warm up the JIT, then time.
    runTracker({ simulation: sequence(61, 4) });
    const frameTimes: number[] = [];
    let last = 0;
    const r = runTracker({
      simulation: sequence(62, 20, {}, FAST),
      onEvent: (_vio, _t, kind) => {
        const now = performance.now();
        if (kind === 'frame') frameTimes.push(now - last);
        last = now;
      },
    });
    const d = r.vio.diagnostics();
    const perFrame = r.frameMs / r.frames;
    const perImu = (r.imuMs / r.imuSamples) * 1e3;
    frameTimes.sort((a, b) => a - b);
    const p99 = frameTimes[Math.floor(frameTimes.length * 0.99)];
    const observations = d.lastFrame?.observationsAccepted ?? 0;
    report(
      `[speed] stereo, ${r.frames} frames, window of ${d.clones.length} poses, ~${observations} observations a frame, ` +
        `${(r.featuresUsed / r.framesProcessed).toFixed(1)} features used a frame: ` +
        `${perFrame.toFixed(2)} ms/frame mean, ${p99.toFixed(2)} ms 99th percentile, ${frameTimes[frameTimes.length - 1].toFixed(2)} ms worst; ` +
        `${perImu.toFixed(2)} µs per IMU sample`,
    );
    // Generous bounds: this runs on shared CI machines too.
    expect(perFrame).toBeLessThan(10);
    expect(perImu).toBeLessThan(50);
  }, 60_000);

  it('one step of state and covariance propagation costs a few microseconds', () => {
    const propagator = new ImuPropagator(CONSUMER_MEMS_IMU, 9.80665);
    const state = new ImuState();
    const w = v3.vec3(0.3, -0.2, 0.1);
    const a = v3.vec3(0.5, 9.7, -0.4);
    const steps = 200_000;
    for (let i = 0; i < 20_000; i++) propagator.step(state, w, a, w, a, 0.001);
    const start = performance.now();
    for (let i = 0; i < steps; i++) {
      if (i % 33 === 0) propagator.reset();
      propagator.step(state, w, a, w, a, 0.001);
    }
    const perStep = ((performance.now() - start) / steps) * 1e3;
    report(
      `[speed] IMU propagation with transition matrix and noise: ${perStep.toFixed(2)} µs per step`,
    );
    expect(perStep).toBeLessThan(100);
  });
});
