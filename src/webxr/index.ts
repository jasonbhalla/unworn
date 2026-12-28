/**
 * An implementation of the WebXR Device API on top of an emulated device.
 *
 * `installWebXR(window, runtime)` gives a page `navigator.xr` and the WebXR globals; the `runtime`
 * (see `XRRuntime` in runtime.ts) is the device behind them. docs/webxr.md lists what is
 * implemented and where it differs from a browser.
 */

export { installWebXR, WEBXR_GLOBALS } from './install.js';
export { XRSystem, createXRSystem, disposeXRSystem } from './system.js';
export type { WebXROptions, XRSessionInit } from './system.js';
export { XRSession, XRRenderState } from './session.js';
export type { XRRenderStateInit } from './session.js';
export { XRFrame } from './frame.js';
export { XRSpace, XRReferenceSpace, XRBoundedReferenceSpace } from './space.js';
export type { XRReferenceSpaceType } from './space.js';
export { XRRigidTransform, XRRay } from './geometry.js';
export type { XRPointInit, XRRayDirectionInit } from './geometry.js';
export { XRPose, XRViewerPose, XRView, XRViewport } from './pose.js';
export { XRLayer, XRWebGLLayer } from './layer.js';
export type { XRWebGLContextLike, XRWebGLLayerInit } from './layer.js';
export { XRDepthInformation, XRCPUDepthInformation } from './depth.js';
export type { XRDepthStateInit } from './depth.js';
export { XRWebGLBinding, XRWebGLDepthInformation } from './webgl-binding.js';
export type { XRTextureType } from './webgl-binding.js';
export {
  XRInputSource,
  XRInputSourceArray,
  XRGamepad,
  XRGamepadButton,
  XRGamepadHapticActuator,
} from './input.js';
export { XRHand, XRJointSpace, XRJointPose, HAND_JOINTS } from './hand.js';
export type { XRHandJoint } from './hand.js';
export {
  XRHitTestSource,
  XRTransientInputHitTestSource,
  XRHitTestResult,
  XRTransientInputHitTestResult,
} from './hit-test.js';
export type { XRHitTestOptionsInit, XRTransientInputHitTestOptionsInit } from './hit-test.js';
export {
  XRSessionEvent,
  XRInputSourceEvent,
  XRInputSourcesChangeEvent,
  XRReferenceSpaceEvent,
} from './events.js';
export type {
  XRSessionEventInit,
  XRInputSourceEventInit,
  XRInputSourcesChangeEventInit,
  XRReferenceSpaceEventInit,
} from './events.js';
export { FEATURES } from './features.js';
export type {
  RuntimeButton,
  RuntimeDepthConfiguration,
  RuntimeDepthImage,
  RuntimeDepthSensor,
  RuntimeDepthSupport,
  RuntimeDepthTextureEncoding,
  RuntimeFov,
  RuntimeFrame,
  RuntimeGamepad,
  RuntimeHand,
  RuntimeHit,
  RuntimeInput,
  RuntimeSessionHooks,
  RuntimeSessionInfo,
  RuntimeSubmission,
  RuntimeView,
  RuntimeViewport,
  XRDepthDataFormat,
  XRDepthType,
  XRDepthUsage,
  XREnvironmentBlendMode,
  XREye,
  XRHandedness,
  XRHitTestTrackableType,
  XRImmersiveSessionMode,
  XRInteractionMode,
  XRRuntime,
  XRSessionMode,
  XRTargetRayMode,
  XRVisibilityState,
} from './runtime.js';
