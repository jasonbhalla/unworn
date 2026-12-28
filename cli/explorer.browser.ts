/**
 * The explorer (site/), in a real browser: that the built page starts on each
 * device and draws with no errors, and that the guided tour walks through its
 * steps, shows what each is about, and leaves the page as it found it.
 *
 * The page is built here the way `npm run build` builds it, kept in memory and
 * served from a port of its own. Needs Chrome, Chromium or Edge.
 *
 * The explorer runs on the real clock, a twentieth of a second at most for
 * each frame it draws, so these tests wait for simulated time to pass, not
 * for real time: they take a few seconds with a graphics card and longer
 * where the browser draws in software.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Cdp } from './cdp.js';
import { launchChrome, type Browser } from './chrome.js';
import { decodePng } from './testing/png.js';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
};

/** One tab of the browser, with nothing put into the page. */
class Tab {
  /** What the page wrote to its console as an error, what it threw, and what failed to load. */
  readonly errors: string[] = [];

  private constructor(
    private readonly cdp: Cdp,
    private readonly sessionId: string,
  ) {
    cdp.on((event) => {
      if (event.sessionId !== sessionId) return;
      const p = event.params as Record<string, any>;
      if (event.method === 'Runtime.consoleAPICalled' && p.type === 'error') {
        this.errors.push((p.args as any[]).map((a) => a.value ?? a.description).join(' '));
      } else if (event.method === 'Runtime.exceptionThrown') {
        const details = p.exceptionDetails ?? {};
        this.errors.push(String(details.exception?.description ?? details.text));
      } else if (event.method === 'Log.entryAdded' && p.entry?.level === 'error') {
        this.errors.push(`${p.entry.text} ${p.entry.url ?? ''}`.trim());
      }
    });
  }

  static async open(browser: Browser, width: number, height: number): Promise<Tab> {
    const { cdp } = browser;
    const { targetId } = await cdp.send<{ targetId: string }>('Target.createTarget', {
      url: 'about:blank',
    });
    const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    const tab = new Tab(cdp, sessionId);
    for (const domain of ['Page', 'Runtime', 'Log']) await tab.send(`${domain}.enable`);
    await tab.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    return tab;
  }

