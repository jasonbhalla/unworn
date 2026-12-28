/**
 * A web page open in a browser of its own, with the simulated headset as its
 * WebXR device: the thing a test script, the command-line tool and the MCP
 * server all drive.
 *
 *     const page = await HeadsetPage.open({ url: 'http://localhost:5173' });
 *     await page.enterXR();
 *     await page.command('look', { yaw: 30 });
 *     const picture = await page.screenshot();
 *     await page.close();
 */

import { loadBundle } from './bundle.js';
import type { Cdp, CdpEvent } from './cdp.js';
import { launchChrome, type Browser, type LaunchOptions } from './chrome.js';

export const DEVICES = ['mixed-reality', 'virtual-reality', 'glasses'] as const;

export interface OpenOptions extends LaunchOptions {
  /** The page to open. */
  url: string;
  /** The device to simulate. Default `'mixed-reality'`. */
  device?: (typeof DEVICES)[number];
  /** `'stand-in'` (default): the page gets exact poses. `'vio'`: the headset's own tracker. */
  tracking?: 'stand-in' | 'vio';
  /**
   * With `tracking: 'vio'`: `'emulated'` (default), the points the tracker
   * follows come from a stand-in for its cameras; `'images'`, it finds them in
   * pictures its tracking cameras take of the room.
   */
  features?: 'emulated' | 'images';
  /**
   * `'manual'` (default): simulated time moves only while a command runs, so
   * the same commands give the same frames. `'realtime'`: it follows the clock.
   */
  clock?: 'manual' | 'realtime';
  /** Seed for everything random in the simulation. */
  seed?: number;
  /**
   * The size of the frames the page draws, as a fraction of the device's own.
   * Default 1. Lower it where the browser draws in software.
   */
  renderScale?: number;
  /**
   * What a page that reads depth in a shader finds in the depth texture:
   * `'depth-buffer'` (default, what three.js reads) or `'raw'` (as the WebXR
   * Depth Sensing Module describes it).
   */
  depthTexture?: 'depth-buffer' | 'raw';
  /** How long to wait for the page to load, ms. Default 30 000. */
  timeoutMs?: number;
  /**
   * The script put into the page: the text of `dist/unworn.js`. Left out, the one this package
   * was built with is used.
   */
  bundle?: string;
}

export interface LogEntry {
  /** Counts up from 1 over the life of the page. */
  index: number;
  kind: 'log' | 'info' | 'warning' | 'error' | 'debug' | 'exception';
  text: string;
}

export interface ScreenshotRequest {
  /** `'wearer'`, `'app'`, `'outside'`: see `ScreenshotOptions`. `'page'`: the browser window as it is. */
  view?: 'wearer' | 'app' | 'outside' | 'page';
  eye?: 'left' | 'right' | 'both';
  width?: number;
  format?: 'png' | 'jpeg';
}

export interface Picture {
  data: Buffer;
  mimeType: 'image/png' | 'image/jpeg';
  /** The picture's size in pixels, where it is known. */
  width?: number;
  height?: number;
  /** Something the viewer of this picture should know about it. */
  note?: string;
}

export interface RecordingRequest {
  /** What to record: `'wearer'` (default), `'app'` or `'outside'`, as for a screenshot. */
  view?: 'wearer' | 'app' | 'outside';
  eye?: 'left' | 'right' | 'both';
  /** Width of the video in pixels. Default 640. */
  width?: number;
  /** Frames for each second of simulated time. Default 30. */
  fps?: number;
}

