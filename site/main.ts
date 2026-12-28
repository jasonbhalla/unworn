/**
 * The explorer: a headset you can take apart.
 *
 * The page owns one simulated headset and draws it. Everything here is user
 * interface; the headset itself is in `src/`.
 */

import {
  deviceProfiles,
  type DeviceProfile,
  type DeviceProfileName,
} from '../src/display/profile.js';
import { createContext, type GL } from '../src/gl/gl.js';
import { HeadsetView, type Rect, type Viewport } from '../src/gl/headset-view.js';
import { TrackingCameraRenderer } from '../src/gl/tracking-cameras.js';
import { WorldRenderer } from '../src/gl/world-renderer.js';
import { Headset, defaultSwitches, type StageSwitches } from '../src/headset/headset.js';
import { VioHeadTracker } from '../src/headset/vio-tracker.js';
import { NS_PER_MS } from '../src/sim/clock.js';
import { createLivingRoom } from '../src/sim/room.js';
import { Autopilot, nod, shake } from './autopilot.js';
import { Chart } from './chart.js';

function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
}

// ------------------------------------------------------------------ the headset

const params = new URLSearchParams(location.search);
const deviceName = (params.get('device') ?? '') as DeviceProfileName;
const profile: DeviceProfile = deviceProfiles[deviceName] ?? deviceProfiles['mixed-reality'];

const canvas = $<HTMLCanvasElement>('gl');
const stage = $('stage');

let gl: GL;
try {
  gl = createContext(canvas, { transparent: true });
} catch (error) {
  const message = $('stage-message');
  message.textContent = error instanceof Error ? error.message : String(error);
  message.hidden = false;
  $('stage-hint').hidden = true;
  throw error;
}

const world = createLivingRoom();
// `?tracker=vio` runs the headset's own head tracker in place of the perfect stand-in.
const tracking = params.get('tracker') === 'vio' ? 'vio' : 'stand-in';
// `&features=images`: its tracking cameras take pictures of the room, and the tracker finds the
// points it follows in them. Otherwise those points are emulated, with no pictures behind them.
const fromImages = tracking === 'vio' && params.get('features') === 'images';
const worldRenderer = fromImages ? new WorldRenderer(gl, world) : undefined;
const trackingCameras = worldRenderer
  ? new TrackingCameraRenderer(gl, world, { worldRenderer })
  : null;
const headset = new Headset({
  profile,
  world,
  tracking,
  sensors: trackingCameras ? { images: trackingCameras } : undefined,
  tracker: trackingCameras ? { frontEnd: { clock: () => performance.now() } } : undefined,
});
const view = new HeadsetView(gl, headset, { worldRenderer });
const autopilot = new Autopilot(headset.wearer, {
  object: [headset.probe[0], headset.probe[1], headset.probe[2]],
  wallPanel: world.anchors.wallPanel as [number, number, number],
  floorMarker: world.anchors.floor as [number, number, number],
});
autopilot.enabled = params.get('auto') !== '0';

// For the browser console and for scripts that drive the page.
Object.assign(window, { headset, view, autopilot, trackingCameras });

// ------------------------------------------------------------------- the stages

interface StageRow {
  key: keyof StageSwitches;
  name: string;
  /** What the stage does. */
  on: string;
  /** What you see without it. */
  off: string;
  applies: boolean;
}

const lens = profile.display.lens;
const lensBends = lens.k1 !== 0 || lens.k2 !== 0;
const lensFringes = lens.chromaA.some((v) => v !== 0) || lens.chromaB.some((v) => v !== 0);

