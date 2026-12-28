import { describe, expect, it } from 'vitest';
import { reprojectDepth } from './depth-reproject.js';
import type { DepthGrid } from './depth-reproject.js';
import type { RuntimeFov } from './runtime.js';
import { axisAngle } from './testing/matrix.js';

const SQUARE: RuntimeFov = { left: 1, right: 1, up: 1, down: 1 };
const HERE = { p: [0, 0, 0], q: [0, 0, 0, 1] } as const;

/** A float grid in metres; `at(column, row)` with row 0 at the bottom. */
function grid(
  width: number,
  height: number,
  at: (column: number, row: number) => number,
): DepthGrid {
  const readings = new Float32Array(width * height);
  for (let row = 0; row < height; row++) {
    for (let column = 0; column < width; column++) readings[row * width + column] = at(column, row);
  }
  return { width, height, readings, rawValueToMeters: 1 };
}

function cell(result: DepthGrid, column: number, row: number): number {
  return result.readings[row * result.width + column];
}

describe('reprojectDepth', () => {
  it('leaves an image alone when nothing moves', () => {
    const source = grid(8, 6, (column, row) => 1 + 0.1 * column + 0.01 * row);
    const fov: RuntimeFov = { left: 0.8, right: 1.1, up: 0.7, down: 0.9 };
    const result = reprojectDepth(source, fov, fov, HERE);
    expect(result.width).toBe(8);
    expect(result.height).toBe(6);
    expect(result.rawValueToMeters).toBe(1);
    expect(result.readings).not.toBe(source.readings);
    expect([...result.readings]).toEqual([...source.readings]);
  });

  it('keeps 16-bit readings 16-bit, in the same unit', () => {
    const readings = new Uint16Array([1500, 0, 2500, 65535]);
    const source: DepthGrid = { width: 2, height: 2, readings, rawValueToMeters: 0.001 };
    const result = reprojectDepth(source, SQUARE, SQUARE, HERE);
    expect(result.readings).toBeInstanceOf(Uint16Array);
    expect(result.rawValueToMeters).toBe(0.001);
    expect([...result.readings]).toEqual([1500, 0, 2500, 65535]);
  });

  it('measures depth from the new camera plane after a step forward', () => {
    // A wall 4 m ahead; the target camera stands 1 m nearer to it, so the source camera is 1 m
    // behind the target: at z = +1 in the target's frame.
    const source = grid(20, 20, () => 4);
    const result = reprojectDepth(source, SQUARE, SQUARE, { p: [0, 0, 1], q: [0, 0, 0, 1] });
    // The source saw x from −4 to 4 on the wall; the target's view at 3 m spans −3 to 3.
    for (const [column, row] of [
      [0, 0],
      [10, 10],
      [19, 19],
      [3, 16],
    ]) {
      expect(cell(result, column, row)).toBeCloseTo(3, 5);
    }
  });

  it('moves near things further across the image than far things after a step sideways', () => {
    const size = 100;
    // A post at 1 m in columns 48 to 51, in front of a wall at 5 m.
    const source = grid(size, size, (column) => (column >= 48 && column < 52 ? 1 : 5));
    // The target camera is 0.2 m to the left of the source: the source is at x = +0.2.
    const result = reprojectDepth(source, SQUARE, SQUARE, { p: [0.2, 0, 0], q: [0, 0, 0, 1] });
    // The post moves by tan 0.2, ten cells; the wall by tan 0.04, two cells.
    for (const column of [58, 59, 60, 61]) expect(cell(result, column, 50)).toBeCloseTo(1, 5);
    expect(cell(result, 57, 50)).toBeCloseTo(5, 5);
    expect(cell(result, 62, 50)).toBeCloseTo(5, 5);
    expect(cell(result, 2, 50)).toBeCloseTo(5, 5);
    // Behind where the post was seen, and at the edge the source did not cover: no reading.
    for (const column of [50, 51, 52, 53, 0, 1]) expect(cell(result, column, 50)).toBe(0);
  });

  it('follows a turn of the head', () => {
    const size = 101;
    // One reading, straight ahead of the source at 2 m, on an otherwise empty image.
    const source = grid(size, size, (column, row) => (column === 50 && row === 50 ? 2 : 0));
    // The target camera is turned 0.3 rad to the left about +Y, so the source camera's frame is
    // turned 0.3 rad to the right as the target sees it, and the point appears right of centre.
    const turned = { p: [0, 0, 0], q: axisAngle([0, 1, 0], -0.3) } as const;
    const result = reprojectDepth(source, SQUARE, SQUARE, turned);
    const expectedColumn = Math.floor(((Math.tan(0.3) + 1) / 2) * size);
    const expectedDepth = 2 * Math.cos(0.3);
    expect(cell(result, expectedColumn, 50)).toBeCloseTo(expectedDepth, 5);
    // And nowhere else.
    expect(result.readings.filter((value) => value > 0).length).toBe(1);
  });

  it('follows a change of height, with rows counted from the bottom', () => {
    const size = 100;
    // A shelf at 2 m in the rows just above the middle.
    const source = grid(size, size, (_column, row) => (row >= 60 && row < 64 ? 2 : 0));
    // The target camera is 0.4 m higher than the source: the source is at y = −0.4.
    const result = reprojectDepth(source, SQUARE, SQUARE, { p: [0, -0.4, 0], q: [0, 0, 0, 1] });
    // tan 0.2 lower: ten rows down.
    for (const row of [50, 51, 52, 53]) expect(cell(result, 30, row)).toBeCloseTo(2, 5);
    expect(cell(result, 30, 49)).toBe(0);
    expect(cell(result, 30, 54)).toBe(0);
    expect(cell(result, 30, 62)).toBe(0);
  });

  it('keeps the nearest of the readings that land in one cell', () => {
    // Two readings on the same line of sight of the target, seen apart by the source.
    const size = 100;
    const source = grid(size, size, (column, row) => {
      if (row !== 50) return 0;
      if (column === 50) return 1; // on the source's axis at 1 m: x = 0.2 for the target
      if (column === 52) return 5; // tan 0.05 at 5 m: x = 0.25 + 0.2, tan 0.09 for the target
      return 0;
    });
    const result = reprojectDepth(source, SQUARE, SQUARE, { p: [0.2, 0, 0], q: [0, 0, 0, 1] });
    expect(cell(result, 60, 50)).toBeCloseTo(1, 5);
    // Now put a far reading where it lands on the near one's cell: tan 0.2 at 5 m is x = 1.0,
    // which the source sees at x = 0.8, tan 0.16: column 58.
    const both = grid(size, size, (column, row) => {
      if (row !== 50) return 0;
      if (column === 50) return 1;
      if (column === 58) return 5;
      return 0;
    });
    const merged = reprojectDepth(both, SQUARE, SQUARE, { p: [0.2, 0, 0], q: [0, 0, 0, 1] });
    expect(cell(merged, 60, 50)).toBeCloseTo(1, 5);
    expect(merged.readings.filter((value) => value > 0).length).toBe(1);
  });

  it('covers every cell of a narrower view from a wider sensor', () => {
    const source = grid(50, 50, () => 3);
    const wide: RuntimeFov = { left: 2, right: 2, up: 2, down: 2 };
    const narrow: RuntimeFov = { left: 0.7, right: 0.9, up: 0.8, down: 0.6 };
    const result = reprojectDepth(source, wide, narrow, HERE);
    for (const value of result.readings) expect(value).toBeCloseTo(3, 5);
  });

  it('leaves the outside of a narrower sensor empty in a wider view', () => {
    const source = grid(40, 40, () => 3);
    const narrow: RuntimeFov = { left: 0.5, right: 0.5, up: 0.5, down: 0.5 };
    const result = reprojectDepth(source, narrow, SQUARE, HERE);
    // The sensor's image fills the middle half of the view.
    expect(cell(result, 20, 20)).toBeCloseTo(3, 5);
    expect(cell(result, 10, 10)).toBeCloseTo(3, 5);
    expect(cell(result, 29, 29)).toBeCloseTo(3, 5);
    expect(cell(result, 9, 20)).toBe(0);
    expect(cell(result, 30, 20)).toBe(0);
    expect(cell(result, 20, 5)).toBe(0);
    expect(cell(result, 20, 35)).toBe(0);
  });

  it('closes a one-cell crack with the farther neighbour, and leaves wider gaps open', () => {
    // Columns: near, crack, far, gap, gap, far.
    const source = grid(6, 1, (column) => [1, 0, 4, 0, 0, 4][column]);
    const fov: RuntimeFov = { left: 1, right: 1, up: 0.1, down: 0.1 };
    const result = reprojectDepth(source, fov, fov, HERE);
    expect([...result.readings]).toEqual([1, 4, 4, 0, 0, 4]);
  });

  it('closes a crack between rows as it does between columns', () => {
    const source = grid(1, 4, (_column, row) => [2, 0, 3, 0][row]);
    const fov: RuntimeFov = { left: 0.1, right: 0.1, up: 1, down: 1 };
    const result = reprojectDepth(source, fov, fov, HERE);
    expect([...result.readings]).toEqual([2, 3, 3, 0]);
  });

  it('drops what ends up behind the camera, and what is not a reading', () => {
    const source = grid(4, 1, (column) => [0.5, -1, NaN, Infinity][column]);
    const fov: RuntimeFov = { left: 1, right: 1, up: 0.2, down: 0.2 };
    // The target camera is 1 m ahead of the source: the reading at 0.5 m is behind it.
    const result = reprojectDepth(source, fov, fov, { p: [0, 0, 1], q: [0, 0, 0, 1] });
    expect([...result.readings]).toEqual([0, 0, 0, 0]);
  });

  it('never rounds a 16-bit reading down to "no reading"', () => {
    // 3 mm ahead of the source, seen from 2.8 mm further on: 0.2 mm, which rounds to 0.
    const readings = new Uint16Array([3]);
    const source: DepthGrid = { width: 1, height: 1, readings, rawValueToMeters: 0.001 };
    const fov: RuntimeFov = { left: 1, right: 1, up: 1, down: 1 };
    const result = reprojectDepth(source, fov, fov, { p: [0, 0, 0.0028], q: [0, 0, 0, 1] });
    expect([...result.readings]).toEqual([1]);
  });

  it('accepts a quaternion that is not quite unit length', () => {
    const source = grid(20, 20, () => 4);
    const result = reprojectDepth(source, SQUARE, SQUARE, { p: [0, 0, 1], q: [0, 0, 0, 3] });
    expect(cell(result, 10, 10)).toBeCloseTo(3, 5);
  });
});
