import { describe, expect, it } from 'vitest';
import { quat, v3 } from '../math/index.js';
import { NS_PER_MS, NS_PER_S, Scheduler, periodNs } from './clock.js';
import { NECK_TO_EYES_FORWARD, NECK_TO_EYES_UP, Wearer } from './wearer.js';
import { createLivingRoom } from './room.js';
import { MeshBuilder, VERTEX_STRIDE } from './world.js';
import { createAvatar } from './avatar.js';
import { paintTexture, TEXTURE_NAMES } from './textures.js';

describe('Scheduler', () => {
  it('runs tasks in order of time, then priority, then insertion', () => {
    const s = new Scheduler();
    const log: string[] = [];
    s.every('b', 10, (t) => log.push(`b${t}`), { priority: 1 });
    s.every('a', 10, (t) => log.push(`a${t}`), { priority: 0 });
    s.every('c', 5, (t) => log.push(`c${t}`), { priority: 1 });
    s.advanceTo(10);
    expect(log).toEqual(['a0', 'b0', 'c0', 'c5', 'a10', 'b10', 'c10']);
    expect(s.nowNs).toBe(10);
  });

  it('keeps exact periods over a long run', () => {
    const s = new Scheduler();
    let imu = 0,
      display = 0;
    s.every('imu', periodNs(1000), () => imu++);
    s.every('display', periodNs(90), () => display++);
    s.advanceTo(10 * NS_PER_S);
    expect(imu).toBe(10_001);
    expect(display).toBe(901); // 0, then one every 11 111 111 ns
  });

  it('lets a task schedule another within the same advance', () => {
    const s = new Scheduler();
    const log: number[] = [];
    s.at('first', 100, (t) => {
      log.push(t);
      s.after('second', 50, (u) => log.push(u));
    });
    s.advanceTo(1000);
    expect(log).toEqual([100, 150]);
  });

  it('cancels, and refuses to run backwards', () => {
    const s = new Scheduler();
    let n = 0;
    const h = s.every('x', 10, () => n++);
    s.advanceTo(25);
    h.cancel();
    s.advanceTo(100);
    expect(n).toBe(3);
    expect(() => s.advanceTo(50)).toThrow();
  });
});

