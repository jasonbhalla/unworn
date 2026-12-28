import { describe, expect, it } from 'vitest';
import {
  mixedRealityHeadset,
  seeThroughGlasses,
  virtualRealityHeadset,
} from '../display/profile.js';
import { pose, quat, v3 } from '../math/index.js';
import type { PoseLike } from '../math/index.js';
import { NS_PER_MS, NS_PER_S } from '../sim/clock.js';
import { createLivingRoom } from '../sim/room.js';
import { WorldRaycaster } from '../sim/raycast.js';
import type {
  RuntimeDepthImage,
  RuntimeFrame,
  RuntimeSessionHooks,
  RuntimeSubmission,
} from '../webxr/runtime.js';
import { Headset, type AppFrame } from './headset.js';
import { HeadsetRuntime } from './xr-runtime.js';

const world = createLivingRoom();

/** A page that records the frames it is given and hands back a picture for each. */
function page(runtime: HeadsetRuntime, draw = true) {
  const frames: RuntimeFrame[] = [];
  let ended = 0;
  const hooks: RuntimeSessionHooks = {
    onFrame(frame) {
      frames.push(frame);
      if (!draw) return;
      const size = runtime.framebufferSize('immersive-ar');
      runtime.submit(frame, {
        canvas: null,
        framebufferWidth: size.width,
        framebufferHeight: size.height,
        viewports: runtime.views('immersive-ar').map((v) => v.viewport),
        depthNear: 0.1,
        depthFar: 1000,
        passthroughFullyObscured: null,
      });
    },
    onEnd: () => void ended++,
    onVisibility: () => {},
    onReset: () => {},
  };
  return { frames, hooks, ended: () => ended };
}

const info = { features: ['viewer', 'local'], domOverlayRoot: null };
const position = (p: PoseLike | null) => Array.from(p!.p);

