/**
 * Recording a run as a video, in the page.
 *
 * Each frame is taken from a canvas with the simulated time it belongs to, and compressed by the
 * browser's own video encoder (WebCodecs) to VP9, or VP8 where VP9 cannot be encoded. Because the
 * frames carry simulated time, the video plays at the speed of the simulated headset however
 * slowly the machine drew them: a run on a machine that draws in software still gives a smooth
 * video in real time.
 *
 * Beside the video it keeps small copies of frames spread evenly over the run, and at the end
 * lays some of them out in one picture, each marked with its time: a film strip. A program that
 * reads pictures and not videos (a coding agent, a test report) sees the run in it at a glance.
 *
 * The same run can be had as an animated picture (WebP), which a README, an issue or a pull
 * request shows moving where it shows a video file only as a link. The video is played back
 * through the browser's decoder, and some of its frames, each compressed as a picture by the
 * browser, go into an animation.
 */

import { realClearTimeout, realSetTimeout } from './real-timers.js';
import { writeAnimatedWebp, type WebpFrame } from './webp.js';
import { writeWebm, type WebmFrame } from './webm.js';

export interface AnimationOptions {
  /** Frames for each second: no more than the recording has. Default 15. */
  fps?: number;
  /** Width in pixels: no more than the recording's. Default: the recording's. */
  width?: number;
  /** How hard the pictures are compressed, from 0 (small) to 1 (fine). Default 0.75. */
  quality?: number;
  /** How long the last frame stays before the animation starts again, milliseconds. Default 1000. */
  holdMs?: number;
}

/** A run as an animated picture. */
export interface Animation {
  /** The bytes of the file (animated WebP). */
  data: Uint8Array;
  width: number;
  height: number;
  frames: number;
  fps: number;
}

export interface RecorderOptions {
  /** Frames per second of simulated time. */
  fps: number;
  /** Bits per second. Default: 0.1 bit for every pixel of every frame, at least 250 000. */
  bitrate?: number;
}

export interface RecorderResult {
  /** The bytes of the video file (WebM). */
  video: Uint8Array;
  codec: 'vp9' | 'vp8';
  width: number;
  height: number;
  /** How many frames the video has, and how long it plays, in seconds. */
  frames: number;
  seconds: number;
  /** The film strip: a PNG as a data URL, and the time of each of its frames, seconds. */
  strip: string;
  stripTimes: number[];
  /** The run as an animated picture, if one was asked for. */
  animation?: Animation;
}

/** How many small copies are kept for the film strip. */
const KEPT = 48;
/** The width of one frame of the film strip, pixels. */
const STRIP_FRAME_WIDTH = 320;
/** A key frame at least this often, so that a player can jump into the video. */
const KEY_FRAME_EVERY_US = 2_000_000;

interface Small {
  timeUs: number;
  canvas: HTMLCanvasElement;
}

function copySmall(source: HTMLCanvasElement, into?: HTMLCanvasElement): HTMLCanvasElement {
  const canvas = into ?? document.createElement('canvas');
  const width = Math.min(STRIP_FRAME_WIDTH, source.width);
  const height = Math.max(1, Math.round((source.height * width) / source.width));
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  canvas.getContext('2d')!.drawImage(source, 0, 0, width, height);
  return canvas;
}

export class Recorder {
  /** Frames taken so far. */
  frames = 0;
  /** The time of the newest frame, microseconds; −1 before the first. */
  lastUs = -1;

  private readonly chunks: WebmFrame[] = [];
  private failure: Error | null = null;
  private lastKeyUs = -Infinity;
  /** Small copies for the film strip: every `stride`th frame, and the newest. */
  private readonly kept: Small[] = [];
  private stride = 1;
  private newest: Small | null = null;

  private constructor(
    private readonly encoder: VideoEncoder,
    /** The codec as the browser's encoder and decoder name it. */
    private readonly codecName: string,
    readonly codec: 'vp9' | 'vp8',
    readonly width: number,
    readonly height: number,
    readonly fps: number,
  ) {}

  /** True where the browser gives pages a video encoder. It does so only in a secure context. */
  static get available(): boolean {
    return typeof VideoEncoder === 'function' && typeof VideoFrame === 'function';
  }