describe('Wearer', () => {
  it('is still when it has no involuntary motion and no commands', () => {
    const w = new Wearer({ restlessness: 0 });
    w.advanceTo(500 * NS_PER_MS);
    expect(v3.length(w.kinematics.velocity)).toBeLessThan(1e-9);
    expect(v3.length(w.kinematics.angularVelocity)).toBeLessThan(1e-9);
    expect(w.kinematics.worldFromHead.p[1]).toBeCloseTo(1.62, 9);
  });

  it('reports rates that integrate back to its own motion', () => {
    // The simulated IMU measures these rates, so they must be consistent with the poses.
    const w = new Wearer({ seed: 3 });
    w.enqueue(
      { type: 'lookBy', yaw: 1.2, pitch: -0.3, seconds: 0.8 },
      { type: 'shake', axis: 'yaw', amplitude: 0.5, hz: 2, cycles: 3 },
      { type: 'walkTo', x: 0.8, z: -0.4 },
    );
    const dt = 1e-3;
    const q = quat.clone(w.kinematics.worldFromHead.q);
    const p = v3.clone(w.kinematics.worldFromHead.p);
    const vel = v3.clone(w.kinematics.velocity);
    let maxRate = 0;
    for (let i = 1; i <= 4000; i++) {
      const k = w.kinematics;
      // Midpoint rule over one step, from the rates at both ends.
      const w0 = v3.clone(k.angularVelocity),
        a0 = v3.clone(k.acceleration);
      w.advanceTo(i * NS_PER_MS);
      const k1 = w.kinematics;
      const wm = v3.scale(v3.add(w0, k1.angularVelocity), 0.5);
      const am = v3.scale(v3.add(a0, k1.acceleration), 0.5);
      quat.normalize(quat.mul(q, quat.fromRotVec(v3.scale(wm, dt))), q);
      v3.addScaled(p, vel, dt, p);
      v3.addScaled(p, am, 0.5 * dt * dt, p);
      v3.addScaled(vel, am, dt, vel);
      maxRate = Math.max(maxRate, v3.length(k1.angularVelocity));
    }
    expect(maxRate).toBeGreaterThan(2); // the test really did move the head
    expect(quat.angleBetween(q, w.kinematics.worldFromHead.q)).toBeLessThan(2e-4);
    expect(v3.distance(p, w.kinematics.worldFromHead.p)).toBeLessThan(2e-3);
  });

  it('walks to a point and keeps looking at what it fixates', () => {
    const w = new Wearer({ restlessness: 0, position: [0, 1.5] });
    const target: [number, number, number] = [0, 0.9, -0.6];
    w.enqueue(
      { type: 'fixate', point: target, seconds: Infinity },
      { type: 'walkTo', x: 1.2, z: 0.2 },
    );
    w.advanceTo(6 * NS_PER_S);
    const s = w.stance;
    expect(Math.hypot(s.x - 1.2, s.z - 0.2)).toBeLessThan(0.06);
    const head = w.kinematics.worldFromHead;
    const forward = quat.rotate(head.q, [0, 0, -1]);
    const toTarget = v3.normalize(v3.sub(target, head.p));
    expect(v3.dot(forward, toTarget)).toBeGreaterThan(0.9995);
  });

  it('turns to a point within the time it is given, and ends looking at it', () => {
    for (const ease of [0.25, 0.6]) {
      const w = new Wearer({ restlessness: 0, position: [0, 1.5] });
      const target: [number, number, number] = [0.5, 1.1, 1.0];
      w.enqueue({ type: 'fixate', point: target, ease, seconds: ease + 0.4 });
      w.advanceTo(Math.round((ease + 0.4) * NS_PER_S));
      const head = w.kinematics.worldFromHead;
      const forward = quat.rotate(head.q, [0, 0, -1]);
      const toTarget = v3.normalize(v3.sub(target, head.p));
      // Within a twentieth of a degree, though the eyes moved 0.1 m as the head turned.
      expect(Math.acos(Math.min(1, v3.dot(forward, toTarget)))).toBeLessThan(0.001);
    }
  });

  it('cannot walk through furniture or walls, and stops short of them without a jolt', () => {
    const room = createLivingRoom();
    const w = new Wearer({ position: [0, 1.5], bounds: room.bounds, obstacles: room.obstacles });
    w.setWalk(1, 0); // straight at the table, then along it and at the far wall
    let hardest = 0;
    for (let i = 1; i <= 8000; i++) {
      w.advanceTo(i * NS_PER_MS);
      const s = w.stance;
      for (const o of room.obstacles) {
        const inside = s.x > o.minX && s.x < o.maxX && s.z > o.minZ && s.z < o.maxZ;
        expect(inside).toBe(false);
      }
      expect(s.z).toBeGreaterThan(room.bounds.minZ);
      hardest = Math.max(hardest, v3.length(w.kinematics.acceleration));
    }
    // It did set off and come to rest, and nothing along the way was harder than half of g.
    expect(hardest).toBeGreaterThan(1);
    expect(hardest).toBeLessThan(5);
    expect(v3.length(w.kinematics.velocity)).toBeLessThan(0.05);
  });

  it('turns the head about the top of the neck, which carries the eyes with it', () => {
    const w = new Wearer({ restlessness: 0 });
    const start = v3.clone(w.kinematics.worldFromHead.p);
    w.enqueue({ type: 'lookBy', yaw: Math.PI / 2, pitch: 0, seconds: 1 });
    w.advanceTo(2 * NS_PER_S);
    // A quarter turn to the left: the eyes, in front of the pivot, swing round to its left.
    const turned = v3.clone(w.kinematics.worldFromHead.p);
    expect(turned[0] - start[0]).toBeCloseTo(-NECK_TO_EYES_FORWARD, 4);
    expect(turned[2] - start[2]).toBeCloseTo(NECK_TO_EYES_FORWARD, 4);
    expect(turned[1]).toBeCloseTo(start[1], 6);
    // Looking down by 30 degrees lowers the eyes and carries them forward (now toward −X).
    w.enqueue({ type: 'lookBy', yaw: 0, pitch: -Math.PI / 6, seconds: 1 });
    w.advanceTo(4 * NS_PER_S);
    const down = w.kinematics.worldFromHead.p;
    const c = Math.cos(Math.PI / 6),
      s = Math.sin(Math.PI / 6);
    expect(down[1] - turned[1]).toBeCloseTo(
      NECK_TO_EYES_UP * (c - 1) - NECK_TO_EYES_FORWARD * s,
      4,
    );
    expect(down[0] - turned[0]).toBeCloseTo(
      -(NECK_TO_EYES_UP * s + NECK_TO_EYES_FORWARD * (c - 1)),
      4,
    );
  });

  it('moves no harder than a person can, even when flicked about', () => {
    const w = new Wearer({ seed: 5 });
    let linear = 0,
      angular = 0;
    let last = v3.clone(w.kinematics.angularVelocity);
    const run = (ms: number) => {
      const end = w.tNs + ms * NS_PER_MS;
      while (w.tNs < end) {
        w.advanceTo(w.tNs + NS_PER_MS);
        const k = w.kinematics;
        linear = Math.max(linear, v3.length(k.acceleration));
        angular = Math.max(angular, v3.distance(k.angularVelocity, last) / 1e-3);
        last = v3.clone(k.angularVelocity);
      }
    };
    // What a mouse does: the gaze is told to be somewhere else at once, again and again.
    for (const [yaw, pitch] of [
      [0.8, 0.2],
      [-1.5, -0.4],
      [2.5, 0.6],
    ]) {
      w.lookBy(yaw, pitch);
      run(400);
    }
    w.setWalk(1, 1);
    run(300);
    w.setWalk(-1, 0);
    run(300);
    w.setWalk(0, 0);
    run(500);
    expect(angular).toBeGreaterThan(50);
    expect(angular).toBeLessThan(160); // rad/s²: two axes at their ceiling of 100, and the sway
    expect(linear).toBeLessThan(20); // m/s²: two g
  });

  it('interpolates past poses and is reproducible', () => {
    const run = () => {
      const w = new Wearer({ seed: 9 });
      w.enqueue({ type: 'lookBy', yaw: 0.7, pitch: 0.2, seconds: 0.5 });
      w.advanceTo(300 * NS_PER_MS);
      return w;
    };
    const a = run(),
      b = run();
    expect(Array.from(a.kinematics.worldFromHead.q)).toEqual(
      Array.from(b.kinematics.worldFromHead.q),
    );
    const exact = a.poseAt(a.tNs);
    expect(v3.distance(exact.p, a.kinematics.worldFromHead.p)).toBe(0);
    // Half-way between two steps lies between their poses.
    const before = a.poseAt(a.tNs - NS_PER_MS),
      mid = a.poseAt(a.tNs - NS_PER_MS / 2);
    expect(quat.angleBetween(before.q, mid.q)).toBeLessThanOrEqual(
      quat.angleBetween(before.q, exact.q),
    );
    expect(quat.angleBetween(before.q, mid.q)).toBeGreaterThan(0);
  });
});

