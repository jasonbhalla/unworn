/**
 * The tools: everything that can be done to a page with the simulated headset
 * in it, each with a name, a description and a schema for its arguments.
 *
 * The MCP server offers them to an agent as they are; the command-line tool
 * offers them as subcommands. They are the commands of `src/control` (look,
 * walk, point, click, wait, status…) and, around them, the ones that need the
 * browser: open a page, start its XR session, take a picture, record a video,
 * run a script, read the console.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { commands } from '../src/control/commands.js';
import { s, validate, type ObjectSchema, type Schema } from '../src/control/schema.js';
import {
  DEVICES,
  INPUTS,
  type AnimationRequest,
  type LogEntry,
  type OpenOptions,
  type Picture,
  type RecordedRun,
  type RecordingRequest,
  type ScreenshotRequest,
} from './page.js';

/** What a tool needs of an open page. `HeadsetPage` is the real one. */
export interface PageLike {
  command(name: string, params?: Record<string, unknown>): Promise<unknown>;
  enterXR(options?: {
    text?: string;
    selector?: string;
    mode?: 'immersive-vr' | 'immersive-ar';
    waitMs?: number;
  }): Promise<{ mode: string; clicked: string | null }>;
  exitXR(): Promise<void>;
  presenting(): Promise<boolean>;
  screenshot(request?: ScreenshotRequest): Promise<Picture>;
  startRecording(
    request?: RecordingRequest,
  ): Promise<{ width: number; height: number; fps: number; codec: string }>;
  stopRecording(options?: {
    stripFrames?: number;
    animation?: boolean | AnimationRequest;
  }): Promise<RecordedRun>;
  evaluate(expression: string): Promise<unknown>;
  logs(options?: { limit?: number; errorsOnly?: boolean }): LogEntry[];
  newErrors(): string[];
  url(): Promise<string>;
  close(): Promise<void>;
}

export interface ToolSpec {
  name: string;
  /** A few words, for lists. */
  title: string;
  description: string;
  inputSchema: ObjectSchema;
  /** True if the tool changes nothing. */
  readOnly: boolean;
  /** True if the tool reaches outside this machine's simulation (it loads a web page). */
  openWorld: boolean;
}

export interface ToolResult {
  /** Plain data, shown to the caller as JSON. */
  value: unknown;
  pictures?: Picture[];
}

/** The caller asked for something that cannot be done as asked: the message says what to change. */
export class ToolError extends Error {
  override name = 'ToolError';
}

const pageParam = s.string(
  'Which open page, by the id that "open" returned. Left out: the page opened last.',
);

function withPage(schema: ObjectSchema): ObjectSchema {
  return { ...schema, properties: { ...schema.properties, page: pageParam } };
}