const stageRows: StageRow[] = [
  {
    key: 'prediction',
    name: 'Pose prediction',
    on: 'Aims each frame at where the head will be when it is shown.',
    off: 'Frames are aimed at where the head was: the picture trails behind.',
    applies: true,
  },
  {
    key: 'reprojection',
    name: 'Reprojection',
    on: 'Re-aims the app’s frame just before it is shown.',
    off: 'Virtual objects slide when the head turns. Slow the app down to see it clearly.',
    applies: true,
  },
  {
    key: 'videoReprojection',
    name: 'Camera reprojection',
    on: 'Re-aims the camera video just before it is shown.',
    off: 'The room itself swims when the head turns.',
    applies: profile.seeThrough === 'passthrough',
  },
  {
    key: 'depthReprojection',
    name: 'Depth correction',
    on: 'Moves each part of the camera video, by how far away it is, to where the eye would see it.',
    off: 'The cameras sit in front of the eyes: near things are out of place, and the room trails behind as you walk.',
    applies: profile.seeThrough === 'passthrough' && profile.passthrough.depth !== null,
  },
  {
    key: 'lensCorrection',
    name: 'Lens correction',
    on: 'Pre-bends the picture to cancel the lens.',
    off: 'Straight lines bow, and the picture stretches toward the edges.',
    applies: lensBends,
  },
  {
    key: 'chromaCorrection',
    name: 'Colour correction',
    on: 'Bends red, green and blue each by its own amount.',
    off: 'Red and blue fringes appear, growing toward the edges.',
    applies: lensFringes,
  },
  {
    key: 'lowPersistence',
    name: 'Low persistence',
    on: 'Lights the panel in a short flash each refresh.',
    off: 'The panel stays lit: everything smears when the head turns.',
    applies: true,
  },
];

const switchInputs = new Map<keyof StageSwitches, { input: HTMLInputElement; sync: () => void }>();

function buildSwitches(): void {
  const host = $('switches');
  for (const row of stageRows) {
    if (!row.applies) continue;
    const label = document.createElement('label');
    label.className = 'switch';
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = row.name;
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.setAttribute('role', 'switch');
    // By which the guided tour finds the switch of a stage.
    input.dataset.stage = row.key;
    const what = document.createElement('span');
    what.className = 'what';
    label.append(name, input, what);
    host.append(label);
    const sync = () => {
      const on = headset.switches[row.key];
      input.checked = on;
      what.textContent = on ? row.on : row.off;
      label.classList.toggle('off', !on);
    };
    input.addEventListener('change', () => {
      headset.switches[row.key] = input.checked;
      sync();
    });
    switchInputs.set(row.key, { input, sync });
    sync();
  }
}

function setAllSwitches(on: boolean): void {
  for (const row of stageRows) {
    headset.switches[row.key] = row.applies ? on : defaultSwitches[row.key];
  }
  for (const { sync } of switchInputs.values()) sync();
}

const appMs = $<HTMLInputElement>('app-ms');
function syncAppSpeed(): void {
  const ms = headset.appRenderMs;
  appMs.value = String(ms);
  $('app-ms-value').textContent = `${ms} ms`;
  const refreshMs = 1000 / profile.display.refreshHz;
  const shownFor = Math.max(1, Math.ceil((ms + profile.compositor.leadMs) / refreshMs));
  const fps = Math.round(profile.display.refreshHz / shownFor);
  $('app-ms-note').textContent =
    shownFor === 1
      ? `Keeps up with the display: ${fps} frames a second.`
      : `${fps} frames a second: each one is shown ${shownFor} times.`;
}

function buildControls(): void {
  buildSwitches();
  appMs.addEventListener('input', () => {
    headset.appRenderMs = Number(appMs.value);
    syncAppSpeed();
  });
  syncAppSpeed();
  $('all-off').addEventListener('click', () => setAllSwitches(false));
  $('reset').addEventListener('click', () => {
    setAllSwitches(true);
    headset.appRenderMs = 5;
    syncAppSpeed();
  });

  const device = $<HTMLSelectElement>('device');
  device.value = deviceName in deviceProfiles ? deviceName : 'mixed-reality';
  device.addEventListener('change', () => {
    const next = new URLSearchParams(location.search);
    next.set('device', device.value);
    location.search = next.toString();
  });

  const tracker = $<HTMLSelectElement>('tracker');
  tracker.value = fromImages ? 'vio-images' : tracking;
  tracker.addEventListener('change', () => {
    const next = new URLSearchParams(location.search);
    if (tracker.value === 'stand-in') next.delete('tracker');
    else next.set('tracker', 'vio');
    if (tracker.value === 'vio-images') next.set('features', 'images');
    else next.delete('features');
    location.search = next.toString();
  });
  $('tracker-note').textContent = headset.tracker.standIn
    ? 'A stand-in: it reads the simulator’s true head pose, which no device can. What you see is the display path on its own.'
    : headset.sensors?.features === 'images'
      ? 'The headset finds its own way, from an inertial sensor and the pictures its two tracking cameras take of the room, and its error is in the picture. The points it follows are found in those pictures; none is handed to it.'
      : 'The headset finds its own way, from an inertial sensor and two tracking cameras, and its error is in the picture. One stand-in remains: the points the cameras follow are projected from the room, not found in camera pictures. Choose “from camera pictures” above to remove it.';
  $('row-tracker').hidden = headset.tracker.standIn;
  $('stage-features').hidden = headset.sensors === null;

  // Parts of the page that do not apply to this device.
  const passthrough = profile.seeThrough === 'passthrough';
  $('stage-video').hidden = !passthrough;
  $('stage-depth').hidden = !(passthrough && profile.passthrough.depth !== null);
  $('row-lag').hidden = !passthrough;
  $('row-video-age').hidden = !passthrough;
  if (profile.seeThrough === 'none') {
    $('app-frame-note').textContent = 'The whole virtual room, drawn by the app.';
  } else if (profile.seeThrough === 'optical') {
    $('app-frame-note').textContent =
      'What the app drew. The display adds its light to the real world, seen directly.';
    $('panel-note').textContent =
      'The compositor’s picture. Black stays clear: this display can only add light.';
    $('stage-eye').textContent = 'through the left lens of the glasses';
  }
}

