import { describe, expect, it } from 'vitest';
import { s, validate } from './schema.js';

describe('validate', () => {
  const schema = s.object(
    {
      yaw: s.number('Degrees.', { minimum: -90, maximum: 90 }),
      count: s.integer('How many.', { minimum: 1 }),
      hand: s.choice('Which hand.', ['left', 'right'], 'right'),
      target: s.numbers('A point.', 3),
      slow: s.boolean('Slowly.'),
    },
    ['yaw'],
  );

  it('accepts arguments that fit', () => {
    expect(validate(schema, { yaw: 30 })).toEqual([]);
    expect(
      validate(schema, { yaw: -90, count: 2, hand: 'left', target: [0, 1.2, -1], slow: true }),
    ).toEqual([]);
  });

  it('names what is missing', () => {
    expect(validate(schema, {})).toEqual(['yaw is required']);
  });

  it('names an argument that does not exist, and those that do', () => {
    expect(validate(schema, { yaw: 1, pitch: 2 })).toEqual([
      'pitch is not an argument here (the arguments are: yaw, count, hand, target, slow)',
    ]);
  });

  it('says what a value should have been', () => {
    expect(validate(schema, { yaw: '30' })).toEqual(['yaw must be a number, but is a string']);
    expect(validate(schema, { yaw: NaN })).toEqual([
      'yaw must be a number, but is not a finite number',
    ]);
    expect(validate(schema, { yaw: 120 })).toEqual(['yaw must be at most 90, but is 120']);
    expect(validate(schema, { yaw: 0, count: 1.5 })).toEqual([
      'count must be a whole number, but is 1.5',
    ]);
    expect(validate(schema, { yaw: 0, hand: 'both' })).toEqual([
      'hand must be one of "left", "right", but is "both"',
    ]);
    expect(validate(schema, { yaw: 0, target: [0, 1] })).toEqual([
      'target must have exactly 3 items, but has 2',
    ]);
    expect(validate(schema, { yaw: 0, target: [0, 'a', 2] })).toEqual([
      'target[1] must be a number, but is a string',
    ]);
    expect(validate(schema, { yaw: 0, slow: 1 })).toEqual([
      'slow must be true or false, but is a number',
    ]);
  });

  it('reports every problem at once', () => {
    expect(validate(schema, { count: 0, hand: 3 })).toHaveLength(3);
  });

  it('wants an object', () => {
    expect(validate(schema, [1, 2])).toEqual(['arguments must be an object, but is an array']);
    expect(validate(schema, null)).toEqual(['arguments must be an object, but is null']);
  });
});
