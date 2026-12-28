import { describe, expect, it } from 'vitest';
import { pose, quat, v3 } from '../math/index.js';
import { ImuState, integrateImu } from '../tracking/vio/imu-propagation.js';
import { NS_PER_MS } from './clock.js';
import { HeadImu, STANDARD_GRAVITY } from './head-imu.js';
import { NOISELESS_IMU } from './imu.js';
import { sampleLandmarks } from './landmarks.js';
import { WorldRaycaster } from './raycast.js';
import { createLivingRoom } from './room.js';
import { Wearer } from './wearer.js';
import { MeshBuilder, type World } from './world.js';
import { PinholeCamera } from './camera-model.js';
import { EmulatedFrontEnd } from './emulated-front-end.js';

const room = createLivingRoom();

/** A stereo pair 10 cm apart, looking ahead. */
function stereoCameras() {
  const model = PinholeCamera.fromFov(640, 480, (100 * Math.PI) / 180);
  return [-0.05, 0.05].map((x) => ({ model, headFromCamera: pose.pose([x, 0, -0.07]) }));
}

describe('HeadImu', () => {
  it('reads gravity, and nothing else, on a head at rest', () => {
    const w = new Wearer({ restlessness: 0 });
    const imu = new HeadImu(w, { noise: NOISELESS_IMU });
    w.advanceTo(10 * NS_PER_MS);
    const s = imu.read();
    expect(v3.length(s.gyro)).toBeLessThan(1e-9);
    expect(s.accel[0]).toBeCloseTo(0, 6);
    expect(s.accel[1]).toBeCloseTo(STANDARD_GRAVITY, 6);
    expect(s.accel[2]).toBeCloseTo(0, 6);
    expect(s.tNs).toBe(10 * NS_PER_MS);
  });

  it('reads in its own frame, wherever it is mounted', () => {
    // A sensor mounted on its side: its +X axis points up.
    const w = new Wearer({ restlessness: 0 });
    const headFromImu = pose.pose([0.03, 0.02, -0.06], quat.fromAxisAngle([0, 0, 1], Math.PI / 2));
    const imu = new HeadImu(w, { noise: NOISELESS_IMU, headFromImu });
    w.advanceTo(10 * NS_PER_MS);
    const s = imu.read();
    expect(s.accel[0]).toBeCloseTo(STANDARD_GRAVITY, 6);
    expect(s.accel[1]).toBeCloseTo(0, 6);
  });

  it('feels the pull toward the neck when the head turns', () => {
    // A steady turn: the sensor, in front of the pivot, is pulled back toward it.
    const w = new Wearer({ restlessness: 0 });
    const imu = new HeadImu(w, { noise: NOISELESS_IMU });
    w.enqueue({ type: 'lookBy', yaw: 3, pitch: 0, seconds: 1.5 });
    let peak = 0;
    let atPeak = { gyro: v3.vec3(), accel: v3.vec3() };
    for (let i = 1; i <= 1500; i++) {
      w.advanceTo(i * NS_PER_MS);
      const s = imu.read();
      if (Math.abs(s.gyro[1]) > peak) {
        peak = Math.abs(s.gyro[1]);
        atPeak = { gyro: v3.clone(s.gyro), accel: v3.clone(s.accel) };
      }
    }
    // At the fastest point the rate is steady, so the force is all centripetal: ω² r, along +Z
    // (backwards, toward the pivot 8 cm behind the eyes).
    expect(peak).toBeGreaterThan(3);
    expect(atPeak.accel[2]).toBeCloseTo(peak * peak * 0.08, 1);
    expect(Math.abs(atPeak.accel[0])).toBeLessThan(0.2);
  });

  it('gives readings that integrate back to the path of the head', () => {
    const w = new Wearer({ seed: 4, bounds: room.bounds, obstacles: room.obstacles });
    const headFromImu = pose.pose([0.01, 0.02, -0.05], quat.fromYawPitchRoll(0.1, -0.2, 0.05));
    const imu = new HeadImu(w, { noise: NOISELESS_IMU, headFromImu });
    w.enqueue(
      { type: 'wait', seconds: 0.5 },
      { type: 'lookBy', yaw: 1.4, pitch: -0.3, seconds: 0.7 },
      { type: 'shake', axis: 'yaw', amplitude: 0.4, hz: 1.5, cycles: 4 },
      { type: 'walkTo', x: 1.2, z: 0.6 },
      { type: 'shake', axis: 'pitch', amplitude: 0.3, hz: 1.2, cycles: 3 },
      { type: 'walkTo', x: -0.8, z: 1.2 },
    );
    w.advanceTo(NS_PER_MS);
    const state = new ImuState();
    const start = imu.truePoseAt(w.tNs);
    quat.copy(start.q, state.q);
    v3.copy(start.p, state.p);
    // The velocity to start from: the head is all but at rest.
    const ahead = imu.truePoseAt(w.tNs + NS_PER_MS),
      behind = imu.truePoseAt(w.tNs - NS_PER_MS);
    v3.scale(v3.sub(ahead.p, behind.p), 1 / 2e-3, state.v);

    let last = imu.read();
    last = { tNs: last.tNs, gyro: v3.clone(last.gyro), accel: v3.clone(last.accel) };
    let path = 0,
      turned = 0;
    const seconds = 12;
    for (let i = 2; i <= seconds * 1000; i++) {
      w.advanceTo(i * NS_PER_MS);
      const s = imu.read();
      integrateImu(state, last.gyro, last.accel, s.gyro, s.accel, 1e-3, STANDARD_GRAVITY);
      path += v3.length(state.v) * 1e-3;
      turned += v3.length(s.gyro) * 1e-3;
      last = { tNs: s.tNs, gyro: v3.clone(s.gyro), accel: v3.clone(s.accel) };
    }
    const truth = imu.truePoseAt(w.tNs);
    // The head really moved: metres of path and more than a full turn's worth of rotation.
    expect(path).toBeGreaterThan(3);
    expect(turned).toBeGreaterThan(2 * Math.PI);
    // Twelve seconds of dead reckoning from a perfect sensor ends within a millimetre.
    expect(v3.distance(state.p, truth.p)).toBeLessThan(1e-3);
    expect(quat.angleBetween(state.q, truth.q)).toBeLessThan(1e-4);
  });
});