// ------------------------------------------------------------- motion and time

/** Which view fills the stage; the other one is the small picture in its corner. */
let mainView: 'wearer' | 'outside' = params.get('view') === 'outside' ? 'outside' : 'wearer';
const pip = $('pip');
const hintText = $('stage-hint').firstChild as Text;

function syncViews(): void {
  const outside = mainView === 'outside';
  $('stage-title').textContent = outside ? 'The room from outside' : 'What the wearer sees';
  $('stage-eye').hidden = outside;
  $('pip-label').textContent = outside ? 'Wearer’s view' : 'From outside';
  pip.setAttribute(
    'aria-label',
    outside ? 'Swap with the wearer’s view' : 'Swap with the view from outside',
  );
  hintText.data = outside ? 'Drag to move the camera' : 'Drag to look around';
}

let speed = 1;
const autoButton = $<HTMLButtonElement>('auto');

function setAuto(on: boolean): void {
  autopilot.enabled = on;
  autoButton.setAttribute('aria-pressed', String(on));
  if (!on) headset.wearer.clearActions();
}

function buildMotion(): void {
  setAuto(autopilot.enabled);
  autoButton.addEventListener('click', () => setAuto(!autopilot.enabled));
  $('shake').addEventListener('click', () => {
    headset.wearer.clearActions();
    headset.wearer.enqueue(shake);
  });
  $('nod').addEventListener('click', () => {
    headset.wearer.clearActions();
    headset.wearer.enqueue(nod);
  });
  $('walk').addEventListener('click', () => autopilot.walk());

  const speedButtons = [...document.querySelectorAll<HTMLButtonElement>('button[data-speed]')];
  for (const button of speedButtons) {
    button.addEventListener('click', () => {
      speed = Number(button.dataset.speed);
      for (const b of speedButtons) b.setAttribute('aria-pressed', String(b === button));
    });
  }
}

const keys = new Set<string>();
const WALK_KEYS: Record<string, [number, number]> = {
  w: [1, 0],
  arrowup: [1, 0],
  s: [-1, 0],
  arrowdown: [-1, 0],
  d: [0, 1],
  arrowright: [0, 1],
  a: [0, -1],
  arrowleft: [0, -1],
};

function takeOver(): void {
  if (autopilot.enabled) setAuto(false);
  $('stage-hint').classList.add('gone');
}