  /** A recorder for frames of this size. The size must be even both ways. */
  static async create(width: number, height: number, options: RecorderOptions): Promise<Recorder> {
    if (!Recorder.available) {
      throw new Error(
        "Recording needs the browser's video encoder (WebCodecs), which pages have only in a secure context: over https, or on localhost.",
      );
    }
    const bitrate =
      options.bitrate ?? Math.max(250_000, Math.round(width * height * options.fps * 0.1));
    for (const [codec, name] of [
      ['vp09.00.10.08', 'vp9'],
      ['vp8', 'vp8'],
    ] as const) {
      const config: VideoEncoderConfig = {
        codec,
        width,
        height,
        bitrate,
        framerate: options.fps,
        latencyMode: 'quality',
      };
      let supported = false;
      try {
        supported = (await VideoEncoder.isConfigSupported(config)).supported === true;
      } catch {
        // Not a configuration this browser knows.
      }
      if (!supported) continue;
      // The encoder answers later, on tasks of its own: it is given its recorder when there is one.
      let recorder: Recorder | null = null;
      const encoder = new VideoEncoder({
        output: (chunk) => recorder?.take(chunk),
        error: (error) => recorder?.fail(error),
      });
      encoder.configure(config);
      recorder = new Recorder(encoder, codec, name, width, height, options.fps);
      return recorder;
    }
    throw new Error('This browser can encode neither VP9 nor VP8 video.');
  }

  private take(chunk: EncodedVideoChunk): void {
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    this.chunks.push({ data, timestampUs: chunk.timestamp, key: chunk.type === 'key' });
  }

  private fail(error: unknown): void {
    this.failure ??= error instanceof Error ? error : new Error(String(error));
  }

  /** How many frames the encoder has still to compress. */
  get backlog(): number {
    return this.encoder.state === 'configured' ? this.encoder.encodeQueueSize : 0;
  }

  /** Wait until the encoder has caught up: it works on tasks of its own. */
  async caughtUp(): Promise<void> {
    while (this.backlog > 2 && !this.failure) {
      await new Promise<void>((resolve) => {
        const done = () => {
          this.encoder.removeEventListener('dequeue', done);
          realClearTimeout(timer);
          resolve();
        };
        const timer = realSetTimeout(done, 100);
        this.encoder.addEventListener('dequeue', done);
      });
    }
  }

  /**
   * Take the picture that is on the canvas now as the frame shown at `timeUs` (microseconds
   * from the start of the recording; later than the frame before).
   */
  add(canvas: HTMLCanvasElement, timeUs: number): void {
    if (this.failure) throw this.failure;
    if (canvas.width !== this.width || canvas.height !== this.height)
      throw new Error('The picture changed size during the recording.');
    if (timeUs <= this.lastUs) return;
    const frame = new VideoFrame(canvas, { timestamp: timeUs, alpha: 'discard' });
    const keyFrame = timeUs - this.lastKeyUs >= KEY_FRAME_EVERY_US;
    if (keyFrame) this.lastKeyUs = timeUs;
    try {
      this.encoder.encode(frame, { keyFrame });
    } finally {
      frame.close();
    }

    // The film strip's copies: when there are too many, every other one goes, and from then on
    // only every other frame is kept, so that they stay evenly spread over the whole run.
    if (this.frames % this.stride === 0) {
      this.kept.push({ timeUs, canvas: copySmall(canvas) });
      if (this.kept.length > KEPT) {
        for (let i = this.kept.length - 1; i >= 0; i--) if (i % 2 === 1) this.kept.splice(i, 1);
        this.stride *= 2;
      }
    }
    this.newest = { timeUs, canvas: copySmall(canvas, this.newest?.canvas) };
    this.frames++;
    this.lastUs = timeUs;
  }

  /** Stop without a result, and give the encoder back. */
  cancel(): void {
    if (this.encoder.state !== 'closed') this.encoder.close();
  }

  /**
   * Finish the video: `stripFrames` frames of the run go into the film strip. With `animation`,
   * the run is also given as an animated picture.
   */
  async finish(stripFrames = 8, animation?: AnimationOptions): Promise<RecorderResult> {
    if (this.frames === 0) throw new Error('The recording has no frames.');
    try {
      await this.encoder.flush();
    } finally {
      this.cancel();
    }
    if (this.failure) throw this.failure;
    this.chunks.sort((a, b) => a.timestampUs - b.timestampUs);
    const durationUs = this.lastUs + 1e6 / this.fps;
    const video = writeWebm({
      codec: this.codec === 'vp9' ? 'V_VP9' : 'V_VP8',
      width: this.width,
      height: this.height,
      frames: this.chunks,
      durationUs,
    });
    const { strip, times } = this.filmStrip(stripFrames);
    const animated = animation ? await this.animate(animation) : undefined;
    return {
      video,
      codec: this.codec,
      width: this.width,
      height: this.height,
      frames: this.frames,
      seconds: durationUs / 1e6,
      strip,
      stripTimes: times,
      ...(animated ? { animation: animated } : {}),
    };
  }

