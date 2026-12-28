import { describe, expect, it } from 'vitest';
import { XRFrame } from './frame.js';
import { XRWebGLLayer } from './layer.js';
import { XRView } from './pose.js';
import { createXRSystem } from './system.js';
import { FakeRuntime, createFakeGL, fakeController } from './testing/fake-runtime.js';
import { inFrame, startSession } from './testing/harness.js';
import { project } from './testing/matrix.js';

function errorName(call: () => unknown): string {
  try {
    call();
  } catch (error) {
    return error instanceof DOMException ? error.name : (error as Error).constructor.name;
  }
  return 'no error';
}

describe('the frame loop', () => {
  it('passes the frame time and an XRFrame of the session to each callback', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const seen: { time: number; frame: XRFrame }[] = [];
    session.requestAnimationFrame((time, frame) => seen.push({ time, frame }));
    const delivered = runtime.frame();
    expect(seen.length).toBe(1);
    expect(seen[0].time).toBe(delivered.time);
    expect(seen[0].frame).toBeInstanceOf(XRFrame);
    expect(seen[0].frame.session).toBe(session);
    expect(seen[0].frame.predictedDisplayTime).toBe(delivered.predictedDisplayTime);
  });

  it('runs each callback once, in the order they were registered', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const order: string[] = [];
    session.requestAnimationFrame(() => order.push('a'));
    session.requestAnimationFrame(() => order.push('b'));
    session.requestAnimationFrame(() => order.push('c'));
    runtime.frame();
    expect(order).toEqual(['a', 'b', 'c']);
    runtime.frame();
    expect(order).toEqual(['a', 'b', 'c']);
  });

  it('runs a callback registered during a frame in the next frame, not the same one', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const times: number[] = [];
    const loop = (time: number) => {
      times.push(time);
      session.requestAnimationFrame(loop);
    };
    session.requestAnimationFrame(loop);
    const first = runtime.frame();
    expect(times).toEqual([first.time]);
    const second = runtime.frame();
    const third = runtime.frame();
    expect(times).toEqual([first.time, second.time, third.time]);
  });

  it('gives every callback of one frame the same frame object, and a new one next frame', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const frames: XRFrame[] = [];
    session.requestAnimationFrame((_, frame) => frames.push(frame));
    session.requestAnimationFrame((_, frame) => frames.push(frame));
    runtime.frame();
    session.requestAnimationFrame((_, frame) => frames.push(frame));
    runtime.frame();
    expect(frames[0]).toBe(frames[1]);
    expect(frames[2]).not.toBe(frames[0]);
  });

  it('returns distinct non-zero handles, and 0 once the session has ended', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const a = session.requestAnimationFrame(() => {});
    const b = session.requestAnimationFrame(() => {});
    expect(a).toBeGreaterThan(0);
    expect(b).toBeGreaterThan(0);
    expect(a).not.toBe(b);
    await session.end();
    expect(session.requestAnimationFrame(() => {})).toBe(0);
  });

  it('needs a function', async () => {
    const { session } = await startSession(new FakeRuntime());
    expect(() => session.requestAnimationFrame(null as never)).toThrow(TypeError);
    expect(() => (session.requestAnimationFrame as () => number)()).toThrow(TypeError);
  });

  it('cancels a callback that has not run', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const order: string[] = [];
    session.requestAnimationFrame(() => order.push('a'));
    const b = session.requestAnimationFrame(() => order.push('b'));
    session.requestAnimationFrame(() => order.push('c'));
    session.cancelAnimationFrame(b);
    session.cancelAnimationFrame(12345);
    runtime.frame();
    expect(order).toEqual(['a', 'c']);
  });

  it('cancels a later callback of the frame that is running', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const order: string[] = [];
    let later = 0;
    session.requestAnimationFrame(() => {
      order.push('a');
      session.cancelAnimationFrame(later);
    });
    later = session.requestAnimationFrame(() => order.push('b'));
    session.requestAnimationFrame(() => order.push('c'));
    runtime.frame();
    expect(order).toEqual(['a', 'c']);
  });

  it('keeps going when a callback throws, and reports the exception', async () => {
    const runtime = new FakeRuntime();
    const { session, errors } = await startSession(runtime);
    const order: string[] = [];
    const boom = new Error('boom');
    session.requestAnimationFrame(() => {
      order.push('a');
      throw boom;
    });
    session.requestAnimationFrame(() => {
      order.push('b');
      session.requestAnimationFrame(() => order.push('next frame'));
    });
    runtime.frame();
    expect(order).toEqual(['a', 'b']);
    expect(errors).toEqual([boom]);
    runtime.frame();
    expect(order).toEqual(['a', 'b', 'next frame']);
    // The frame with the failing callback was still handed to the device.
    expect(runtime.submissions.length).toBe(2);
  });

  it('reports the exception of a callback through reportError when the embedder gave no onError', async () => {
    const runtime = new FakeRuntime();
    const xr = createXRSystem(runtime);
    const session = await xr.requestSession('immersive-vr');
    session.updateRenderState({ baseLayer: new XRWebGLLayer(session, createFakeGL()) });
    runtime.frame();
    const globals = globalThis as { reportError?: (error: unknown) => void };
    const original = Object.getOwnPropertyDescriptor(globals, 'reportError');
    const reported: unknown[] = [];
    globals.reportError = (error) => reported.push(error);
    const boom = new Error('boom');
    let after = false;
    try {
      session.requestAnimationFrame(() => {
        throw boom;
      });
      session.requestAnimationFrame(() => (after = true));
      runtime.frame();
    } finally {
      if (original) Object.defineProperty(globals, 'reportError', original);
      else delete globals.reportError;
    }
    expect(reported).toEqual([boom]);
    expect(after).toBe(true);
  });

  it('rethrows it from a fresh task where there is no reportError either', async () => {
    const runtime = new FakeRuntime();
    const xr = createXRSystem(runtime);
    const session = await xr.requestSession('immersive-vr');
    session.updateRenderState({ baseLayer: new XRWebGLLayer(session, createFakeGL()) });
    runtime.frame();
    const globals = globalThis as { reportError?: unknown };
    const original = Object.getOwnPropertyDescriptor(globals, 'reportError');
    delete globals.reportError;
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => uncaught.push(error);
    process.on('uncaughtException', onUncaught);
    const boom = new Error('boom');
    let after = false;
    try {
      session.requestAnimationFrame(() => {
        throw boom;
      });
      session.requestAnimationFrame(() => (after = true));
      runtime.frame();
      // The frame itself finished normally; the error surfaces afterwards.
      expect(after).toBe(true);
      expect(uncaught).toEqual([]);
      await new Promise((resolve) => setTimeout(resolve, 5));
    } finally {
      process.off('uncaughtException', onUncaught);
      if (original) Object.defineProperty(globals, 'reportError', original);
    }
    expect(uncaught).toEqual([boom]);
  });

  it('runs no callbacks until a base layer is active, which takes one frame', async () => {
    const runtime = new FakeRuntime();
    const xr = createXRSystem(runtime);
    const session = await xr.requestSession('immersive-vr');
    let runs = 0;
    session.requestAnimationFrame(() => runs++);
    runtime.frame();
    runtime.frame();
    expect(runs).toBe(0);
    const layer = new XRWebGLLayer(session, createFakeGL());
    session.updateRenderState({ baseLayer: layer });
    // The render state is applied at the end of the next frame...
    expect(session.renderState.baseLayer).toBeNull();
    runtime.frame();
    expect(session.renderState.baseLayer).toBe(layer);
    expect(runs).toBe(0);
    // ...and the frame after that is drawn.
    runtime.frame();
    expect(runs).toBe(1);
  });

  it('hands each drawn frame to the device, and only those', async () => {
    const runtime = new FakeRuntime();
    const { session, gl } = await startSession(runtime);
    session.updateRenderState({ depthNear: 0.25, depthFar: 40 });
    runtime.frame();
    expect(runtime.submissions.length).toBe(0);
    session.requestAnimationFrame(() => {});
    const drawn = runtime.frame();
    expect(runtime.submissions.length).toBe(1);
    const { frame, submission } = runtime.submissions[0];
    expect(frame).toBe(drawn);
    expect(submission.canvas).toBe(gl.canvas);
    expect(submission.framebufferWidth).toBe(2000);
    expect(submission.framebufferHeight).toBe(1000);
    expect(submission.viewports).toEqual([
      { x: 0, y: 0, width: 1000, height: 1000 },
      { x: 1000, y: 0, width: 1000, height: 1000 },
    ]);
    expect(submission.depthNear).toBe(0.25);
    expect(submission.depthFar).toBe(40);
    expect(submission.passthroughFullyObscured).toBe(false);
    // A frame in which the page drew nothing is not submitted.
    runtime.frame();
    expect(runtime.submissions.length).toBe(1);
    // Nor one whose only callback was cancelled.
    session.cancelAnimationFrame(session.requestAnimationFrame(() => {}));
    runtime.frame();
    expect(runtime.submissions.length).toBe(1);
  });

  it('stops running callbacks once one of them ends the session', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const order: string[] = [];
    session.requestAnimationFrame(() => {
      order.push('a');
      void session.end();
    });
    session.requestAnimationFrame(() => order.push('b'));
    runtime.frame();
    expect(order).toEqual(['a']);
    expect(runtime.submissions.length).toBe(0);
  });

  it('ignores a frame delivered while another is being processed', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    let runs = 0;
    session.requestAnimationFrame(() => {
      runs++;
      session.requestAnimationFrame(() => runs++);
      runtime.frame();
    });
    runtime.frame();
    expect(runs).toBe(1);
  });
});

