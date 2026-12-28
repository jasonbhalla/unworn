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
import { HeadsetControls, PageError, type Picture } from './controls.js';

export { PageError } from './controls.js';
export type {
  AnimationRequest,
  Picture,
  RecordedRun,
  RecordingRequest,
  ScreenshotRequest,
} from './controls.js';

export const DEVICES = ['mixed-reality', 'virtual-reality', 'glasses'] as const;
export const INPUTS = ['controllers', 'hands', 'gaze-pinch'] as const;

export interface OpenOptions extends LaunchOptions {
  /** The page to open. */
  url: string;
  /** The device to simulate. Default `'mixed-reality'`. */
  device?: (typeof DEVICES)[number];
  /** `'stand-in'` (default): the page gets exact poses. `'vio'`: the headset's own tracker. */
  tracking?: 'stand-in' | 'vio';
  /**
   * The kind of input the device has: `'controllers'` (default), `'hands'` (tracked hands that
   * point and pinch) or `'gaze-pinch'` (the eyes aim, a pinch selects).
   */
  input?: (typeof INPUTS)[number];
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
  /**
   * Which clock the page's own time follows. `'simulated'` (default with the manual clock):
   * `performance.now()` reads the headset's clock, and for as long as a session runs so do
   * `setTimeout`, `setInterval`, `Date.now()` and `new Date()`. `'real'` (default with
   * `clock: 'realtime'`) leaves them the browser's own.
   */
  pageTime?: 'simulated' | 'real';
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

/** True for an address a browser trusts without https: this machine itself. */
function isLocalHost(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname === '[::1]' ||
    /^127(\.\d+){3}$/.test(hostname)
  );
}

const MAX_LOG = 500;
/** How long one command may take in real time before the page is taken to be stuck, ms. */
const COMMAND_TIMEOUT_MS = 180_000;

export class HeadsetPage extends HeadsetControls {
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
    super();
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
        input: options.input ?? 'controllers',
        features: options.features ?? 'emulated',
        clock: options.clock ?? 'manual',
        seed: options.seed ?? 1,
        renderScale: options.renderScale ?? 1,
        depthTexture: options.depthTexture ?? 'depth-buffer',
        // Left out, the page decides by its clock.
        pageTime: options.pageTime,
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

  protected async click(x: number, y: number): Promise<void> {
    const click = { x, y, button: 'left', clickCount: 1 };
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...click });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...click });
  }

  protected override pageErrors(): string[] {
    return this.newErrors();
  }

  protected async pagePicture(format: 'png' | 'jpeg'): Promise<Picture> {
    const mimeType = format === 'jpeg' ? 'image/jpeg' : 'image/png';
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
