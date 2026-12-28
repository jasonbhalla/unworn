/**
 * Find a Chrome (or Chromium, or Edge) on this machine and start it.
 *
 * Nothing is downloaded: the browser must be there already. One that a test
 * tool installed (Playwright, Puppeteer) is found too.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { Cdp } from './cdp.js';

type Env = Record<string, string | undefined>;

/** Folders under `root` whose names start with `prefix`, newest name first. */
function versions(root: string, prefix: string, join: typeof posix.join): string[] {
  try {
    return readdirSync(root)
      .filter((name) => name.startsWith(prefix))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map((name) => join(root, name));
  } catch {
    return [];
  }
}

/** Every place a browser might be, most wanted first. */
export function chromeCandidates(
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string[] {
  // Paths are written the way of the system that is asked about, which a test may name.
  const { join, delimiter } = platform === 'win32' ? win32 : posix;
  const found: string[] = [];
  for (const name of ['UNWORN_CHROME', 'CHROME_PATH', 'CHROME_BIN', 'PUPPETEER_EXECUTABLE_PATH']) {
    if (env[name]) found.push(env[name]);
  }

  // Where the test tools keep the browsers they download.
  const playwright =
    env.PLAYWRIGHT_BROWSERS_PATH && env.PLAYWRIGHT_BROWSERS_PATH !== '0'
      ? env.PLAYWRIGHT_BROWSERS_PATH
      : platform === 'darwin'
        ? join(home, 'Library/Caches/ms-playwright')
        : platform === 'win32'
          ? join(env.LOCALAPPDATA ?? join(home, 'AppData/Local'), 'ms-playwright')
          : join(env.XDG_CACHE_HOME ?? join(home, '.cache'), 'ms-playwright');
  const puppeteer = join(env.PUPPETEER_CACHE_DIR ?? join(home, '.cache/puppeteer'), 'chrome');
  const testTools: string[] = [];

  if (platform === 'darwin') {
    for (const base of ['/Applications', join(home, 'Applications')]) {
      found.push(
        join(base, 'Google Chrome.app/Contents/MacOS/Google Chrome'),
        join(base, 'Chromium.app/Contents/MacOS/Chromium'),
        join(base, 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
        join(base, 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge'),
        join(base, 'Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary'),
      );
    }
    for (const dir of versions(playwright, 'chromium-', join)) {
      for (const arch of ['chrome-mac-arm64', 'chrome-mac', 'chrome-mac-x64']) {
        testTools.push(
          join(dir, arch, 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
          join(dir, arch, 'Chromium.app/Contents/MacOS/Chromium'),
        );
      }
    }
    for (const dir of versions(puppeteer, 'mac', join)) {
      for (const arch of ['chrome-mac-arm64', 'chrome-mac-x64']) {
        testTools.push(
          join(dir, arch, 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
        );
      }
    }
  } else if (platform === 'win32') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(
      (root): root is string => Boolean(root),
    );
    for (const root of roots) {
      found.push(
        join(root, 'Google/Chrome/Application/chrome.exe'),
        join(root, 'Chromium/Application/chrome.exe'),
        join(root, 'Microsoft/Edge/Application/msedge.exe'),
      );
    }
    for (const dir of versions(playwright, 'chromium-', join)) {
      testTools.push(join(dir, 'chrome-win/chrome.exe'), join(dir, 'chrome-win64/chrome.exe'));
    }
    for (const dir of versions(puppeteer, 'win', join)) {
      testTools.push(join(dir, 'chrome-win64/chrome.exe'), join(dir, 'chrome-win32/chrome.exe'));
    }
  } else {
    const names = [
      'google-chrome',
      'google-chrome-stable',
      'chromium',
      'chromium-browser',
      'microsoft-edge',
      'google-chrome-beta',
    ];
    const folders = (env.PATH ?? '').split(delimiter).filter(Boolean);
    for (const name of names) for (const folder of folders) found.push(join(folder, name));
    found.push('/opt/google/chrome/chrome', '/snap/bin/chromium');
    for (const dir of versions(playwright, 'chromium-', join)) {
      testTools.push(join(dir, 'chrome-linux/chrome'), join(dir, 'chrome-linux64/chrome'));
    }
    for (const dir of versions(puppeteer, 'linux', join)) {
      testTools.push(join(dir, 'chrome-linux64/chrome'), join(dir, 'chrome-linux/chrome'));
    }
  }
  return [...found, ...testTools];
}

/** The path of a browser that is installed, or null. */
export function findChrome(env: Env = process.env): string | null {
  return chromeCandidates(env).find((path) => existsSync(path)) ?? null;
}

export const NO_CHROME_MESSAGE =
  'No Chrome, Chromium or Edge was found on this machine. Install Google Chrome, or set the ' +
  'environment variable CHROME_PATH to the browser to use (a Chromium that Playwright or ' +
  'Puppeteer installed is found by itself).';

export interface LaunchOptions {
  /** The browser to start. Found by `findChrome` if not given. */
  executablePath?: string;
  /** Without a window (the default), or with one that a person can watch. */
  headless?: boolean;
  /**
   * Draw in software even where the machine has a graphics card: slower, and
   * independent of the card and its driver. The default uses the graphics
   * card if there is one that works, and software otherwise (continuous
   * integration, containers).
   */
  software?: boolean;
  width?: number;
  height?: number;
  /** More command-line switches for the browser. */
  args?: string[];
}

export interface Browser {
  cdp: Cdp;
  process: ChildProcess;
  executablePath: string;
  /** Close the browser and remove its temporary profile. */
  close(): Promise<void>;
}

/** More switches for the browser, from the environment variable UNWORN_CHROME_ARGS. */
function extraArguments(env: Env = process.env): string[] {
  return (env.UNWORN_CHROME_ARGS ?? '').split(/\s+/).filter(Boolean);
}

/** What to add to the browser's own words when it would not start. */
function startHint(stderr: string): string {
  if (/sandbox/i.test(stderr))
    return (
      '\nThe browser could not set up its sandbox. On Linux this usually means that the system ' +
      'does not let this browser create user namespaces: use the Chrome installed by the ' +
      "system's package, or, in a container that you trust, set UNWORN_CHROME_ARGS=--no-sandbox."
    );
  return '';
}

/** The switches the browser is started with. */
export function chromeArguments(options: LaunchOptions, profileDir: string): string[] {
  const args = [
    '--remote-debugging-pipe',
    `--user-data-dir=${profileDir}`,
    `--window-size=${options.width ?? 1280},${options.height ?? 720}`,
    '--no-first-run',
    '--no-default-browser-check',
    // A fresh profile that stays quiet: nothing synced, updated or reported.
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-extensions',
    '--disable-sync',
    '--metrics-recording-only',
    '--password-store=basic',
    '--use-mock-keychain',
    // A page that is not looked at still gets its turn.
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--mute-audio',
    '--hide-scrollbars',
    // WebGL even where the graphics card is on the browser's blocklist.
    '--ignore-gpu-blocklist',
  ];
  if (options.headless !== false) args.push('--headless=new');
  // WebGL in software where there is no graphics card that works, or when asked for.
  args.push('--enable-unsafe-swiftshader');
  if (options.software) args.push('--use-angle=swiftshader');
  // Chrome will not run as root with its sandbox, as in many containers.
  if (process.platform === 'linux' && process.getuid?.() === 0) args.push('--no-sandbox');
  args.push(...(options.args ?? []), ...extraArguments(), 'about:blank');
  return args;
}

/** Start a browser with a fresh temporary profile, connected by its debugging pipe. */
export async function launchChrome(options: LaunchOptions = {}): Promise<Browser> {
  const executablePath = options.executablePath ?? findChrome();
  if (!executablePath) throw new Error(NO_CHROME_MESSAGE);
  if (!existsSync(executablePath)) throw new Error(`There is no browser at ${executablePath}.`);

  const profileDir = await mkdtemp(join(tmpdir(), 'unworn-chrome-'));
  const child = spawn(executablePath, chromeArguments(options, profileDir), {
    stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-4000);
  });
  const cdp = new Cdp(child.stdio[3] as Writable, child.stdio[4] as Readable);

  let closing: Promise<void> | null = null;
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    // A browser that could not be started never exits.
    child.once('error', () => resolve());
  });
  const killOnExit = () => child.kill();
  process.once('exit', killOnExit);
  const close = (): Promise<void> => {
    closing ??= (async () => {
      process.removeListener('exit', killOnExit);
      if (child.exitCode === null && !cdp.closed) cdp.send('Browser.close').catch(() => undefined);
      const timer = setTimeout(() => child.kill(), 3000);
      await exited;
      clearTimeout(timer);
      cdp.close();
      // The browser's helpers may hold files for a moment after it has gone.
      await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(
        () => undefined,
      );
    })();
    return closing;
  };

  try {
    // The first answer shows that the browser is up and listening.
    await Promise.race([
      cdp.send('Browser.getVersion'),
      new Promise((_, reject) => {
        child.once('error', reject);
        child.once('exit', (code) =>
          reject(
            new Error(
              `The browser stopped while starting (exit code ${code}).\n${stderr}${startHint(stderr)}`,
            ),
          ),
        );
        setTimeout(
          () => reject(new Error('The browser did not answer within 30 s.')),
          30_000,
        ).unref();
      }),
    ]);
  } catch (error) {
    await close();
    throw error;
  }
  return { cdp, process: child, executablePath, close };
}
