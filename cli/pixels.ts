/**
 * A picture as pixels, for a test that looks at what was drawn: the colour at
 * a pixel, and where in the picture a colour is.
 */

import { decodePng } from './testing/png.js';

/** What `Pixels.find` answers. */
export interface Found {
  /** How many pixels the test accepted. */
  count: number;
  /** Their middle: a pixel to give to `click` or `point`. */
  pixel: [number, number];
  /** The smallest rectangle that holds them all. */
  box: { x: number; y: number; width: number; height: number };
}

export interface Pixels {
  width: number;
  height: number;
  /** Red, green, blue and alpha of every pixel, 0 to 255, row by row from the top. */
  data: Uint8Array;
  /** The colour at a pixel, counted from the top left corner: [red, green, blue, alpha]. */
  at(x: number, y: number): [number, number, number, number];
  /**
   * The pixels whose colour `test` accepts: how many there are, their middle
   * and the rectangle they lie in. Null if there are none.
   */
  find(test: (red: number, green: number, blue: number, alpha: number) => boolean): Found | null;
}

/**
 * Read a picture that `screenshot()` gave (or the bytes of any PNG a canvas
 * wrote: eight bits a channel, not interlaced) into pixels.
 *
 *     const picture = readPixels(await page.screenshot());
 *     picture.at(480, 525);                                // [212, 40, 38, 255]
 *     const red = picture.find((r, g, b) => r > 180 && g < 80 && b < 80);
 *     await page.command('click', { pixel: red.pixel });   // click what is red
 */
export function readPixels(picture: Uint8Array | { data: Uint8Array }): Pixels {
  const file = picture instanceof Uint8Array ? picture : picture.data;
  if (file[0] === 0xff && file[1] === 0xd8) {
    throw new Error(
      'readPixels() reads a PNG, and this picture is a JPEG. Take it with screenshot({ format: "png" }), which is what screenshot() gives unless asked otherwise.',
    );
  }
  const { width, height, data } = decodePng(file);
  return {
    width,
    height,
    data,
    at(x, y) {
      if (!(
        Number.isInteger(x) &&
        Number.isInteger(y) &&
        x >= 0 &&
        y >= 0 &&
        x < width &&
        y < height
      )) {
        throw new RangeError(
          `The pixel ${x},${y} is not in the picture, which is ${width} by ${height}.`,
        );
      }
      const i = 4 * (y * width + x);
      return [data[i], data[i + 1], data[i + 2], data[i + 3]];
    },
    find(test) {
      let count = 0,
        sumX = 0,
        sumY = 0;
      let left = width,
        right = -1,
        top = height,
        bottom = -1;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const i = 4 * (y * width + x);
          if (!test(data[i], data[i + 1], data[i + 2], data[i + 3])) continue;
          count++;
          sumX += x;
          sumY += y;
          if (x < left) left = x;
          if (x > right) right = x;
          if (y < top) top = y;
          if (y > bottom) bottom = y;
        }
      }
      if (!count) return null;
      return {
        count,
        pixel: [Math.round(sumX / count), Math.round(sumY / count)],
        box: { x: left, y: top, width: right - left + 1, height: bottom - top + 1 },
      };
    },
  };
}
