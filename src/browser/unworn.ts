/**
 * Unworn in a web page: the simulated headset as the page's WebXR device.
 *
 * `install()` puts `navigator.xr` and the WebXR interfaces on the page, backed
 * by a simulated headset. When the page starts an immersive session, the
 * headset wakes it for each frame, takes the picture it draws, and shows what
 * the wearer would see through the lens over the page, until the session ends.
 *
 * A person drives the wearer with the mouse and keyboard. A script drives it
 * through the object `install()` returns (also `window.unworn`): the same
 * `Headset` the rest of the project uses, so the head, the hands and every
 * stage's switch are there, and with `clock: 'manual'` time moves only when
 * the script says, so a test sees the same frames on every run.
 */

import { deviceProfiles, type DeviceProfile, type DeviceProfileName } from '../display/profile.js';
import { createContext, type GL } from '../gl/gl.js';
import { HeadsetView, type Rect } from '../gl/headset-view.js';
import { Headset, type EyeName } from '../headset/headset.js';
import { HeadsetRuntime } from '../headset/xr-runtime.js';
import { NS_PER_MS } from '../sim/clock.js';
import { createLivingRoom } from '../sim/room.js';
import type { World } from '../sim/world.js';
import { installWebXR } from '../webxr/install.js';
import type { RuntimeSubmission, XRImmersiveSessionMode } from '../webxr/runtime.js';

export interface UnwornOptions {
  /** The device to simulate: a profile, or the name of a built-in one. Default `'mixed-reality'`. */
  device?: DeviceProfileName | DeviceProfile;
  /** The room the wearer is in. Default: the built-in living room. */
  world?: World;
  /** Seed for everything random in the simulation. The same seed gives the same run. */
  seed?: number;
  /**
   * `'realtime'` (default): simulated time follows the display's clock while a
   * session runs. `'manual'`: time moves only when `advance()` is called.
   */
  clock?: 'realtime' | 'manual';
  /** Show the wearer's view over the page during a session. Default true. */
  overlay?: boolean;
  /** Let the mouse and keyboard move the wearer during a session. Default true. */
  controls?: boolean;
  /** Ask for a user gesture before an immersive session, as a browser does. Default false. */
  requireUserActivation?: boolean;
}

const HINT =
  'Move the mouse to point · click for the trigger · right-drag or arrow keys to look · W A S D to walk · Esc to leave';

export class Unworn {
  readonly headset: Headset;
  readonly runtime: HeadsetRuntime;
  /** Draws the headset's pictures. Made when the first session starts. */
  view: HeadsetView | null = null;

  private readonly options: Required<Omit<UnwornOptions, 'device' | 'world' | 'seed'>>;
  private readonly uninstallWebXR: () => void;
  private gl: GL | null = null;
  private root: HTMLElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private status: HTMLElement | null = null;
  private viewports: { eye: EyeName; rect: Rect }[] = [];
  private raf = 0;
  private lastTick = 0;
  private lastStatus = 0;
  private readonly keys = new Set<string>();
  private readonly cleanups: (() => void)[] = [];

  constructor(options: UnwornOptions = {}) {
    this.options = {
      clock: options.clock ?? 'realtime',
      overlay: options.overlay ?? true,
      controls: options.controls ?? true,
      requireUserActivation: options.requireUserActivation ?? false,
    };
    const profile =
      typeof options.device === 'object'
        ? options.device
        : deviceProfiles[options.device ?? 'mixed-reality'];
    if (!profile) throw new Error(`Unworn: no device called "${String(options.device)}"`);
    this.headset = new Headset({
      profile,
      world: options.world ?? createLivingRoom(options.seed ?? 1),
      seed: options.seed ?? 1,
    });
    this.runtime = new HeadsetRuntime(this.headset, {
      capture: (frame, submission, opaque) => this.capture(frame, submission, opaque),
      onSession: (mode) => (mode ? this.sessionStarted(mode) : this.sessionEnded()),
    });
    this.uninstallWebXR = installWebXR(globalThis, this.runtime, {
      requireUserActivation: this.options.requireUserActivation,
    });
  }

