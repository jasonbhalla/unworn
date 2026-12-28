/**
 * Unworn for Node: open a WebXR page on the simulated headset from a test or a script, with no
 * headset and no changes to the page. This is what `import … from 'unworn'` gives.
 *
 *     import { HeadsetPage } from 'unworn';
 *
 *     const page = await HeadsetPage.open({ url: 'http://localhost:5173/' });
 *     await page.enterXR();                              // clicks the page's own XR button
 *     await page.command('look', { yaw: 30 });           // the wearer turns their head
 *     const shot = await page.screenshot();              // what they see: { data, width, height }
 *     await page.command('click', { pixel: [480, 520] }); // the trigger, on what is seen there
 *     const status = await page.command('status');       // head, hands, session, timing
 *     await page.close();
 *
 * It needs Chrome, Chromium or Edge on the machine and downloads nothing. The commands are those
 * of the `unworn` command-line tool: `commands` lists them with the JSON Schema of their
 * arguments, and docs/driving.md describes them.
 */

import { commands as definitions, status } from '../src/control/commands.js';

export { DEVICES, INPUTS, HeadsetPage, PageError } from './page.js';
export { attach, AttachedHeadset } from './attach.js';
export type { AttachOptions, DriverPage } from './attach.js';
export { HeadsetControls } from './controls.js';
export { readPixels } from './pixels.js';
export type { Found, Pixels } from './pixels.js';
export type {
  AnimationRequest,
  LogEntry,
  OpenOptions,
  Picture,
  RecordedRun,
  RecordingRequest,
  ScreenshotRequest,
} from './page.js';
export type { LaunchOptions } from './chrome.js';
export { toolSpecs as tools } from './tools.js';
export type { ToolSpec } from './tools.js';

/** What the `status` command returns. */
export type Status = ReturnType<typeof status>;

/** A command as a script is told about it: its name, what it does and the schema of its arguments. */
export interface CommandDescription {
  name: string;
  summary: string;
  details?: string;
  /** JSON Schema of the arguments. */
  params: object;
  readOnly: boolean;
}

/** Every command that drives the wearer and the headset, as `HeadsetPage.command()` takes them. */
export const commands: readonly CommandDescription[] = definitions.map((command) => ({
  name: command.name,
  summary: command.summary,
  ...(command.details ? { details: command.details } : {}),
  params: command.params,
  readOnly: command.readOnly === true,
}));

declare const __UNWORN_VERSION__: string | undefined;
/** The version of this package. */
export const version: string =
  typeof __UNWORN_VERSION__ === 'string' ? __UNWORN_VERSION__ : '0.0.0-dev';