function buildInput(): void {
  pip.addEventListener('pointerdown', (e) => e.stopPropagation());
  pip.addEventListener('click', () => {
    mainView = mainView === 'wearer' ? 'outside' : 'wearer';
    syncViews();
  });
  syncViews();

  let dragging = false;
  stage.addEventListener('pointerdown', (e) => {
    dragging = true;
    stage.setPointerCapture(e.pointerId);
    if (mainView === 'wearer') takeOver();
    else $('stage-hint').classList.add('gone');
  });
  const end = () => (dragging = false);
  stage.addEventListener('pointerup', end);
  stage.addEventListener('pointercancel', end);
  stage.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    if (mainView === 'outside') {
      // Dragging swings the camera around the room.
      view.orbit.azimuth -= e.movementX * 0.006;
      view.orbit.elevation = Math.min(
        1.45,
        Math.max(0.08, view.orbit.elevation + e.movementY * 0.005),
      );
      return;
    }
    // Dragging takes hold of the scene: the point under the pointer follows it.
    const radiansPerPixel = 2.2 / Math.max(stage.clientHeight, 200);
    headset.wearer.lookBy(e.movementX * radiansPerPixel, e.movementY * radiansPerPixel);
  });

  window.addEventListener('keydown', (e) => {
    const target = e.target as HTMLElement | null;
    if (target && /^(INPUT|SELECT|TEXTAREA)$/.test(target.tagName)) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const key = e.key.toLowerCase();
    if (key in WALK_KEYS) {
      keys.add(key);
      takeOver();
      e.preventDefault();
    }
  });
  window.addEventListener('keyup', (e) => keys.delete(e.key.toLowerCase()));
  window.addEventListener('blur', () => keys.clear());
}

// ---------------------------------------------------------------- measurements

const chart = new Chart($<HTMLCanvasElement>('chart'));
const LEVEL_COLOR = { good: '#6fdc8c', warn: '#f5b942', bad: '#ff6b5e' } as const;

function level(arcmin: number): keyof typeof LEVEL_COLOR {
  return arcmin < 3 ? 'good' : arcmin < 20 ? 'warn' : 'bad';
}

function angle(arcmin: number): string {
  if (arcmin >= 120) return `${(arcmin / 60).toFixed(1)}°`;
  return `${arcmin.toFixed(arcmin < 10 ? 1 : 0)}′`;
}

let lastText = 0;
function updateMeters(now: number): void {
  const reg = headset.registration;
  chart.push(reg.arcmin);
  const lv = level(reg.meanArcmin);
  chart.draw(LEVEL_COLOR[lv]);
  if (now - lastText < 150) return;
  lastText = now;
  const timing = headset.timing;
  if (!headset.tracker.standIn) {
    const e = headset.trackingError;
    $('tracker-error').textContent = e.tracking
      ? `${e.positionMm.toFixed(e.positionMm < 10 ? 1 : 0)} mm, ${e.orientationDeg.toFixed(2)}°`
      : 'starting';
  }
  $('meter-registration').dataset.level = lv;
  // Measured at the object on the table while the wearer can see it, and otherwise at the
  // point of the room in the middle of their view.
  const seen = reg.samples > 0;
  const where =
    headset.registrationPoint === headset.probe ? 'the object' : 'the middle of the view';
  $('reg-value').textContent = seen ? angle(reg.meanArcmin) : '–';
  $('reg-mm').textContent = !seen
    ? 'nothing in view to measure'
    : reg.meanMm < 0.95
      ? `${reg.meanMm.toFixed(1)} mm at ${where}`
      : `${reg.meanMm.toFixed(0)} mm at ${where}`;
  $('lag-value').textContent = seen ? angle(reg.worldLagArcmin) : '–';
  const repeated = Math.round(timing.repeatedFraction * 100);
  $('fps-value').textContent =
    repeated > 0
      ? `${timing.appFps} a second, ${repeated}% shown again`
      : `${timing.appFps} a second`;
  $('age-app').textContent = `${timing.appFrameAgeMs.toFixed(1)} ms`;
  $('age-video').textContent = `${timing.videoAgeMs.toFixed(1)} ms`;
  $('age-pose').textContent = `${timing.finalPoseAgeMs.toFixed(1)} ms`;
}

// --------------------------------------------------------------------- drawing

function resize(): void {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.round(canvas.clientWidth * dpr),
    h = Math.round(canvas.clientHeight * dpr);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
}

/** An element's box, in canvas pixels with the origin at the bottom left. */
function canvasRect(box: DOMRect): Rect {
  const k = canvas.width / canvas.clientWidth;
  return {
    x: Math.round(box.left * k),
    y: Math.round(canvas.height - box.bottom * k),
    width: Math.round(box.width * k),
    height: Math.round(box.height * k),
  };
}

