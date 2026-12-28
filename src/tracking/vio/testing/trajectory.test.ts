import { describe, expect, it } from 'vitest';
import { DEG, GRAVITY, Rng, pose, quat, v3 } from '../../../math/index.js';
import { PinholeCamera } from '../../../sim/camera-model.js';
import { NOISELESS_IMU } from '../../../sim/imu.js';
import { alignAtStart, nees3, poseError } from './evaluate.js';
import { makeRoomLandmarks, quadRig, stereoRig } from './room.js';
import { SensorSimulation } from './simulate.js';
import type { SimulationEvent, SimulationOptions } from './simulate.js';
import { HeadTrajectory } from './trajectory.js';

const natural = (seed: number) =>
  HeadTrajectory.natural(new Rng(seed), {
    fastRotation: { start: 20, end: 26, peakRate: 180 * DEG },
  });

describe('HeadTrajectory', () => {
  it('is at rest for the first second, then moves', () => {
    const trajectory = natural(1);
    const at0 = trajectory.sample(0);
    const at1 = trajectory.sample(1);
    expect(pose.difference(at0.worldFromImu, at1.worldFromImu)).toEqual({ distance: 0, angle: 0 });
    for (const t of [0, 0.5, 1]) {
      const s = trajectory.sample(t);
      expect(v3.length(s.velocity)).toBe(0);
      expect(v3.length(s.angularVelocity)).toBe(0);
      // At rest the accelerometer reads gravity along the world's up axis.
      const up = quat.rotateInverse(s.worldFromImu.q, [0, GRAVITY, 0]);
      expect(v3.distance(s.specificForce, up)).toBeLessThan(1e-12);
    }
    expect(v3.length(trajectory.sample(4).velocity)).toBeGreaterThan(0.05);
  });

  it('has a velocity and an acceleration that are the derivatives of its position', () => {
    const trajectory = natural(2);
    const h = 1e-4;
    for (const t of [1.2, 2.7, 9.3, 20.4, 22.9, 25.8, 41.1]) {
      const s = trajectory.sample(t);
      const a = trajectory.sample(t - h);
      const b = trajectory.sample(t + h);
      const velocity = v3.scale(v3.sub(b.worldFromImu.p, a.worldFromImu.p), 1 / (2 * h));
      const acceleration = v3.scale(v3.sub(b.velocity, a.velocity), 1 / (2 * h));
      expect(v3.distance(velocity, s.velocity)).toBeLessThan(1e-6);
      expect(v3.distance(acceleration, s.acceleration)).toBeLessThan(1e-6);
    }
  });

  it('has an angular velocity that is the derivative of its orientation', () => {
    const trajectory = natural(3);
    const h = 1e-4;
    for (const t of [1.3, 2.2, 8.1, 20.7, 23.3, 25.5, 37.9]) {
      const s = trajectory.sample(t);
      const a = trajectory.sample(t - h).worldFromImu.q;
      const b = trajectory.sample(t + h).worldFromImu.q;
      // q(t+h) = q(t−h) ⊗ exp(2h ω), with ω in the body frame.
      const numeric = v3.scale(quat.toRotVec(quat.mul(quat.conj(a), b)), 1 / (2 * h));
      expect(v3.distance(numeric, s.angularVelocity)).toBeLessThan(1e-6);
    }
  });

  it('gives the motion the acceptance sequence asks for', () => {
    const trajectory = natural(4);
    const length = trajectory.pathLength(0, 60);
    expect(length).toBeGreaterThan(20);
    let peakRate = 0;
    let peakSpeed = 0;
    for (let t = 0; t < 60; t += 0.01) {
      const s = trajectory.sample(t);
      peakRate = Math.max(peakRate, v3.length(s.angularVelocity));
      peakSpeed = Math.max(peakSpeed, v3.length(s.velocity));
      // The head stays inside a 5 × 4 × 2.6 m room with half a metre to spare.
      expect(Math.abs(s.worldFromImu.p[0])).toBeLessThan(2.0);
      expect(Math.abs(s.worldFromImu.p[2])).toBeLessThan(1.5);
      expect(s.worldFromImu.p[1]).toBeGreaterThan(1.4);
      expect(s.worldFromImu.p[1]).toBeLessThan(1.8);
    }
    expect(peakRate / DEG).toBeGreaterThan(150);
    expect(peakRate / DEG).toBeLessThan(300);
    expect(length / 59).toBeGreaterThan(0.4);
    expect(peakSpeed).toBeLessThan(2);
  });
});

