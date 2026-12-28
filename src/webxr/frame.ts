/**
 * `XRFrame`: the device's state at one moment, through which a page reads every pose. A frame
 * answers only while it is active, which is during the callback or event it was handed to.
 */

import { m4, pose } from '../math/index.js';
import type { PoseLike } from '../math/index.js';
import { createCPUDepthInformation } from './depth.js';
import type { XRCPUDepthInformation } from './depth.js';
import { rigidTransformFromPose } from './geometry.js';
import { XRJointPose, XRJointSpace, jointOfSpace } from './hand.js';
import {
  XRHitTestSource,
  XRTransientInputHitTestSource,
  hitTestResultsFor,
  transientHitTestResultsFor,
} from './hit-test.js';
import type { XRHitTestResult, XRTransientInputHitTestResult } from './hit-test.js';
import {
  CONSTRUCT,
  STATE,
  defineInterface,
  domError,
  guardConstructor,
  reportException,
  requireArguments,
} from './internal.js';
import type { ConstructKey } from './internal.js';
import { layerFramebufferSize } from './layer.js';
import { XRPose, XRView, XRViewerPose } from './pose.js';
import type { RuntimeFov } from './runtime.js';
import type { XRSession } from './session.js';
import { XRReferenceSpace, XRSpace, locateSpace, populatePose, sessionOfSpace } from './space.js';
import type { FrameState, SessionState } from './state.js';

function inactive(): DOMException {
  return domError(
    'InvalidStateError',
    'This XRFrame is not active: it can only be used inside the callback it was passed to.',
  );
}

function projection(fov: RuntimeFov, near: number, far: number): Float32Array {
  return new Float32Array(
    m4.perspectiveFromTangents(fov.left, fov.right, fov.up, fov.down, near, far),
  );
}

/** The field of view of an inline session's single view: set by the page, shaped by its canvas. */
function inlineFov(session: SessionState): RuntimeFov {
  const state = session.activeRenderState[STATE];
  const vertical = Math.tan((state.inlineVerticalFieldOfView ?? Math.PI / 2) / 2);
  const size = state.baseLayer ? layerFramebufferSize(state.baseLayer) : { width: 1, height: 1 };
  const aspect = size.height > 0 ? size.width / size.height : 1;
  return { left: vertical * aspect, right: vertical * aspect, up: vertical, down: vertical };
}

/** A snapshot of the device at one moment. Pages receive these; they cannot make them. */
export class XRFrame {
  /** @internal */
  readonly [STATE]: FrameState;

  /** @internal Not constructible by pages. */
  constructor(key: ConstructKey, state: FrameState) {
    guardConstructor(key);
    this[STATE] = state;
  }

  /** The session this frame belongs to. */
  get session(): XRSession {
    return this[STATE].session.session;
  }

  /** When this frame's image is expected to reach the user's eyes, ms, on the callback's clock. */
  get predictedDisplayTime(): number {
    return this[STATE].data.predictedDisplayTime;
  }

  /**
   * The viewer's pose in `referenceSpace`, with a view for each eye (WebXR Device API,
   * "getViewerPose"). Only frames passed to `requestAnimationFrame` callbacks give one. Null when
   * the head is not tracked.
   */
  getViewerPose(referenceSpace: XRReferenceSpace): XRViewerPose | null {
    requireArguments(arguments.length, 1, 'XRFrame.getViewerPose');
    if (!(referenceSpace instanceof XRReferenceSpace)) {
      throw new TypeError('XRFrame.getViewerPose: referenceSpace must be an XRReferenceSpace.');
    }
    const frame = this[STATE];
    if (!frame.animationFrame) {
      throw domError(
        'InvalidStateError',
        'getViewerPose can only be called on a frame passed to a requestAnimationFrame callback.',
      );
    }
    const session = frame.session;
    const watcher = session.options.onViewerPose;
    if (watcher) {
      // For a tool that wants to know which coordinates the page draws in.
      const located = locateSpace(referenceSpace, frame.data);
      if (located) {
        const { type, offset } = referenceSpace[STATE];
        try {
          watcher(
            { type, originFromSpace: located.originFromSpace, originOffset: offset },
            session.mode,
          );
        } catch (error) {
          // A listener's mistake is not the page's.
          reportException(error, session.options.onError);
        }
      }
    }
    const result = populatePose(frame, session.viewerSpace, referenceSpace);
    if (result === null) return null;
    const render = session.activeRenderState[STATE];
    const views: XRView[] = [];
    const add = (index: number, eye: XRView['eye'], fov: RuntimeFov, viewerFromEye: PoseLike) => {
      views.push(
        new XRView(CONSTRUCT, {
          session,
          frame,
          index,
          eye,
          projectionMatrix: projection(fov, render.depthNear, render.depthFar),
          transform: rigidTransformFromPose(pose.compose(result.baseFromSpace, viewerFromEye)),
        }),
      );
    };
    if (session.immersive) {
      frame.data.views.forEach((view, index) => add(index, view.eye, view.fov, view.viewerFromEye));
    } else {
      add(0, 'none', inlineFov(session), pose.identity());
    }
    return new XRViewerPose(CONSTRUCT, result, views);
  }

