/**
 * Writing an animated WebP file from single pictures.
 *
 * A browser compresses one picture to WebP (`canvas.toDataURL('image/webp')`), and has no way to
 * write an animation. An animated WebP is a container around such pictures, though: each frame
 * holds the compressed data of one picture as it stands, with where it goes and how long it
 * stays. So the pictures the browser made are put into that container here, and nothing is
 * compressed again.
 *
 * The format: WebP Container Specification (RFC 9649), "Extended File Format" and "Animation".
 * A file is a RIFF file: chunks of a four-letter name, a length, and that many bytes, padded to
 * an even length. Numbers are little-endian.
 */

export interface WebpFrame {
  /** A whole WebP file of one picture, as a browser's canvas makes it. */
  data: Uint8Array;
  /** How long the frame stays, milliseconds. */
  durationMs: number;
}

export interface AnimatedWebp {
  /** The size of every frame, pixels. */
  width: number;
  height: number;
  /** The frames, in order. */
  frames: readonly WebpFrame[];
  /** How many times the animation plays: 0, the default, is without end. */
  loops?: number;
}

/** The longest a frame can stay, and the largest a side can be: both are 24-bit numbers. */
const MAX_24_BITS = 0xffffff;

interface Chunk {
  name: string;
  payload: Uint8Array;
}

function fourcc(bytes: Uint8Array, at: number): string {
  return String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
}

function uint32(bytes: Uint8Array, at: number): number {
  return (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0;
}

/** The chunks of a WebP file. */
function chunksOf(file: Uint8Array): Chunk[] {
  if (file.length < 12 || fourcc(file, 0) !== 'RIFF' || fourcc(file, 8) !== 'WEBP')
    throw new Error('A frame of an animation must be a WebP file.');
  const end = Math.min(file.length, 8 + uint32(file, 4));
  const chunks: Chunk[] = [];
  let at = 12;
  while (at + 8 <= end) {
    const length = uint32(file, at + 4);
    if (at + 8 + length > end) throw new Error('A WebP file ends in the middle of a chunk.');
    chunks.push({ name: fourcc(file, at), payload: file.subarray(at + 8, at + 8 + length) });
    at += 8 + length + (length & 1);
  }
  return chunks;
}

/** The size of the picture in a chunk of compressed data, read from the data's own header. */
function sizeOf(chunk: Chunk): { width: number; height: number; alpha: boolean } {
  const p = chunk.payload;
  if (chunk.name === 'VP8 ') {
    // A key frame: three bytes of frame tag, the start code 9d 01 2a, then 14 bits for each side.
    if (p.length < 10 || p[3] !== 0x9d || p[4] !== 0x01 || p[5] !== 0x2a)
      throw new Error('The lossy data of a WebP frame does not start as a key frame does.');
    return {
      width: (p[6] | (p[7] << 8)) & 0x3fff,
      height: (p[8] | (p[9] << 8)) & 0x3fff,
      alpha: false,
    };
  }
  // Lossless: the signature 2f, then 14 bits for each side less one, and a bit for alpha.
  if (p.length < 5 || p[0] !== 0x2f)
    throw new Error('The lossless data of a WebP frame does not start with its signature.');
  const bits = uint32(p, 1);
  return {
    width: (bits & 0x3fff) + 1,
    height: ((bits >>> 14) & 0x3fff) + 1,
    alpha: ((bits >>> 28) & 1) === 1,
  };
}

function put24(into: Uint8Array, at: number, value: number): void {
  into[at] = value & 0xff;
  into[at + 1] = (value >>> 8) & 0xff;
  into[at + 2] = (value >>> 16) & 0xff;
}

function put32(into: Uint8Array, at: number, value: number): void {
  put24(into, at, value);
  into[at + 3] = (value >>> 24) & 0xff;
}

/** A chunk as bytes: its name, its length, its payload, and a zero if the length is odd. */
function chunk(name: string, payload: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(8 + payload.length + (payload.length & 1));
  for (let i = 0; i < 4; i++) bytes[i] = name.charCodeAt(i);
  put32(bytes, 4, payload.length);
  bytes.set(payload, 8);
  return bytes;
}

function join(parts: readonly Uint8Array[]): Uint8Array {
  const whole = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    whole.set(part, at);
    at += part.length;
  }
  return whole;
}

/** Put single WebP pictures of one size together as the frames of an animated WebP file. */
export function writeAnimatedWebp(animation: AnimatedWebp): Uint8Array {
  const { width, height, frames } = animation;
  if (frames.length === 0) throw new Error('An animation needs at least one frame.');
  if (!(width >= 1 && height >= 1 && width <= MAX_24_BITS + 1 && height <= MAX_24_BITS + 1))
    throw new Error('The size of an animation must be at least one pixel each way.');

  let anyAlpha = false;
  const frameChunks = frames.map((frame, index) => {
    const chunks = chunksOf(frame.data);
    const image = chunks.find((c) => c.name === 'VP8 ' || c.name === 'VP8L');
    if (!image) throw new Error(`Frame ${index + 1} of the animation holds no picture.`);
    const alphaChunk = image.name === 'VP8 ' ? chunks.find((c) => c.name === 'ALPH') : undefined;
    const size = sizeOf(image);
    if (size.width !== width || size.height !== height) {
      throw new Error(
        `Frame ${index + 1} of the animation is ${size.width} x ${size.height} pixels; every frame must be ${width} x ${height}.`,
      );
    }
    if (alphaChunk || size.alpha) anyAlpha = true;

    const data = join([
      ...(alphaChunk ? [chunk('ALPH', alphaChunk.payload)] : []),
      chunk(image.name, image.payload),
    ]);
    // Where the frame goes (the corner), its size less one, how long it stays, and a byte that
    // says the frame replaces what was there (no blending) and is left in place after it.
    const header = new Uint8Array(16);
    put24(header, 6, width - 1);
    put24(header, 9, height - 1);
    put24(header, 12, Math.min(MAX_24_BITS, Math.max(0, Math.round(frame.durationMs))));
    header[15] = 0x02;
    return chunk('ANMF', join([header, data]));
  });

  // The extended header: a byte of flags (animation, and alpha if any frame has it), three
  // bytes kept for later use, and the size of the canvas less one.
  const vp8x = new Uint8Array(10);
  vp8x[0] = 0x02 | (anyAlpha ? 0x10 : 0);
  put24(vp8x, 4, width - 1);
  put24(vp8x, 7, height - 1);
  // The animation: a background colour (none), and how many times to play.
  const anim = new Uint8Array(6);
  const loops = Math.min(0xffff, Math.max(0, Math.round(animation.loops ?? 0)));
  anim[4] = loops & 0xff;
  anim[5] = loops >>> 8;

  const body = join([chunk('VP8X', vp8x), chunk('ANIM', anim), ...frameChunks]);
  const head = new Uint8Array(12);
  head.set([0x52, 0x49, 0x46, 0x46]); // RIFF
  put32(head, 4, 4 + body.length);
  head.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  return join([head, body]);
}