describe('WorldRaycaster', () => {
  it('finds the nearest surface, from either side, and agrees with testing every triangle', () => {
    const b = new MeshBuilder();
    b.box([0, 0.5, -2], [1, 1, 1], { texture: 'oak' });
    b.box([0, 0.5, -5], [1, 1, 1], { texture: 'oak' });
    const rays = new WorldRaycaster(b.build());
    const hit = { distance: 0, triangle: -1 };
    expect(rays.cast([0, 0.5, 0], [0, 0, -1], Infinity, hit)).toBe(true);
    expect(hit.distance).toBeCloseTo(1.5, 9);
    // From inside the first box, looking out: its far face, from behind.
    expect(rays.cast([0, 0.5, -2], [0, 0, -1], Infinity, hit)).toBe(true);
    expect(hit.distance).toBeCloseTo(0.5, 9);
    // Past both, and beside both.
    expect(rays.cast([0, 0.5, -6], [0, 0, -1])).toBe(false);
    expect(rays.cast([2, 0.5, 0], [0, 0, -1])).toBe(false);
    // Not as far as the limit.
    expect(rays.cast([0, 0.5, 0], [0, 0, -1], 1.4)).toBe(false);
    expect(rays.visible([0, 0.5, 0], [0, 0.5, -1.5])).toBe(true);
    expect(rays.visible([0, 0.5, 0], [0, 0.5, -4.5])).toBe(false);
  });

  it('sees the walls of the room from inside it, and agrees with a search of every triangle', () => {
    const rays = new WorldRaycaster(room.mesh);
    expect(rays.triangleCount).toBe(room.mesh.indices.length / 3);
    const hit = { distance: 0, triangle: -1 };
    // Straight up from above the rug: the ceiling.
    expect(rays.cast([0.1, 1.5, 1.2], [0, 1, 0], Infinity, hit)).toBe(true);
    expect(hit.distance).toBeCloseTo(room.height - 1.5, 6);

    // A slow reference: the same test against each triangle in turn.
    const single = (t: number) => {
      const m = {
        vertices: room.mesh.vertices,
        indices: room.mesh.indices.subarray(t * 3, t * 3 + 3),
      };
      return new WorldRaycaster(m);
    };
    const each = Array.from({ length: rays.triangleCount }, (_, t) => single(t));
    let seed = 7;
    const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
    for (let i = 0; i < 40; i++) {
      const origin = [random() * 2, 1.2 + random() * 0.8, random() * 1.6];
      const direction = v3.normalize([random(), random(), random()]);
      let nearest = Infinity,
        which = -1;
      const one = { distance: 0, triangle: 0 };
      each.forEach((r, t) => {
        if (r.cast(origin, direction, Infinity, one) && one.distance < nearest) {
          nearest = one.distance;
          which = t;
        }
      });
      expect(rays.cast(origin, direction, Infinity, hit)).toBe(which >= 0);
      if (which >= 0) expect(hit.distance).toBeCloseTo(nearest, 9);
    }
  });
});

