import { describe, expect, it } from 'vitest';
import { chromeArguments, chromeCandidates } from './chrome.js';

describe('chromeCandidates', () => {
  it('puts a browser named by the environment first', () => {
    const list = chromeCandidates({ CHROME_PATH: '/opt/my/chrome' }, 'linux', '/home/u');
    expect(list[0]).toBe('/opt/my/chrome');
  });

  it('looks on the PATH on Linux', () => {
    const list = chromeCandidates({ PATH: '/usr/bin:/usr/local/bin' }, 'linux', '/home/u');
    expect(list).toContain('/usr/bin/google-chrome');
    expect(list).toContain('/usr/local/bin/chromium');
  });

  it('looks in the application folders on macOS', () => {
    const list = chromeCandidates({}, 'darwin', '/home/u');
    expect(list).toContain('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    expect(list).toContain('/home/u/Applications/Chromium.app/Contents/MacOS/Chromium');
  });

  it('looks under Program Files on Windows', () => {
    const list = chromeCandidates({ PROGRAMFILES: 'C:\\Program Files' }, 'win32', 'C:\\Users\\u');
    expect(list).toContain('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
    expect(list.some((path) => path.endsWith('msedge.exe'))).toBe(true);
  });

  it('writes paths the way of the system it is asked about, whichever system it runs on', () => {
    const windows = chromeCandidates(
      { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
      'win32',
      'C:\\Users\\u',
    );
    expect(windows.every((path) => !path.includes('/'))).toBe(true);
    const linux = chromeCandidates({ PATH: '/usr/bin:/snap/bin' }, 'linux', '/home/u');
    expect(linux.every((path) => !path.includes('\\'))).toBe(true);
    expect(linux).toContain('/snap/bin/chromium-browser');
  });
});

describe('chromeArguments', () => {
  it('uses the debugging pipe, never a port', () => {
    const args = chromeArguments({}, '/tmp/profile');
    expect(args).toContain('--remote-debugging-pipe');
    expect(args.some((arg) => arg.startsWith('--remote-debugging-port'))).toBe(false);
    expect(args).toContain('--user-data-dir=/tmp/profile');
    expect(args.at(-1)).toBe('about:blank');
  });

  it('has no window unless told otherwise', () => {
    expect(chromeArguments({}, '/tmp/p')).toContain('--headless=new');
    const shown = chromeArguments({ headless: false, width: 800, height: 600 }, '/tmp/p');
    expect(shown).not.toContain('--headless=new');
    expect(shown).toContain('--window-size=800,600');
  });

  it('draws in software only where it must, or when told to', () => {
    const usual = chromeArguments({}, '/tmp/p');
    expect(usual).toContain('--enable-unsafe-swiftshader');
    expect(usual).not.toContain('--use-angle=swiftshader');
    expect(chromeArguments({ software: true }, '/tmp/p')).toContain('--use-angle=swiftshader');
  });
});