  // ------------------------------------------------------------------- for scripts

  /** Move simulated time on by `ms` milliseconds, running the page's frames that fall in it. */
  advance(ms: number): void {
    this.headset.advance(Math.round(ms * NS_PER_MS));
  }

  /** True while the page has an immersive session. */
  get presenting(): boolean {
    return this.runtime.sessionMode !== null;
  }

  /** End the session from the device's side, as when the wearer leaves it. */
  exit(): void {
    this.runtime.exit();
  }

  /**
   * What the wearer sees now, as a PNG data URL. `eye` picks one eye; left out,
   * it is the view as shown over the page. Needs a session to have started.
   */
  snapshot(): string {
    if (!this.canvas || !this.view) throw new Error('Unworn: no session has started yet');
    this.draw();
    return this.canvas.toDataURL('image/png');
  }

  /** Take Unworn off the page: end any session and put back what `install()` replaced. */
  uninstall(): void {
    this.uninstallWebXR();
    this.sessionEnded();
    this.view?.dispose();
    this.view = null;
    const scope = globalThis as { unworn?: Unworn };
    if (scope.unworn === this) delete scope.unworn;
  }

  // ------------------------------------------------------------------- the session

  private ensureView(): HeadsetView {
    if (this.view) return this.view;
    const canvas = document.createElement('canvas');
    this.canvas = canvas;
    this.gl = createContext(canvas);
    this.view = new HeadsetView(this.gl, this.headset);
    return this.view;
  }

  private capture(
    frame: Parameters<HeadsetView['setAppImage']>[0],
    submission: RuntimeSubmission,
    opaque: boolean,
  ): void {
    const [left, right] = submission.viewports;
    if (!left || !right) return;
    this.ensureView().setAppImage(
      frame,
      submission.canvas as TexImageSource,
      { width: submission.framebufferWidth, height: submission.framebufferHeight },
      { left, right },
      opaque,
    );
  }

  private sessionStarted(_mode: XRImmersiveSessionMode): void {
    this.ensureView();
    if (this.options.overlay) this.showOverlay();
    this.lastTick = 0;
    if (!this.raf) this.raf = requestAnimationFrame(this.tick);
  }

  private sessionEnded(): void {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    this.keys.clear();
    this.headset.wearer.setWalk(0, 0);
    this.root?.remove();
    this.root = null;
  }

  private readonly tick = (now: number): void => {
    this.raf = requestAnimationFrame(this.tick);
    if (this.options.clock === 'realtime') {
      // A long pause (a hidden tab, a slow frame) is not caught up all at once.
      const elapsed = this.lastTick ? Math.min(now - this.lastTick, 50) : 0;
      this.applyKeys(elapsed / 1000);
      if (elapsed > 0) this.advance(elapsed);
    }
    this.lastTick = now;
    if (this.root) {
      this.draw();
      if (now - this.lastStatus > 250) {
        this.lastStatus = now;
        this.updateStatus();
      }
    }
  };

  // --------------------------------------------------------------------- the overlay

