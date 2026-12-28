import { describe, expect, it } from 'vitest';
import { pose, quat, v3 } from '../math/index.js';
import type { Pose } from '../math/index.js';
import { FOREARM, UPPER_ARM, solveElbow } from './avatar.js';
import { Hands, type Handedness } from './hands.js';
import { Wearer } from './wearer.js';

const MS = 1_000_000;

function setup(restlessness = 0, seed = 1) {
  const wearer = new Wearer({ position: [0, 0], yaw: 0, restlessness, seed });
  const hands = new Hands(wearer, { seed });
  const run = (ms: number) => {
    const end = wearer.tNs + ms * MS;
    for (let t = wearer.tNs + MS; t <= end; t += MS) {
      wearer.advanceTo(t);
      hands.advanceTo(t);
    }
  };
  return { wearer, hands, run };
}

/** The point of the ray nearest to `target`, as a distance from it. */
function missDistance(worldFromRay: Pose, target: ArrayLike<number>): number {
  const local = pose.inverseTransformPoint(worldFromRay, target);
  // The ray runs along −Z from the origin.
  return local[2] < 0 ? Math.hypot(local[0], local[1]) : v3.length(local);
}

describe('hands', () => {
  it('hang by the sides at rest, left on the left', () => {
    const { hands, run } = setup();
    run(50);
    for (const name of ['left', 'right'] as Handedness[]) {
      const grip = hands.state(name).worldFromGrip.p;
      // The wearer stands at the origin facing −Z, so +X is their right.
      expect(Math.sign(grip[0])).toBe(name === 'left' ? -1 : 1);
      expect(Math.abs(grip[0])).toBeLessThan(0.35);
      expect(grip[1]).toBeGreaterThan(0.6);
      expect(grip[1]).toBeLessThan(1.1);
    }
  });

  it('hold the handle tilted back from the direction the controller points', () => {
    const { hands, run } = setup();
    hands.enqueue('right', { type: 'pointAt', target: [0.2, 1.2, -3], seconds: 0.4 });
    run(600);
    const { worldFromRay, worldFromGrip } = hands.state('right');
    const rayForward = quat.rotate(worldFromRay.q, [0, 0, -1]);
    const handleUp = quat.rotate(worldFromGrip.q, [0, 0, -1]);
    expect(Math.acos(v3.dot(rayForward, handleUp))).toBeCloseTo(Math.PI / 3, 6);
    // Pointing roughly level, the thumb end of the handle is up, and the back of the right hand faces right.
    expect(handleUp[1]).toBeGreaterThan(0.7);
    expect(quat.rotate(worldFromGrip.q, [1, 0, 0])[0]).toBeGreaterThan(0.95);
    // The palm is behind and below the tip the ray leaves from.
    const palm = pose.inverseTransformPoint(worldFromRay, worldFromGrip.p);
    expect(palm[2]).toBeCloseTo(0.05, 9);
    expect(palm[1]).toBeCloseTo(-0.03, 9);
  });

  it('aim at a point in the world and stay on it while the wearer walks and turns', () => {
    const { wearer, hands, run } = setup();
    const target = [0.4, 1.0, -2.5];
    hands.enqueue('right', { type: 'pointAt', target });
    run(1300);
    expect(hands.busy).toBe(false);
    expect(missDistance(hands.state('right').worldFromRay, target)).toBeLessThan(1e-9);
    wearer.enqueue(
      { type: 'walkTo', x: 0.8, z: 0.6 },
      { type: 'lookBy', yaw: 0.7, pitch: 0, seconds: 0.5 },
    );
    let worst = 0;
    for (let i = 0; i < 30; i++) {
      run(100);
      worst = Math.max(worst, missDistance(hands.state('right').worldFromRay, target));
    }
    expect(Math.hypot(wearer.stance.x, wearer.stance.z)).toBeGreaterThan(0.5);
    expect(worst).toBeLessThan(1e-9);
  });

  it('wander a little off the target with tremor, and not at all without', () => {
    const still = setup(0);
    const alive = setup(1);
    const target = [0, 1.2, -2];
    let worst = 0;
    for (const s of [still, alive]) {
      s.hands.enqueue('left', { type: 'pointAt', target });
      s.run(1300);
    }
    for (let i = 0; i < 40; i++) {
      alive.run(50);
      worst = Math.max(worst, missDistance(alive.hands.state('left').worldFromRay, target));
    }
    // Around a centimetre or two at two metres: under one degree.
    expect(worst).toBeGreaterThan(0.002);
    expect(worst).toBeLessThan(2 * Math.tan((1 * Math.PI) / 180));
  });

  it('reach a point with the palm, as far as the arm goes', () => {
    const { hands, run } = setup();
    const near = [0.25, 1.1, -0.4];
    hands.enqueue('right', { type: 'reachTo', target: near });
    run(1300);
    expect(v3.distance(hands.state('right').worldFromGrip.p, near)).toBeLessThan(1e-9);

    const far = [0.2, 1.42, -5];
    hands.enqueue('right', { type: 'reachTo', target: far });
    run(1300);
    // The right shoulder is 20 cm to the right, 20 cm below the eyes and 9 cm behind them.
    const shoulder = [0.2, 1.62 - 0.2, 0.09];
    const palm = hands.state('right').worldFromGrip.p;
    expect(v3.distance(palm, shoulder)).toBeCloseTo(0.62, 9);
    const along = v3.normalize(v3.sub(palm, shoulder));
    expect(v3.dot(along, v3.normalize(v3.sub(far, shoulder)))).toBeCloseTo(1, 9);
  });

  it('lay the ray along a line of sight, so that it meets whatever lies on the line', () => {
    const { hands, run } = setup();
    // A line from where the left eye is, down and to the left of straight ahead.
    const origin = [-0.032, 1.62, -0.08];
    const direction = v3.normalize([-0.3, -0.35, -1]);
    hands.enqueue('right', { type: 'aimAlong', origin, direction });
    run(1300);
    const ray = hands.state('right').worldFromRay;
    // Points on the line at any distance are on the ray: near, across the room, far away.
    for (const distance of [0.6, 2, 30]) {
      expect(missDistance(ray, v3.addScaled(origin, direction, distance))).toBeLessThan(1e-9);
    }
    // The controller is held 40 cm along the line, and the palm is within the arm's reach.
    expect(v3.distance(ray.p, origin)).toBeCloseTo(0.4, 9);
    const shoulder = [0.2, 1.62 - 0.2, 0.09];
    expect(v3.distance(hands.state('right').worldFromGrip.p, shoulder)).toBeLessThan(0.62);
  });

  it("keeps the ray on the line while the body sways, to within the hand's tremor", () => {
    const { hands, run } = setup(1);
    const origin = [-0.032, 1.62, -0.08];
    const direction = v3.normalize([0.2, -0.1, -1]);
    hands.enqueue('right', { type: 'aimAlong', origin, direction });
    run(1300);
    let worst = 0;
    for (let i = 0; i < 40; i++) {
      run(50);
      const ray = hands.state('right').worldFromRay;
      worst = Math.max(worst, missDistance(ray, v3.addScaled(origin, direction, 2)));
    }
    // Two metres away: a few centimetres of drift and tremor, and no more.
    expect(worst).toBeGreaterThan(0.001);
    expect(worst).toBeLessThan(0.06);
  });

  it('holds the controller as near a line as the arm reaches, and still points along it', () => {
    const { hands, run } = setup();
    // A line that passes two metres to the wearer's right, going away.
    const origin = [2, 1.4, 0];
    const direction = [0, 0, -1];
    hands.enqueue('right', { type: 'aimAlong', origin, direction });
    run(1300);
    const state = hands.state('right');
    const shoulder = [0.2, 1.62 - 0.2, 0.09];
    expect(v3.distance(state.worldFromGrip.p, shoulder)).toBeCloseTo(0.62, 9);
    expect(state.worldFromGrip.p[0]).toBeGreaterThan(0.6);
    expect(quat.rotate(state.worldFromRay.q, [0, 0, -1])[2]).toBeCloseTo(-1, 9);
  });

  it('move smoothly from one pose to the next', () => {
    const { hands, run } = setup();
    hands.enqueue('right', { type: 'pointAt', target: [1.5, 1.8, -1] });
    let last = v3.clone(hands.state('right').worldFromRay.p);
    let lastSpeed = 0;
    let topSpeed = 0;
    let topAcceleration = 0;
    for (let i = 0; i < 1300; i++) {
      run(1);
      const p = hands.state('right').worldFromRay.p;
      const speed = v3.distance(p, last) / 1e-3;
      topSpeed = Math.max(topSpeed, speed);
      topAcceleration = Math.max(topAcceleration, Math.abs(speed - lastSpeed) / 1e-3);
      lastSpeed = speed;
      last = v3.clone(p);
    }
    expect(topSpeed).toBeGreaterThan(0.3);
    expect(topSpeed).toBeLessThan(3);
    // No jumps: an arm does not exceed a few g.
    expect(topAcceleration).toBeLessThan(40);
    expect(lastSpeed).toBe(0);
  });

  it('click: the trigger travels down, holds and comes back, pressed once', () => {
    const { hands, run } = setup();
    hands.enqueue('right', { type: 'click', holdSeconds: 0.1 });
    const trigger = hands.state('right').buttons.trigger;
    const values: number[] = [];
    let presses = 0;
    let pressedMs = 0;
    let was = false;
    for (let i = 0; i < 300; i++) {
      run(1);
      values.push(trigger.value);
      if (trigger.pressed && !was) presses++;
      if (trigger.pressed) pressedMs++;
      was = trigger.pressed;
    }
    expect(presses).toBe(1);
    expect(Math.max(...values)).toBeCloseTo(1, 9);
    expect(values.at(-1)).toBe(0);
    expect(trigger.touched).toBe(false);
    // 50 ms down, 100 ms held, 50 ms up: pressed from about half way down to half way up.
    expect(pressedMs).toBeGreaterThan(130);
    expect(pressedMs).toBeLessThan(170);
    // The other hand's trigger never moved.
    expect(hands.state('left').buttons.trigger.value).toBe(0);
  });

  it('runs each hand’s actions in order, and tilts the thumbstick', () => {
    const { hands, run } = setup();
    hands.enqueue(
      'left',
      { type: 'ready', seconds: 0.3 },
      { type: 'stick', x: 0.5, y: -1 },
      { type: 'press', button: 'squeeze', value: 0.4 },
    );
    run(200);
    // Still moving: the stick has not been touched yet.
    expect(hands.state('left').stick).toEqual([0, 0]);
    run(400);
    expect(hands.state('left').stick[0]).toBeCloseTo(0.5, 9);
    expect(hands.state('left').stick[1]).toBeCloseTo(-1, 9);
    const squeeze = hands.state('left').buttons.squeeze;
    expect(squeeze.value).toBeCloseTo(0.4, 9);
    // Held part of the way: touched, not pressed.
    expect(squeeze.pressed).toBe(false);
    expect(squeeze.touched).toBe(true);
    expect(hands.busy).toBe(false);
  });

  it('is reproducible, and remembers recent poses', () => {
    const a = setup(1, 7),
      b = setup(1, 7),
      c = setup(1, 8);
    const recorded: Pose[] = [];
    for (const s of [a, b, c]) s.hands.enqueue('right', { type: 'pointAt', target: [0, 1, -2] });
    for (let i = 0; i < 400; i++) {
      for (const s of [a, b, c]) s.run(1);
      recorded.push(pose.clone(a.hands.state('right').worldFromRay));
    }
    expect(a.hands.state('right').worldFromRay).toEqual(b.hands.state('right').worldFromRay);
    expect(a.hands.state('right').worldFromRay).not.toEqual(c.hands.state('right').worldFromRay);
    const now = a.hands.tNs;
    expect(a.hands.rayPoseAt('right', now)).toEqual(recorded.at(-1));
    expect(a.hands.rayPoseAt('right', now - 10 * MS)).toEqual(recorded.at(-11));
    // Half way between two steps.
    const mid = a.hands.rayPoseAt('right', now - 10.5 * MS);
    const expected = pose.interpolate(recorded.at(-12)!, recorded.at(-11)!, 0.5);
    expect(v3.distance(mid.p, expected.p)).toBeLessThan(1e-12);
  });

  it('follows a target that is moved while it points, without jumping', () => {
    const { hands, run } = setup();
    const a = [0, 1.2, -2],
      b = [1.5, 1.6, -2];
    hands.aimAt('right', a);
    run(1300);
    expect(missDistance(hands.state('right').worldFromRay, a)).toBeLessThan(1e-9);
    hands.aimAt('right', b);
    let last = quat.clone(hands.state('right').worldFromRay.q);
    const rates: number[] = [];
    for (let i = 0; i < 600; i++) {
      run(1);
      const q = hands.state('right').worldFromRay.q;
      rates.push(quat.angleBetween(last, q) / 1e-3);
      last = quat.clone(q);
    }
    // About 50 degrees in a fifth of a second: a quick turn of the wrist (a critically
    // damped spring peaks at angle × rate / e, here about 8 rad/s) that starts from rest
    // and builds up, not a jump.
    expect(Math.max(...rates)).toBeLessThan(10);
    expect(Math.max(...rates)).toBeGreaterThan(2);
    expect(rates[0]).toBeLessThan(0.1 * Math.max(...rates));
    expect(rates[9]).toBeGreaterThan(5 * rates[0]);
    expect(rates.at(-1)).toBeLessThan(1e-3);
    expect(missDistance(hands.state('right').worldFromRay, b)).toBeLessThan(1e-3);
  });

  it('bends the elbow so that both parts of the arm keep their length', () => {
    const shoulder = [0.2, 1.42, 0.09];
    const pole = [0.5, -1, 0.35];
    for (const palm of [
      [0.2, 1.2, -0.3],
      [0.5, 1.6, -0.1],
      [0.25, 0.9, 0.05],
    ]) {
      const elbow = solveElbow(shoulder, palm, pole);
      expect(v3.distance(elbow, shoulder)).toBeCloseTo(UPPER_ARM, 9);
      expect(v3.distance(elbow, palm)).toBeCloseTo(FOREARM, 9);
      // The elbow is on the side the pole points to: here, below the straight line.
      const along = v3.normalize(v3.sub(palm, shoulder));
      const off = v3.sub(elbow, shoulder);
      const side = v3.addScaled(off, along, -v3.dot(off, along));
      expect(v3.dot(side, pole)).toBeGreaterThan(0);
    }
    // Out of reach: a straight arm toward the palm.
    const far = [0.2, 1.42, -3];
    const elbow = solveElbow(shoulder, far, pole);
    expect(elbow[0]).toBeCloseTo(0.2, 2);
    expect(elbow[1]).toBeCloseTo(1.42, 2);
    expect(elbow[2]).toBeCloseTo(0.09 - UPPER_ARM, 2);
  });
});