function intersect(a: Rect, b: Rect): Rect {
  const x = Math.max(a.x, b.x),
    y = Math.max(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - x),
    height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - y),
  };
}

/**
 * Draw into the box of a slot element: the largest rectangle of the given
 * shape that fits (`aspect` 0 fills the box), clipped to what is in sight.
 */
function drawIn(slot: HTMLElement, aspect: number, draw: (viewport: Viewport) => void): void {
  const box = canvasRect(slot.getBoundingClientRect());
  if (box.width < 2 || box.height < 2) return;
  let clip = intersect(box, { x: 0, y: 0, width: canvas.width, height: canvas.height });
  const scroller = slot.closest<HTMLElement>('.panel');
  if (scroller) clip = intersect(clip, canvasRect(scroller.getBoundingClientRect()));
  if (clip.width < 1 || clip.height < 1) return;
  let { width, height } = box;
  if (aspect > 0) {
    if (width / height > aspect) width = Math.round(height * aspect);
    else height = Math.round(width / aspect);
  }
  draw({
    x: box.x + Math.round((box.width - width) / 2),
    y: box.y + Math.round((box.height - height) / 2),
    width,
    height,
    clip,
  });
}

const slotVideo = $('slot-video');
const slotDepth = $('slot-depth');
const hasDepth = profile.seeThrough === 'passthrough' && profile.passthrough.depth !== null;
const depthAspect = profile.passthrough.depth
  ? profile.passthrough.depth.width / profile.passthrough.depth.height
  : 1;
const slotApp = $('slot-app');
const slotPanel = $('slot-panel');
const eyeBufferAspect = profile.eyeBuffer.width / profile.eyeBuffer.height;
const panelAspect = profile.display.width / profile.display.height;
const videoAspect = profile.passthrough.width / profile.passthrough.height;

function draw(): void {
  resize();
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.disable(gl.SCISSOR_TEST);
  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  const wearer = (slot: HTMLElement) =>
    drawIn(slot, view.viewAspect('left'), (v) => view.drawEyeView('left', v));
  const outside = (slot: HTMLElement) => drawIn(slot, 0, (v) => view.drawOutside(v));
  if (mainView === 'wearer') {
    wearer(stage);
    outside(pip);
  } else {
    outside(stage);
    wearer(pip);
  }
  if (profile.seeThrough === 'passthrough') {
    drawIn(slotVideo, videoAspect, (v) => view.drawVideo('left', v));
  }
  if (hasDepth) drawIn(slotDepth, depthAspect, (v) => view.drawDepth('left', v));
  drawIn(slotApp, eyeBufferAspect, (v) => view.drawEyeBuffer('left', v));
  drawIn(slotPanel, panelAspect, (v) => view.drawPanel('left', v));
}

// What the left tracking camera follows: a dot for each point, with the path it has taken.
const featureCanvas = $<HTMLCanvasElement>('features');
const featureTrails = new Map<number, number[]>();
let featuresDrawnNs = -1;

function drawFeatures(): void {
  if (headset.sensors?.features === 'images') return drawCameraPicture();
  const exposure = headset.sensors?.lastExposure;
  if (!exposure || exposure.tNs === featuresDrawnNs) return;
  featuresDrawnNs = exposure.tNs;
  const context = featureCanvas.getContext('2d');
  if (!context) return;
  const camera = headset.sensors!.calibration.cameras[0].model;
  const size = featureCanvas.width;
  const scale = size / camera.width;
  const top = (size - camera.height * scale) / 2;

  const seen = new Set<number>();
  const both = new Set<number>();
  for (const o of exposure.observations) {
    if (o.camera !== 0) {
      both.add(o.id);
      continue;
    }
    seen.add(o.id);
    let trail = featureTrails.get(o.id);
    if (!trail) featureTrails.set(o.id, (trail = []));
    trail.push(o.u * scale, top + o.v * scale);
    if (trail.length > 16) trail.splice(0, 2);
  }
  for (const id of featureTrails.keys()) if (!seen.has(id)) featureTrails.delete(id);

  context.fillStyle = '#05070a';
  context.fillRect(0, 0, size, size);
  context.fillStyle = '#0d1218';
  context.fillRect(0, top, size, camera.height * scale);
  context.lineWidth = 1;
  for (const [id, trail] of featureTrails) {
    // Green: seen by both cameras, so its distance is known at once. Amber: by this one only.
    const color = both.has(id) ? '#8dff73' : '#f5b942';
    const n = trail.length;
    if (n >= 4) {
      context.strokeStyle = color;
      context.globalAlpha = 0.55;
      context.beginPath();
      context.moveTo(trail[0], trail[1]);
      for (let i = 2; i < n; i += 2) context.lineTo(trail[i], trail[i + 1]);
      context.stroke();
    }
    context.globalAlpha = 1;
    context.fillStyle = color;
    context.fillRect(trail[n - 2] - 1.5, trail[n - 1] - 1.5, 3, 3);
  }
  $('features-note').textContent =
    `${seen.size} points followed from frame to frame. Green ones are seen by both cameras.`;
}