describe('an XRFrame', () => {
  it('answers only inside the callback it was passed to', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const local = await session.requestReferenceSpace('local');
    const viewer = await session.requestReferenceSpace('viewer');
    const kept = inFrame(runtime, session, (frame) => {
      expect(frame.getViewerPose(local)).not.toBeNull();
      expect(frame.getPose(viewer, local)).not.toBeNull();
      return frame;
    });
    expect(errorName(() => kept.getViewerPose(local))).toBe('InvalidStateError');
    expect(errorName(() => kept.getPose(viewer, local))).toBe('InvalidStateError');
    expect(errorName(() => kept.fillPoses([viewer], local, new Float32Array(16)))).toBe(
      'InvalidStateError',
    );
    // Still inactive during a later frame.
    inFrame(runtime, session, () => {
      expect(errorName(() => kept.getViewerPose(local))).toBe('InvalidStateError');
    });
  });

  it('checks the types of its arguments', async () => {
    const runtime = new FakeRuntime();
    runtime.inputs = [fakeController('right', 'right')];
    const { session } = await startSession(runtime);
    const local = await session.requestReferenceSpace('local');
    inFrame(runtime, session, (frame) => {
      const ray = session.inputSources[0].targetRaySpace;
      // getViewerPose needs a reference space, not just any space.
      expect(errorName(() => frame.getViewerPose(ray as never))).toBe('TypeError');
      expect(errorName(() => frame.getViewerPose({} as never))).toBe('TypeError');
      expect(errorName(() => (frame.getViewerPose as () => unknown)())).toBe('TypeError');
      expect(errorName(() => frame.getPose(local, null as never))).toBe('TypeError');
      expect(errorName(() => (frame.getPose as (a: unknown) => unknown)(local))).toBe('TypeError');
    });
  });

  it('cannot be constructed by a page', () => {
    expect(() => new (XRFrame as unknown as new () => XRFrame)()).toThrow(TypeError);
    expect(() => new (XRView as unknown as new () => XRView)()).toThrow(TypeError);
  });
});

