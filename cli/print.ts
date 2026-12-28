/**
 * JSON for reading: objects one member a line, lists of plain values on one
 * line, so that a point stays `[0.3, 1.2, -1]` instead of taking five lines.
 */
export function format(value: unknown, indent = ''): string {
  const plain = (v: unknown) => v === null || typeof v !== 'object';
  if (Array.isArray(value)) {
    if (value.every(plain)) return `[${value.map((v) => JSON.stringify(v)).join(', ')}]`;
    const inner = indent + '  ';
    return `[\n${value.map((v) => inner + format(v, inner)).join(',\n')}\n${indent}]`;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return '{}';
    const inner = indent + '  ';
    return `{\n${entries
      .map(([key, v]) => `${inner}${JSON.stringify(key)}: ${format(v, inner)}`)
      .join(',\n')}\n${indent}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