/** A recorded run: the video, and a film strip of it. */
export interface RecordedRun {
  /** The video file (WebM, VP9 or VP8). */
  video: Buffer;
  mimeType: 'video/webm';
  codec: string;
  view: 'wearer' | 'app' | 'outside';
  width: number;
  height: number;
  frames: number;
  /** How long the video plays: the simulated time that passed, seconds. */
  seconds: number;
  /** One PNG of frames spread evenly over the run, each marked with its time. */
  strip: Buffer;
  /** The time of each frame of the strip, seconds. */
  stripTimes: number[];
  /** The run as an animated picture (WebP), if one was asked for. */
  animation?: {
    data: Buffer;
    mimeType: 'image/webp';
    width: number;
    height: number;
    frames: number;
    fps: number;
  };
  note?: string;
}

/** How a run is made into an animated picture. */
export interface AnimationRequest {
  /** Frames for each second: no more than the recording has. Default 15. */
  fps?: number;
  /** Width in pixels: no more than the recording's. Default: the recording's. */
  width?: number;
  /** How hard the pictures are compressed, from 0 (small) to 1 (fine). Default 0.75. */
  quality?: number;
  /** How long the last frame stays before the animation starts again, milliseconds. Default 1000. */
  holdMs?: number;
}

/** True for an address a browser trusts without https: this machine itself. */
function isLocalHost(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname === '[::1]' ||
    /^127(\.\d+){3}$/.test(hostname)
  );
}

export class PageError extends Error {
  override name = 'PageError';
}

const MAX_LOG = 500;
/** How long one command may take in real time before the page is taken to be stuck, ms. */
const COMMAND_TIMEOUT_MS = 180_000;

/** Find the control that starts an XR session and say where to click it. Runs in the page. */
function findEnterButton(selector: string | null, text: string | null, mode: string | null) {
  const visible = (el: Element) => {
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return (
      box.width > 1 &&
      box.height > 1 &&
      style.visibility !== 'hidden' &&
      style.display !== 'none' &&
      !(el as HTMLButtonElement).disabled
    );
  };
  const label = (el: Element) =>
    (
      (el as HTMLElement).innerText ||
      el.getAttribute('aria-label') ||
      el.getAttribute('title') ||
      (el as HTMLInputElement).value ||
      ''
    )
      .replace(/\s+/g, ' ')
      .trim();
  const controls = [
    ...document.querySelectorAll(
      'button, [role="button"], a[href], input[type="button"], input[type="submit"]',
    ),
  ].filter(visible);

  let found: Element | null = null;
  if (selector) {
    found = document.querySelector(selector);
    if (!found)
      return { error: `Nothing on the page matches the selector ${JSON.stringify(selector)}.` };
  } else if (text) {
    const wanted = text.toLowerCase();
    found =
      controls.find((el) => label(el).toLowerCase() === wanted) ??
      controls.find((el) => label(el).toLowerCase().includes(wanted)) ??
      null;
  } else {
    // What the common libraries call their buttons, then anything that says so.
    const wantAr = mode === 'immersive-ar';
    const wantVr = mode === 'immersive-vr';
    const known = [
      ...(wantVr ? [] : ['#ARButton', '.a-enter-ar-button', '[slot="ar-button"]']),
      ...(wantAr ? [] : ['#VRButton', '.a-enter-vr-button', '.babylonVRicon']),
      '#XRButton',
    ];
    for (const css of known) {
      const el = document.querySelector(css);
      if (el && visible(el)) {
        found = el;
        break;
      }
    }
    if (!found) {
      const kind = wantAr
        ? '(ar|xr|mr|mixed reality|augmented)'
        : wantVr
          ? '(vr|xr|virtual)'
          : '(vr|ar|xr|mr|immersive|mixed reality|virtual reality|augmented reality)';
      const says = new RegExp(
        `\\b(enter|start|launch|begin|open|view in|go)\\b.*\\b${kind}\\b|^${kind}$`,
        'i',
      );
      found = controls.find((el) => says.test(label(el))) ?? null;
    }
  }
  if (!found) {
    return {
      error:
        'No control that starts an XR session was found on the page. Name it with "text" or "selector".',
      controls: controls.map(label).filter(Boolean).slice(0, 30),
    };
  }
  found.scrollIntoView({ block: 'center', inline: 'center' });
  const box = found.getBoundingClientRect();
  return { x: box.left + box.width / 2, y: box.top + box.height / 2, label: label(found) };
}