  /**
   * The finished video as an animated picture: it is played back through the browser's decoder,
   * and every frame that is kept is drawn, compressed as a WebP picture by the browser, and put
   * into an animated WebP with the time until the next.
   */
  private async animate(options: AnimationOptions): Promise<Animation> {
    if (typeof VideoDecoder !== 'function')
      throw new Error("An animation needs the browser's video decoder (WebCodecs).");
    const fps = Math.min(this.fps, Math.max(1, options.fps ?? 15));
    const every = Math.max(1, Math.round(this.fps / fps));
    const quality = Math.min(1, Math.max(0, options.quality ?? 0.75));
    const width = Math.round(Math.min(this.width, Math.max(16, options.width ?? this.width)));
    const height = Math.max(1, Math.round((this.height * width) / this.width));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: false })!;
    ctx.imageSmoothingQuality = 'high';

    const last = this.chunks.length - 1;
    const pictures: { timeUs: number; data: Uint8Array }[] = [];
    let index = 0;
    let failure: Error | null = null;
    const decoder = new VideoDecoder({
      output: (frame) => {
        try {
          // Frames come out in the order they went in.
          const keep = index % every === 0 || index === last;
          index++;
          if (!keep || failure) return;
          ctx.drawImage(frame, 0, 0, width, height);
          const url = canvas.toDataURL('image/webp', quality);
          if (!url.startsWith('data:image/webp'))
            throw new Error('This browser cannot write WebP pictures.');
          const text = atob(url.slice(url.indexOf(',') + 1));
          const data = new Uint8Array(text.length);
          for (let i = 0; i < text.length; i++) data[i] = text.charCodeAt(i);
          pictures.push({ timeUs: frame.timestamp, data });
        } catch (error) {
          failure ??= error instanceof Error ? error : new Error(String(error));
        } finally {
          frame.close();
        }
      },
      error: (error) => {
        failure ??= error;
      },
    });
    try {
      decoder.configure({
        codec: this.codecName,
        codedWidth: this.width,
        codedHeight: this.height,
      });
      for (const chunk of this.chunks) {
        decoder.decode(
          new EncodedVideoChunk({
            type: chunk.key ? 'key' : 'delta',
            timestamp: chunk.timestampUs,
            data: chunk.data,
          }),
        );
      }
      await decoder.flush();
    } finally {
      if (decoder.state !== 'closed') decoder.close();
    }
    if (failure) throw failure;
    if (pictures.length === 0) throw new Error('The video gave no frames for an animation.');

    const hold = Math.max(0, options.holdMs ?? 1000);
    const frames: WebpFrame[] = pictures.map((picture, i) => ({
      data: picture.data,
      durationMs:
        i + 1 < pictures.length
          ? (pictures[i + 1].timeUs - picture.timeUs) / 1000
          : Math.max(hold, 1000 / this.fps),
    }));
    return {
      data: writeAnimatedWebp({ width, height, frames }),
      width,
      height,
      frames: frames.length,
      fps: this.fps / every,
    };
  }

  /** Frames spread evenly over the run, side by side in rows, each marked with its time. */
  private filmStrip(count: number): { strip: string; times: number[] } {
    const have = [...this.kept];
    if (this.newest && this.newest.timeUs > (have[have.length - 1]?.timeUs ?? -1))
      have.push(this.newest);
    const wanted = Math.max(1, Math.min(Math.round(count), 24, have.length));
    const first = have[0].timeUs;
    const span = have[have.length - 1].timeUs - first;
    const chosen: Small[] = [];
    for (let i = 0; i < wanted; i++) {
      const at = wanted === 1 ? first : first + (span * i) / (wanted - 1);
      let best = have[0];
      for (const small of have)
        if (Math.abs(small.timeUs - at) < Math.abs(best.timeUs - at)) best = small;
      if (!chosen.includes(best)) chosen.push(best);
    }

    // Rows of at most four, as even as they can be.
    const rows = Math.ceil(chosen.length / 4);
    const columns = Math.ceil(chosen.length / rows);
    const { width, height } = chosen[0].canvas;
    const gap = 4;
    const sheet = document.createElement('canvas');
    sheet.width = columns * width + (columns - 1) * gap;
    sheet.height = rows * height + (rows - 1) * gap;
    const ctx = sheet.getContext('2d')!;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, sheet.width, sheet.height);
    ctx.font = '600 15px system-ui, -apple-system, "Segoe UI", sans-serif';
    ctx.textBaseline = 'middle';
    chosen.forEach((small, i) => {
      const x = (i % columns) * (width + gap);
      const y = Math.floor(i / columns) * (height + gap);
      ctx.drawImage(small.canvas, x, y);
      const label = `${(small.timeUs / 1e6).toFixed(2)} s`;
      const wide = ctx.measureText(label).width + 12;
      ctx.fillStyle = 'rgba(0, 0, 0, 0.7)';
      ctx.fillRect(x + 6, y + 6, wide, 22);
      ctx.fillStyle = '#fff';
      ctx.fillText(label, x + 12, y + 18);
    });
    return {
      strip: sheet.toDataURL('image/png'),
      times: chosen.map((small) => Math.round(small.timeUs / 1e4) / 100),
    };
  }
}
