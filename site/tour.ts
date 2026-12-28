/**
 * The guided tour of the explorer: it switches the parts of the headset off
 * one at a time and says what to look at.
 *
 * The tour owns no part of the headset. It presses the page's own controls
 * (the switches, the app's speed, the speed of time) and gives the wearer the
 * same kind of head motion as the buttons under the view, so everything it
 * shows can be had again by hand.
 */

import type { Headset, StageSwitches } from '../src/headset/headset.js';
import { nod, shake, type Autopilot } from './autopilot.js';

type StageKey = keyof StageSwitches;

interface Step {
  title: string;
  text: string;
  /** The stages that are off in this step. A device that lacks one of them skips the step. */
  off: StageKey[];
  /** How long the app takes to draw a frame, ms. */
  appMs: number;
  /** What the wearer's head does. */
  motion: 'shake' | 'nod' | 'walk';
  /** The measurement shown with the step. */
  meter: 'object' | 'room' | null;
  /** The last step: offers where to go next. */
  last?: boolean;
}

const FAST_APP_MS = 5;
const SLOW_APP_MS = 30;

const STEPS: Step[] = [
  {
    title: 'A headset has one job',
    text:
      'The globe above the table is not there: the headset draws it. The wearer’s head never ' +
      'stops moving, and the globe has to stay where it was put. The number is how far off ' +
      'it is, as an angle at the eye: 1′ is the finest detail a sharp eye resolves. Each part ' +
      'of the headset has a switch on this page. Let us switch them off, one at a time.',
    off: [],
    appMs: FAST_APP_MS,
    motion: 'shake',
    meter: 'object',
  },
  {
    title: 'Without pose prediction',
    text:
      'Drawing a frame and lighting the panel takes a few milliseconds, and the head moves on ' +
      'meanwhile. Prediction aims each frame at where the head will be when it is seen. ' +
      'Without it, every frame is aimed at where the head was, and the picture trails behind.',
    off: ['prediction'],
    appMs: FAST_APP_MS,
    motion: 'shake',
    meter: 'room',
  },
  {
    title: 'A slow app',
    text:
      'Now the app takes far too long to draw a frame, so each of its frames is shown several ' +
      'times. The globe hardly moves: just before every refresh of the display, the ' +
      'compositor re-aims the newest frame for where the head is by then. That is ' +
      'reprojection.',
    off: [],
    appMs: SLOW_APP_MS,
    motion: 'shake',
    meter: 'object',
  },
  {
    title: 'A slow app, without reprojection',
    text:
      'Each frame is now shown as it was drawn, for a head that has since moved on. The globe ' +
      'is carried along with the head, and jumps back when the next frame arrives.',
    off: ['reprojection'],
    appMs: SLOW_APP_MS,
    motion: 'shake',
    meter: 'object',
  },
  {
    title: 'The room is a video',
    text:
      'On this headset the room is filmed by cameras and shown on the panel, a moment late. ' +
      'The compositor re-aims the video too. Without that, the room itself swims: it follows ' +
      'the head, late.',
    off: ['videoReprojection'],
    appMs: FAST_APP_MS,
    motion: 'shake',
    meter: 'room',
  },
  {
    title: 'Cameras are not eyes',
    text:
      'The cameras sit a few centimetres in front of the eyes, so they see near things from ' +
      'another place. Depth correction moves each part of the video, by how far away it is, ' +
      'to where the eye would see it. Without it, near things are out of place, and the room ' +
      'trails behind as the wearer steps from side to side.',
    off: ['depthReprojection'],
    appMs: FAST_APP_MS,
    motion: 'walk',
    meter: 'room',
  },
  {
    title: 'The lens bends the picture',
    text:
      'The lens lets the eye focus on a panel a few centimetres away, and it bends the ' +
      'picture: straight lines bow, and everything stretches toward the edges. The compositor ' +
      'bends the picture the other way first, so that the two cancel. Here it does not.',
    off: ['lensCorrection'],
    appMs: FAST_APP_MS,
    motion: 'nod',
    meter: null,
  },
  {
    title: 'And each colour by its own amount',
    text:
      'A lens bends blue light more than red. So the compositor bends red, green and blue ' +
      'each by its own amount. Without that, edges split into coloured fringes, more and ' +
      'more toward the rim.',
    off: ['chromaCorrection'],
    appMs: FAST_APP_MS,
    motion: 'nod',
    meter: null,
  },
  {
    title: 'A panel that stays lit',
    text:
      'The panel lights in a short flash each refresh. If it stays lit for the whole refresh, ' +
      'its picture is dragged across the eye while the head turns, and everything smears.',
    off: ['lowPersistence'],
    appMs: FAST_APP_MS,
    motion: 'shake',
    meter: null,
  },
  {
    title: 'Everything off',
    text: 'All of it switched off at once, with a slow app: a headset with none of this work done.',
    off: [
      'prediction',
      'reprojection',
      'videoReprojection',
      'depthReprojection',
      'lensCorrection',
      'chromaCorrection',
      'lowPersistence',
    ],
    appMs: SLOW_APP_MS,
    motion: 'shake',
    meter: 'object',
  },
  {
    title: 'And back on',
    text:
      'That is the path from an app’s frame to the eye. Take it from here: drag the view to ' +
      'turn the head, switch things off yourself, or pick another device at the top.',
    off: [],
    appMs: FAST_APP_MS,
    motion: 'shake',
    meter: 'object',
    last: true,
  },
];

