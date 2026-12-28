/**
 * Read a PNG into pixels, for tests that look at what a picture shows.
 * Eight bits a channel, RGB or RGBA, not interlaced: what a canvas writes.
 */

import { inflateSync } from 'node:zlib';

export interface Image {
  width: number;
  height: number;
  /** RGBA, a row at a time from the top. */
  data: Uint8Array;
}

export function decodePng(file: Uint8Array): Image {
  const bytes = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
  if (bytes.readUInt32BE(0) !== 0x89504e47) throw new Error('Not a PNG file');
  let width = 0,
    height = 0,
    channels = 0;
  const packed: Buffer[] = [];
  for (let at = 8; at < bytes.length;) {
    const length = bytes.readUInt32BE(at);
    const type = bytes.toString('latin1', at + 4, at + 8);
    const body = bytes.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      const depth = body[8],
        colour = body[9],
        interlaced = body[12];
      if (depth !== 8 || (colour !== 2 && colour !== 6) || interlaced) {
        throw new Error('Only 8-bit RGB or RGBA PNG files that are not interlaced are read');
      }
      channels = colour === 6 ? 4 : 3;
    } else if (type === 'IDAT') {
      packed.push(body);
    }
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(packed));
  const stride = width * channels;
  const rows = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = y * stride;
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? rows[out + x - channels] : 0;
      const up = y > 0 ? rows[out + x - stride] : 0;
      const corner = x >= channels && y > 0 ? rows[out + x - stride - channels] : 0;
      let predicted = 0;
      if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - corner;
        const a = Math.abs(p - left),
          b = Math.abs(p - up),
          c = Math.abs(p - corner);
        predicted = a <= b && a <= c ? left : b <= c ? up : corner;
      }
      rows[out + x] = (line[x] + predicted) & 255;
    }
  }
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = rows[i * channels];
    data[i * 4 + 1] = rows[i * channels + 1];
    data[i * 4 + 2] = rows[i * channels + 2];
    data[i * 4 + 3] = channels === 4 ? rows[i * channels + 3] : 255;
  }
  return { width, height, data };
}

/** The share of the picture's pixels (0 to 1) that `test` accepts. */
export function share(
  image: Image,
  test: (r: number, g: number, b: number, a: number) => boolean,
): number {
  let count = 0;
  const { data } = image;
  for (let i = 0; i < data.length; i += 4) {
    if (test(data[i], data[i + 1], data[i + 2], data[i + 3])) count++;
  }
  return count / (image.width * image.height);
}

export const isRed = (r: number, g: number, b: number) => r > 180 && g < 70 && b < 70;
export const isGreen = (r: number, g: number, b: number) => g > 180 && r < 70 && b < 70;
export const isBlue = (r: number, g: number, b: number) => b > 180 && r < 70 && g < 70;
export const isMagenta = (r: number, g: number, b: number) => r > 180 && b > 180 && g < 70;