function titleOf(name: string): string {
  const words = name.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const browserTools: ToolSpec[] = [
  {
    name: 'open',
    title: 'Open a page on the simulated headset',
    description:
      'Open a web page in a browser of its own (headless Chrome), with a simulated AR/VR headset as its WebXR device: navigator.xr works, on any machine, with no headset. Returns the id of the page. Next, start the page\'s XR session with "enter_xr" (or pass enter: true here), then drive the wearer with "look", "walk", "point", "click" and see the result with "screenshot" and "status". Simulated time moves only while a command runs, so the same commands give the same frames every time.',
    inputSchema: s.object(
      {
        url: s.string('The address of the page, such as http://localhost:5173/.'),
        device: s.choice(
          'The device to simulate: "mixed-reality" is a headset with video passthrough (immersive-ar and immersive-vr), "virtual-reality" a closed headset (immersive-vr only), "glasses" see-through glasses with a narrow field of view (immersive-ar only).',
          DEVICES,
          'mixed-reality',
        ),
        enter: s.boolean('Also start the XR session, as "enter_xr" does with no arguments.', {
          default: false,
        }),
        tracking: s.choice(
          '"stand-in": the page is given the exact pose of the head. "vio": the pose comes from the headset\'s own tracker, working from simulated cameras and an inertial sensor, with the small errors that brings.',
          ['stand-in', 'vio'],
          'stand-in',
        ),
        input: s.choice(
          'The kind of input the device has. "controllers": a controller in each hand. "hands": empty hands that the headset tracks; the page gets each as an input source that points a ray and selects by pinching, with its 25 joints if it asks for "hand-tracking". "gaze-pinch": the eyes aim and a pinch selects; the page gets an input source only while a pinch lasts ("transient-pointer"). "click" does the right thing on each. "set_input" changes it later.',
          INPUTS,
          'controllers',
        ),
        features: s.choice(
          'With tracking "vio", where the tracker gets the points it follows. "emulated": from a stand-in for its cameras, which projects points of the room. "images": its tracking cameras take pictures of the room and the tracker finds the points in them, as on a device; slower, and a run then repeats exactly on one machine but not from one graphics card to another.',
          ['emulated', 'images'],
          'emulated',
        ),
        clock: s.choice(
          '"manual": simulated time moves only while a command runs (reproducible). "realtime": it follows the clock, for watching with a window.',
          ['manual', 'realtime'],
          'manual',
        ),
        seed: s.integer('Seed for everything random in the simulation.', { default: 1 }),
        renderScale: s.number(
          "The size of the frames the page draws, as a fraction of the device's own (1280 x 1280 pixels an eye on the headsets). Where the browser draws in software, as on most CI machines, 0.5 makes the page's drawing about four times cheaper, for a coarser picture.",
          { minimum: 0.05, maximum: 1, default: 1 },
        ),
        depthTexture: s.choice(
          'For pages that read WebXR depth in a shader ("gpu-optimized"): what the depth texture holds. "depth-buffer": one array texture of depth-buffer values, which is what three.js reads. "raw": a texture of distances for each view, as the WebXR Depth Sensing Module describes it.',
          ['depth-buffer', 'raw'],
          'depth-buffer',
        ),
        pageTime: s.choice(
          'Which clock the page\'s own time follows. "simulated" (the default with the manual clock): performance.now() reads the headset\'s clock, and for as long as a session runs so do setTimeout, setInterval, Date.now() and new Date(), so that a timer in the app fires at its simulated instant, between the frames around it. "real" (the default with clock "realtime"): they stay the browser\'s own.',
          ['simulated', 'real'],
        ),
        width: s.integer('Width of the browser window in pixels.', {
          minimum: 320,
          maximum: 3840,
          default: 1280,
        }),
        height: s.integer('Height of the browser window in pixels.', {
          minimum: 240,
          maximum: 2160,
          default: 720,
        }),
        headed: s.boolean('Show the browser window, so that a person can watch.', {
          default: false,
        }),
        software: s.boolean(
          'Draw in software even if the machine has a graphics card: slower, and independent of the card and its driver. The default uses the graphics card if there is one that works, and software otherwise.',
          { default: false },
        ),
      },
      ['url'],
    ),
    readOnly: false,
    openWorld: true,
  },
  {
    name: 'close',
    title: 'Close a page',
    description: 'Close a page and its browser.',
    inputSchema: withPage(s.object({})),
    readOnly: false,
    openWorld: false,
  },
  {
    name: 'enter_xr',
    title: 'Start the XR session',
    description:
      'Start the page\'s XR session the way a person would: by clicking its "Enter VR" or "Start AR" button. The button is found by the names the common libraries give theirs and by its words; "text" or "selector" names another, and if none appears within a few seconds the answer lists the buttons on the page. Returns the mode of the session. If a session is already running, nothing is clicked.',
    inputSchema: withPage(
      s.object({
        text: s.string('The words on the button to click.'),
        selector: s.string('A CSS selector for the element to click.'),
        mode: s.choice('Which kind of session to look for a button for, on a page that has both.', [
          'immersive-vr',
          'immersive-ar',
        ]),
        waitMs: s.number(
          'How long to keep looking for the button, milliseconds: a page may make it a moment after it has loaded.',
          { minimum: 0, maximum: 60000, default: 5000 },
        ),
      }),
    ),
    readOnly: false,
    openWorld: false,
  },
  {
    name: 'exit_xr',
    title: 'End the XR session',
    description:
      'End the XR session from the device\'s side, as when the wearer takes the headset off. The page gets the session\'s "end" event.',
    inputSchema: withPage(s.object({})),
    readOnly: false,
    openWorld: false,
  },
  {
    name: 'screenshot',
    title: 'Take a picture',
    description:
      'A picture of the headset now. view "wearer" (the default) is what the wearer sees through the lens: the app\'s frame after the headset has reprojected it, laid it over the camera video and corrected it for the lens. A pixel of it can be given to "point" and "click" to aim a controller at what is seen there. "app" is the frame the page drew, untouched. "outside" is the simulated room from outside, with the wearer and the controllers in it: it shows where the wearer stands and which way they face and point, and nothing of what the page draws. "page" is the browser window.',
    inputSchema: withPage(
      s.object({
        view: s.choice('What to show.', ['wearer', 'app', 'outside', 'page'], 'wearer'),
        eye: s.choice('Which eye, for "wearer" and "app".', ['left', 'right', 'both'], 'left'),
        width: s.integer('Width of the picture in pixels.', {
          minimum: 64,
          maximum: 4096,
          default: 960,
        }),
        format: s.choice('The file format.', ['png', 'jpeg'], 'png'),
      }),
    ),
    readOnly: true,
    openWorld: false,
  },
  {
    name: 'record_start',
    title: 'Start recording a video',
    description:
      'Start recording a video of the headset: what the wearer sees (the default), the frame the page drew, or the room from outside. Frames are taken as simulated time passes, so the video plays at the headset\'s own speed however slowly this machine draws, and the time between tools is not in it. Use the tools that move the wearer, then "record_stop", which gives the video and a film strip of it.',
    inputSchema: withPage(
      s.object({
        view: s.choice('What to record.', ['wearer', 'app', 'outside'], 'wearer'),
        eye: s.choice('Which eye, for "wearer" and "app".', ['left', 'right', 'both'], 'left'),
        width: s.integer('Width of the video in pixels.', {
          minimum: 64,
          maximum: 1920,
          default: 640,
        }),
        fps: s.integer('Frames for each second of simulated time.', {
          minimum: 1,
          maximum: 120,
          default: 30,
        }),
      }),
    ),
    readOnly: false,
    openWorld: false,
  },
  {
    name: 'record_stop',
    title: 'Stop recording',
    description:
      'End the recording. Returns a film strip: one picture of frames spread evenly over the run, each marked with its time, which shows the whole run at a glance. With "out", the run is saved there: as a video if the path ends in .webm, or as an animated picture if it ends in .webp, which a README, an issue or a pull request shows moving where it shows a video file only as a link. The film strip is saved beside it as a PNG.',
    inputSchema: withPage(
      s.object({
        out: s.string(
          'Where to save the run: the path of a .webm file for a video, or of a .webp file for an animated picture. The film strip is saved beside it, with .png in place of the ending.',
        ),
        stripFrames: s.integer('How many frames the film strip shows.', {
          minimum: 1,
          maximum: 24,
          default: 8,
        }),
        animationFps: s.integer('For a .webp: frames for each second.', {
          minimum: 1,
          maximum: 30,
          default: 15,
        }),
        animationWidth: s.integer(
          "For a .webp: its width in pixels, no more than the recording's. Default: the recording's.",
          { minimum: 64, maximum: 1920 },
        ),
      }),
    ),
    readOnly: false,
    openWorld: false,
  },
  {
    name: 'evaluate',
    title: 'Run JavaScript in the page',
    description:
      "Run a JavaScript expression in the page and return its value, which must be plain data (JSON); a promise is waited for. For reading the app's own state, or for clicking something on the page. The headset is at window.unworn.",
    inputSchema: withPage(
      s.object({ expression: s.string('The JavaScript expression to evaluate.') }, ['expression']),
    ),
    readOnly: false,
    openWorld: false,
  },
  {
    name: 'console',
    title: "Read the page's console",
    description:
      'What the page wrote to its console, and its uncaught errors, newest last. Errors are also reported with the result of every other tool as they happen.',
    inputSchema: withPage(
      s.object({
        limit: s.integer('How many of the newest entries to return.', {
          minimum: 1,
          maximum: 500,
          default: 50,
        }),
        errorsOnly: s.boolean('Only errors and uncaught exceptions.', { default: false }),
      }),
    ),
    readOnly: true,
    openWorld: false,
  },
];

const commandTools: ToolSpec[] = commands.map((command) => ({
  name: command.name,
  title: titleOf(command.name),
  description: command.details ? `${command.summary} ${command.details}` : command.summary,
  inputSchema: withPage(command.params),
  readOnly: command.readOnly === true,
  openWorld: false,
}));

/** Every tool, in the order they are listed. */
export const toolSpecs: readonly ToolSpec[] = [
  ...browserTools.slice(0, 4),
  ...commandTools,
  ...browserTools.slice(4),
];

const specByName = new Map(toolSpecs.map((spec) => [spec.name, spec]));

/** A short guide for whoever is about to use the tools. */
export const GUIDE = [
  'Unworn is an AR/VR headset simulated in software. These tools open a web page in headless Chrome with that headset as its WebXR device, so a WebXR app can be run, driven and looked at with no hardware.',
  'A typical run: "open" the page, "enter_xr", then "look", "walk", "point", "click" as the wearer would, "screenshot" to see the result and "status" to read it as numbers, and "close" at the end.',
  'To aim a controller at something the wearer sees, give "point" or "click" a pixel of the "screenshot" of their view: no coordinates are needed.',
  'The device has controllers unless "open" is given input: "hands" (empty hands that the headset tracks, which point a ray and select by pinching) or "gaze-pinch" (the eyes aim and a pinch selects). "click", "press" and "release" act through whichever input the device has, so the same steps test a page with all three; "status" says which it is, and "set_input" changes it.',
  'Lengths are metres and angles are degrees. Points are given in the WebXR reference space the page draws in (usually "local-floor": the origin on the floor where the wearer stood when the session began, −Z the way they faced, +Y up, +X to the right) unless "space" says otherwise. These are the coordinates in which the page is given the head and the controllers; an app that moves its camera rig within its scene has other coordinates there.',
  'On a device that sees the room, "room" lists the surfaces of the simulated room, and "status" and the tools that move the head say what of it is in the middle of the wearer\'s view ("gaze"): hold what an AR app places against them.',
  'To see a motion and not only where it ended, record it: "record_start", the tools that move the wearer, then "record_stop", which returns a film strip (frames of the run side by side, each marked with its time) and saves the run where "out" says: a video (.webm), or an animated picture (.webp) that a pull request or a README shows moving.',
  'Simulated time moves only while a tool runs: a tool that moves the head or a hand returns when the motion is over, and "wait" lets time pass. The same tools in the same order give the same frames.',
].join('\n');

export interface ToolboxOptions {
  /** Open a page. The real one is `HeadsetPage.open`. */
  open(options: Omit<OpenOptions, 'bundle'>): Promise<PageLike>;
}

/** The open pages, and the tools run against them. */
export class Toolbox {
  private readonly pages = new Map<string, PageLike>();
  private latest: string | null = null;
  private count = 0;

  constructor(private readonly options: ToolboxOptions) {}

  get openPages(): number {
    return this.pages.size;
  }

  private page(id: unknown): { id: string; page: PageLike } {
    const wanted = (id as string | undefined) ?? this.latest;
    if (wanted === null) {
      throw new ToolError(
        'No page is open. Open one first with "open" and the address of the page.',
      );
    }
    const page = this.pages.get(wanted);
    if (!page) {
      const open = [...this.pages.keys()];
      throw new ToolError(
        `There is no open page "${wanted}".` +
          (open.length ? ` The open pages are: ${open.join(', ')}.` : ' No page is open.'),
      );
    }
    return { id: wanted, page };
  }

  /** Run a tool. Throws a `ToolError` if it cannot be done as asked. */
  async call(name: string, args: unknown = {}): Promise<ToolResult> {
    const spec = specByName.get(name);
    if (!spec) {
      throw new ToolError(
        `There is no tool "${name}". The tools are: ${toolSpecs.map((t) => t.name).join(', ')}.`,
      );
    }
    const problems = validate(spec.inputSchema as Schema, args ?? {});
    if (problems.length) throw new ToolError(`${name}: ${problems.join('; ')}.`);
    const a = (args ?? {}) as Record<string, any>;

    try {
      if (name === 'open') return await this.open(a);
      const { id, page } = this.page(a.page);
      const { page: _page, ...rest } = a;
      const result = await this.run(name, id, page, rest);
      if (name !== 'close') {
        const errors = page.newErrors();
        if (errors.length && typeof result.value === 'object' && result.value !== null) {
          result.value = { ...result.value, pageErrors: errors };
        }
      }
      return result;
    } catch (error) {
      if (error instanceof ToolError) throw error;
      // What the page or the browser said: for the caller to read, not a fault of this program.
      throw new ToolError(error instanceof Error ? error.message : String(error));
    }
  }

  private async open(a: Record<string, any>): Promise<ToolResult> {
    const page = await this.options.open({
      url: a.url,
      device: a.device,
      tracking: a.tracking,
      input: a.input,
      features: a.features,
      clock: a.clock,
      seed: a.seed,
      renderScale: a.renderScale,
      depthTexture: a.depthTexture,
      pageTime: a.pageTime,
      width: a.width,
      height: a.height,
      headless: a.headed !== true,
      software: a.software === true,
    });
    const id = `page-${++this.count}`;
    this.pages.set(id, page);
    this.latest = id;
    const value: Record<string, unknown> = { page: id, url: await page.url() };
    if (a.enter === true) {
      try {
        value.session = await page.enterXR();
      } catch (error) {
        // The page is open and stays open: say so, and why the session did not start.
        value.session = null;
        value.enterError = error instanceof Error ? error.message : String(error);
      }
    } else {
      value.next = 'Start the XR session with "enter_xr".';
    }
    const errors = page.newErrors();
    if (errors.length) value.pageErrors = errors;
    return { value };
  }

  private async run(
    name: string,
    id: string,
    page: PageLike,
    a: Record<string, any>,
  ): Promise<ToolResult> {
    switch (name) {
      case 'close': {
        this.pages.delete(id);
        if (this.latest === id) this.latest = [...this.pages.keys()].pop() ?? null;
        await page.close();
        return { value: { closed: id, openPages: [...this.pages.keys()] } };
      }
      case 'enter_xr':
        return { value: await page.enterXR(a) };
      case 'exit_xr':
        await page.exitXR();
        return { value: { presenting: await page.presenting() } };
      case 'screenshot': {
        const picture = await page.screenshot(a);
        return {
          value: {
            view: a.view ?? 'wearer',
            mimeType: picture.mimeType,
            bytes: picture.data.length,
            ...(picture.width && picture.height
              ? { width: picture.width, height: picture.height }
              : {}),
            ...(picture.note ? { note: picture.note } : {}),
          },
          pictures: [picture],
        };
      }
      case 'record_start':
        return { value: { recording: true, ...(await page.startRecording(a)) } };
      case 'record_stop': {
        const out = typeof a.out === 'string' && a.out ? resolve(a.out) : null;
        if (out && !/\.(webm|webp)$/i.test(out)) {
          throw new ToolError(
            '"out" must end in .webm (a video) or .webp (an animated picture). Nothing was stopped.',
          );
        }
        const run = await page.stopRecording({
          stripFrames: a.stripFrames,
          ...(out && /\.webp$/i.test(out)
            ? { animation: { fps: a.animationFps, width: a.animationWidth } }
            : {}),
        });
        const animation = run.animation;
        const saved: { file?: string; strip?: string } = {};
        if (out) {
          const strip = out.replace(/\.[A-Za-z0-9]+$/, '.png');
          mkdirSync(dirname(out), { recursive: true });
          writeFileSync(out, animation ? animation.data : run.video);
          writeFileSync(strip, run.strip);
          saved.file = out;
          saved.strip = strip;
        }
        return {
          value: {
            view: run.view,
            ...(animation
              ? {
                  mimeType: animation.mimeType,
                  width: animation.width,
                  height: animation.height,
                  frames: animation.frames,
                  framesPerSecond: animation.fps,
                  seconds: run.seconds,
                  bytes: animation.data.length,
                }
              : {
                  mimeType: run.mimeType,
                  codec: run.codec,
                  width: run.width,
                  height: run.height,
                  frames: run.frames,
                  seconds: run.seconds,
                  bytes: run.video.length,
                }),
            stripTimes: run.stripTimes,
            ...saved,
            ...(run.note || !saved.file
              ? {
                  note: [
                    run.note,
                    saved.file
                      ? ''
                      : 'The run was not saved: give "out" the path of a .webm file (a video) or a .webp file (an animated picture) to keep it.',
                  ]
                    .filter(Boolean)
                    .join(' '),
                }
              : {}),
          },
          pictures: [{ data: run.strip, mimeType: 'image/png' }],
        };
      }
      case 'evaluate':
        return { value: { value: (await page.evaluate(a.expression)) ?? null } };
      case 'console':
        return { value: { entries: page.logs(a) } };
      default:
        return { value: await page.command(name, a) };
    }
  }

  /** Close every page. */
  async closeAll(): Promise<void> {
    const pages = [...this.pages.values()];
    this.pages.clear();
    this.latest = null;
    await Promise.all(pages.map((page) => page.close().catch(() => undefined)));
  }
}
