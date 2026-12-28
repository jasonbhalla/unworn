import { createContext } from '../src/gl/gl.js';
import { Headset } from '../src/headset/headset.js';
import { HeadsetView } from '../src/gl/headset-view.js';
import { deviceProfiles, type DeviceProfileName } from '../src/display/profile.js';
import { createLivingRoom } from '../src/sim/room.js';
import { NS_PER_MS } from '../src/sim/clock.js';

const canvas = document.getElementById('view') as HTMLCanvasElement;
const hud = document.getElementById('hud') as HTMLDivElement;
const gl = createContext(canvas);
const t0 = performance.now();
const world = createLivingRoom();
// ?device=mixed-reality | virtual-reality | glasses
const device = new URLSearchParams(location.search).get('device') ?? '';
const profile =
  device in deviceProfiles
    ? deviceProfiles[device as DeviceProfileName]
    : deviceProfiles['mixed-reality'];
const headset = new Headset({ profile, world });
const view = new HeadsetView(gl, headset);
const setupMs = performance.now() - t0;
(window as unknown as { headset: Headset }).headset = headset;

function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(canvas.clientWidth * dpr);
  canvas.height = Math.round(canvas.clientHeight * dpr);
}
window.addEventListener('resize', resize);
resize();

let dragging = false;
canvas.addEventListener('pointerdown', (e) => {
  dragging = true;
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener('pointerup', () => (dragging = false));
canvas.addEventListener('pointermove', (e) => {
  if (dragging) headset.wearer.lookBy(-e.movementX * 0.004, -e.movementY * 0.004);
});
const keys = new Set<string>();
window.addEventListener('keydown', (e) => keys.add(e.key.toLowerCase()));
window.addEventListener('keyup', (e) => keys.delete(e.key.toLowerCase()));

let last = performance.now();
function frame(now: number) {
  const dt = Math.max(0, Math.min(now - last, 50));
  last = now;
  const f = (keys.has('w') ? 1 : 0) - (keys.has('s') ? 1 : 0);
  const r = (keys.has('d') ? 1 : 0) - (keys.has('a') ? 1 : 0);
  headset.wearer.setWalk(f, r);
  headset.advance(Math.round(dt * NS_PER_MS));
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.clearColor(0.04, 0.05, 0.06, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);
  view.drawEyeView('left', { x: 0, y: 0, width: canvas.width, height: canvas.height });
  const s = Math.round(canvas.height * 0.22);
  view.drawPanel('left', { x: canvas.width - s - 12, y: 12, width: s, height: s });
  view.drawEyeBuffer('left', { x: canvas.width - 2 * s - 24, y: 12, width: s, height: s });
  view.drawVideo('left', { x: canvas.width - 3 * s - 36, y: 12, width: s, height: s });
  const reg = headset.registration;
  const tim = headset.timing;
  hud.textContent =
    `setup ${setupMs.toFixed(0)} ms\n` +
    `registration ${reg.meanArcmin.toFixed(1)}' mean, ${reg.peakArcmin.toFixed(1)}' peak (${reg.meanMm.toFixed(1)} mm)\n` +
    `world lag ${reg.worldLagArcmin.toFixed(1)}'\n` +
    `app ${tim.appFps} fps, age ${tim.appFrameAgeMs.toFixed(1)} ms, video age ${tim.videoAgeMs.toFixed(1)} ms`;
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
