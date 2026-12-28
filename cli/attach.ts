/**
 * The simulated headset in a page that another tool already drives:
 * Playwright, Puppeteer, or anything else whose page can be given a script to
 * run before its own, be asked to evaluate an expression, and be clicked.
 *
 *     import { chromium } from 'playwright';
 *     import { attach } from 'unworn';
 *
 *     const browser = await chromium.launch();
 *     const page = await browser.newPage();
 *     const headset = await attach(page, { device: 'virtual-reality' }); // before the page loads
 *     await page.goto('http://localhost:5173/');
 *     await headset.enterXR(); // clicks the page's own XR button
 *     await headset.command('look', { yaw: 30 });
 *     const picture = await headset.screenshot(); // what the wearer sees: { data, width, height }
 *
 * The page stays the driver's own: its `evaluate`, its locators and its
 * screenshots work as ever, and nothing here starts or closes a browser.
 */

import { loadBundle } from './bundle.js';
import { HeadsetControls, PageError, type Picture } from './controls.js';
import type { OpenOptions } from './page.js';

/** A page of Playwright or of Puppeteer, as far as this needs one. */
export interface DriverPage {
  /** Evaluate an expression in the page and return its value; a promise is waited for. */
  evaluate(expression: string): Promise<unknown>;
  mouse: { click(x: number, y: number): Promise<unknown> };
  screenshot(options: { type: 'png' | 'jpeg' }): Promise<Uint8Array>;
  /** Playwright's way of running a script before the page's own. */
  addInitScript?(script: { content: string }): Promise<unknown>;
  /** Puppeteer's. */
  evaluateOnNewDocument?(script: string): Promise<unknown>;
}

/** The choices of `HeadsetPage.open` that are about the headset, not about the browser. */
export interface AttachOptions extends Pick<
  OpenOptions,
  | 'device'
  | 'tracking'
  | 'features'
  | 'input'
  | 'clock'
  | 'seed'
  | 'renderScale'
  | 'depthTexture'
  | 'pageTime'
  | 'bundle'
> {
  /**
   * For a browser with a window, to watch: show the wearer's view over the
   * page during a session, and let the mouse and the keyboard move the wearer.
   * Default false.
   */
  overlay?: boolean;
}

/** The simulated headset of a page that another tool drives. Made by `attach()`. */
export class AttachedHeadset extends HeadsetControls {
  constructor(private readonly page: DriverPage) {
    super();
  }

  async evaluate(expression: string): Promise<unknown> {
    try {
      return await this.page.evaluate(expression);
    } catch (error) {
      const said = error instanceof Error ? error.message : String(error);
      if (/\bunworn\b/.test(expression) && !(await this.installed())) {
        throw new PageError(
          'The simulated headset is not in this page. Call attach(page) before the page is ' +
            'loaded (before page.goto), or load the page again.',
          { cause: error },
        );
      }
      // "page.evaluate: CommandError: look: yaw must be…" followed by a stack: keep what was said.
      const first = said.split('\n')[0].replace(/^(page\.evaluate: )?(CommandError|Error): /, '');
      throw new PageError(first, { cause: error });
    }
  }

  /** True once the headset is in the page that is loaded now. */
  async installed(): Promise<boolean> {
    try {
      return (
        (await this.page.evaluate(
          'typeof window.unworn === "object" && window.unworn !== null',
        )) === true
      );
    } catch {
      return false;
    }
  }

  protected async click(x: number, y: number): Promise<void> {
    await this.page.mouse.click(x, y);
  }

  protected async pagePicture(format: 'png' | 'jpeg'): Promise<Picture> {
    const data = await this.page.screenshot({ type: format });
    return { data: Buffer.from(data), mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png' };
  }
}

/**
 * Put the simulated headset into every page that `page` loads from now on, as
 * its WebXR device, and return the means to drive it. Call it before the page
 * is loaded: a page asks for `navigator.xr` as it starts.
 */
export async function attach(
  page: DriverPage,
  options: AttachOptions = {},
): Promise<AttachedHeadset> {
  const watched = options.overlay === true;
  const settings = {
    device: options.device ?? 'mixed-reality',
    tracking: options.tracking ?? 'stand-in',
    features: options.features ?? 'emulated',
    input: options.input ?? 'controllers',
    clock: options.clock ?? 'manual',
    seed: options.seed ?? 1,
    renderScale: options.renderScale ?? 1,
    depthTexture: options.depthTexture ?? 'depth-buffer',
    pageTime: options.pageTime,
    overlay: watched,
    controls: watched,
    pictures: watched ? 'always' : 'when-needed',
    // A page that installs Unworn itself keeps this one.
    pinned: true,
  };
  // Before any script of the page, in the page itself and not in its frames.
  const source = `if (window.top === window) {\nwindow.UNWORN_OPTIONS = ${JSON.stringify(settings)};\n${options.bundle ?? loadBundle()}\n}`;
  if (typeof page.addInitScript === 'function') await page.addInitScript({ content: source });
  else if (typeof page.evaluateOnNewDocument === 'function')
    await page.evaluateOnNewDocument(source);
  else
    throw new PageError(
      'This page can run no script before the page’s own: it has neither addInitScript ' +
        '(Playwright) nor evaluateOnNewDocument (Puppeteer).',
    );
  return new AttachedHeadset(page);
}