describe('landmarks', () => {
  it('lie on the room’s surfaces, mostly where there is detail, and are reproducible', () => {
    const a = sampleLandmarks(room, 2000, 3),
      b = sampleLandmarks(room, 2000, 3),
      c = sampleLandmarks(room, 2000, 4);
    expect(a.count).toBe(2000);
    expect(Array.from(a.positions)).toEqual(Array.from(b.positions));
    expect(Array.from(a.positions)).not.toEqual(Array.from(c.positions));
    const rays = new WorldRaycaster(room.mesh);
    const hit = { distance: 0, triangle: -1 };
    let onSurface = 0,
      onCeiling = 0;
    for (let i = 0; i < a.count; i++) {
      const p = a.positions.subarray(i * 3, i * 3 + 3),
        n = a.normals.subarray(i * 3, i * 3 + 3);
      expect(v3.length(n)).toBeCloseTo(1, 5);
      expect(p[1]).toBeGreaterThanOrEqual(-1e-6);
      expect(p[1]).toBeLessThanOrEqual(room.height + 1e-6);
      // A step off the surface and back along the normal lands on a surface at the same place.
      const from = [p[0] + n[0] * 0.01, p[1] + n[1] * 0.01, p[2] + n[2] * 0.01];
      if (rays.cast(from, [-n[0], -n[1], -n[2]], 0.02, hit) && Math.abs(hit.distance - 0.01) < 1e-4)
        onSurface++;
      if (p[1] > room.height - 1e-3) onCeiling++;
    }
    // (All but the few that lie under something else, such as the floor beneath the rug.)
    expect(onSurface).toBeGreaterThan(0.93 * a.count);
    // The plain ceiling is a fifth of the room's surface and has few landmarks.
    expect(onCeiling).toBeLessThan(0.05 * a.count);
  });
});

