/**
 * A small part of JSON Schema: enough to describe the arguments of a command
 * and to check them, with messages a person or an agent can act on.
 *
 * The same descriptions are handed out as they are wherever a JSON Schema is
 * wanted (the tool list of the MCP server, the command-line help), so what is
 * documented is what is checked.
 */

export type Schema = NumberSchema | BooleanSchema | StringSchema | ArraySchema | ObjectSchema;

interface Described {
  description?: string;
}

export interface NumberSchema extends Described {
  type: 'number' | 'integer';
  minimum?: number;
  maximum?: number;
  default?: number;
}

export interface BooleanSchema extends Described {
  type: 'boolean';
  default?: boolean;
}

export interface StringSchema extends Described {
  type: 'string';
  enum?: readonly string[];
  default?: string;
}

export interface ArraySchema extends Described {
  type: 'array';
  items: Schema;
  minItems?: number;
  maxItems?: number;
}

export interface ObjectSchema extends Described {
  type: 'object';
  properties: Record<string, Schema>;
  required?: readonly string[];
  additionalProperties: false;
}

/** Shorthands for writing schemas. */
export const s = {
  number: (description: string, more: Partial<NumberSchema> = {}): NumberSchema => ({
    type: 'number',
    description,
    ...more,
  }),
  integer: (description: string, more: Partial<NumberSchema> = {}): NumberSchema => ({
    type: 'integer',
    description,
    ...more,
  }),
  boolean: (description: string, more: Partial<BooleanSchema> = {}): BooleanSchema => ({
    type: 'boolean',
    description,
    ...more,
  }),
  string: (description: string, more: Partial<StringSchema> = {}): StringSchema => ({
    type: 'string',
    description,
    ...more,
  }),
  choice: (description: string, values: readonly string[], fallback?: string): StringSchema => ({
    type: 'string',
    description,
    enum: values,
    ...(fallback === undefined ? {} : { default: fallback }),
  }),
  /** A list of exactly `length` numbers, such as a point. */
  numbers: (description: string, length: number): ArraySchema => ({
    type: 'array',
    description,
    items: { type: 'number' },
    minItems: length,
    maxItems: length,
  }),
  object: (properties: Record<string, Schema>, required: readonly string[] = []): ObjectSchema => ({
    type: 'object',
    properties,
    required,
    additionalProperties: false,
  }),
};

function kind(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'number' && !Number.isFinite(value)) return 'not a finite number';
  return typeof value === 'object' ? 'an object' : `a ${typeof value}`;
}

/**
 * Check `value` against `schema`. Returns the problems found, each a sentence
 * that names the argument; an empty list means the value fits.
 */
export function validate(schema: Schema, value: unknown, name = 'arguments'): string[] {
  switch (schema.type) {
    case 'number':
    case 'integer': {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return [`${name} must be a number, but is ${kind(value)}`];
      }
      if (schema.type === 'integer' && !Number.isInteger(value)) {
        return [`${name} must be a whole number, but is ${value}`];
      }
      if (schema.minimum !== undefined && value < schema.minimum) {
        return [`${name} must be at least ${schema.minimum}, but is ${value}`];
      }
      if (schema.maximum !== undefined && value > schema.maximum) {
        return [`${name} must be at most ${schema.maximum}, but is ${value}`];
      }
      return [];
    }
    case 'boolean':
      return typeof value === 'boolean'
        ? []
        : [`${name} must be true or false, but is ${kind(value)}`];
    case 'string': {
      if (typeof value !== 'string') return [`${name} must be a string, but is ${kind(value)}`];
      if (schema.enum && !schema.enum.includes(value)) {
        return [
          `${name} must be one of ${schema.enum.map((v) => `"${v}"`).join(', ')}, but is "${value}"`,
        ];
      }
      return [];
    }
    case 'array': {
      if (!Array.isArray(value)) return [`${name} must be an array, but is ${kind(value)}`];
      const { minItems, maxItems } = schema;
      if (minItems !== undefined && minItems === maxItems && value.length !== minItems) {
        return [`${name} must have exactly ${minItems} items, but has ${value.length}`];
      }
      if (minItems !== undefined && value.length < minItems) {
        return [`${name} must have at least ${minItems} items, but has ${value.length}`];
      }
      if (maxItems !== undefined && value.length > maxItems) {
        return [`${name} must have at most ${maxItems} items, but has ${value.length}`];
      }
      return value.flatMap((item, i) => validate(schema.items, item, `${name}[${i}]`));
    }
    case 'object': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return [`${name} must be an object, but is ${kind(value)}`];
      }
      const record = value as Record<string, unknown>;
      const problems: string[] = [];
      const prefix = name === 'arguments' ? '' : `${name}.`;
      for (const key of schema.required ?? []) {
        if (record[key] === undefined) problems.push(`${prefix}${key} is required`);
      }
      const known = Object.keys(schema.properties);
      for (const [key, item] of Object.entries(record)) {
        const property = schema.properties[key];
        if (!property) {
          problems.push(
            `${prefix}${key} is not an argument here` +
              (known.length ? ` (the arguments are: ${known.join(', ')})` : ' (there are none)'),
          );
        } else if (item !== undefined) {
          problems.push(...validate(property, item, `${prefix}${key}`));
        }
      }
      return problems;
    }
  }
}