describe('views', () => {
  it('come one per eye, in the order of the device, as a frozen array', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const local = await session.requestReferenceSpace('local');
    const pose = inFrame(runtime, session, (frame) => frame.getViewerPose(local)!);
    expect(pose.views.length).toBe(2);
    expect(Object.isFrozen(pose.views)).toBe(true);
    expect(pose.views).toBe(pose.views);
    expect(pose.views.map((view) => view.eye)).toEqual(['left', 'right']);
    expect(pose.views.map((view) => view.index)).toEqual([0, 1]);
    expect(pose.views[0]).toBeInstanceOf(XRView);
    expect(pose.views[0].recommendedViewportScale).toBeNull();
    expect(pose.views[0].isFirstPersonObserver).toBe(false);
  });

  it('have projection matrices that map the frustum to the clip-space cube', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const local = await session.requestReferenceSpace('local');
    const pose = inFrame(runtime, session, (frame) => frame.getViewerPose(local)!);
    const near = 0.1;
    const far = 1000;
    pose.views.forEach((view, i) => {
      const fov = runtime.eyeViews[i].fov;
      const p = view.projectionMatrix;
      expect(p).toBeInstanceOf(Float32Array);
      expect(p.length).toBe(16);
      expect(view.projectionMatrix).toBe(p);
      // The near and far planes go to z = −1 and z = +1 (OpenGL clip space), w is the distance.
      expect(project(p, [0, 0, -near]).z).toBeCloseTo(-1, 5);
      expect(project(p, [0, 0, -far]).z).toBeCloseTo(1, 4);
      expect(project(p, [0, 0, -near]).w).toBeCloseTo(near, 6);
      for (const depth of [near, 2, 500]) {
        // The four edges of the field of view land on the edges of the clip cube.
        expect(project(p, [fov.right * depth, 0, -depth]).x).toBeCloseTo(1, 5);
        expect(project(p, [-fov.left * depth, 0, -depth]).x).toBeCloseTo(-1, 5);
        expect(project(p, [0, fov.up * depth, -depth]).y).toBeCloseTo(1, 5);
        expect(project(p, [0, -fov.down * depth, -depth]).y).toBeCloseTo(-1, 5);
      }
      // Straight ahead is off-centre because the frustum is asymmetric.
      const ahead = project(p, [0, 0, -2]);
      expect(ahead.x).toBeCloseTo((fov.left - fov.right) / (fov.left + fov.right), 5);
      expect(ahead.y).toBeCloseTo((fov.down - fov.up) / (fov.up + fov.down), 5);
    });
    // The left eye sees further left than right, so "ahead" is right of its image centre.
    expect(project(pose.views[0].projectionMatrix, [0, 0, -2]).x).toBeGreaterThan(0);
    expect(project(pose.views[1].projectionMatrix, [0, 0, -2]).x).toBeLessThan(0);
  });

  it('follow depthNear and depthFar from the frame after updateRenderState', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const local = await session.requestReferenceSpace('local');
    session.updateRenderState({ depthNear: 0.5, depthFar: 50 });
    // Still the old planes in the frame in which the change is applied.
    const before = inFrame(
      runtime,
      session,
      (frame) => frame.getViewerPose(local)!.views[0].projectionMatrix,
    );
    expect(project(before, [0, 0, -0.1]).z).toBeCloseTo(-1, 5);
    expect(session.renderState.depthNear).toBe(0.5);
    expect(session.renderState.depthFar).toBe(50);
    const after = inFrame(
      runtime,
      session,
      (frame) => frame.getViewerPose(local)!.views[0].projectionMatrix,
    );
    expect(project(after, [0, 0, -0.5]).z).toBeCloseTo(-1, 5);
    expect(project(after, [0, 0, -50]).z).toBeCloseTo(1, 5);
    // Halfway in depth is not halfway in clip space: z_ndc = (f + n)/(f − n) − 2fn/((f − n) d).
    const d = 5;
    const expected = (50 + 0.5) / (50 - 0.5) - (2 * 50 * 0.5) / ((50 - 0.5) * d);
    expect(project(after, [0, 0, -d]).z).toBeCloseTo(expected, 5);
  });

  it('pick up a change of the device views (such as the IPD) at the next frame', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const viewer = await session.requestReferenceSpace('viewer');
    runtime.eyeViews[0].viewerFromEye = { p: [-0.035, 0, 0], q: [0, 0, 0, 1] };
    const pose = inFrame(runtime, session, (frame) => frame.getViewerPose(viewer)!);
    expect(pose.views[0].transform.position.x).toBeCloseTo(-0.035, 12);
  });
});

