import { describe, expect, it } from 'vitest';
import { FEATURES, defaultFeatures, resolveFeatures } from './features.js';
import type { XRSessionMode } from './runtime.js';
import { FakeRuntime } from './testing/fake-runtime.js';

/** A device that claims to support every feature name there is, in every mode. */
function generousRuntime(): FakeRuntime {
  const runtime = new FakeRuntime();
  const everything = new Set([...FEATURES.keys(), 'made-up-feature']);
  runtime.features = { inline: everything, 'immersive-vr': everything, 'immersive-ar': everything };
  return runtime;
}

function resolve(
  mode: XRSessionMode,
  requiredFeatures: string[],
  optionalFeatures: string[],
  runtime = new FakeRuntime(),
  hasDomOverlayRoot = false,
  hasDepthConfiguration = false,
) {
  return resolveFeatures({
    mode,
    requiredFeatures,
    optionalFeatures,
    hasDomOverlayRoot,
    hasDepthConfiguration,
    runtime,
  });
}

describe('defaultFeatures', () => {
  it("is 'viewer' for every mode, plus 'local' for the immersive ones", () => {
    expect(defaultFeatures('inline')).toEqual(['viewer']);
    expect(defaultFeatures('immersive-vr')).toEqual(['viewer', 'local']);
    expect(defaultFeatures('immersive-ar')).toEqual(['viewer', 'local']);
  });
});

describe('resolveFeatures', () => {
  it('grants the defaults when nothing is asked for', () => {
    expect(resolve('inline', [], [])).toEqual(['viewer']);
    expect(resolve('immersive-vr', [], [])).toEqual(['viewer', 'local']);
  });

  it('lists granted features once, defaults first, then in the order asked', () => {
    const granted = resolve(
      'immersive-vr',
      ['unbounded', 'local'],
      ['local-floor', 'unbounded', 'bounded-floor', 'local-floor'],
    );
    expect(granted).toEqual(['viewer', 'local', 'unbounded', 'local-floor', 'bounded-floor']);
  });

  it('fails as a whole when a required feature is unknown, unimplemented or unsupported', () => {
    expect(resolve('immersive-vr', ['made-up-feature'], [], generousRuntime())).toBeNull();
    expect(resolve('immersive-vr', ['anchors'], [], generousRuntime())).toBeNull();
    // Implemented here, but this device does not offer it for VR.
    expect(resolve('immersive-vr', ['hit-test'], [])).toBeNull();
    expect(resolve('immersive-vr', ['local-floor', 'hit-test'], [])).toBeNull();
  });

  it('drops an optional feature for the same reasons, and keeps the rest', () => {
    const granted = resolve(
      'immersive-ar',
      [],
      ['made-up-feature', 'anchors', 'hit-test', 'unbounded', 'local-floor'],
    );
    // 'unbounded' is implemented but not offered for AR by this device.
    expect(granted).toEqual(['viewer', 'local', 'hit-test', 'local-floor']);
  });

  it('grants exactly the implemented features on a device that claims everything', () => {
    const all = [...FEATURES.keys(), 'made-up-feature'];
    expect(resolve('immersive-ar', [], all, generousRuntime(), true, true)).toEqual([
      'viewer',
      'local',
      'local-floor',
      'bounded-floor',
      'unbounded',
      'tracked-sources',
      'hand-tracking',
      'hit-test',
      'dom-overlay',
      'depth-sensing',
    ]);
    // An inline session cannot have the immersive-only ones, nor room-scale spaces from a
    // device that reports no poses for inline sessions.
    expect(resolve('inline', [], all, generousRuntime(), true, true)).toEqual([
      'viewer',
      'hit-test',
    ]);
    const posed = generousRuntime();
    posed.inlineFrame = (time) => posed.makeFrame({ time });
    expect(resolve('inline', [], all, posed, true, true)).toEqual([
      'viewer',
      'local',
      'local-floor',
      'hit-test',
    ]);
  });

  it("needs an overlay root for 'dom-overlay'", () => {
    expect(resolve('immersive-ar', ['dom-overlay'], [], new FakeRuntime(), false)).toBeNull();
    expect(resolve('immersive-ar', ['dom-overlay'], [], new FakeRuntime(), true)).toEqual([
      'viewer',
      'local',
      'dom-overlay',
    ]);
  });

  it("needs a depth configuration for 'depth-sensing'", () => {
    const runtime = generousRuntime();
    expect(resolve('immersive-ar', ['depth-sensing'], [], runtime, false, false)).toBeNull();
    expect(resolve('immersive-ar', [], ['depth-sensing'], runtime, false, false)).toEqual([
      'viewer',
      'local',
    ]);
    expect(resolve('immersive-ar', ['depth-sensing'], [], runtime, false, true)).toEqual([
      'viewer',
      'local',
      'depth-sensing',
    ]);
    // Never for an inline session, and never from a device that does not offer it.
    expect(resolve('inline', ['depth-sensing'], [], runtime, false, true)).toBeNull();
    expect(
      resolve('immersive-ar', ['depth-sensing'], [], new FakeRuntime(), false, true),
    ).toBeNull();
  });

  it('knows the feature names of the modules it does not implement', () => {
    for (const name of ['anchors', 'plane-detection', 'light-estimation', 'layers']) {
      expect(FEATURES.get(name)).toEqual({ implemented: false });
    }
  });
});