// The same thumbnail when the cameras take pictures: the left camera's picture as the feature
// tracker last saw it, and on it the points the tracker found and follows.
const picture = document.createElement('canvas');
let pictureDrawnNs = -1;

function drawCameraPicture(): void {
  const frontEnd = headset.tracker instanceof VioHeadTracker ? headset.tracker.frontEnd : null;
  const exposure = frontEnd?.lastImages;
  if (!frontEnd || !exposure || exposure.tNs === pictureDrawnNs) return;
  pictureDrawnNs = exposure.tNs;
  const context = featureCanvas.getContext('2d');
  const image = exposure.images[0];
  if (!context || !image) return;
  const size = featureCanvas.width;
  const scale = size / image.width;
  const top = (size - image.height * scale) / 2;

  // The 8-bit grey picture, as it came from the camera.
  picture.width = image.width;
  picture.height = image.height;
  const pictureContext = picture.getContext('2d');
  if (!pictureContext) return;
  const pixels = pictureContext.createImageData(image.width, image.height);
  const rgba = new Uint32Array(pixels.data.buffer);
  for (let i = 0; i < rgba.length; i++) rgba[i] = 0xff000000 | (image.data[i] * 0x010101);
  pictureContext.putImageData(pixels, 0, 0);
  context.fillStyle = '#05070a';
  context.fillRect(0, 0, size, size);
  context.drawImage(picture, 0, top, size, image.height * scale);

  const features = frontEnd.tracker.features(0);
  context.lineWidth = 1;
  for (const feature of features) {
    // Green: followed in both cameras, so its distance is known at once. Amber: in this one only.
    const color = feature.stereo ? '#8dff73' : '#f5b942';
    const trail = feature.history;
    const n = Math.min(trail.length, 16);
    if (n >= 4) {
      context.strokeStyle = color;
      context.globalAlpha = 0.7;
      context.beginPath();
      for (let i = trail.length - n; i < trail.length; i += 2) {
        context.lineTo(trail[i] * scale, top + trail[i + 1] * scale);
      }
      context.stroke();
    }
    context.globalAlpha = 1;
    context.fillStyle = color;
    context.fillRect(feature.u * scale - 1.5, top + feature.v * scale - 1.5, 3, 3);
  }
  $('features-note').textContent =
    `The left camera's picture, and the ${features.length} points the tracker found in it and follows. Green ones it also follows in the right camera.`;
}

let trackerStarted = true;
let last = performance.now();
function frame(now: number): void {
  // A long pause (a hidden tab, a slow frame) is not replayed: time simply moves on from here.
  const elapsedMs = Math.max(0, Math.min(now - last, 50));
  last = now;

  let forward = 0,
    right = 0;
  for (const key of keys) {
    forward += WALK_KEYS[key][0];
    right += WALK_KEYS[key][1];
  }
  headset.wearer.setWalk(forward, right);
  // A tracker that has not started needs the head still: the scripted motion waits for it.
  const started = headset.tracker.tracking !== false;
  if (started) autopilot.update();
  if (started !== trackerStarted) {
    trackerStarted = started;
    const message = $('stage-message');
    message.textContent = 'The tracker is starting: it needs the head still for a moment.';
    message.hidden = started;
  }
  headset.advance(Math.round(elapsedMs * speed * NS_PER_MS));

  draw();
  drawFeatures();
  updateMeters(now);
  requestAnimationFrame(frame);
}

buildControls();
buildMotion();
buildInput();
requestAnimationFrame(frame);