describe('visibility', () => {
  it('stops callbacks while hidden and resumes them when shown again', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const states: string[] = [];
    session.addEventListener('visibilitychange', (event) => {
      expect((event as unknown as { session: unknown }).session).toBe(session);
      states.push(session.visibilityState);
    });
    let runs = 0;
    session.requestAnimationFrame(() => runs++);
    runtime.hooks!.onVisibility('hidden');
    runtime.frame();
    runtime.frame();
    expect(runs).toBe(0);
    expect(runtime.submissions.length).toBe(0);
    runtime.hooks!.onVisibility('hidden');
    runtime.hooks!.onVisibility('visible');
    runtime.frame();
    expect(runs).toBe(1);
    expect(states).toEqual(['hidden', 'visible']);
  });

  it('keeps rendering with head poses while visible-blurred, but hides input poses', async () => {
    const runtime = new FakeRuntime();
    runtime.inputs = [fakeController('right', 'right')];
    const { session } = await startSession(runtime);
    const local = await session.requestReferenceSpace('local');
    runtime.frame();
    const source = session.inputSources[0];
    expect(
      inFrame(runtime, session, (frame) => frame.getPose(source.targetRaySpace, local)),
    ).not.toBeNull();
    runtime.hooks!.onVisibility('visible-blurred');
    expect(session.visibilityState).toBe('visible-blurred');
    const blurred = inFrame(runtime, session, (frame) => ({
      viewer: frame.getViewerPose(local),
      ray: frame.getPose(source.targetRaySpace, local),
      grip: frame.getPose(source.gripSpace!, local),
      localInRay: frame.getPose(local, source.targetRaySpace),
    }));
    expect(blurred.viewer).not.toBeNull();
    expect(blurred.ray).toBeNull();
    expect(blurred.grip).toBeNull();
    expect(blurred.localInRay).toBeNull();
    // The source is still listed: only its poses are withheld.
    expect(session.inputSources.length).toBe(1);
  });

  it('does not change in the middle of a frame', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const seen = inFrame(runtime, session, () => {
      runtime.hooks!.onVisibility('hidden');
      return session.visibilityState;
    });
    expect(seen).toBe('visible');
    expect(session.visibilityState).toBe('hidden');
  });
});
