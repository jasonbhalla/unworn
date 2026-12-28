import { describe, expect, it } from 'vitest';
import { s } from '../src/control/schema.js';
import { commandFirst, describeOptions, nearest, parseArguments, UsageError } from './args.js';

const schema = s.object(
  {
    url: s.string('The address.'),
    yaw: s.number('Degrees.', { default: 0 }),
    target: s.numbers('A point.', 3),
    hand: s.choice('Which hand.', ['left', 'right'], 'right'),
    enter: s.boolean('Also enter.'),
    holdMs: s.number('How long.'),
  },
  ['url'],
);
const parse = (...words: string[]) => parseArguments(schema, words, ['session', 'out']);

describe('commandFirst', () => {
  const own = ['session', 'out'];

  it("moves the command line's own options behind the command", () => {
    expect(commandFirst(['--session', 'two', 'look', '--yaw', '30'], own)).toEqual([
      'look',
      '--yaw',
      '30',
      '--session',
      'two',
    ]);
    expect(commandFirst(['--session=two', '--out', 'a.png', 'screenshot'], own)).toEqual([
      'screenshot',
      '--session=two',
      '--out',
      'a.png',
    ]);
  });

  it('leaves everything else as it is', () => {
    expect(commandFirst(['look', '--yaw', '30', '--session', 'two'], own)).toEqual([
      'look',
      '--yaw',
      '30',
      '--session',
      'two',
    ]);
    expect(commandFirst(['--version'], own)).toEqual(['--version']);
    expect(commandFirst(['--help', 'look'], own)).toEqual(['--help', 'look']);
    expect(commandFirst([], own)).toEqual([]);
    // An option with its value missing is left for the parser to complain about.
    expect(commandFirst(['--session'], own)).toEqual(['--session']);
  });
});

describe('parseArguments', () => {
  it('reads options by the schema', () => {
    expect(parse('--yaw', '30', '--hand', 'left').args).toEqual({ yaw: 30, hand: 'left' });
    expect(parse('--yaw=-12.5').args).toEqual({ yaw: -12.5 });
  });

  it('takes a negative number as a value', () => {
    expect(parse('--yaw', '-30').args).toEqual({ yaw: -30 });
  });

  it('reads a point with commas, spaces or brackets', () => {
    expect(parse('--target', '0,1.2,-1').args).toEqual({ target: [0, 1.2, -1] });
    expect(parse('--target', '0 1.2 -1').args).toEqual({ target: [0, 1.2, -1] });
    expect(parse('--target', '[0, 1.2, -1]').args).toEqual({ target: [0, 1.2, -1] });
    expect(parse('--target=-0.5,1,-2').args).toEqual({ target: [-0.5, 1, -2] });
  });

  it('fills required arguments from bare words', () => {
    expect(parse('http://localhost:5173/', '--enter').args).toEqual({
      url: 'http://localhost:5173/',
      enter: true,
    });
  });

  it('reads booleans', () => {
    expect(parse('--enter').args).toEqual({ enter: true });
    expect(parse('--no-enter').args).toEqual({ enter: false });
    expect(parse('--enter=false').args).toEqual({ enter: false });
    expect(parse('--enter', 'false', '--yaw', '1').args).toEqual({ enter: false, yaw: 1 });
  });

  it('turns --some-name into someName', () => {
    expect(parse('--hold-ms', '200').args).toEqual({ holdMs: 200 });
  });

  it('takes everything as JSON', () => {
    expect(parse('--json', '{"yaw": 5, "target": [1, 2, 3]}').args).toEqual({
      yaw: 5,
      target: [1, 2, 3],
    });
    expect(() => parse('--json', '[1]')).toThrow(UsageError);
    expect(() => parse('--json', '{nope')).toThrow(UsageError);
  });

  it("keeps the command line's own options apart", () => {
    const { args, extra } = parse('--session', 'a', '--yaw', '1', '--out=view.png');
    expect(args).toEqual({ yaw: 1 });
    expect(extra).toEqual({ session: 'a', out: 'view.png' });
  });

  it('says what is wrong', () => {
    expect(() => parse('--yaw', 'abc')).toThrow('--yaw takes a number, not "abc".');
    expect(() => parse('--pitch', '3')).toThrow(
      /There is no option --pitch here\. The options are: --url, --yaw/,
    );
    expect(() => parse('--yaw')).toThrow('--yaw needs a value.');
    expect(() => parse('a', 'b')).toThrow('Unexpected "b".');
  });

  it('describes the options', () => {
    const text = describeOptions(schema);
    expect(text).toContain('--url <string> (required)');
    expect(text).toContain('--hand <left|right>');
    expect(text).toContain('--target <n,n,n>');
    expect(text).toContain('--hold-ms <number>');
    expect(text).toContain('Default: right.');
  });

  it('finds the names a mistyped word is nearest to', () => {
    const names = ['open', 'close', 'click', 'look', 'look_at', 'walk', 'screenshot', 'status'];
    expect(nearest('clik', names)).toEqual(['click']);
    expect(nearest('look-at', names)).toEqual(['look_at']);
    expect(nearest('lok', names)).toEqual(['look']);
    expect(nearest('screen', names)).toEqual(['screenshot']);
    expect(nearest('Status', names)).toEqual(['status']);
    // Nothing near: no guess.
    expect(nearest('teleport', names)).toEqual([]);
    expect(nearest('x', names)).toEqual([]);
  });
});