describe('world', () => {
  it('faces quads along right × up and boxes outwards', () => {
    const m = new MeshBuilder();
    m.quad([0, 0, 0], [1, 0, 0], [0, 1, 0], { texture: 'plaster' });
    m.box([5, 5, 5], [2, 2, 2], { texture: 'oak' });
    const mesh = m.build();
    expect(Array.from(mesh.vertices.subarray(3, 6))).toEqual([0, 0, 1]);
    expect(mesh.indices.length).toBe(7 * 6);
    for (let v = 4; v < 28; v++) {
      const o = v * VERTEX_STRIDE;
      const pos = [mesh.vertices[o] - 5, mesh.vertices[o + 1] - 5, mesh.vertices[o + 2] - 5];
      const n = [mesh.vertices[o + 3], mesh.vertices[o + 4], mesh.vertices[o + 5]];
      expect(pos[0] * n[0] + pos[1] * n[1] + pos[2] * n[2]).toBeCloseTo(1, 6);
    }
  });

  it('builds a closed, outward-facing ellipsoid of the right volume', () => {
    const radii = [0.3, 0.5, 0.2] as const;
    const c = [1, 2, 3] as const;
    const { vertices, indices } = new MeshBuilder()
      .ellipsoid([...c], [...radii], { texture: 'ceramic' }, 48)
      .build();
    const at = (i: number) => {
      const o = i * VERTEX_STRIDE;
      return {
        p: [vertices[o] - c[0], vertices[o + 1] - c[1], vertices[o + 2] - c[2]],
        n: [vertices[o + 3], vertices[o + 4], vertices[o + 5]],
      };
    };
    for (let i = 0; i < vertices.length / VERTEX_STRIDE; i++) {
      const { p, n } = at(i);
      // On the surface, with a unit normal along the surface's gradient.
      expect((p[0] / radii[0]) ** 2 + (p[1] / radii[1]) ** 2 + (p[2] / radii[2]) ** 2).toBeCloseTo(
        1,
        5,
      );
      const g = [p[0] / radii[0] ** 2, p[1] / radii[1] ** 2, p[2] / radii[2] ** 2];
      const gl = Math.hypot(g[0], g[1], g[2]);
      expect(Math.hypot(n[0], n[1], n[2])).toBeCloseTo(1, 5);
      expect((n[0] * g[0] + n[1] * g[1] + n[2] * g[2]) / gl).toBeGreaterThan(0.97);
    }
    // Signed volume from the triangles: positive only if every face winds outwards.
    let volume = 0;
    for (let t = 0; t < indices.length; t += 3) {
      const a = at(indices[t]).p,
        b = at(indices[t + 1]).p,
        d = at(indices[t + 2]).p;
      const tetra =
        a[0] * (b[1] * d[2] - b[2] * d[1]) +
        a[1] * (b[2] * d[0] - b[0] * d[2]) +
        a[2] * (b[0] * d[1] - b[1] * d[0]);
      expect(tetra).toBeGreaterThanOrEqual(-1e-12);
      volume += tetra / 6;
    }
    const exact = (4 / 3) * Math.PI * radii[0] * radii[1] * radii[2];
    expect(volume).toBeGreaterThan(exact * 0.98);
    expect(volume).toBeLessThan(exact);
  });

  it('builds a figure of the wearer that stands on the floor under the head', () => {
    const { head, body, eyeHeight } = createAvatar(1.5);
    expect(eyeHeight).toBe(1.5);
    let top = -Infinity,
      bottom = Infinity,
      reach = 0;
    for (let o = 0; o < body.vertices.length; o += VERTEX_STRIDE) {
      top = Math.max(top, body.vertices[o + 1]);
      bottom = Math.min(bottom, body.vertices[o + 1]);
      reach = Math.max(reach, Math.hypot(body.vertices[o], body.vertices[o + 2]));
    }
    expect(bottom).toBeCloseTo(0, 6);
    // The body ends at the neck, below the eyes.
    expect(top).toBeGreaterThan(1.5 * 0.9);
    expect(top).toBeLessThan(1.5);
    expect(reach).toBeLessThan(0.35);
    for (let o = 0; o < head.vertices.length; o += VERTEX_STRIDE)
      expect(Math.hypot(head.vertices[o], head.vertices[o + 1], head.vertices[o + 2])).toBeLessThan(
        0.25,
      );
    expect(body.vertices.every(Number.isFinite) && head.vertices.every(Number.isFinite)).toBe(true);
  });

  it('paints a room’s textures only when they are asked for', () => {
    const started = performance.now();
    for (let i = 0; i < 20; i++) createLivingRoom(i);
    // Twenty rooms with their textures would take many seconds.
    expect(performance.now() - started).toBeLessThan(1500);
  });

  it('builds the living room with valid geometry', () => {
    const room = createLivingRoom();
    const { vertices, indices } = room.mesh;
    expect(vertices.length % VERTEX_STRIDE).toBe(0);
    expect(vertices.every(Number.isFinite)).toBe(true);
    const count = vertices.length / VERTEX_STRIDE;
    expect(indices.every((i) => i < count)).toBe(true);
    for (let v = 0; v < count; v++) {
      const o = v * VERTEX_STRIDE;
      expect(Math.hypot(vertices[o + 3], vertices[o + 4], vertices[o + 5])).toBeCloseTo(1, 5);
      expect(vertices[o + 8]).toBeLessThan(TEXTURE_NAMES.length);
    }
    // The starting point is free floor.
    const [x, z] = room.start.position;
    for (const o of room.obstacles)
      expect(x > o.minX && x < o.maxX && z > o.minZ && z < o.maxZ).toBe(false);
  });

  it('paints shapes, not a flood, on the print', () => {
    // A triangle wound the other way once filled everything outside itself.
    const layer = paintTexture('posterShapes', 1);
    const colors = new Map<number, number>();
    for (let i = 0; i < layer.length; i += 4) {
      const key = ((layer[i] >> 5) << 6) | ((layer[i + 1] >> 5) << 3) | (layer[i + 2] >> 5);
      colors.set(key, (colors.get(key) ?? 0) + 1);
    }
    const pixels = layer.length / 4;
    const large = [...colors.values()].filter((n) => n > pixels * 0.01);
    expect(large.length).toBeGreaterThanOrEqual(4);
    expect(Math.max(...colors.values())).toBeLessThan(pixels * 0.8);
  });

  it('paints the same textures from the same seed', () => {
    const room = createLivingRoom(4);
    const a = room.textures;
    expect(room.textures).toBe(a);
    expect(a.layers.length).toBe(TEXTURE_NAMES.length);
    expect(a.layers.every((layer) => layer.length === a.size * a.size * 4)).toBe(true);
    const rug = TEXTURE_NAMES.indexOf('rug');
    expect(a.layers[rug]).toEqual(paintTexture('rug', 4));
    expect(a.layers[rug]).not.toEqual(paintTexture('rug', 5));
    // Every layer has contrast for the cameras to track.
    a.layers.forEach((layer, n) => {
      let lo = 255,
        hi = 0;
      for (let i = 0; i < layer.length; i += 4 * 37) {
        const luma = 0.3 * layer[i] + 0.6 * layer[i + 1] + 0.1 * layer[i + 2];
        lo = Math.min(lo, luma);
        hi = Math.max(hi, luma);
      }
      expect(hi - lo, TEXTURE_NAMES[n]).toBeGreaterThan(8);
    });
  });
});