describe('EmulatedFrontEnd', () => {
  const head = pose.pose([0.15, 1.35, 1.35]);

  it('reports each landmark where the camera would see it', () => {
    const cameras = stereoCameras();
    const frontEnd = new EmulatedFrontEnd({ world: room, cameras, pixelNoise: 0 });
    const frame = frontEnd.observe(1000, head);
    expect(frame.tNs).toBe(1000);
    const landmarkOf = new Map([...frontEnd.followed].map(([landmark, id]) => [id, landmark]));
    const perCamera = [0, 0];
    const seenBy = new Map<number, number>();
    for (const o of frame.observations) {
      perCamera[o.camera]++;
      seenBy.set(o.id, (seenBy.get(o.id) ?? 0) + 1);
      // The reported pixel is the projection of the landmark it stands for.
      const landmark = landmarkOf.get(o.id)!;
      const point = frontEnd.landmarks.positions.subarray(landmark * 3, landmark * 3 + 3);
      const worldFromCamera = pose.compose(head, cameras[o.camera].headFromCamera);
      const inCamera = pose.transformPoint(pose.inverse(worldFromCamera), point);
      const uv = new Float64Array(2);
      expect(cameras[o.camera].model.project(inCamera, uv)).toBe(true);
      expect(o.u).toBeCloseTo(uv[0], 9);
      expect(o.v).toBeCloseTo(uv[1], 9);
      expect(o.u).toBeGreaterThanOrEqual(6);
      expect(o.u).toBeLessThanOrEqual(634);
      expect(inCamera[2]).toBeLessThan(-0.25);
    }
    // About as many as asked for in each camera, and most of them seen by both.
    for (const n of perCamera) {
      expect(n).toBeGreaterThanOrEqual(120);
      expect(n).toBeLessThan(260);
    }
    const stereo = [...seenBy.values()].filter((n) => n === 2).length;
    expect(stereo).toBeGreaterThan(0.6 * seenBy.size);
  });

  it('adds the pixel noise it is asked for, and the same every run', () => {
    const exact = new EmulatedFrontEnd({ world: room, cameras: stereoCameras(), pixelNoise: 0 });
    const noisy = new EmulatedFrontEnd({ world: room, cameras: stereoCameras(), pixelNoise: 0.7 });
    const again = new EmulatedFrontEnd({ world: room, cameras: stereoCameras(), pixelNoise: 0.7 });
    const a = exact.observe(0, head).observations,
      b = noisy.observe(0, head).observations,
      c = again.observe(0, head).observations;
    expect(b).toEqual(c);
    expect(b.length).toBe(a.length);
    let sum = 0;
    for (let i = 0; i < a.length; i++) {
      expect(b[i].id).toBe(a[i].id);
      sum += (b[i].u - a[i].u) ** 2 + (b[i].v - a[i].v) ** 2;
    }
    const sigma = Math.sqrt(sum / (2 * a.length));
    expect(sigma).toBeGreaterThan(0.6);
    expect(sigma).toBeLessThan(0.8);
  });

  it('follows a feature while it stays in view, and does not know it again afterwards', () => {
    const frontEnd = new EmulatedFrontEnd({ world: room, cameras: stereoCameras() });
    const ids = (yaw: number, t: number) =>
      new Set(
        frontEnd
          .observe(t, pose.pose(head.p, quat.fromYawPitchRoll(yaw, 0, 0)))
          .observations.map((o) => o.id),
      );
    const first = ids(0, 0);
    // A small turn keeps nearly all of them.
    const second = ids(0.05, 1);
    const kept = [...first].filter((id) => second.has(id)).length;
    expect(kept).toBeGreaterThan(0.85 * first.size);
    // Facing the other way, none is in view; facing forward again, every feature is a new one.
    const behind = ids(Math.PI, 2);
    expect([...behind].some((id) => first.has(id))).toBe(false);
    const back = ids(0, 3);
    expect(back.size).toBeGreaterThan(100);
    expect([...back].some((id) => first.has(id) || behind.has(id))).toBe(false);
  });

  it('does not see through things', () => {
    // A wall three metres ahead, with a box half way to it that hides its middle.
    const build = (withBox: boolean): World => {
      const b = new MeshBuilder();
      b.quad([0, 1.5, -3], [3, 0, 0], [0, 1.5, 0], { texture: 'books' });
      if (withBox) b.box([0, 1.5, -1.5], [0.8, 0.8, 0.1], { texture: 'plaster' });
      return { ...room, mesh: b.build() };
    };
    const from = pose.pose([0, 1.5, 0]);
    // On the wall, the box's shadow is the square |x|, |y − 1.5| < 0.8 (twice its size, less a
    // little for the two cameras' different places); count the wall's landmarks inside it.
    const inShadow = (world: World) => {
      const frontEnd = new EmulatedFrontEnd({
        world,
        cameras: stereoCameras(),
        featuresPerCamera: 400,
      });
      frontEnd.observe(0, from);
      let n = 0;
      for (const landmark of frontEnd.followed.keys()) {
        const p = frontEnd.landmarks.positions.subarray(landmark * 3, landmark * 3 + 3);
        if (p[2] < -2.9 && Math.abs(p[0]) < 0.6 && Math.abs(p[1] - 1.5) < 0.6) n++;
      }
      return n;
    };
    expect(inShadow(build(false))).toBeGreaterThan(20);
    expect(inShadow(build(true))).toBe(0);
  });
});