function $<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function angle(arcmin: number): string {
  if (arcmin >= 120) return `${(arcmin / 60).toFixed(1)}°`;
  return `${arcmin.toFixed(arcmin < 10 ? 1 : 0)}′`;
}

function startTour(headset: Headset, autopilot: Autopilot): void {
  const card = $('tour');
  const stage = $('stage');
  const startButton = $<HTMLButtonElement>('tour-start');
  const backButton = $<HTMLButtonElement>('tour-back');
  const nextButton = $<HTMLButtonElement>('tour-next');
  const endButton = $<HTMLButtonElement>('tour-end');
  const appMs = $<HTMLInputElement>('app-ms');
  if (!card || !stage || !startButton || !backButton || !nextButton || !endButton || !appMs) return;

  const switchOf = (key: StageKey) =>
    document.querySelector<HTMLInputElement>(`input[data-stage="${key}"]`);
  // "Everything off" switches off whatever this device has; the other steps need their stage.
  const steps = STEPS.filter((step) => step.off.length > 2 || step.off.every(switchOf));
  /** Where the wearer stood when the page opened: the tour's steps are seen from there. */
  const home = { x: headset.wearer.stance.x, z: headset.wearer.stance.z };

  /** A device with no camera video shows no room of its own: its error is the object's. */
  const hasVideo = !$('row-lag')?.hidden;
  const meterOf = (step: Step) => (step.meter === 'room' && !hasVideo ? 'object' : step.meter);

  let index = -1;
  /** True once the visitor has taken hold of the head in this step: the tour then lets go. */
  let handsOff = false;
  let autoBefore = true;

  const press = (id: string) => $(id)?.click();
  const pressed = (id: string) => $(id)?.getAttribute('aria-pressed') === 'true';

  function apply(step: Step): void {
    press('reset');
    for (const key of step.off) {
      const input = switchOf(key);
      if (input?.checked) input.click();
    }
    appMs!.value = String(step.appMs);
    appMs!.dispatchEvent(new Event('input'));
    document.querySelector<HTMLButtonElement>('button[data-speed="1"]')?.click();
    if (pressed('auto')) press('auto');

    // Back to where the tour looks from.
    headset.wearer.clearActions();
    handsOff = false;
    autopilot.returnTo(home.x, home.z);
  }

  function show(): void {
    const step = steps[index];
    $('tour-count')!.textContent = `${index + 1} of ${steps.length}`;
    $('tour-title')!.textContent = step.title;
    $('tour-text')!.textContent = step.text;
    $('tour-meter')!.hidden = step.meter === null;
    $('tour-meter-label')!.textContent =
      meterOf(step) === 'room' ? 'Room off from reality' : 'Virtual object off its mark';
    $('tour-links')!.hidden = !step.last;
    backButton!.disabled = index === 0;
    nextButton!.hidden = Boolean(step.last);
    endButton!.textContent = step.last ? 'Explore on your own' : 'End the tour';
    endButton!.classList.toggle('primary', Boolean(step.last));
  }

  function go(to: number): void {
    index = Math.max(0, Math.min(steps.length - 1, to));
    apply(steps[index]);
    show();
  }

  function begin(): void {
    if (index < 0) {
      autoBefore = pressed('auto');
      requestAnimationFrame(tick);
    }
    card!.hidden = false;
    stage!.classList.add('touring');
    startButton!.setAttribute('aria-pressed', 'true');
    go(0);
    nextButton!.focus();
  }

  function end(): void {
    if (index < 0) return;
    index = -1;
    card!.hidden = true;
    stage!.classList.remove('touring');
    startButton!.setAttribute('aria-pressed', 'false');
    press('reset');
    headset.wearer.clearActions();
    if (autoBefore && !pressed('auto')) press('auto');
    startButton!.focus();
  }

  /** Once a frame while the tour runs: keep the head moving, and the number current. */
  function tick(): void {
    if (index < 0) return;
    const step = steps[index];
    const wearer = headset.wearer;
    if (!handsOff && headset.tracker.tracking !== false && !wearer.busy) {
      const globe: [number, number, number] = [
        headset.probe[0],
        headset.probe[1],
        headset.probe[2],
      ];
      if (step.motion === 'walk') {
        // A step to each side and back, eyes on the globe.
        wearer.enqueue(
          { type: 'fixate', point: globe, seconds: 4.5 },
          { type: 'walkTo', x: home.x + 0.7, z: home.z },
          { type: 'walkTo', x: home.x - 0.7, z: home.z },
          { type: 'walkTo', x: home.x, z: home.z },
        );
      } else {
        wearer.enqueue(
          { type: 'fixate', point: globe, seconds: 0.9 },
          step.motion === 'nod' ? nod : shake,
        );
      }
    }
    if (step.meter) {
      const reg = headset.registration;
      const arcmin = meterOf(step) === 'room' ? reg.worldLagArcmin : reg.meanArcmin;
      const value = $('tour-meter-value')!;
      value.textContent = reg.samples > 0 ? angle(arcmin) : '–';
      value.dataset.level = arcmin < 3 ? 'good' : arcmin < 20 ? 'warn' : 'bad';
    }
    requestAnimationFrame(tick);
  }

  startButton.addEventListener('click', () => (index < 0 ? begin() : end()));
  nextButton.addEventListener('click', () => go(index + 1));
  backButton.addEventListener('click', () => go(index - 1));
  endButton.addEventListener('click', end);
  // A visitor who drags the view has the head: the tour stops moving it until the next step.
  stage.addEventListener('pointerdown', () => {
    if (index < 0) return;
    handsOff = true;
    headset.wearer.clearActions();
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') end();
  });

  // The link to the headset's own tracker keeps the device that is chosen.
  const trackerLink = document.querySelector<HTMLAnchorElement>('#tour-links a[href^="?tracker"]');
  if (trackerLink) {
    const next = new URLSearchParams(location.search);
    next.delete('tour');
    next.set('tracker', 'vio');
    trackerLink.href = `?${next}`;
    trackerLink.hidden = !headset.tracker.standIn;
  }

  // `?tour` in the address starts the tour with the page.
  if (new URLSearchParams(location.search).has('tour')) begin();
}

// The explorer puts its headset on `window` once it has one; with no WebGL there is no tour.
const { headset, autopilot } = window as unknown as { headset?: Headset; autopilot?: Autopilot };
if (headset && autopilot) startTour(headset, autopilot);
else $('tour-start')?.setAttribute('hidden', '');