  private showOverlay(): void {
    if (this.root || !this.canvas) return;
    const root = document.createElement('div');
    root.setAttribute('data-unworn', '');
    // Its own shadow tree, so the page's styles and ours leave each other alone.
    const shadow = root.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      :host { position: fixed; inset: 0; z-index: 2147483647; background: #000; display: block;
        font: 13px/1.4 system-ui, sans-serif; color: #dfe6ee; user-select: none; }
      canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; touch-action: none; }
      .bar { position: absolute; left: 12px; top: 12px; display: flex; gap: 10px; align-items: center;
        background: rgba(8, 10, 13, 0.72); border: 1px solid rgba(255, 255, 255, 0.14);
        border-radius: 999px; padding: 5px 6px 5px 14px; }
      .bar b { font-weight: 600; }
      .bar span { color: #9fb0c2; font-variant-numeric: tabular-nums; }
      button { font: inherit; color: inherit; background: rgba(255, 255, 255, 0.1); border: 0;
        border-radius: 999px; padding: 3px 12px; cursor: pointer; }
      button:hover { background: rgba(255, 255, 255, 0.2); }
      .hint { position: absolute; left: 50%; bottom: 14px; transform: translateX(-50%);
        background: rgba(8, 10, 13, 0.72); border-radius: 999px; padding: 6px 14px;
        max-width: 92%; text-align: center; transition: opacity 0.8s; pointer-events: none; }
      .hint.gone { opacity: 0; }
    `;
    const bar = document.createElement('div');
    bar.className = 'bar';
    const name = document.createElement('b');
    name.textContent = 'Unworn';
    const status = document.createElement('span');
    const leave = document.createElement('button');
    leave.type = 'button';
    leave.textContent = 'Leave';
    leave.addEventListener('click', () => this.exit());
    bar.append(name, status, leave);
    shadow.append(style, this.canvas, bar);
    if (this.options.controls) {
      const hint = document.createElement('div');
      hint.className = 'hint';
      hint.textContent = HINT;
      shadow.append(hint);
      const timer = setTimeout(() => hint.classList.add('gone'), 7000);
      this.cleanups.push(() => clearTimeout(timer));
      this.attachControls(this.canvas);
    }
    document.documentElement.append(root);
    this.root = root;
    this.status = status;
    this.updateStatus();
  }

  private updateStatus(): void {
    if (!this.status) return;
    const h = this.headset;
    const mode = this.runtime.sessionMode === 'immersive-ar' ? 'AR' : 'VR';
    const tracking = h.tracker.standIn ? ' · tracking: stand-in' : '';
    this.status.textContent = `${h.profile.name} · ${mode} · app ${h.timing.appFps} fps${tracking}`;
  }

  /** Draw the wearer's view into the overlay's canvas: both eyes if the window is wide enough. */
  private draw(): void {
    const canvas = this.canvas,
      gl = this.gl,
      view = this.view;
    if (!canvas || !gl || !view) return;
    const scale = Math.min(globalThis.devicePixelRatio || 1, 2);
    const width = Math.max(2, Math.round((canvas.clientWidth || 1280) * scale));
    const height = Math.max(2, Math.round((canvas.clientHeight || 720) * scale));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.disable(gl.SCISSOR_TEST);
    gl.viewport(0, 0, width, height);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    const aspect = view.viewAspect('left');
    const both = aspect > 0 && width / height > 1.7 * aspect;
    view.stereo = both;
    this.viewports = [];
    if (aspect === 0) {
      this.viewports.push({ eye: 'left', rect: { x: 0, y: 0, width, height } });
    } else if (both) {
      const w = Math.floor(Math.min(width / 2, height * aspect));
      const h = Math.floor(w / aspect);
      const y = Math.floor((height - h) / 2);
      this.viewports.push(
        { eye: 'left', rect: { x: Math.floor(width / 2) - w, y, width: w, height: h } },
        { eye: 'right', rect: { x: Math.floor(width / 2), y, width: w, height: h } },
      );
    } else {
      const w = Math.floor(Math.min(width, height * aspect));
      const h = Math.floor(w / aspect);
      this.viewports.push({
        eye: 'left',
        rect: {
          x: Math.floor((width - w) / 2),
          y: Math.floor((height - h) / 2),
          width: w,
          height: h,
        },
      });
    }
    for (const { eye, rect } of this.viewports) view.drawEyeView(eye, rect);
  }

  // -------------------------------------------------------------------- the controls

  /** The wearer's line of sight through a point of the overlay, or null outside every view. */
  private rayAt(clientX: number, clientY: number) {
    const canvas = this.canvas;
    if (!canvas || !this.view) return null;
    const box = canvas.getBoundingClientRect();
    const sx = canvas.width / (box.width || 1),
      sy = canvas.height / (box.height || 1);
    const x = (clientX - box.left) * sx,
      y = (box.bottom - clientY) * sy;
    for (const { eye, rect } of this.viewports) {
      if (x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height) {
        return this.view.viewRay(eye, rect, x, y);
      }
    }
    return null;
  }

  private aimAt(clientX: number, clientY: number): void {
    const ray = this.rayAt(clientX, clientY);
    if (!ray) return;
    const reach = 3;
    this.headset.hands.aimAt('right', [
      ray.origin[0] + ray.direction[0] * reach,
      ray.origin[1] + ray.direction[1] * reach,
      ray.origin[2] + ray.direction[2] * reach,
    ]);
  }

  private attachControls(canvas: HTMLCanvasElement): void {
    const hands = this.headset.hands;
    const wearer = this.headset.wearer;
    let looking = false;
    let triggerDown = false;
    const on = <K extends keyof HTMLElementEventMap>(
      target: EventTarget,
      type: K | string,
      handler: (event: never) => void,
      options?: AddEventListenerOptions,
    ) => {
      target.addEventListener(type, handler as EventListener, options);
      this.cleanups.push(() => target.removeEventListener(type, handler as EventListener, options));
    };

    on(canvas, 'contextmenu', (e: Event) => e.preventDefault());
    on(canvas, 'pointerdown', (e: PointerEvent) => {
      canvas.setPointerCapture(e.pointerId);
      const look = e.pointerType === 'touch' || e.button !== 0 || e.shiftKey;
      if (look) {
        looking = true;
        return;
      }
      this.aimAt(e.clientX, e.clientY);
      hands.enqueue('right', { type: 'press', button: 'trigger' });
      triggerDown = true;
    });
    on(canvas, 'pointermove', (e: PointerEvent) => {
      if (looking) {
        // The scene follows the pointer, as if taken hold of.
        const k = 2.2 / Math.max(canvas.clientHeight, 200);
        wearer.lookBy(e.movementX * k, e.movementY * k);
      } else {
        this.aimAt(e.clientX, e.clientY);
      }
    });
    const up = () => {
      looking = false;
      if (triggerDown) hands.enqueue('right', { type: 'release', button: 'trigger' });
      triggerDown = false;
    };
    on(canvas, 'pointerup', up);
    on(canvas, 'pointercancel', up);

    on(globalThis, 'keydown', (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        this.exit();
        return;
      }
      const key = e.key.toLowerCase();
      if (CONTROL_KEYS.has(key)) {
        this.keys.add(key);
        e.preventDefault();
      }
    });
    on(globalThis, 'keyup', (e: KeyboardEvent) => this.keys.delete(e.key.toLowerCase()));
    on(globalThis, 'blur', () => this.keys.clear());
  }

  /** Walk and turn from the keys held, over `seconds` of real time. */
  private applyKeys(seconds: number): void {
    if (!this.options.controls) return;
    const k = this.keys;
    const held = (key: string) => (k.has(key) ? 1 : 0);
    this.headset.wearer.setWalk(held('w') - held('s'), held('d') - held('a'));
    const turn = held('arrowleft') - held('arrowright');
    const tilt = held('arrowup') - held('arrowdown');
    if (turn || tilt) this.headset.wearer.lookBy(turn * 1.6 * seconds, tilt * 1.2 * seconds);
  }
}

const CONTROL_KEYS = new Set([
  'w',
  'a',
  's',
  'd',
  'arrowleft',
  'arrowright',
  'arrowup',
  'arrowdown',
]);

/**
 * Install Unworn on this page. Call it before the page asks for
 * `navigator.xr`. Returns the object that drives the simulation, which is also
 * left on `window.unworn`.
 */
export function install(options: UnwornOptions = {}): Unworn {
  const scope = globalThis as { unworn?: Unworn };
  scope.unworn?.uninstall();
  const unworn = new Unworn(options);
  scope.unworn = unworn;
  return unworn;
}