describe('room and rigs', () => {
  it('puts every landmark on a face of the room', () => {
    const points = makeRoomLandmarks(new Rng(1), { count: 600 });
    expect(points.length).toBe(1800);
    for (let i = 0; i < 600; i++) {
      const x = points[3 * i],
        y = points[3 * i + 1],
        z = points[3 * i + 2];
      const onFace = y === 0 || y === 2.6 || Math.abs(x) === 2.5 || Math.abs(z) === 2;
      expect(onFace).toBe(true);
      expect(Math.abs(x)).toBeLessThanOrEqual(2.5);
      expect(Math.abs(z)).toBeLessThanOrEqual(2);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThanOrEqual(2.6);
    }
  });

  it('builds a stereo pair 10 cm apart and a four-camera rig that looks outward', () => {
    const stereo = stereoRig();
    expect(stereo.length).toBe(2);
    expect(v3.distance(stereo[0].imuFromCamera.p, stereo[1].imuFromCamera.p)).toBeCloseTo(0.1, 12);
    expect(stereo[0].model).toBeInstanceOf(PinholeCamera);
    const quad = quadRig();
    expect(quad.length).toBe(4);
    // Camera 2 looks to the left (−X) and down; camera 3 to the right.
    const left = quat.rotate(quad[2].imuFromCamera.q, [0, 0, -1]);
    const right = quat.rotate(quad[3].imuFromCamera.q, [0, 0, -1]);
    expect(left[0]).toBeLessThan(-0.7);
    expect(right[0]).toBeGreaterThan(0.7);
    expect(left[1]).toBeLessThan(0);
  });
});

function collect(options: SimulationOptions): SimulationEvent[] {
  return Array.from(new SensorSimulation(options).events());
}

describe('SensorSimulation', () => {
  const base = (): SimulationOptions => ({
    trajectory: natural(5),
    rig: stereoRig(),
    landmarks: makeRoomLandmarks(new Rng(5)),
    seed: 5,
    duration: 3,
  });

  it('delivers IMU samples at the IMU rate and frames at the frame rate, in time order', () => {
    const events = collect({ ...base(), frameLatency: 0.02 });
    const imu = events.filter((e) => e.kind === 'imu');
    const frames = events.filter((e) => e.kind === 'frame');
    expect(imu.length).toBe(3001);
    expect(frames.length).toBeGreaterThanOrEqual(89);
    expect(frames.length).toBeLessThanOrEqual(91);
    let lastImu = -1;
    for (const event of events) {
      if (event.kind === 'imu') {
        expect(event.sample.tNs).toBeGreaterThan(lastImu);
        lastImu = event.sample.tNs;
      } else {
        // Delivered 20 ms after exposure: the newest IMU sample by then is the
        // last one before the delivery time.
        expect(lastImu - event.frame.tNs).toBeGreaterThanOrEqual(19e6);
        expect(lastImu - event.frame.tNs).toBeLessThanOrEqual(20e6);
      }
    }
  });

  it('tracks about the requested number of features per camera, mostly in stereo', () => {
    const frames = collect(base()).filter((e) => e.kind === 'frame');
    const frame = frames[frames.length - 1];
    if (frame.kind !== 'frame') throw new Error('unreachable');
    const perCamera = [0, 0];
    const ids = new Map<number, number>();
    for (const o of frame.frame.observations) {
      perCamera[o.camera]++;
      ids.set(o.id, (ids.get(o.id) ?? 0) + 1);
      expect(o.u).toBeGreaterThanOrEqual(0);
      expect(o.u).toBeLessThan(640);
      expect(o.v).toBeGreaterThanOrEqual(0);
      expect(o.v).toBeLessThan(480);
    }
    expect(perCamera[0]).toBeGreaterThan(120);
    expect(perCamera[0]).toBeLessThan(200);
    expect(perCamera[1]).toBeGreaterThan(120);
    const stereo = Array.from(ids.values()).filter((n) => n === 2).length;
    expect(stereo).toBeGreaterThan(100);
  });

  it('observes each landmark where its camera model says, to within the pixel noise', () => {
    const options = { ...base(), pixelNoise: 0.5, imuNoise: NOISELESS_IMU };
    const sim = new SensorSimulation(options);
    // Re-project every observation of one frame from the truth: residuals should have σ ≈ 0.5 px.
    let sum = 0;
    let n = 0;
    const uv = new Float64Array(2);
    for (const event of sim.events()) {
      if (event.kind !== 'frame' || event.frame.tNs < 2e9) continue;
      const truth = options.trajectory.sample(event.frame.tNs * 1e-9);
      for (const o of event.frame.observations) {
        const camera = options.rig[o.camera];
        const worldFromCamera = pose.compose(truth.worldFromImu, camera.imuFromCamera);
        // Find the landmark this observation belongs to: the one that projects nearest.
        let best = Infinity;
        for (let i = 0; i < options.landmarks.length / 3; i++) {
          const point = pose.inverseTransformPoint(
            worldFromCamera,
            options.landmarks.subarray(3 * i, 3 * i + 3),
          );
          if (!camera.model.project(point, uv)) continue;
          best = Math.min(best, (uv[0] - o.u) ** 2 + (uv[1] - o.v) ** 2);
        }
        sum += best;
        n += 2;
      }
      break;
    }
    expect(n).toBeGreaterThan(400);
    const sigma = Math.sqrt(sum / n);
    expect(sigma).toBeGreaterThan(0.35);
    expect(sigma).toBeLessThan(0.6);
  });

  it('is reproduced exactly by its seed', () => {
    const a = collect({ ...base(), duration: 1.5 });
    const b = collect({ ...base(), duration: 1.5 });
    expect(a).toEqual(b);
    const c = collect({ ...base(), duration: 1.5, seed: 6 });
    expect(a).not.toEqual(c);
  });

  it('applies blackouts, gaps and outliers in their time spans', () => {
    const events = collect({
      ...base(),
      duration: 4,
      blackouts: [{ start: 1, end: 2, camera: 1 }],
      frameGaps: [{ start: 2.5, end: 3 }],
    });
    for (const event of events) {
      if (event.kind !== 'frame') continue;
      const t = event.frame.tNs * 1e-9;
      expect(t >= 2.5 && t < 3).toBe(false);
      const right = event.frame.observations.filter((o) => o.camera === 1).length;
      if (t >= 1 && t < 2) expect(right).toBe(0);
      else expect(right).toBeGreaterThan(50);
    }
    const dark = collect({ ...base(), blackouts: [{ start: 1, end: 2, camera: 'all' }] });
    for (const event of dark) {
      if (event.kind !== 'frame') continue;
      const t = event.frame.tNs * 1e-9;
      if (t >= 1 && t < 2) expect(event.frame.observations.length).toBe(0);
    }
  });

  it('works with the four-camera fisheye rig', () => {
    const frames = collect({ ...base(), rig: quadRig() }).filter((e) => e.kind === 'frame');
    const last = frames[frames.length - 1];
    if (last.kind !== 'frame') throw new Error('unreachable');
    const perCamera = [0, 0, 0, 0];
    for (const o of last.frame.observations) perCamera[o.camera]++;
    for (const n of perCamera) expect(n).toBeGreaterThan(100);
  });
});