export class HeadsetPage {
  private readonly log: LogEntry[] = [];
  private logIndex = 0;
  private reported = 0;
  private closed = false;
  private readonly stopListening: () => void;

  private constructor(
    private readonly browser: Browser,
    private readonly cdp: Cdp,
    private readonly sessionId: string,
    readonly options: OpenOptions,
  ) {
    this.stopListening = cdp.on((event) => this.onEvent(event));
  }

  /** True if the browser has no window. */
  get headless(): boolean {
    return this.options.headless !== false;
  }

  /** Start a browser, put the simulated headset into the page and load it. */
  static async open(options: OpenOptions): Promise<HeadsetPage> {
    let url: URL | null = null;
    try {
      url = new URL(options.url);
    } catch {
      // Not an address at all.
    }
    // "localhost:5173" reads as an address of the kind "localhost:", which is not what was meant.
    if (!url || !['http:', 'https:', 'file:'].includes(url.protocol)) {
      throw new PageError(
        `"${options.url}" is not a full address. Give one such as http://localhost:5173/.`,
      );
    }
    // WebXR exists only in secure contexts (https, or this machine itself), so a page that
    // uses it is one in production. Served for a test from another name over plain http, the
    // page is treated as secure all the same, so that what it uses besides WebXR is there too.
    const args = [...(options.args ?? [])];
    if (url.protocol === 'http:' && !isLocalHost(url.hostname))
      args.push(`--unsafely-treat-insecure-origin-as-secure=${url.origin}`);
    const browser = await launchChrome({ ...options, args });
    try {
      const { cdp } = browser;
      const { targetId } = await cdp.send<{ targetId: string }>('Target.createTarget', {
        url: 'about:blank',
      });
      const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', {
        targetId,
        flatten: true,
      });
      const page = new HeadsetPage(browser, cdp, sessionId, options);
      await page.send('Page.enable');
      await page.send('Runtime.enable');
      await page.send('Log.enable');
      await page.send('Emulation.setDeviceMetricsOverride', {
        width: options.width ?? 1280,
        height: options.height ?? 720,
        deviceScaleFactor: 1,
        mobile: false,
      });