  private send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}) {
    return this.cdp.send<T>(method, params, this.sessionId);
  }

  async goto(url: string): Promise<void> {
    this.errors.length = 0;
    const loaded = this.cdp.waitFor(
      (event) => event.sessionId === this.sessionId && event.method === 'Page.loadEventFired',
      60_000,
      `${url} to load`,
    );
    await this.send('Page.navigate', { url });
    await loaded;
  }

  async evaluate<T>(expression: string): Promise<T> {
    const { result, exceptionDetails } = await this.send<{
      result: { value?: unknown };
      exceptionDetails?: { text: string; exception?: { description?: string } };
    }>('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails)
      throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value as T;
  }

  /** Wait until an expression is true in the page. */
  async until(expression: string, timeoutMs = 90_000): Promise<void> {
    const end = Date.now() + timeoutMs;
    while (!(await this.evaluate<boolean>(`!!(${expression})`))) {
      if (Date.now() > end) throw new Error(`Waited ${timeoutMs / 1000} s for: ${expression}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  /** Let simulated time pass in the explorer: it moves only as the page draws frames. */
  async simulate(seconds: number): Promise<void> {
    const from = await this.evaluate<number>('headset.nowNs');
    await this.until(`headset.nowNs >= ${from + seconds * 1e9}`);
  }

  click(id: string): Promise<void> {
    return this.evaluate(`document.getElementById(${JSON.stringify(id)}).click()`);
  }

  text(id: string): Promise<string> {
    return this.evaluate(`document.getElementById(${JSON.stringify(id)}).textContent.trim()`);
  }

  /** The stage switches of the page that are off. */
  off(): Promise<string[]> {
    return this.evaluate(
      `[...document.querySelectorAll('input[data-stage]')].filter((i) => !i.checked).map((i) => i.dataset.stage)`,
    );
  }

  async screenshot() {
    const { data } = await this.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
    return decodePng(Buffer.from(data, 'base64'));
  }
}

let server: Server;
let browser: Browser;
let tab: Tab;
let url: string;

beforeAll(async () => {
  // The site as `npm run build` makes it, in memory.
  const built = await build({
    configFile: here('../vite.config.ts'),
    logLevel: 'warn',
    build: { write: false },
  });
  const files = new Map<string, string | Uint8Array>();
  for (const result of Array.isArray(built) ? built : [built]) {
    if (!('output' in result)) continue;
    for (const file of result.output) {
      files.set(`/${file.fileName}`, file.type === 'chunk' ? file.code : file.source);
    }
  }
  server = createServer((request, response) => {
    let path = new URL(request.url ?? '/', 'http://localhost').pathname;
    if (path.endsWith('/')) path += 'index.html';
    const body = files.get(path);
    if (body === undefined) {
      // The browser asks for an icon by itself; the page has none to give.
      response.writeHead(path === '/favicon.ico' ? 204 : 404).end();
      return;
    }
    response.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream' });
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  browser = await launchChrome();
  // A small window: where the browser draws in software, every pixel costs.
  tab = await Tab.open(browser, 1000, 640);
});

afterAll(async () => {
  await browser?.close();
  server?.close();
});

describe('the explorer', () => {
  it.each(['mixed-reality', 'virtual-reality', 'glasses'])(
    'starts on the %s device, draws and reports no errors',
    async (device) => {
      await tab.goto(`${url}?device=${device}`);
      await tab.until('window.headset && headset.nowNs > 0');
      await tab.simulate(0.5);
      expect(await tab.evaluate('document.getElementById("device").value')).toBe(device);
      // Every part that this device has is switched on, and there are parts to switch.
      const switches = await tab.evaluate<number>(
        `document.querySelectorAll('input[data-stage]').length`,
      );
      expect(switches).toBeGreaterThanOrEqual(3);
      expect(await tab.off()).toEqual([]);
      // The wearer's view is a picture, not one flat colour.
      const picture = await tab.screenshot();
      const colours = new Set<number>();
      for (let y = 100; y < picture.height - 100; y += 9) {
        for (let x = 340; x < 640; x += 9) {
          const i = (y * picture.width + x) * 4;
          colours.add((picture.data[i] << 16) | (picture.data[i + 1] << 8) | picture.data[i + 2]);
        }
      }
      expect(colours.size).toBeGreaterThan(50);
      // The measurement beside the view is a number of arcminutes.
      expect(await tab.text('reg-value')).toMatch(/^\d+(\.\d+)?′$/);
      expect(tab.errors).toEqual([]);
    },
  );

  it('takes the tour: each step switches parts off, the error shows, and the end restores the page', async () => {
    await tab.goto(`${url}?device=mixed-reality&tour`);
    await tab.until('window.headset && !document.getElementById("tour").hidden');
    const count = async () => {
      const [, at, of] = /^(\d+) of (\d+)$/.exec(await tab.text('tour-count')) ?? [];
      return { at: Number(at), of: Number(of) };
    };
    const first = await count();
    expect(first).toEqual({ at: 1, of: 11 });
    expect(await tab.off()).toEqual([]);
    // The tour moves the wearer's head itself.
    expect(await tab.evaluate('document.getElementById("auto").getAttribute("aria-pressed")')).toBe(
      'false',
    );

    const titles = [await tab.text('tour-title')];
    const offAt = new Map<string, string[]>();
    const errorAt = new Map<string, number>();
    for (let step = 2; step <= first.of; step++) {
      await tab.click('tour-next');
      expect(await count()).toEqual({ at: step, of: first.of });
      const title = await tab.text('tour-title');
      titles.push(title);
      expect((await tab.text('tour-text')).length).toBeGreaterThan(40);
      offAt.set(title, await tab.off());
      if (title === 'Everything off' || title === 'And back on') {
        // The error over the last second, once the step has lasted longer than that.
        await tab.simulate(2.2);
        errorAt.set(title, await tab.evaluate<number>('headset.registration.meanArcmin'));
        expect(await tab.text('tour-meter-value')).toMatch(/\d/);
      }
    }
    expect(new Set(titles).size).toBe(first.of);
    expect(offAt.get('Without pose prediction')).toEqual(['prediction']);
    expect(offAt.get('Everything off')!.length).toBeGreaterThanOrEqual(5);
    expect(offAt.get('And back on')).toEqual([]);
    // With every part off, the virtual object is tens of arcminutes off its mark as the head
    // moves; with them on again, about a tenth of one.
    expect(errorAt.get('Everything off')).toBeGreaterThan(10);
    expect(errorAt.get('And back on')).toBeLessThan(3);
    // The last step says where to go next, and there is nothing after it.
    expect(await tab.evaluate('document.getElementById("tour-links").hidden')).toBe(false);

    // Back goes back; the end puts the page as it was.
    await tab.click('tour-back');
    expect((await count()).at).toBe(first.of - 1);
    await tab.click('tour-end');
    expect(await tab.evaluate('document.getElementById("tour").hidden')).toBe(true);
    expect(await tab.off()).toEqual([]);
    expect(await tab.evaluate('document.getElementById("auto").getAttribute("aria-pressed")')).toBe(
      'true',
    );
    expect(tab.errors).toEqual([]);
    // Several simulated seconds: minutes of real time where a slow machine draws in software.
  }, 300_000);

  it('gives a device without some parts a shorter tour', async () => {
    for (const device of ['virtual-reality', 'glasses']) {
      await tab.goto(`${url}?device=${device}&tour`);
      await tab.until('window.headset && !document.getElementById("tour").hidden');
      const [, , of] = /^(\d+) of (\d+)$/.exec(await tab.text('tour-count')) ?? [];
      expect(Number(of)).toBeGreaterThanOrEqual(5);
      expect(Number(of)).toBeLessThan(11);
      // Every step of it can be reached, and none switches off a part the device lacks.
      for (let step = 2; step <= Number(of); step++) await tab.click('tour-next');
      expect(await tab.text('tour-count')).toBe(`${of} of ${of}`);
      await tab.click('tour-end');
      expect(await tab.off()).toEqual([]);
      expect(tab.errors).toEqual([]);
    }
  });
});
