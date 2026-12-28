import { describe, expect, it } from 'vitest';
import { format } from './print.js';

describe('format', () => {
  it('keeps lists of plain values on one line', () => {
    expect(format({ position: [0.3, 1.2, -1], pressed: [] })).toBe(
      '{\n  "position": [0.3, 1.2, -1],\n  "pressed": []\n}',
    );
  });

  it('is JSON', () => {
    const value = {
      a: 1,
      b: 'two "quoted"',
      c: null,
      d: [{ e: [1, 2] }, { f: {} }],
      g: { h: true, i: [] },
      skipped: undefined,
    };
    expect(JSON.parse(format(value))).toEqual(JSON.parse(JSON.stringify(value)));
  });

  it('prints plain values as they are', () => {
    expect(format(3)).toBe('3');
    expect(format('a')).toBe('"a"');
    expect(format(null)).toBe('null');
    expect(format(undefined)).toBe('null');
  });
});