      const headless = options.headless !== false;
      const settings = {
        device: options.device ?? 'mixed-reality',
        tracking: options.tracking ?? 'stand-in',
        features: options.features ?? 'emulated',
        clock: options.clock ?? 'manual',
        seed: options.seed ?? 1,
        renderScale: options.renderScale ?? 1,
        depthTexture: options.depthTexture ?? 'depth-buffer',
        // With a window, a person watches the wearer's view over the page and can take the
        // controls; without one there is nobody to, and drawing it would only cost time.
        overlay: !headless,
        controls: !headless,
        // Nobody watches a browser with no window: keep only the pictures that can be looked at.
        pictures: headless ? 'when-needed' : 'always',
        // A page that installs Unworn itself keeps this one.
        pinned: true,
      };
      // Before any script of the page, in the page itself and not in its frames.
      await page.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `if (window.top === window) {\nwindow.UNWORN_OPTIONS = ${JSON.stringify(settings)};\n${options.bundle ?? loadBundle()}\n}`,
      });

      const timeoutMs = options.timeoutMs ?? 30_000;
      const loaded = cdp.waitFor(
        (event) => event.sessionId === sessionId && event.method === 'Page.loadEventFired',
        timeoutMs,
        `${url.href} to load`,
      );
      // If navigation fails, nobody waits for `loaded`: its timeout must not be an unhandled error.
      loaded.catch(() => undefined);
      const navigation = await page.send<{ errorText?: string }>('Page.navigate', {
        url: url.href,
      });
      if (navigation.errorText) {
        const hint = /CONNECTION_REFUSED/.test(navigation.errorText)
          ? ' Nothing is listening there: is the development server running?'
          : '';
        throw new PageError(`Could not open ${url.href}: ${navigation.errorText}.${hint}`);
      }
      await loaded;
      const installed = await page.evaluate(
        'typeof window.unworn === "object" && window.unworn !== null',
      );
      if (!installed) throw new PageError('Unworn could not be put into the page.');
      return page;
    } catch (error) {
      await browser.close();
      throw error;
    }
  }

  private send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}) {
    return this.cdp.send<T>(method, params, this.sessionId);
  }

  private onEvent(event: CdpEvent): void {
    if (event.sessionId !== this.sessionId) return;
    const p = event.params as Record<string, any>;
    if (event.method === 'Runtime.consoleAPICalled') {
      const text = ((p.args as any[]) ?? [])
        .map((arg) => (arg.value !== undefined ? String(arg.value) : (arg.description ?? arg.type)))
        .join(' ');
      const kind =
        p.type === 'warning' || p.type === 'error' || p.type === 'info' || p.type === 'debug'
          ? p.type
          : 'log';
      this.record(kind, text);
    } else if (event.method === 'Runtime.exceptionThrown') {
      const details = p.exceptionDetails ?? {};
      this.record(
        'exception',
        details.exception?.description ?? details.text ?? 'Uncaught exception',
      );
    } else if (event.method === 'Log.entryAdded') {
      const entry = p.entry ?? {};
      // The browser asks every site for /favicon.ico by itself: a site without one has made
      // no mistake, and its absence is not passed on as the page's error.
      if (entry.source === 'network' && /\/favicon\.ico(\?|$)/.test(entry.url ?? '')) return;
      if (entry.level === 'error' || entry.level === 'warning') {
        this.record(entry.level, entry.url ? `${entry.text} (${entry.url})` : entry.text);
      }
    }
  }

  private record(kind: LogEntry['kind'], text: string): void {
    this.log.push({
      index: ++this.logIndex,
      kind,
      text: text.length > 2000 ? `${text.slice(0, 2000)}…` : text,
    });
    if (this.log.length > MAX_LOG) this.log.shift();
  }

  /** What the page wrote to its console, and its uncaught errors: the newest `limit` entries. */
  logs(options: { limit?: number; errorsOnly?: boolean } = {}): LogEntry[] {
    const entries = options.errorsOnly
      ? this.log.filter((e) => e.kind === 'error' || e.kind === 'exception')
      : this.log;
    return entries.slice(-(options.limit ?? 50));
  }

  /** Errors and uncaught exceptions of the page since this was last called. */
  newErrors(): string[] {
    const fresh = this.log.filter(
      (e) => e.index > this.reported && (e.kind === 'error' || e.kind === 'exception'),
    );
    this.reported = this.logIndex;
    return fresh.map((e) => e.text);
  }

  /**
   * Run JavaScript in the page and return its value, which must be plain data
   * (JSON). A promise is waited for.
   */
  async evaluate(expression: string, timeoutMs = COMMAND_TIMEOUT_MS): Promise<unknown> {
    if (this.closed) throw new PageError('This page has been closed.');
    let timer: NodeJS.Timeout | undefined;
    const answer = this.send<{ result: { value?: unknown }; exceptionDetails?: any }>(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true, userGesture: true },
    );
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new PageError(
              `The page did not answer within ${timeoutMs / 1000} s. It may be stuck in a loop.`,
            ),
          ),
        timeoutMs,
      );
    });
    try {
      const { result, exceptionDetails } = await Promise.race([answer, late]);
      if (exceptionDetails) {
        const description: string =
          exceptionDetails.exception?.description ??
          exceptionDetails.exception?.value ??
          exceptionDetails.text ??
          'The script failed';
        // "CommandError: look: yaw must be…" followed by a stack: keep what was said.
        const first = String(description).split('\n    at ')[0];
        throw new PageError(first.replace(/^(CommandError|Error): /, ''));
      }
      return result.value;
    } finally {
      clearTimeout(timer);
      answer.catch(() => undefined);
    }
  }

  /**
   * Run one of the commands that drive the wearer and the headset, and return its result:
   * plain data. `T` says what the caller takes the result to be.
   */
  command<T = unknown>(name: string, params: Record<string, unknown> = {}): Promise<T> {
    return this.evaluate(
      `window.unworn.command(${JSON.stringify(name)}, ${JSON.stringify(params)})`,
    ) as Promise<T>;
  }

  /** True while the page has an immersive session. */
  async presenting(): Promise<boolean> {
    return (await this.evaluate('window.unworn.presenting')) === true;
  }

  /**
   * Start the page's XR session the way a person would: by clicking its button.
   * The button is found by what the common libraries call theirs and by its
   * words; `text` or `selector` names another.
   */
  async enterXR(
    options: {
      text?: string;
      selector?: string;
      mode?: 'immersive-vr' | 'immersive-ar';
      /** How long to wait for the button to be there, ms. Default 5000. */
      waitMs?: number;
    } = {},
  ): Promise<{ mode: string; clicked: string | null }> {
    if (!(await this.presenting())) {
      type Target = { x?: number; y?: number; label?: string; error?: string; controls?: string[] };
      const find = `(${findEnterButton.toString()})(${JSON.stringify(options.selector ?? null)}, ${JSON.stringify(
        options.text ?? null,
      )}, ${JSON.stringify(options.mode ?? null)})`;
      // A page often makes its button a moment after it has loaded: once its modules have
      // arrived, or once it has asked whether the session is supported. Keep looking for a while.
      const waitMs = options.waitMs ?? 5000;
      const until = Date.now() + waitMs;
      let target: Target;
      for (;;) {
        try {
          target = (await this.evaluate(find)) as Target;
        } catch (error) {
          // The page was reloading (a development server does that on its first visit).
          target = { error: error instanceof Error ? error.message : String(error) };
        }
        if (target.error === undefined || Date.now() >= until) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (target.error !== undefined || target.x === undefined || target.y === undefined) {
        const seen = target.controls?.length
          ? ` The controls on the page are: ${target.controls.map((c) => `"${c}"`).join(', ')}.`
          : '';
        const waited = waitMs >= 1000 ? ` (Looked for ${Math.round(waitMs / 1000)} s.)` : '';
        throw new PageError(`${target.error}${seen}${waited}`);
      }
      // A real click, so that the page counts it as the person's own doing.
      const click = { x: target.x, y: target.y, button: 'left', clickCount: 1 };
      await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: target.x, y: target.y });
      await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...click });
      await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...click });

      const deadline = Date.now() + 10_000;
      while (!(await this.presenting())) {
        if (Date.now() > deadline) {
          const errors = this.newErrors();
          throw new PageError(
            `Clicked "${target.label}", but no XR session had started after 10 s.` +
              (errors.length ? ` The page reported: ${errors.join(' | ')}` : ''),
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      // Let the app draw its first frames, and the head tracker find its feet.
      await this.command('wait', { ms: 100 });
      for (let i = 0; i < 40; i++) {
        const tracking = await this.evaluate('window.unworn.headset.tracker.tracking !== false');
        if (tracking) break;
        await this.command('wait', { ms: 100 });
      }
      return {
        mode: String(await this.evaluate('window.unworn.runtime.sessionMode')),
        clicked: target.label ?? null,
      };
    }
    return {
      mode: String(await this.evaluate('window.unworn.runtime.sessionMode')),
      clicked: null,
    };
  }

  /** End the session from the device's side, as when the wearer takes the headset off. */
  async exitXR(): Promise<void> {
    await this.evaluate('window.unworn.exit()');
  }

  /** A picture: of what the wearer sees, of the app's own frame, of the room from outside, or of the page. */
  async screenshot(request: ScreenshotRequest = {}): Promise<Picture> {
    const format = request.format ?? 'png';
    const mimeType = format === 'jpeg' ? 'image/jpeg' : 'image/png';
    if (request.view === 'page') {
      // Without a window nothing is drawn over the page from frame to frame; for the
      // picture, the page is shown as a person would see it: the wearer's view over it
      // while a session runs.
      const overlay = this.headless && (await this.presenting());
      if (overlay) await this.evaluate('window.unworn.setOverlay(true)');
      try {
        const { data } = await this.send<{ data: string }>('Page.captureScreenshot', {
          format,
          ...(format === 'jpeg' ? { quality: 85 } : {}),
        });
        return { data: Buffer.from(data, 'base64'), mimeType };
      } finally {
        if (overlay) await this.evaluate('window.unworn.setOverlay(false)').catch(() => undefined);
      }
    }
    const view = request.view ?? 'wearer';
    const made = (await this.evaluate(
      `(() => {
        const headset = window.unworn;
        const url = headset.screenshot(${JSON.stringify({
          view,
          eye: request.eye ?? 'left',
          width: request.width ?? 960,
          format,
        })});
        return {
          url,
          size: headset.pictureSize,
          roomUnseen: headset.presenting && headset.headset.profile.seeThrough === 'none',
        };
      })()`,
    )) as { url: string; size: { width: number; height: number } | null; roomUnseen: boolean };
    return {
      data: Buffer.from(made.url.slice(made.url.indexOf(',') + 1), 'base64'),
      mimeType,
      ...(made.size ?? {}),
      ...(view === 'outside' && made.roomUnseen
        ? {
            note: 'This device shows its wearer nothing of the room: they see only what the page draws, and that is not in this picture. The picture shows where the wearer stands in the simulated room and where the head and the controllers point.',
          }
        : {}),
    };
  }

  /**
   * Start recording a video of the headset. Frames are taken as simulated time passes, so the
   * video plays at the headset's own speed however slowly the machine draws, and the time
   * between commands is not in it. `stopRecording()` returns it.
   */
  async startRecording(
    request: RecordingRequest = {},
  ): Promise<{ width: number; height: number; fps: number; codec: string }> {
    return (await this.evaluate(`window.unworn.startRecording(${JSON.stringify(request)})`)) as {
      width: number;
      height: number;
      fps: number;
      codec: string;
    };
  }

  /**
   * End the recording: the video, and a film strip of `stripFrames` of its frames (default 8).
   * With `animation`, also the run as an animated picture (WebP), which a README, an issue or a
   * pull request shows moving.
   */
  async stopRecording(
    options: { stripFrames?: number; animation?: boolean | AnimationRequest } = {},
  ): Promise<RecordedRun> {
    const made = (await this.evaluate(
      `window.unworn.stopRecording(${JSON.stringify({
        stripFrames: options.stripFrames,
        animation: options.animation,
        as: 'base64',
      })})`,
      300_000,
    )) as Omit<RecordedRun, 'video' | 'strip' | 'animation'> & {
      video: string;
      strip: string;
      animation?: Omit<NonNullable<RecordedRun['animation']>, 'data'> & { data: string };
    };
    const { animation, ...rest } = made;
    return {
      ...rest,
      video: Buffer.from(made.video, 'base64'),
      strip: Buffer.from(made.strip.slice(made.strip.indexOf(',') + 1), 'base64'),
      seconds: Math.round(made.seconds * 1000) / 1000,
      ...(animation
        ? { animation: { ...animation, data: Buffer.from(animation.data, 'base64') } }
        : {}),
    };
  }

  /** The address the page is at now. */
  async url(): Promise<string> {
    return String(await this.evaluate('location.href'));
  }

  /** Close the page and its browser. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stopListening();
    await this.browser.close();
  }
}