  /** The pose of `space` in `baseSpace`, or null when either is not tracked. */
  getPose(space: XRSpace, baseSpace: XRSpace): XRPose | null {
    requireArguments(arguments.length, 2, 'XRFrame.getPose');
    if (!(space instanceof XRSpace) || !(baseSpace instanceof XRSpace)) {
      throw new TypeError('XRFrame.getPose: space and baseSpace must be XRSpace objects.');
    }
    const result = populatePose(this[STATE], space, baseSpace);
    return result ? new XRPose(CONSTRUCT, result) : null;
  }

  /**
   * The pose and radius of a hand joint in `baseSpace` (WebXR Hand Input Module, "getJointPose"),
   * or null when the hand is not tracked.
   */
  getJointPose(joint: XRJointSpace, baseSpace: XRSpace): XRJointPose | null {
    requireArguments(arguments.length, 2, 'XRFrame.getJointPose');
    if (!(joint instanceof XRJointSpace) || !(baseSpace instanceof XRSpace)) {
      throw new TypeError(
        'XRFrame.getJointPose: joint must be an XRJointSpace and baseSpace an XRSpace.',
      );
    }
    const frame = this[STATE];
    const result = populatePose(frame, joint, baseSpace);
    if (result === null) return null;
    return new XRJointPose(CONSTRUCT, result, jointRadius(frame, joint));
  }

  /**
   * Write the radius of each joint into `radii` (WebXR Hand Input Module, "fillJointRadii").
   * Joints of a hand that is not tracked get NaN. Returns whether every radius was known.
   */
  fillJointRadii(jointSpaces: Iterable<XRJointSpace>, radii: Float32Array): boolean {
    requireArguments(arguments.length, 2, 'XRFrame.fillJointRadii');
    const frame = this[STATE];
    if (!frame.active) throw inactive();
    const joints = [...jointSpaces];
    for (const joint of joints) {
      if (!(joint instanceof XRJointSpace)) {
        throw new TypeError('XRFrame.fillJointRadii: jointSpaces must hold XRJointSpace objects.');
      }
      if (sessionOfSpace(joint) !== frame.session) {
        throw domError('InvalidStateError', 'A joint space belongs to a different XRSession.');
      }
    }
    if (!(radii instanceof Float32Array)) {
      throw new TypeError('XRFrame.fillJointRadii: radii must be a Float32Array.');
    }
    if (joints.length > radii.length) {
      throw new TypeError('XRFrame.fillJointRadii: radii is too short for the joints given.');
    }
    let allValid = true;
    joints.forEach((joint, offset) => {
      const radius = jointRadius(frame, joint);
      radii[offset] = radius;
      if (Number.isNaN(radius)) allValid = false;
    });
    return allValid;
  }

  /**
   * Write the pose of each space in `baseSpace` into `transforms` as 16 numbers each, a
   * column-major matrix (WebXR Hand Input Module, "fillPoses"). Spaces that are not tracked get
   * NaN. Returns whether every pose was known.
   */
  fillPoses(spaces: Iterable<XRSpace>, baseSpace: XRSpace, transforms: Float32Array): boolean {
    requireArguments(arguments.length, 3, 'XRFrame.fillPoses');
    const frame = this[STATE];
    if (!frame.active) throw inactive();
    const list = [...spaces];
    for (const space of list) {
      if (!(space instanceof XRSpace)) {
        throw new TypeError('XRFrame.fillPoses: spaces must hold XRSpace objects.');
      }
      if (sessionOfSpace(space) !== frame.session) {
        throw domError('InvalidStateError', 'A space belongs to a different XRSession.');
      }
    }
    if (!(baseSpace instanceof XRSpace)) {
      throw new TypeError('XRFrame.fillPoses: baseSpace must be an XRSpace.');
    }
    if (sessionOfSpace(baseSpace) !== frame.session) {
      throw domError('InvalidStateError', 'baseSpace belongs to a different XRSession.');
    }
    if (!(transforms instanceof Float32Array)) {
      throw new TypeError('XRFrame.fillPoses: transforms must be a Float32Array.');
    }
    if (list.length * 16 > transforms.length) {
      throw new TypeError('XRFrame.fillPoses: transforms is too short for the spaces given.');
    }
    let allValid = true;
    const matrix = m4.mat4();
    list.forEach((space, i) => {
      const result = populatePose(frame, space, baseSpace);
      if (result === null) {
        transforms.fill(NaN, i * 16, i * 16 + 16);
        allValid = false;
      } else {
        transforms.set(pose.toMat4(result.baseFromSpace, matrix), i * 16);
      }
    });
    return allValid;
  }