describe('evaluation helpers', () => {
  it('aligns by translation and heading only', () => {
    // Truth: turned 40° left and tilted; estimate: heading zero, slightly different tilt.
    const truth = pose.pose([1, 1.6, -2], quat.fromYawPitchRoll(40 * DEG, 10 * DEG, -5 * DEG));
    const estimate = pose.pose([0, 0, 0], quat.fromYawPitchRoll(0, 10.2 * DEG, -5.1 * DEG));
    const worldFromLocal = alignAtStart(truth, estimate);
    // The alignment is a pure rotation about +Y.
    expect(Math.abs(worldFromLocal.q[0])).toBeLessThan(1e-15);
    expect(Math.abs(worldFromLocal.q[2])).toBeLessThan(1e-15);
    const error = poseError(worldFromLocal, truth, estimate);
    expect(error.distance).toBeLessThan(1e-12);
    expect(Math.abs(error.yaw)).toBeLessThan(1e-12);
    // The tilt difference is not hidden by the alignment.
    expect(error.tilt / DEG).toBeGreaterThan(0.15);
    expect(error.tilt / DEG).toBeLessThan(0.3);
    expect(error.angle).toBeCloseTo(error.tilt, 6);
  });

  it('reports errors in the convention R_true = exp(θ) R_estimated', () => {
    const worldFromLocal = pose.identity();
    const estimate = pose.pose([1, 2, 3], quat.fromYawPitchRoll(0.3, 0.2, 0.1));
    const theta = v3.vec3(0.01, -0.02, 0.005);
    const truth = pose.pose([1.1, 2, 2.8], quat.mul(quat.fromRotVec(theta), estimate.q));
    const error = poseError(worldFromLocal, truth, estimate);
    expect(v3.distance(error.rotation, theta)).toBeLessThan(1e-12);
    expect(v3.distance(error.position, [0.1, 0, -0.2])).toBeLessThan(1e-12);
    expect(error.yaw).toBeCloseTo(-0.02, 12);
  });

  it('computes eᵀ C⁻¹ e', () => {
    expect(nees3([1, 2, 3], [1, 0, 0, 0, 4, 0, 0, 0, 9])).toBeCloseTo(3, 12);
    expect(nees3([1, 0, 0], [2, 1, 0, 1, 2, 0, 0, 0, 1])).toBeCloseTo(2 / 3, 12);
  });
});
