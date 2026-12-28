/**
 * Turn command-line words into the arguments of a tool, by the tool's schema.
 *
 *     look --yaw 30 --pitch -10
 *     click --target 0,1.2,-1 --hand left
 *     open http://localhost:5173 --device glasses --enter
 *
 * `--some-name` is the argument `someName`. A bare word fills the next
 * required argument. `--flag` alone is true and `--no-flag` is false.
 * `--json '{…}'` gives all the arguments at once.
 */

import type { ObjectSchema, Schema } from '../src/control/schema.js';

export class UsageError extends Error {
  override name = 'UsageError';
}

const camel = (name: string) => name.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
export const kebab = (name: string) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

function parseValue(schema: Schema, text: string, name: string): unknown {
  switch (schema.type) {
    case 'number':
    case 'integer': {
      const value = Number(text);
      if (text.trim() === '' || !Number.isFinite(value)) {
        throw new UsageError(`--${kebab(name)} takes a number, not "${text}".`);
      }
      return value;
    }
    case 'boolean': {
      if (text === 'true' || text === '1' || text === 'yes') return true;
      if (text === 'false' || text === '0' || text === 'no') return false;
      throw new UsageError(`--${kebab(name)} is true or false, not "${text}".`);
    }
    case 'array': {
      const trimmed = text.trim();
      const parts = trimmed.startsWith('[')
        ? (JSON.parse(trimmed) as unknown[]).map(String)
        : trimmed.split(/[,\s]+/).filter(Boolean);
      return parts.map((part, i) => parseValue(schema.items, part, `${name}[${i}]`));
    }
    case 'object':
      return JSON.parse(text);
    default:
      return text;
  }
}

/**
 * Put the command first. The command line's own options (`own`, such as
 * `session`) may be written before the command, as in
 * `unworn --session two look --yaw 30`; this moves them behind it, where
 * `parseArguments` reads them.
 */
/**
 * The names nearest to a word that is not one of them: those it could be a slip of the fingers
 * for (a letter or two wrong, or only its beginning typed). Empty if none is near.
 */
export function nearest(word: string, names: readonly string[]): string[] {
  const typed = word.toLowerCase().replace(/-/g, '_');
  const distance = (a: string, b: string): number => {
    let row = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      const next = [i];
      for (let j = 1; j <= b.length; j++) {
        next[j] = Math.min(
          next[j - 1] + 1,
          row[j] + 1,
          row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
        );
      }
      row = next;
    }
    return row[b.length];
  };
  const scored = names
    .map((name) => ({
      name,
      score: typed.length >= 2 && name.startsWith(typed) ? 0.5 : distance(typed, name),
    }))
    .filter(({ name, score }) => score <= Math.max(1, Math.floor(name.length / 3)))
    .sort((a, b) => a.score - b.score);
  return scored.slice(0, 3).map(({ name }) => name);
}

export function commandFirst(words: readonly string[], own: readonly string[]): string[] {
  const moved: string[] = [];
  let i = 0;
  while (i < words.length) {
    const word = words[i];
    if (!word.startsWith('--')) break;
    const equals = word.indexOf('=');
    if (!own.includes(camel(word.slice(2, equals === -1 ? undefined : equals)))) break;
    moved.push(word);
    i++;
    // Its value is the next word, unless it was given with "=".
    if (equals === -1 && i < words.length) moved.push(words[i++]);
  }
  return [...words.slice(i), ...moved];
}

/**
 * Parse the words after a tool's name. Words the tool does not know are an
 * error, except those in `extra` (options of the command line itself), which
 * are returned apart.
 */
export function parseArguments(
  schema: ObjectSchema,
  words: readonly string[],
  extra: readonly string[] = [],
): { args: Record<string, unknown>; extra: Record<string, string> } {
  const args: Record<string, unknown> = {};
  const own: Record<string, string> = {};
  const positional = [...(schema.required ?? [])];
  const known = Object.keys(schema.properties);

  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    // A negative number is a value, not an option.
    if (!word.startsWith('--') || /^--?\d/.test(word)) {
      const name = positional.find((key) => args[key] === undefined);
      if (!name) throw new UsageError(`Unexpected "${word}".`);
      args[name] = parseValue(schema.properties[name], word, name);
      continue;
    }
    const equals = word.indexOf('=');
    const flag = camel(equals === -1 ? word.slice(2) : word.slice(2, equals));
    const inline = equals === -1 ? undefined : word.slice(equals + 1);
    const take = (): string => {
      if (inline !== undefined) return inline;
      const next = words[++i];
      if (next === undefined) throw new UsageError(`${word} needs a value.`);
      return next;
    };

    if (flag === 'json') {
      let given: unknown;
      try {
        given = JSON.parse(take());
      } catch {
        throw new UsageError('--json takes a JSON object, such as \'{"yaw": 30}\'.');
      }
      if (typeof given !== 'object' || given === null || Array.isArray(given)) {
        throw new UsageError('--json takes a JSON object, such as \'{"yaw": 30}\'.');
      }
      Object.assign(args, given);
      continue;
    }
    if (extra.includes(flag)) {
      own[flag] = take();
      continue;
    }
    const property = schema.properties[flag];
    if (property) {
      if (property.type === 'boolean') {
        // `--flag` alone is true; `--flag=false` and `--flag false` say otherwise.
        const next = words[i + 1];
        if (inline !== undefined) args[flag] = parseValue(property, inline, flag);
        else if (next === 'true' || next === 'false') args[flag] = words[++i] === 'true';
        else args[flag] = true;
      } else {
        args[flag] = parseValue(property, take(), flag);
      }
      continue;
    }
    // --no-flag for a boolean.
    const negated = flag.startsWith('no') ? flag.charAt(2).toLowerCase() + flag.slice(3) : '';
    if (negated && schema.properties[negated]?.type === 'boolean' && inline === undefined) {
      args[negated] = false;
      continue;
    }
    throw new UsageError(
      `There is no option ${word.split('=')[0]} here.` +
        (known.length ? ` The options are: ${known.map((k) => `--${kebab(k)}`).join(', ')}.` : ''),
    );
  }
  return { args, extra: own };
}

function typeWords(schema: Schema): string {
  if (schema.type === 'string' && schema.enum) return schema.enum.join('|');
  if (schema.type === 'array')
    return schema.maxItems ? `n${',n'.repeat(schema.maxItems - 1)}` : 'list';
  if (schema.type === 'boolean') return '';
  return schema.type === 'integer' ? 'number' : schema.type;
}

/** The options of a tool, one a line, for `--help`. */
export function describeOptions(schema: ObjectSchema): string {
  const required = new Set(schema.required ?? []);
  const lines: string[] = [];
  for (const [name, property] of Object.entries(schema.properties)) {
    const type = typeWords(property);
    const fallback =
      'default' in property && property.default !== undefined
        ? ` Default: ${property.default}.`
        : '';
    const head = `  --${kebab(name)}${type ? ` <${type}>` : ''}`;
    const must = required.has(name) ? ' (required)' : '';
    lines.push(`${head}${must}\n      ${property.description ?? ''}${fallback}`);
  }
  return lines.join('\n');
}
