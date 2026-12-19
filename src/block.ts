// winch's block: the fields winch writes at the start of a step's file after the agent exits,
// over whatever the agent put there (docs/architecture.md, "winch's block in a step's file").
// The agent's text after the block keeps every byte, so stamping a stamped file changes nothing,
// and the stale rule compares the text without the block.

/** The line that opens and closes a block. */
const DELIMITER = "---";

/** The block's fields, as winch writes them, in this order. */
export type BlockFields = readonly (readonly [string, string])[];

function isDelimiter(line: string): boolean {
  return line === DELIMITER || line === `${DELIMITER}\r`;
}

/**
 * Where the block at the start of `text` ends (the index after its closing line's `\n`, or the
 * end of the text), or null when the text does not start with one. A block is a `---` line, any
 * lines, and the next `---` line; a `---` line with no closing one opens no block.
 */
function blockEnd(text: string): number | null {
  const first = text.indexOf("\n");
  if (first === -1 || !isDelimiter(text.slice(0, first))) return null;
  let start = first + 1;
  while (start <= text.length) {
    const next = text.indexOf("\n", start);
    const line = next === -1 ? text.slice(start) : text.slice(start, next);
    if (isDelimiter(line)) return next === -1 ? text.length : next + 1;
    if (next === -1) return null;
    start = next + 1;
  }
  return null;
}

/** The text without the blocks it starts with: the agent's own text, byte for byte. */
export function withoutBlock(text: string): string {
  let rest = text;
  for (let end = blockEnd(rest); end !== null; end = blockEnd(rest)) {
    rest = rest.slice(end);
  }
  return rest;
}

/**
 * The text with winch's block at its start: every block the text starts with is dropped, and
 * winch's is put in their place, written with `\n`. The rest stays as it is, so a stamped text
 * stamped again with the same fields does not change.
 */
export function stampBlock(text: string, fields: BlockFields): string {
  const lines = fields.map(([key, value]) => `${key}: ${value}\n`).join("");
  return `${DELIMITER}\n${lines}${DELIMITER}\n${withoutBlock(text)}`;
}

/**
 * The `key: value` lines of the block the text starts with, by key; null when it starts with
 * none. A key given twice is kept as null, so a reader cannot pick one of two values.
 */
export function readBlock(text: string): Map<string, string | null> | null {
  const end = blockEnd(text);
  if (end === null) return null;
  const fields = new Map<string, string | null>();
  const lines = text.slice(0, end).split("\n").slice(1);
  for (const raw of lines) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line === DELIMITER) break;
    const match = /^([a-z0-9-]+): (.*)$/.exec(line);
    if (match === null) continue;
    const [, key, value] = match as unknown as [string, string, string];
    fields.set(key, fields.has(key) ? null : value);
  }
  return fields;
}
