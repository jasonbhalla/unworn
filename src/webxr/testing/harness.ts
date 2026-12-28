/**
 * Helpers shared by the tests of the WebXR layer: start a session on a `FakeRuntime` the way a
 * page would, and run one frame's worth of page code.
 */

import type { XRFrame } from '../frame.js';
import { XRWebGLLayer } from '../layer.js';
import type { RuntimeFrame, XRSessionMode } from '../runtime.js';
import type { XRSession } from '../session.js';
import { createXRSystem } from '../system.js';
import type { WebXROptions, XRSessionInit, XRSystem } from '../system.js';
import { createFakeGL } from './fake-runtime.js';
import type { FakeGL, FakeRuntime } from './fake-runtime.js';

/** A session that is ready to render, with the pieces a test needs to poke at. */
export interface Started {
  xr: XRSystem;
  session: XRSession;
  gl: FakeGL;
  layer: XRWebGLLayer;
  /** Exceptions thrown by frame callbacks, as reported through the `onError` option. */
  errors: unknown[];
}

/**
 * Request an immersive session, give it a base layer on a fake 300×150 canvas, and deliver the
 * one frame it takes for that layer to become the active render state.
 */
export async function startSession(
  runtime: FakeRuntime,
  mode: XRSessionMode = 'immersive-vr',
  init?: XRSessionInit,
  options: WebXROptions = {},
): Promise<Started> {
  const errors: unknown[] = [];
  const xr = createXRSystem(runtime, { onError: (error) => errors.push(error), ...options });
  const session = await xr.requestSession(mode, init);
  const gl = createFakeGL();
  const layer = new XRWebGLLayer(session, gl);
  session.updateRenderState({ baseLayer: layer });
  runtime.frame();
  return { xr, session, gl, layer, errors };
}

/**
 * Deliver one frame and run `draw` as the page's animation frame callback in it. Returns what
 * `draw` returned; an exception it throws (a failed expectation, say) is thrown from here.
 */
export function inFrame<T>(
  runtime: FakeRuntime,
  session: XRSession,
  draw: (frame: XRFrame, time: number) => T,
  overrides: Partial<RuntimeFrame> = {},
): T {
  let outcome: { value: T } | { error: unknown } | undefined;
  session.requestAnimationFrame((time, frame) => {
    try {
      outcome = { value: draw(frame, time) };
    } catch (error) {
      outcome = { error };
    }
  });
  runtime.frame(overrides);
  if (outcome === undefined) throw new Error('The frame callback did not run.');
  if ('error' in outcome) throw outcome.error;
  return outcome.value;
}