  /**
   * Where the ray of a hit test source meets the world in this frame, nearest first (WebXR Hit
   * Test Module). Throws `InvalidStateError` for a source that was cancelled.
   */
  getHitTestResults(hitTestSource: XRHitTestSource): readonly XRHitTestResult[] {
    requireArguments(arguments.length, 1, 'XRFrame.getHitTestResults');
    if (!(hitTestSource instanceof XRHitTestSource)) {
      throw new TypeError('XRFrame.getHitTestResults: hitTestSource must be an XRHitTestSource.');
    }
    const frame = this[STATE];
    if (!frame.active) throw inactive();
    if (!frame.session.hitTestSources.has(hitTestSource)) {
      throw domError(
        'InvalidStateError',
        'No results for this hit test source: it was cancelled, or belongs to another session.',
      );
    }
    return hitTestResultsFor(frame, hitTestSource);
  }

  /**
   * The depth of the real world as seen through `view`, for reading in script (WebXR Depth
   * Sensing Module, "getDepthInformation"). Null when depth sensing is paused or the device has
   * no depth for this frame.
   *
   * Throws `NotSupportedError` when the session was not granted `'depth-sensing'`, and
   * `InvalidStateError` when this is not an active animation frame, the view is not of this
   * frame, or the session's depth usage is not `'cpu-optimized'`.
   */
  getDepthInformation(view: XRView): XRCPUDepthInformation | null {
    requireArguments(arguments.length, 1, 'XRFrame.getDepthInformation');
    if (!(view instanceof XRView)) {
      throw new TypeError('XRFrame.getDepthInformation: the argument must be an XRView.');
    }
    const frame = this[STATE];
    const depth = frame.session.depth;
    if (depth === null) {
      throw domError('NotSupportedError', "The session was not granted 'depth-sensing'.");
    }
    if (!frame.active) throw inactive();
    if (!frame.animationFrame) {
      throw domError(
        'InvalidStateError',
        'getDepthInformation can only be called on a frame passed to a requestAnimationFrame callback.',
      );
    }
    if (view[STATE].frame !== frame) {
      throw domError('InvalidStateError', 'The view was not obtained from this XRFrame.');
    }
    if (depth.usage !== 'cpu-optimized') {
      throw domError(
        'InvalidStateError',
        "The session's depth usage is 'gpu-optimized': use XRWebGLBinding.getDepthInformation().",
      );
    }
    return createCPUDepthInformation(frame, view, depth);
  }

  /**
   * The hit test results for each transient input source that matches the source's profile in
   * this frame (WebXR Hit Test Module).
   */
  getHitTestResultsForTransientInput(
    hitTestSource: XRTransientInputHitTestSource,
  ): readonly XRTransientInputHitTestResult[] {
    requireArguments(arguments.length, 1, 'XRFrame.getHitTestResultsForTransientInput');
    if (!(hitTestSource instanceof XRTransientInputHitTestSource)) {
      throw new TypeError(
        'XRFrame.getHitTestResultsForTransientInput: hitTestSource must be an XRTransientInputHitTestSource.',
      );
    }
    const frame = this[STATE];
    if (!frame.active) throw inactive();
    if (!frame.session.transientHitTestSources.has(hitTestSource)) {
      throw domError(
        'InvalidStateError',
        'No results for this hit test source: it was cancelled, or belongs to another session.',
      );
    }
    return transientHitTestResultsFor(frame, hitTestSource);
  }
}
defineInterface(XRFrame, 'XRFrame');

/** A joint's radius in this frame, or NaN when its hand is not tracked. */
function jointRadius(frame: FrameState, joint: XRJointSpace): number {
  const { inputId, index } = jointOfSpace(joint);
  const hand = frame.data.inputs.get(inputId)?.hand;
  if (!hand || frame.session.visibilityState !== 'visible') return NaN;
  for (let i = 0; i < 25; i++) if (hand.originFromJoint[i] == null) return NaN;
  const radius = hand.radii[index];
  return typeof radius === 'number' ? radius : NaN;
}