describe('the headset as a WebXR device', () => {
  it('offers the sessions and blending that its optics allow', () => {
    const of = (profile: typeof mixedRealityHeadset) =>
      new HeadsetRuntime(new Headset({ profile, world }));
    const mixed = of(mixedRealityHeadset),
      virtual = of(virtualRealityHeadset),
      glasses = of(seeThroughGlasses);
    expect(mixed.supportsMode('immersive-ar')).toBe(true);
    expect(virtual.supportsMode('immersive-ar')).toBe(false);
    expect(virtual.supportsMode('immersive-vr')).toBe(true);
    expect(mixed.environmentBlendMode('immersive-ar')).toBe('alpha-blend');
    expect(mixed.environmentBlendMode('immersive-vr')).toBe('opaque');
    expect(virtual.environmentBlendMode('immersive-vr')).toBe('opaque');
    // A display that only adds light cannot hide the world, even for a virtual-reality session.
    expect(glasses.environmentBlendMode('immersive-vr')).toBe('additive');
    expect(glasses.environmentBlendMode('immersive-ar')).toBe('additive');
  });

  it('describes two views side by side that tile the framebuffer', () => {
    const headset = new Headset({ profile: mixedRealityHeadset, world });
    const runtime = new HeadsetRuntime(headset);
    const views = runtime.views('immersive-vr');
    const size = runtime.framebufferSize('immersive-vr');
    expect(views.map((v) => v.eye)).toEqual(['left', 'right']);
    expect(views[0].viewport.x).toBe(0);
    expect(views[1].viewport.x).toBe(views[0].viewport.width);
    expect(views[0].viewport.width + views[1].viewport.width).toBe(size.width);
    expect(views[0].viewport.height).toBe(size.height);
    // The eyes are an interpupillary distance apart, and each sees further outwards than inwards.
    expect(views[1].viewerFromEye.p[0] - views[0].viewerFromEye.p[0]).toBeCloseTo(
      mixedRealityHeadset.ipd,
      9,
    );
    expect(views[0].fov.left).toBeGreaterThan(views[0].fov.right);
    expect(views[1].fov.right).toBeCloseTo(views[0].fov.left, 9);
  });

  it('wakes the page once per frame, with the head near the origin it starts at', () => {
    const headset = new Headset({ profile: mixedRealityHeadset, world, wearer: { yaw: 0.8 } });
    headset.advance(200 * NS_PER_MS);
    const runtime = new HeadsetRuntime(headset);
    const { frames, hooks } = page(runtime);
    runtime.startSession('immersive-ar', hooks, info);
    headset.advance(NS_PER_S);
    expect(frames.length).toBeGreaterThanOrEqual(89);
    expect(runtime.framesSubmitted).toBe(frames.length);

    // The origin is where the head was, level, facing the way the wearer faced: so the
    // head starts within a few centimetres of it, looking along −Z.
    const first = frames[0].originFromViewer!;
    expect(v3.length(first.p)).toBeLessThan(0.05);
    const forward = quat.rotate(first.q, [0, 0, -1]);
    expect(forward[2]).toBeLessThan(-0.99);
    // The floor is an eye height below it.
    expect(runtime.originHeightAboveFloor()).toBeCloseTo(headset.wearer.config.eyeHeight, 1);
    // Frame times are simulated time, and each frame is aimed a little ahead.
    for (const f of frames) {
      expect(f.predictedDisplayTime).toBeGreaterThan(f.time);
      expect(f.predictedDisplayTime - f.time).toBeLessThan(40);
    }
    expect(frames[1].time - frames[0].time).toBeCloseTo(1000 / 90, 3);
  });

  it('reports the same motion in the page’s frame as the head makes in the room', () => {
    const headset = new Headset({
      profile: mixedRealityHeadset,
      world,
      wearer: { yaw: 0.8, restlessness: 0 },
    });
    headset.advance(200 * NS_PER_MS);
    const runtime = new HeadsetRuntime(headset);
    const { frames, hooks } = page(runtime);
    runtime.startSession('immersive-vr', hooks, info);
    headset.advance(100 * NS_PER_MS);
    const before = { xr: pose.clone(frames.at(-1)!.originFromViewer!), at: headset.wearer.stance };
    // Walk 0.6 m to the wearer's own left, which is −X in the page's frame whatever
    // direction that is in the room.
    const left = [-Math.cos(0.8), Math.sin(0.8)];
    headset.wearer.enqueue({
      type: 'walkTo',
      x: before.at.x + 0.6 * left[0],
      z: before.at.z + 0.6 * left[1],
    });
    headset.advance(4 * NS_PER_S);
    const after = frames.at(-1)!.originFromViewer!;
    expect(after.p[0] - before.xr.p[0]).toBeCloseTo(-0.6, 1);
    expect(Math.abs(after.p[2] - before.xr.p[2])).toBeLessThan(0.06);
    expect(Math.abs(after.p[1] - before.xr.p[1])).toBeLessThan(0.03);
  });

  it('hides the cameras’ video for a virtual-reality session, and brings it back', () => {
    const headset = new Headset({ profile: mixedRealityHeadset, world });
    const runtime = new HeadsetRuntime(headset);
    const { hooks, ended } = page(runtime);
    headset.advance(100 * NS_PER_MS);
    expect(headset.frontPanel!.video).not.toBeNull();
    runtime.startSession('immersive-vr', hooks, info);
    headset.advance(100 * NS_PER_MS);
    expect(headset.frontPanel!.video).toBeNull();
    expect(headset.frontPanel!.app!.external).toBe(true);
    runtime.exit();
    expect(ended()).toBe(1);
    headset.advance(100 * NS_PER_MS);
    expect(headset.frontPanel!.video).not.toBeNull();
    expect(headset.frontPanel!.app!.external).toBe(false);
    expect(runtime.sessionMode).toBeNull();
  });

  it('keeps the picture for the frame the page was drawing', () => {
    const headset = new Headset({ profile: mixedRealityHeadset, world });
    const kept: { frame: AppFrame; submission: RuntimeSubmission; opaque: boolean }[] = [];
    const runtime = new HeadsetRuntime(headset, {
      capture: (frame, submission, opaque) => kept.push({ frame, submission, opaque }),
    });
    const { hooks } = page(runtime);
    runtime.startSession('immersive-ar', hooks, info);
    headset.advance(100 * NS_PER_MS);
    expect(kept.length).toBe(runtime.framesBegun);
    expect(kept.every((k) => !k.opaque && k.frame.external)).toBe(true);
    // Each picture belongs to a different app frame, in order.
    for (let i = 1; i < kept.length; i++) expect(kept[i].frame.id).toBe(kept[i - 1].frame.id + 1);
    expect(kept[0].submission.viewports.length).toBe(2);

    // A page that draws nothing gets frames but hands none back.
    const idle = new HeadsetRuntime(new Headset({ profile: mixedRealityHeadset, world }));
    const quiet = page(idle, false);
    idle.startSession('immersive-ar', quiet.hooks, info);
    idle.headset.advance(100 * NS_PER_MS);
    expect(quiet.frames.length).toBeGreaterThan(5);
    expect(idle.framesSubmitted).toBe(0);
  });

  it('reports the controllers where the hands are, and the trigger as select', () => {
    const headset = new Headset({
      profile: mixedRealityHeadset,
      world,
      wearer: { restlessness: 0 },
      hands: { restlessness: 0 },
    });
    const runtime = new HeadsetRuntime(headset);
    const { frames, hooks } = page(runtime);
    runtime.startSession('immersive-ar', hooks, info);
    // Aim the right controller at a point one metre ahead of the origin and a little down.
    const originInWorld = pose.clone(headset.wearer.kinematics.worldFromHead);
    const target = pose.transformPoint(
      pose.pose(originInWorld.p, quat.fromYawPitchRoll(headset.wearer.stance.yaw, 0, 0)),
      [0, -0.3, -1],
    );
    headset.hands.enqueue('right', { type: 'pointAt', target }, { type: 'click' });
    headset.advance(1 * NS_PER_S);
    const selecting: boolean[] = [];
    for (const f of frames) selecting.push(f.inputs[1].selecting);
    headset.advance(1 * NS_PER_S);
    for (const f of frames.slice(selecting.length)) selecting.push(f.inputs[1].selecting);

    const last = frames.at(-1)!;
    expect(last.inputs.map((i) => i.handedness)).toEqual(['left', 'right']);
    expect(last.inputs[1].targetRayMode).toBe('tracked-pointer');
    expect(last.inputs[1].gamepad!.buttons.length).toBeGreaterThanOrEqual(4);
    expect(last.inputs[1].gamepad!.axes.length).toBe(4);
    // The ray, in the page's frame, passes through (0, −0.3, −1).
    const ray = last.inputs[1].originFromTargetRay!;
    const local = pose.inverseTransformPoint(ray, [0, -0.3, -1]);
    expect(Math.hypot(local[0], local[1])).toBeLessThan(0.01);
    expect(local[2]).toBeLessThan(0);
    // The grip is behind the ray's origin; the left hand is on the left.
    expect(v3.distance(position(last.inputs[1].originFromGrip), position(ray))).toBeCloseTo(
      Math.hypot(0.03, 0.05),
      6,
    );
    expect(last.inputs[0].originFromGrip!.p[0]).toBeLessThan(last.inputs[1].originFromGrip!.p[0]);
    // One click: select went on once, stayed for roughly a tenth of a second, and went off.
    const edges = selecting.filter((s, i) => i > 0 && s !== selecting[i - 1]).length;
    expect(edges).toBe(2);
    const held = selecting.filter(Boolean).length / 90;
    expect(held).toBeGreaterThan(0.1);
    expect(held).toBeLessThan(0.2);
    expect(last.inputs[0].selecting).toBe(false);
  });

  it('casts hit-test rays against the room’s surfaces, nearest first', () => {
    const headset = new Headset({
      profile: mixedRealityHeadset,
      world,
      wearer: { restlessness: 0 },
    });
    const runtime = new HeadsetRuntime(headset);
    runtime.startSession('immersive-ar', page(runtime).hooks, info);
    const height = runtime.originHeightAboveFloor();

    // Straight down from the origin: the floor, an eye height below, facing up.
    const down = runtime.hitTest([0, 0, 0], [0, -1, 0]);
    expect(down.length).toBe(1);
    expect(down[0].originFromHit.p[1]).toBeCloseTo(-height, 9);
    expect(quat.rotate(down[0].originFromHit.q, [0, 1, 0])[1]).toBeCloseTo(1, 9);

    // Down and ahead, at the near edge of the table the wearer starts facing: the table
    // top comes before the floor beneath it.
    const table = world.anchors.tableTop;
    const head = headset.wearer.kinematics.worldFromHead.p;
    const drop = table[1] - head[1],
      ahead = head[2] - (table[2] + 0.3);
    const far = Math.hypot(drop, ahead);
    const hits = runtime.hitTest([0, 0, 0], [0, drop / far, -ahead / far]);
    expect(hits.length).toBe(2);
    expect(hits[0].originFromHit.p[1]).toBeCloseTo(table[1] - head[1], 2);
    expect(hits[1].originFromHit.p[1]).toBeCloseTo(-height, 9);
    expect(v3.length(hits[0].originFromHit.p)).toBeLessThan(v3.length(hits[1].originFromHit.p));
    // The hit's −Z runs along the ray's direction laid on the surface: here, ahead.
    expect(quat.rotate(hits[0].originFromHit.q, [0, 0, -1])[2]).toBeLessThan(-0.99);

    // Up: the ceiling, facing down. Level and ahead: the far wall, facing back at the wearer.
    const up = runtime.hitTest([0, 0, 0], [0, 1, 0]);
    expect(quat.rotate(up[0].originFromHit.q, [0, 1, 0])[1]).toBeCloseTo(-1, 9);
    const wall = runtime.hitTest([0, 0, 0], [0, 0, -1]);
    expect(wall.length).toBe(1);
    expect(quat.rotate(wall[0].originFromHit.q, [0, 1, 0])[2]).toBeCloseTo(1, 6);
  });

  it('offers depth sensing where the cameras come with a depth sensor', () => {
    const of = (profile: typeof mixedRealityHeadset, depthTexture?: 'raw') =>
      new HeadsetRuntime(new Headset({ profile, world }), depthTexture ? { depthTexture } : {});
    const mixed = of(mixedRealityHeadset);
    expect(mixed.supportedFeatures('immersive-ar').has('depth-sensing')).toBe(true);
    const support = mixed.depthSupport('immersive-ar')!;
    expect(support.usages).toEqual(['gpu-optimized', 'cpu-optimized']);
    expect(support.dataFormats).toContain('luminance-alpha');
    expect(support.textureEncoding).toBe('depth-buffer');
    expect(of(mixedRealityHeadset, 'raw').depthSupport('immersive-ar')!.textureEncoding).toBe(
      'raw',
    );
    // Not for a session that hides the room, and not on a device without the sensor.
    expect(mixed.supportedFeatures('immersive-vr').has('depth-sensing')).toBe(false);
    expect(mixed.depthSupport('immersive-vr')).toBeNull();
    for (const profile of [virtualRealityHeadset, seeThroughGlasses]) {
      const runtime = of(profile);
      for (const mode of ['immersive-vr', 'immersive-ar'] as const) {
        expect(runtime.supportedFeatures(mode).has('depth-sensing')).toBe(false);
        expect(runtime.depthSupport(mode)).toBeNull();
      }
    }
  });

  it('hands the page what the depth sensor measured, and where the sensor was', () => {
    const headset = new Headset({ profile: mixedRealityHeadset, world, wearer: { yaw: 0.8 } });
    headset.advance(200 * NS_PER_MS);
    const runtime = new HeadsetRuntime(headset);
    // Outside a frame there is nothing to ask about.
    expect(runtime.depthImage({} as RuntimeFrame, 0)).toBeNull();
    const images: (RuntimeDepthImage | null)[][] = [];
    const { hooks } = page(runtime);
    const onFrame = hooks.onFrame;
    hooks.onFrame = (frame) => {
      images.push([runtime.depthImage(frame, 0), runtime.depthImage(frame, 1)]);
      onFrame(frame);
    };
    runtime.startSession('immersive-ar', hooks, info);
    headset.advance(100 * NS_PER_MS);

    const [left, right] = images.at(-1)!;
    const model = mixedRealityHeadset.passthrough.depth!;
    expect(left!.data).toBeInstanceOf(Uint16Array);
    expect([left!.width, left!.height, left!.data.length]).toEqual([
      model.width,
      model.height,
      model.width * model.height,
    ]);
    expect(left!.rawValueToMeters).toBe(1e-3);
    expect(right!.data).not.toBe(left!.data);
    expect(left!.sensor!.fov).toEqual(headset.eyes[0].renderFov);
    // The two sensors sit where the cameras do: an eye distance apart, level with each other.
    const apart = v3.sub(right!.sensor!.originFromSensor.p, left!.sensor!.originFromSensor.p);
    expect(v3.length(apart)).toBeCloseTo(headset.profile.ipd, 3);

    // Each reading is the room's distance along the sensor's axis, give or take the sensor's
    // noise. The stand-in tracker knows the head's pose exactly, so the rays can be cast again
    // from where the page is told the sensor was.
    const raycaster = new WorldRaycaster(world.mesh);
    const worldFromSensor = pose.compose(runtime.worldFromOrigin!, left!.sensor!.originFromSensor);
    const fov = left!.sensor!.fov;
    let readings = 0,
      agree = 0;
    const hit = { distance: 0, triangle: 0 };
    for (let j = 0; j < model.height; j += 3) {
      for (let i = 0; i < model.width; i += 3) {
        const metres = left!.data[i + j * model.width] * 1e-3;
        if (metres === 0) continue;
        readings++;
        const tx = -fov.left + ((i + 0.5) / model.width) * (fov.left + fov.right);
        const ty = -fov.down + ((j + 0.5) / model.height) * (fov.up + fov.down);
        const direction = quat.rotate(worldFromSensor.q, [tx, ty, -1]);
        if (!raycaster.cast(worldFromSensor.p, direction, 100, hit)) continue;
        const sigma = model.noiseBase + model.noiseQuadratic * hit.distance ** 2;
        if (Math.abs(metres - hit.distance) < 3.5 * sigma + 1e-3) agree++;
      }
    }
    expect(readings).toBeGreaterThan(1000);
    expect(agree / readings).toBeGreaterThan(0.99);

    // A session that hides the room gets none.
    runtime.endSession();
    images.length = 0;
    runtime.startSession('immersive-vr', hooks, info);
    headset.advance(50 * NS_PER_MS);
    expect(images.length).toBeGreaterThan(2);
    expect(images.at(-1)).toEqual([null, null]);
  });

  it('gives the room’s free floor as the play area', () => {
    const headset = new Headset({
      profile: mixedRealityHeadset,
      world,
      wearer: { restlessness: 0 },
    });
    const runtime = new HeadsetRuntime(headset);
    runtime.startSession('immersive-vr', page(runtime).hooks, info);
    const bounds = runtime.bounds()!;
    expect(bounds.length).toBe(4);
    const xs = bounds.map((b) => b.x),
      zs = bounds.map((b) => b.z);
    const b = world.bounds;
    expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(b.maxX - b.minX - 0.6, 6);
    expect(Math.max(...zs) - Math.min(...zs)).toBeCloseTo(b.maxZ - b.minZ - 0.6, 6);
    // The wearer, at the origin, stands inside it.
    expect(Math.min(...xs)).toBeLessThan(0);
    expect(Math.max(...xs)).toBeGreaterThan(0);
    expect(Math.min(...zs)).toBeLessThan(0);
    expect(Math.max(...zs)).toBeGreaterThan(0);
  });
});
