/**
 * Putting the WebXR layer where a page expects it: `navigator.xr` and the global interface
 * objects (`XRSession`, `XRWebGLLayer`, `XRRigidTransform`, ...), so that feature detection,
 * `instanceof` and `new` in existing libraries work unchanged.
 */

import { XRCPUDepthInformation, XRDepthInformation } from './depth.js';
import {
  XRInputSourceEvent,
  XRInputSourcesChangeEvent,
  XRReferenceSpaceEvent,
  XRSessionEvent,
} from './events.js';
import { XRFrame } from './frame.js';
import { XRRay, XRRigidTransform } from './geometry.js';
import { XRHand, XRJointPose, XRJointSpace } from './hand.js';
import {
  XRHitTestResult,
  XRHitTestSource,
  XRTransientInputHitTestResult,
  XRTransientInputHitTestSource,
} from './hit-test.js';
import { XRInputSource, XRInputSourceArray } from './input.js';
import { domError } from './internal.js';
import { XRLayer, XRWebGLLayer, markXRCompatible } from './layer.js';
import { XRPose, XRView, XRViewerPose, XRViewport } from './pose.js';
import type { XRRuntime } from './runtime.js';
import { XRRenderState, XRSession } from './session.js';
import { XRBoundedReferenceSpace, XRReferenceSpace, XRSpace } from './space.js';
import { XRSystem, createXRSystem, disposeXRSystem } from './system.js';
import type { WebXROptions } from './system.js';
import { XRWebGLBinding, XRWebGLDepthInformation } from './webgl-binding.js';

/** The interface objects a page finds on the global object, by name. */
export const WEBXR_GLOBALS: Readonly<Record<string, unknown>> = Object.freeze({
  XRSystem,
  XRSession,
  XRRenderState,
  XRFrame,
  XRSpace,
  XRReferenceSpace,
  XRBoundedReferenceSpace,
  XRView,
  XRViewport,
  XRRigidTransform,
  XRPose,
  XRViewerPose,
  XRInputSource,
  XRInputSourceArray,
  XRLayer,
  XRWebGLLayer,
  XRSessionEvent,
  XRInputSourceEvent,
  XRInputSourcesChangeEvent,
  XRReferenceSpaceEvent,
  XRRay,
  XRHitTestSource,
  XRTransientInputHitTestSource,
  XRHitTestResult,
  XRTransientInputHitTestResult,
  XRHand,
  XRJointSpace,
  XRJointPose,
  XRDepthInformation,
  XRCPUDepthInformation,
  XRWebGLDepthInformation,
  XRWebGLBinding,
});

/**
 * Native interface objects that are removed while the layer is installed, because a library that
 * finds one would hand our session to a native constructor that cannot accept it. (A native
 * `XRWebGLBinding` is not hidden but replaced by ours, like the other interface objects.)
 */
const HIDDEN_GLOBALS = ['XRMediaBinding'];

type Restore = () => void;

/** Define a property and return the function that puts back whatever was there. */
function replaceProperty(
  object: object,
  key: string,
  descriptor: PropertyDescriptor | null,
): Restore {
  const before = Object.getOwnPropertyDescriptor(object, key);
  if (descriptor === null) {
    if (before === undefined) return () => {};
    if (!Reflect.deleteProperty(object, key)) {
      Object.defineProperty(object, key, { value: undefined, writable: true, configurable: true });
    }
  } else {
    Object.defineProperty(object, key, descriptor);
  }
  return () => {
    if (before === undefined) Reflect.deleteProperty(object, key);
    else Object.defineProperty(object, key, before);
  };
}

/**
 * Install the WebXR Device API on a global object (a window, or `globalThis` in Node), backed by
 * `runtime`:
 *
 * - `navigator.xr` becomes an `XRSystem` on the runtime, replacing a native one. The property is
 *   defined on the navigator object itself, since browsers keep the native getter on its
 *   prototype.
 * - The WebXR interface objects become globals, replacing native ones of the same name.
 * - `makeXRCompatible()` on WebGL contexts resolves at once (or rejects for a lost context). A
 *   native one is replaced, because it would look for a physical device.
 *
 * Returns a function that ends any running session and undoes all of it.
 */
export function installWebXR(
  target: typeof globalThis,
  runtime: XRRuntime,
  options: WebXROptions = {},
): () => void {
  const restores: Restore[] = [];
  const globals = target as unknown as Record<string, unknown>;
  const xr = createXRSystem(runtime, options, target);

  if (typeof globals.navigator !== 'object' || globals.navigator === null) {
    restores.push(
      replaceProperty(target, 'navigator', { value: {}, writable: true, configurable: true }),
    );
  }
  restores.push(
    replaceProperty(globals.navigator as object, 'xr', {
      get: () => xr,
      enumerable: true,
      configurable: true,
    }),
  );

  for (const [name, value] of Object.entries(WEBXR_GLOBALS)) {
    restores.push(
      replaceProperty(target, name, {
        value,
        writable: true,
        enumerable: false,
        configurable: true,
      }),
    );
  }
  for (const name of HIDDEN_GLOBALS) restores.push(replaceProperty(target, name, null));

  for (const name of ['WebGLRenderingContext', 'WebGL2RenderingContext']) {
    const Context = globals[name];
    const prototype =
      typeof Context === 'function' ? (Context as { prototype?: unknown }).prototype : undefined;
    if (typeof prototype !== 'object' || prototype === null) continue;
    restores.push(
      replaceProperty(prototype, 'makeXRCompatible', {
        value: function makeXRCompatible(this: object): Promise<void> {
          // WebXR Device API, "makeXRCompatible": a lost context cannot be made compatible.
          const lost = (this as { isContextLost?: () => boolean }).isContextLost?.() === true;
          if (lost) {
            return Promise.reject(
              domError('InvalidStateError', 'makeXRCompatible: the WebGL context is lost.'),
            );
          }
          markXRCompatible(this);
          return Promise.resolve();
        },
        writable: true,
        enumerable: true,
        configurable: true,
      }),
    );
  }

  let installed = true;
  return function uninstall(): void {
    if (!installed) return;
    installed = false;
    disposeXRSystem(xr);
    // Undo in reverse, so that stacked installs unwind correctly.
    for (const restore of restores.reverse()) restore();
  };
}
