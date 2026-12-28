/**
 * Unworn as one script, for a page that has no build step and for tools that
 * put it into a page they did not write:
 *
 *     <script src="unworn.js"></script>
 *
 * placed before the page's own scripts. It installs the simulated headset as
 * the page's WebXR device at once, and leaves `window.unworn` (the object that
 * drives it) and `window.Unworn` (`install`, `version`).
 *
 * Options come from `data-` attributes of the script tag
 * (`data-device="glasses"`, `data-clock="manual"`, `data-tracking="vio"`,
 * `data-features="images"`, `data-input="hands"`, `data-seed="7"`,
 * `data-render-scale="0.5"`, `data-page-time="real"`, `data-overlay="false"`,
 * `data-controls="false"`), or from an object in `window.UNWORN_OPTIONS` set before the
 * script runs.
 * `data-install="false"` only defines `window.Unworn`.
 */

import type { DeviceProfileName } from '../display/profile.js';
import { install, type UnwornOptions } from './unworn.js';

declare const __UNWORN_VERSION__: string;

function fromAttributes(data: DOMStringMap): UnwornOptions {
  const options: UnwornOptions = {};
  if (data.device) options.device = data.device as DeviceProfileName;
  if (data.clock === 'manual' || data.clock === 'realtime') options.clock = data.clock;
  if (data.tracking === 'vio' || data.tracking === 'stand-in') options.tracking = data.tracking;
  if (data.input === 'controllers' || data.input === 'hands' || data.input === 'gaze-pinch')
    options.input = data.input;
  if (data.features === 'images' || data.features === 'emulated') options.features = data.features;
  if (data.seed !== undefined && Number.isFinite(Number(data.seed)))
    options.seed = Number(data.seed);
  if (data.renderScale !== undefined && Number.isFinite(Number(data.renderScale)))
    options.renderScale = Number(data.renderScale);
  if (data.depthTexture === 'raw' || data.depthTexture === 'depth-buffer')
    options.depthTexture = data.depthTexture;
  if (data.pageTime === 'real' || data.pageTime === 'simulated') options.pageTime = data.pageTime;
  if (data.overlay !== undefined) options.overlay = data.overlay !== 'false';
  if (data.controls !== undefined) options.controls = data.controls !== 'false';
  return options;
}

const scope = globalThis as {
  Unworn?: { install: typeof install; version: string };
  UNWORN_OPTIONS?: UnwornOptions;
};
scope.Unworn = { install, version: __UNWORN_VERSION__ };

const tag =
  typeof document === 'undefined' ? null : (document.currentScript as HTMLScriptElement | null);
if (tag?.dataset.install !== 'false') {
  install({ ...(tag ? fromAttributes(tag.dataset) : {}), ...scope.UNWORN_OPTIONS });
}
