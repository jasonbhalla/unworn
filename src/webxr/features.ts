/**
 * Feature negotiation: which of the features a page asks for in `requestSession()` it is granted
 * (WebXR Device API, "resolve the requested features").
 *
 * A feature is granted when three things hold: the name is a feature descriptor this layer knows,
 * the layer implements what the name promises, and the device (the runtime) supports it for the
 * session's mode. A required feature that fails any of them rejects the request; an optional one
 * is dropped without a word.
 */

import type { XRRuntime, XRSessionMode } from './runtime.js';

interface FeatureInfo {
  /** Whether this layer provides the feature's API. A feature that is not is never granted. */
  implemented: boolean;
  /** True when only immersive sessions may have it. */
  immersiveOnly?: boolean;
}

/**
 * Every feature descriptor the layer recognises. Those marked `implemented: false` are known
 * names from the WebXR modules whose APIs are not provided here.
 */
export const FEATURES: ReadonlyMap<string, FeatureInfo> = new Map<string, FeatureInfo>([
  // WebXR Device API: reference space types.
  ['viewer', { implemented: true }],
  ['local', { implemented: true }],
  ['local-floor', { implemented: true }],
  ['bounded-floor', { implemented: true, immersiveOnly: true }],
  ['unbounded', { implemented: true, immersiveOnly: true }],
  ['tracked-sources', { implemented: true, immersiveOnly: true }],
  // Modules implemented here.
  ['hand-tracking', { implemented: true, immersiveOnly: true }],
  ['hit-test', { implemented: true }],
  ['dom-overlay', { implemented: true, immersiveOnly: true }],
  ['depth-sensing', { implemented: true, immersiveOnly: true }],
  // Known names without an implementation: negotiated, never granted.
  ['anchors', { implemented: false }],
  ['plane-detection', { implemented: false }],
  ['mesh-detection', { implemented: false }],
  ['light-estimation', { implemented: false }],
  ['layers', { implemented: false }],
  ['camera-access', { implemented: false }],
  ['secondary-views', { implemented: false }],
  ['inline-stereo', { implemented: false }],
  ['space-warp', { implemented: false }],
  ['body-tracking', { implemented: false }],
]);

/** The features every session of a mode has without asking (the "default features" table). */
export function defaultFeatures(mode: XRSessionMode): string[] {
  return mode === 'inline' ? ['viewer'] : ['viewer', 'local'];
}

/** What a page asked for, and what is needed to judge it. */
export interface FeatureRequest {
  mode: XRSessionMode;
  requiredFeatures: readonly string[];
  optionalFeatures: readonly string[];
  /** Whether the page named a DOM overlay root, without which `'dom-overlay'` cannot be granted. */
  hasDomOverlayRoot: boolean;
  /**
   * Whether the page's `depthSensing` preferences can be met by the device, without which
   * `'depth-sensing'` cannot be granted (Depth Sensing Module, "Initialization").
   */
  hasDepthConfiguration: boolean;
  runtime: XRRuntime;
}

/**
 * Decide the granted features, in the order they were granted with the defaults first, or return
 * null when a required feature cannot be granted (the request is then rejected with
 * `NotSupportedError`).
 */
export function resolveFeatures(request: FeatureRequest): string[] | null {
  const { mode, runtime } = request;
  const immersive = mode !== 'inline';
  const granted = defaultFeatures(mode);
  let supported: ReadonlySet<string> | null = null;

  const canGrant = (feature: string): boolean => {
    const info = FEATURES.get(feature);
    if (!info || !info.implemented) return false;
    if (info.immersiveOnly && !immersive) return false;
    if (feature === 'dom-overlay' && !request.hasDomOverlayRoot) return false;
    if (feature === 'depth-sensing' && !request.hasDepthConfiguration) return false;
    // An inline session can be located in the room only by a device that reports poses for it.
    if (!immersive && (feature === 'local' || feature === 'local-floor')) {
      if (typeof runtime.inlineFrame !== 'function') return false;
    }
    supported ??= runtime.supportedFeatures(mode);
    return supported.has(feature);
  };

  for (const feature of request.requiredFeatures) {
    if (granted.includes(feature)) continue;
    if (!canGrant(feature)) return null;
    granted.push(feature);
  }
  for (const feature of request.optionalFeatures) {
    if (granted.includes(feature)) continue;
    if (canGrant(feature)) granted.push(feature);
  }
  return granted;
}
