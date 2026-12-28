/**
 * What can be done with a page that has the simulated headset in it, however
 * the page is reached: run the commands that drive the wearer, start and end
 * the XR session, take pictures, record a run.
 *
 * `HeadsetPage` (cli/page.ts) reaches its page through a browser it starts
 * itself; `attach()` (cli/attach.ts) through a page that Playwright or
 * Puppeteer already drives. Both are this class with three things filled in:
 * how to run a script in the page, how to click at a point of it, and how to
 * take a picture of the window.
 */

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

export class PageError extends Error {
  override name = 'PageError';
}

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

export abstract class HeadsetControls {
  /**
   * Run JavaScript in the page and return its value, which must be plain data
   * (JSON). A promise is waited for.
   */
  abstract evaluate(expression: string, timeoutMs?: number): Promise<unknown>;

  /** A real click at a point of the page, in CSS pixels: one the page counts as the person's own. */
  protected abstract click(x: number, y: number): Promise<void>;

  /** A picture of the browser window as it is. */
  protected abstract pagePicture(format: 'png' | 'jpeg'): Promise<Picture>;

  /** Errors of the page that nobody has been told of yet, where they are kept. */
  protected pageErrors(): string[] {
    return [];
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
      await this.click(target.x, target.y);

      const deadline = Date.now() + 10_000;
      while (!(await this.presenting())) {
        if (Date.now() > deadline) {
          const errors = this.pageErrors();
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
    if (request.view === 'page') return this.pagePicture(format);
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
}
