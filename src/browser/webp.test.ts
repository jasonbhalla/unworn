import { describe, expect, it } from 'vitest';
import { writeAnimatedWebp } from './webp.js';

const text = (bytes: Uint8Array, at: number) =>
  String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
const u24 = (bytes: Uint8Array, at: number) =>
  bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16);
const u32 = (bytes: Uint8Array, at: number) => (u24(bytes, at) | (bytes[at + 3] << 24)) >>> 0;

function riff(chunks: [string, number[]][]): Uint8Array {
  const body: number[] = [];
  for (const [name, payload] of chunks) {
    body.push(...[...name].map((c) => c.charCodeAt(0)));
    body.push(payload.length & 0xff, (payload.length >> 8) & 0xff, 0, 0);
    body.push(...payload);
    if (payload.length & 1) body.push(0);
  }
  const size = 4 + body.length;
  return Uint8Array.from([
    0x52, 0x49, 0x46, 0x46,
    size & 0xff, (size >> 8) & 0xff, 0, 0,
    0x57, 0x45, 0x42, 0x50,
    ...body,
  ]); // prettier-ignore
}

/** The start of lossy data for a picture of this size, with `extra` bytes after its header. */
function lossy(width: number, height: number, extra: number[] = []): number[] {
  return [0x10, 0x02, 0x00, 0x9d, 0x01, 0x2a, width & 0xff, width >> 8, height & 0xff, height >> 8, ...extra]; // prettier-ignore
}

/** The start of lossless data for a picture of this size. */
function lossless(width: number, height: number, alpha: boolean): number[] {
  const bits = ((width - 1) | ((height - 1) << 14) | ((alpha ? 1 : 0) << 28)) >>> 0;
  return [0x2f, bits & 0xff, (bits >> 8) & 0xff, (bits >> 16) & 0xff, (bits >>> 24) & 0xff, 0x00];
}

/** A simple WebP file, as a canvas writes an opaque picture. */
const simple = (width: number, height: number, extra: number[] = []) =>
  riff([['VP8 ', lossy(width, height, extra)]]);

interface Read {
  name: string;
  at: number;
  length: number;
}

/** The chunks of a file, by walking it as a reader does. */
function chunks(file: Uint8Array): Read[] {
  expect(text(file, 0)).toBe('RIFF');
  expect(u32(file, 4)).toBe(file.length - 8);
  expect(text(file, 8)).toBe('WEBP');
  const found: Read[] = [];
  let at = 12;
  while (at < file.length) {
    const length = u32(file, at + 4);
    found.push({ name: text(file, at), at: at + 8, length });
    at += 8 + length + (length & 1);
  }
  expect(at).toBe(file.length);
  return found;
}

describe('an animated WebP file', () => {
  it('is a RIFF file whose lengths add up, with the header, the animation and a chunk for each frame', () => {
    const file = writeAnimatedWebp({
      width: 320,
      height: 240,
      frames: [
        { data: simple(320, 240), durationMs: 67 },
        { data: simple(320, 240, [1, 2, 3]), durationMs: 66.6 },
        { data: simple(320, 240, [4]), durationMs: 1000 },
      ],
    });
    const found = chunks(file);
    expect(found.map((c) => c.name)).toEqual(['VP8X', 'ANIM', 'ANMF', 'ANMF', 'ANMF']);

    // The header: an animation without alpha, 320 by 240.
    const [vp8x, anim, ...frames] = found;
    expect(vp8x.length).toBe(10);
    expect(file[vp8x.at]).toBe(0x02);
    expect(u24(file, vp8x.at + 4)).toBe(319);
    expect(u24(file, vp8x.at + 7)).toBe(239);
    // Played without end.
    expect(anim.length).toBe(6);
    expect([...file.subarray(anim.at, anim.at + 6)]).toEqual([0, 0, 0, 0, 0, 0]);

    // Each frame: at the corner, the whole size, its time to the nearest millisecond, not
    // blended with the one before; then the picture's own data, untouched.
    expect(frames.map((f) => u24(file, f.at + 12))).toEqual([67, 67, 1000]);
    for (const frame of frames) {
      expect(u24(file, frame.at)).toBe(0);
      expect(u24(file, frame.at + 3)).toBe(0);
      expect(u24(file, frame.at + 6)).toBe(319);
      expect(u24(file, frame.at + 9)).toBe(239);
      expect(file[frame.at + 15]).toBe(0x02);
      expect(text(file, frame.at + 16)).toBe('VP8 ');
    }
    const second = frames[1];
    const length = u32(file, second.at + 20);
    expect([...file.subarray(second.at + 24, second.at + 24 + length)]).toEqual(
      lossy(320, 240, [1, 2, 3]),
    );
    // Data of an odd length is followed by a zero, and the frame's length counts it.
    expect(length).toBe(13);
    expect(second.length).toBe(16 + 8 + 14);
  });

  it('says so in its header when a frame has alpha, and keeps the alpha with its picture', () => {
    const withAlpha = riff([
      ['VP8X', [0x10, 0, 0, 0, 7, 0, 0, 5, 0, 0]],
      ['ALPH', [0, 9, 9]],
      ['VP8 ', lossy(8, 6)],
    ]);
    const file = writeAnimatedWebp({
      width: 8,
      height: 6,
      frames: [
        { data: withAlpha, durationMs: 40 },
        { data: riff([['VP8L', lossless(8, 6, true)]]), durationMs: 40 },
      ],
      loops: 3,
    });
    const found = chunks(file);
    expect(file[found[0].at]).toBe(0x12);
    expect(file[found[1].at + 4]).toBe(3);
    // The first frame: its alpha, then its picture. The second: lossless data, which has its own.
    const first = found[2];
    expect(text(file, first.at + 16)).toBe('ALPH');
    expect(text(file, first.at + 16 + 8 + 4)).toBe('VP8 ');
    expect(text(file, found[3].at + 16)).toBe('VP8L');
  });

  it('refuses what cannot be an animation, and says why', () => {
    expect(() => writeAnimatedWebp({ width: 8, height: 6, frames: [] })).toThrow(
      'at least one frame',
    );
    expect(() =>
      writeAnimatedWebp({
        width: 8,
        height: 6,
        frames: [{ data: Uint8Array.from([1, 2, 3]), durationMs: 40 }],
      }),
    ).toThrow('must be a WebP file');
    expect(() =>
      writeAnimatedWebp({
        width: 8,
        height: 6,
        frames: [
          { data: simple(8, 6), durationMs: 40 },
          { data: simple(16, 6), durationMs: 40 },
        ],
      }),
    ).toThrow('Frame 2 of the animation is 16 x 6 pixels; every frame must be 8 x 6.');
    expect(() =>
      writeAnimatedWebp({
        width: 8,
        height: 6,
        frames: [{ data: riff([['EXIF', [1, 2]]]), durationMs: 40 }],
      }),
    ).toThrow('holds no picture');
  });
});
