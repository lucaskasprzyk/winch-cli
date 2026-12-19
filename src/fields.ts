// What the take reads from an item's description, as text: the fields a form gave it, the
// criteria of one field and the links of the whole description. Nothing here opens a link or
// reads a tracker; docs/architecture.md, "The take", says why each rule is what it is.

import { closesFence, fenceRun } from "./completeness.ts";

/** `unit` repeated and cut to `length` characters, for the builders of `PATTERNS`. */
function filled(unit: string, length: number): string {
  return unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
}

/** An entry of `PATTERNS`: a regular expression of this file and the input that is slowest for it. */
export interface PatternEntry {
  /** What the pattern reads; also the key `re()` finds it by. */
  name: string;
  pattern: RegExp;
  /** The worst input for `pattern`, `length` characters long. */
  worst: (length: number) => string;
}

/**
 * Every regular expression of this file, and the only place one is written: the rest of the file
 * reads a pattern through `re()`. Each entry has the input that is slowest for it, so that
 * test/fields-linear.test.ts can show that no pattern takes time growing faster than the length
 * of the text. A pattern with the flag `g` or `y` is given its `lastIndex` before each use.
 */
export const PATTERNS = [
  {
    name: "lineBreak",
    pattern: /\r\n|\r|\n/,
    worst: (n) => filled("\r\n\r", n),
  },
  {
    name: "whiteSpace",
    pattern: /\s+/g,
    worst: (n) => `${filled(" \t\n", n - 1)}a`,
  },
  {
    name: "headingLine",
    pattern: /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/,
    worst: (n) => `# ${" ".repeat(n - 5)}a #`,
  },
  { name: "backticks", pattern: /`+/g, worst: (n) => filled("`a", n) },
  {
    name: "blankLine",
    pattern: /\n[ \t]*(?=\n|$)/g,
    worst: (n) => `\n${" ".repeat(n - 2)}x`,
  },
  {
    name: "punctuation",
    pattern: /[!-/:-@[-`{-~]/,
    worst: (n) => filled("a", n),
  },
  {
    name: "blankRest",
    pattern: /[ \t]*(?:\n|$)/y,
    worst: (n) => `${" ".repeat(n - 1)}x`,
  },
  {
    name: "onlySpaces",
    pattern: /^ *$/,
    worst: (n) => `${" ".repeat(n - 1)}x`,
  },
  { name: "notLineBreak", pattern: /[^\n]/g, worst: (n) => filled("a", n) },
  { name: "lineFeed", pattern: /\n/g, worst: (n) => filled("a\n", n) },
  {
    name: "listMarker",
    pattern: /^(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/,
    worst: (n) => `-${" ".repeat(n - 2)}x`,
  },
  {
    name: "taskBox",
    pattern: /^\[[ xX]\](?:[ \t]+|$)/,
    worst: (n) => `[x]${" ".repeat(n - 4)}x`,
  },
  {
    name: "rule",
    pattern: /^(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|-+|=+)$/,
    worst: (n) => `${filled("- ", n - 1)}x`,
  },
  {
    name: "tableDelimiter",
    pattern: /^[|: \t-]+$/,
    worst: (n) => `${filled("- ", n - 1)}x`,
  },
  { name: "indented", pattern: /^[ \t]/, worst: (n) => filled(" ", n) },
  {
    name: "attribute",
    pattern:
      /\s+([A-Za-z_:][\w.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/y,
    worst: (n) => filled(" a", n),
  },
  {
    name: "tagEnd",
    pattern: /\s*\/?>/y,
    worst: (n) => `${" ".repeat(n - 1)}x`,
  },
  {
    name: "tagStart",
    pattern: /<(a|img)(?=[\s/>])/gi,
    worst: (n) => filled("<a ", n),
  },
  {
    name: "destinationEnd",
    // biome-ignore lint/suspicious/noControlCharactersInRegex: a destination ends at a control character
    pattern: /[\s\u0000-\u001f]/,
    worst: (n) => filled("a", n),
  },
  {
    name: "paddedSpan",
    pattern: /^ .* $/,
    worst: (n) => ` ${filled(" a", n - 2)}x`,
  },
  {
    name: "spanPath",
    pattern: /^[^\s`]+$/,
    worst: (n) => `${filled("a", n - 1)} `,
  },
  {
    // A link reference definition: a label (escaped brackets allowed), its destination on the
    // same line or the next, and an optional title, which may run over lines but not over a
    // blank line, with nothing after it on its last line.
    name: "definition",
    pattern:
      /^ {0,3}\[(?:\\[^\n]|[^\\[\]\n])+\]:[ \t]*(?:\n[ \t]*)?(?:<([^<>\n]*)>|([^\s<][^\s]*))(?:[ \t]+(?:"(?:\\[^\n]|[^"\\\n]|\n(?![ \t]*\n))*"|'(?:\\[^\n]|[^'\\\n]|\n(?![ \t]*\n))*'|\((?:\\[^\n]|[^()\\\n]|\n(?![ \t]*\n))*\)))?[ \t]*$/gm,
    worst: (n) => `[a]: x "${filled("a\n", n - 8)}`,
  },
  {
    name: "autolink",
    pattern: /<((?:https?|ftp):\/\/[^\s<>]*)>/gi,
    worst: (n) => filled("<https://a", n),
  },
  {
    name: "bareUrl",
    pattern: /(?<![\w/.:-])(?:https?:\/\/|www\.)[^\s<>|]+/gi,
    worst: (n) => filled("www.a ", n),
  },
  {
    // A bare URL has a host: a letter or a digit right after `www.` or `scheme://`.
    name: "hostedUrl",
    pattern: /^(?:https?:\/\/|www\.)[\p{L}\p{N}]/iu,
    worst: (n) => `https://${filled("a", n - 8)}`,
  },
] as const satisfies readonly PatternEntry[];

type PatternName = (typeof PATTERNS)[number]["name"];

const PATTERN_BY_NAME = new Map<string, RegExp>(
  PATTERNS.map((entry) => [entry.name, entry.pattern]),
);

/** The pattern of `PATTERNS` called `name`. */
function re(name: PatternName): RegExp {
  const pattern = PATTERN_BY_NAME.get(name);
  if (pattern === undefined) throw new Error(`no pattern ${name}`);
  return pattern;
}

/** A part of the description under a `### <name>` heading, as an issue form writes each field. */
export interface DescriptionField {
  /** The heading's text, as written. */
  name: string;
  /** The lines under the heading, without the blank lines at either end. */
  text: string;
}

/** CommonMark's line endings; a lone `\r` ends a line for every Markdown reader too. */
export function linesOf(text: string): string[] {
  return text.split(re("lineBreak"));
}

/**
 * How two field names compare: white space at the ends dropped, every run of white space as one
 * space, letter case ignored. A setup is written by hand and an issue form's label is shown
 * with its case, so `done when` names the field `Done when`; hyphens and other characters are
 * compared as they are.
 */
export function fieldKey(name: string): string {
  return name.trim().replace(re("whiteSpace"), " ").toLowerCase();
}

/**
 * An ATX heading's level and text, or null; the closing run of `#` is not part of the text. A
 * setext heading (a line under which `===` or `---` stands) is not one: an issue form writes
 * only `#` headings, and telling an underline from a list item or a rule needs the lines around.
 */
function heading(line: string): { level: number; text: string } | null {
  const match = re("headingLine").exec(line);
  if (match === null) return null;
  return {
    level: (match[1] ?? "").length,
    text: withoutClosingRun((match[2] ?? "").trim()).trim(),
  };
}

/**
 * A heading's text without its closing run of `#`, which counts only after a space or a tab or
 * as the whole text. Read from the end, once: a pattern tried from every position of a long
 * run of white space before a `#` would take time growing with the square of its length.
 */
function withoutClosingRun(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === "#") end -= 1;
  if (end === text.length || end === 0) return text.slice(0, end);
  const before = text[end - 1];
  return before === " " || before === "\t" ? text.slice(0, end) : text;
}

/**
 * Where the inline parts of a text end, found once and reused while a scan moves forward, so
 * that every scan of the take stays linear in the length of the description: the end of the
 * paragraph around a position, the next `-->`, the next run of backticks of a length.
 */
class Ahead {
  readonly #text: string;
  #paragraphEnd = -1;
  #inlineEnd = -1;
  #close = -2;
  readonly #runs = new Map<number, { at: number[]; next: number }>();

  constructor(text: string) {
    this.#text = text;
    for (const match of text.matchAll(re("backticks"))) {
      const length = match[0].length;
      const runs = this.#runs.get(length) ?? { at: [], next: 0 };
      runs.at.push(match.index);
      this.#runs.set(length, runs);
    }
  }

  /** Where the paragraph around `from` ends: the line break before a blank line, or the end. */
  paragraphEnd(from: number): number {
    if (this.#paragraphEnd < from) {
      const blank = re("blankLine");
      blank.lastIndex = from;
      this.#paragraphEnd = blank.exec(this.#text)?.index ?? this.#text.length;
    }
    return this.#paragraphEnd;
  }

  /**
   * Where the paragraph of an inline comment around `from` ends: like `paragraphEnd()`, and
   * also before a line that opens a `#` heading or a fence, which ends a paragraph on GitHub.
   */
  inlineEnd(from: number): number {
    if (this.#inlineEnd < from) {
      const text = this.#text;
      let end = text.length;
      for (let at = text.indexOf("\n", from); at !== -1; ) {
        const start = at + 1;
        const stop = text.indexOf("\n", start);
        const line = text.slice(start, stop === -1 ? text.length : stop);
        if (
          line.trim() === "" ||
          heading(line) !== null ||
          fenceRun(line) !== undefined
        ) {
          end = at;
          break;
        }
        at = stop;
      }
      this.#inlineEnd = end;
    }
    return this.#inlineEnd;
  }

  /** Where the next `-->` at or after `from` starts, or -1. */
  close(from: number): number {
    if (this.#close !== -1 && this.#close < from) {
      this.#close = this.#text.indexOf("-->", from);
    }
    return this.#close;
  }

  /** Where the next run of exactly `length` backticks at or after `from` starts, or -1. */
  run(length: number, from: number): number {
    const runs = this.#runs.get(length);
    if (runs === undefined) return -1;
    while (runs.next < runs.at.length && (runs.at[runs.next] ?? 0) < from) {
      runs.next += 1;
    }
    return runs.at[runs.next] ?? -1;
  }
}

/** A character a backslash escapes (CommonMark: ASCII punctuation). */
function escapable(char: string | undefined): boolean {
  return char !== undefined && re("punctuation").test(char);
}

/** Whether the line after the line break at `at` is blank, or the text ends there. */
function blankLineAfter(text: string, at: number): boolean {
  const rest = re("blankRest");
  rest.lastIndex = at + 1;
  return rest.test(text);
}

/**
 * The description as it is rendered, as far as the take reads it: every HTML comment taken out,
 * so that nothing in one opens a field, fills one or gives a criterion or a link. A comment is
 * `<!--` up to the next `-->`, outside a fenced code block and a code span:
 *
 * - one that starts a line (an HTML block) may run over blank lines, and to the end when it
 *   never closes; it is taken out with the white space after it on its last line, keeping only
 *   its line breaks, so the rest of that line is a line of its own, which the readers of the
 *   take read as text, as GitHub shows it (`readComments()`);
 * - one inside a line (inline HTML) must close within its paragraph, which a `#` heading or a
 *   fence also ends, and is text otherwise; it is blanked out (each character but a line
 *   break as a space).
 *
 * A backslash escapes the character after it. Not read as the renderer reads it: a comment that
 * starts inside a list item or a block quote is inline here, and a comment block on the line
 * after an unclosed backtick is taken into a code span that a blank line would end
 * (docs/architecture.md, "Required fields").
 */
export function withoutComments(description: string): string {
  return readComments(description).text;
}

/**
 * `withoutComments()` and, by index into the lines of its text, the lines that hold the rest of
 * a comment block's last line. GitHub shows that rest as text, so the readers of the take read
 * it as text: it opens no heading and no fence and continues no criterion.
 */
function readComments(description: string): {
  text: string;
  rests: ReadonlySet<number>;
} {
  const text = linesOf(description).join("\n");
  const ahead = new Ahead(text);
  const rests = new Set<number>();
  let out = "";
  /** The line breaks in `out`: the index of the output line being written. */
  let breaks = 0;
  const countBreaks = (part: string) => {
    for (
      let at = part.indexOf("\n");
      at !== -1;
      at = part.indexOf("\n", at + 1)
    )
      breaks += 1;
  };
  let fence: string | null = null;
  let lineStart = 0;
  /** Where the next line break is, kept while the scan has not passed it. */
  let lineEnd = -1;
  const nextLineEnd = (from: number) => {
    if (lineEnd !== text.length && lineEnd < from) {
      const at = text.indexOf("\n", from);
      lineEnd = at === -1 ? text.length : at;
    }
    return lineEnd;
  };
  /** The scan moved over `start..end`, which may hold line breaks. */
  const movedOver = (start: number, end: number) => {
    if (nextLineEnd(start) < end)
      lineStart = text.lastIndexOf("\n", end - 1) + 1;
  };
  let i = 0;
  while (i < text.length) {
    if (i === lineStart) {
      const end = nextLineEnd(i);
      const line = text.slice(i, end);
      const marker: string | undefined =
        fence === null ? fenceRun(line) : undefined;
      if (fence !== null || marker !== undefined) {
        if (fence === null) fence = marker ?? null;
        else if (closesFence(line, fence)) fence = null;
        // The line and its line break: an empty line inside a fence must move on too.
        const next = Math.min(end + 1, text.length);
        out += text.slice(i, next);
        countBreaks(text.slice(i, next));
        i = next;
        lineStart = i;
        continue;
      }
    }
    const char = text[i] ?? "";
    if (char === "\n") {
      out += char;
      breaks += 1;
      i += 1;
      lineStart = i;
      continue;
    }
    if (char === "\\" && escapable(text[i + 1])) {
      out += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (char === "`") {
      let length = 1;
      while (text[i + length] === "`") length += 1;
      const close = ahead.run(length, i + length);
      const end =
        close !== -1 && close < ahead.paragraphEnd(i)
          ? close + length
          : i + length;
      out += text.slice(i, end);
      countBreaks(text.slice(i, end));
      movedOver(i, end);
      i = end;
      continue;
    }
    if (text.startsWith("<!--", i)) {
      const close = ahead.close(i + 2);
      const block =
        i - lineStart <= 3 && re("onlySpaces").test(text.slice(lineStart, i));
      if (block) {
        let end = close === -1 ? text.length : close + 3;
        const comment = text.slice(i, end);
        const kept = comment.replace(re("notLineBreak"), "");
        out += kept;
        breaks += kept.length;
        while (text[end] === " " || text[end] === "\t") end += 1;
        if (end < text.length && text[end] !== "\n") rests.add(breaks);
        movedOver(i, end);
        i = end;
        continue;
      }
      if (close === -1 || close >= ahead.inlineEnd(i)) {
        out += "<!--";
        i += 4;
        continue;
      }
      const end = close + 3;
      const gap = text.slice(i, end).replace(re("notLineBreak"), " ");
      out += gap;
      countBreaks(gap);
      movedOver(i, end);
      i = end;
      continue;
    }
    out += char;
    i += 1;
  }
  return { text: out, rests };
}

/**
 * The fields of a description: each `### <name>` heading outside a fenced code block opens one,
 * which runs to the next heading of level 1, 2 or 3 or the end. A heading of level 4 to 6 is
 * part of the field's text. Text before the first field, or after a heading of level 1 or 2,
 * belongs to no field. A fence that does not close runs to the end, so a heading after it is
 * text, as it is in the rendered description. HTML comments are not read (`withoutComments`).
 */
export function descriptionFields(description: string): DescriptionField[] {
  const found: { name: string; lines: string[] }[] = [];
  let current: { name: string; lines: string[] } | null = null;
  let fence: string | null = null;
  const read = readComments(description);
  for (const [index, line] of linesOf(read.text).entries()) {
    if (fence !== null) {
      if (closesFence(line, fence)) fence = null;
      current?.lines.push(line);
      continue;
    }
    if (read.rests.has(index)) {
      current?.lines.push(line);
      continue;
    }
    const marker = fenceRun(line);
    if (marker !== undefined) {
      fence = marker;
      current?.lines.push(line);
      continue;
    }
    const head = heading(line);
    if (head !== null && head.level <= 3) {
      current = head.level === 3 ? { name: head.text, lines: [] } : null;
      if (current !== null) found.push(current);
      continue;
    }
    current?.lines.push(line);
  }
  return found.map(({ name, lines }) => {
    let first = 0;
    let last = lines.length;
    while (first < last && (lines[first] ?? "").trim() === "") first += 1;
    while (last > first && (lines[last - 1] ?? "").trim() === "") last -= 1;
    return { name, text: lines.slice(first, last).join("\n") };
  });
}

/**
 * Whether a field holds nothing: only white space, HTML comments and fenced code blocks with
 * nothing in them, or `_No response_`, which a GitHub issue form writes for a field left empty.
 */
export function isEmptyField(text: string): boolean {
  const read = readComments(text);
  if (read.text.trim() === "_No response_") return true;
  let fence: string | null = null;
  for (const [index, line] of linesOf(read.text).entries()) {
    if (fence !== null) {
      if (closesFence(line, fence)) fence = null;
      else if (line.trim() !== "") return false;
      continue;
    }
    if (read.rests.has(index)) {
      if (line.trim() !== "") return false;
      continue;
    }
    const marker = fenceRun(line);
    if (marker !== undefined) fence = marker;
    else if (line.trim() !== "") return false;
  }
  return true;
}

/** A line that draws a rule or underlines a heading: `---`, `* * *`, `___`, `===`. */
function isRule(line: string): boolean {
  return re("rule").test(line);
}

/** The row under a table's header that aligns its columns: `| --- | :-: |`. */
function isTableDelimiter(line: string): boolean {
  return (
    line.includes("|") && line.includes("-") && re("tableDelimiter").test(line)
  );
}

/**
 * The criteria of a field's text, in order; HTML comments are not read (`withoutComments`).
 * Each line is one criterion, without its list marker and task box and without white space at
 * the ends; a heading (level 4 to 6 in a field) gives its text. A blank line, a line that holds
 * only a marker or a box, a rule and a table's delimiter row are none. A line that starts with
 * white space, carries no list marker and follows a criterion without a blank line between
 * continues it, joined with one space, so a line wrapped in the editor stays one criterion; a
 * line with a marker is a criterion of its own at any indentation, so a nested list gives one
 * criterion per item. A fenced code block right after a criterion's line continues it, fences
 * included; after a blank line, or with no criterion before it, it is a criterion of its own. A
 * block with nothing in it is none. `_No response_` gives none.
 */
export function criteriaOf(text: string): string[] {
  if (isEmptyField(text)) return [];
  const criteria: string[] = [];
  /** Whether the next line may continue the last criterion. */
  let open = false;
  /** The fenced block being read, with whether it continues the last criterion. */
  let block: { fence: string; lines: string[]; joins: boolean } | null = null;
  const add = (part: string, join: boolean) => {
    if (join && criteria.length > 0) {
      criteria[criteria.length - 1] =
        `${criteria[criteria.length - 1]} ${part}`;
    } else {
      criteria.push(part);
    }
  };
  const endBlock = (closed: boolean) => {
    if (block === null) return;
    const inner = block.lines.slice(1, closed ? -1 : undefined);
    if (inner.some((line) => line.trim() !== "")) {
      const parts = block.lines.map((line) => line.trim());
      add(parts.filter((part) => part !== "").join(" "), block.joins);
      open = true;
    }
    block = null;
  };
  const read = readComments(text);
  for (const [index, line] of linesOf(read.text).entries()) {
    if (block !== null) {
      block.lines.push(line);
      if (closesFence(line, block.fence)) endBlock(true);
      continue;
    }
    // The rest of a comment block's line is text: no fence, no heading, no continuation.
    const rest = read.rests.has(index);
    const marker = rest ? undefined : fenceRun(line);
    if (marker !== undefined) {
      block = { fence: marker, lines: [line], joins: open };
      continue;
    }
    const trimmed = line.trim();
    if (trimmed === "" || isRule(trimmed) || isTableDelimiter(trimmed)) {
      open = false;
      continue;
    }
    const head = rest ? null : heading(line);
    if (
      head === null &&
      !rest &&
      open &&
      re("indented").test(line) &&
      !re("listMarker").test(trimmed)
    ) {
      add(trimmed, true);
      continue;
    }
    const bare = (head?.text ?? trimmed)
      .replace(re("listMarker"), "")
      .replace(re("taskBox"), "")
      .trim();
    if (bare !== "") add(bare, false);
    // A heading is one line: the line after it starts a criterion of its own.
    open = bare !== "" && head === null;
  }
  endBlock(false);
  return criteria;
}

/** A link with where it starts in the description, so links keep the description's order. */
interface Found {
  at: number;
  link: string;
}

/**
 * The parts of a text that later readers must not see again, blanked at once (each character
 * but a line break as a space): one pass over the text, however many parts and however nested.
 */
function blanked(text: string, parts: readonly [number, number][]): string {
  if (parts.length === 0) return text;
  const depth = new Int32Array(text.length + 1);
  for (const [start, end] of parts) {
    depth[start] = (depth[start] ?? 0) + 1;
    depth[end] = (depth[end] ?? 0) - 1;
  }
  let out = "";
  let open = 0;
  let from = 0;
  for (let i = 0; i <= text.length; i += 1) {
    const before = open;
    open += depth[i] ?? 0;
    if (before === 0 && open > 0) {
      out += text.slice(from, i);
      from = i;
    } else if (before > 0 && open === 0) {
      out += text.slice(from, i).replace(re("notLineBreak"), " ");
      from = i;
    }
  }
  return out + text.slice(from);
}

/**
 * The code spans of a text without comments: a run of backticks up to the next run of the same
 * length within its paragraph (CommonMark), outside an escape. Each is given with its text.
 */
function codeSpans(
  text: string,
): { start: number; end: number; inner: string }[] {
  const ahead = new Ahead(text);
  const spans: { start: number; end: number; inner: string }[] = [];
  for (let i = 0; i < text.length; ) {
    const char = text[i];
    if (char === "\\" && escapable(text[i + 1])) {
      i += 2;
      continue;
    }
    if (char !== "`") {
      i += 1;
      continue;
    }
    let length = 1;
    while (text[i + length] === "`") length += 1;
    const close = ahead.run(length, i + length);
    if (close === -1 || close >= ahead.paragraphEnd(i)) {
      i += length;
      continue;
    }
    spans.push({
      start: i,
      end: close + length,
      inner: text.slice(i + length, close),
    });
    i = close + length;
  }
  return spans;
}

/**
 * The `<a>` and `<img>` elements of a text: where each starts and ends, and the `href` of an
 * `<a>` or the `src` of an `<img>`. An element is read by the grammar of an HTML open tag, so a
 * quoted value may hold `>`, and one that is not a tag (no `>`, an attribute that cannot be one)
 * is none. An attribute of the other element (`<a src>`, `<img href>`) is no link.
 */
function elements(
  text: string,
): { start: number; end: number; link: string | undefined }[] {
  const found: { start: number; end: number; link: string | undefined }[] = [];
  let after = 0;
  for (const match of text.matchAll(re("tagStart"))) {
    if (match.index < after) continue;
    const wanted = (match[1] ?? "").toLowerCase() === "a" ? "href" : "src";
    let at = match.index + match[0].length;
    let link: string | undefined;
    for (;;) {
      const attributes = re("attribute");
      attributes.lastIndex = at;
      const attribute = attributes.exec(text);
      if (attribute === null) break;
      if ((attribute[1] ?? "").toLowerCase() === wanted && link === undefined) {
        link = attribute[2] ?? attribute[3] ?? attribute[4];
      }
      at = attributes.lastIndex;
    }
    const tagEnd = re("tagEnd");
    tagEnd.lastIndex = at;
    if (tagEnd.exec(text) === null) continue;
    found.push({ start: match.index, end: tagEnd.lastIndex, link });
    after = tagEnd.lastIndex;
  }
  return found;
}

/** cmark-gfm gives up on a link destination nested deeper than this in parentheses. */
const MAX_PARENTHESES = 32;

/**
 * White space inside a link's parentheses: spaces and tabs, with at most one line break that
 * does not start a blank line. Returns where it ends.
 */
function linkSpace(text: string, from: number): number {
  let i = from;
  while (text[i] === " " || text[i] === "\t") i += 1;
  if (text[i] === "\n") {
    let j = i + 1;
    while (text[j] === " " || text[j] === "\t") j += 1;
    if (text[j] !== "\n" && j < text.length) i = j;
  }
  return i;
}

/**
 * The destination and the end of an inline link's `(dest "title")` part that starts after its
 * `(`, or null when there is none (CommonMark). Reads each character once.
 */
function inlineTail(
  text: string,
  from: number,
): { destination: string; end: number } | null {
  let i = linkSpace(text, from);
  let destination: string;
  if (text[i] === "<") {
    const start = i + 1;
    for (i = start; i < text.length; i += 1) {
      const char = text[i];
      if (char === "\\" && escapable(text[i + 1])) {
        i += 1;
        continue;
      }
      if (char === ">" || char === "<" || char === "\n") break;
    }
    if (text[i] !== ">") return null;
    destination = text.slice(start, i);
    i += 1;
  } else {
    const start = i;
    let depth = 0;
    for (; i < text.length; i += 1) {
      const char = text[i] ?? "";
      if (char === "\\" && escapable(text[i + 1])) {
        i += 1;
        continue;
      }
      if (re("destinationEnd").test(char)) break;
      if (char === "(") {
        depth += 1;
        if (depth > MAX_PARENTHESES) return null;
      } else if (char === ")") {
        if (depth === 0) break;
        depth -= 1;
      }
    }
    if (depth !== 0) return null;
    destination = text.slice(start, i);
  }
  const beforeTitle = i;
  i = linkSpace(text, i);
  const opener = text[i];
  if (i > beforeTitle && (opener === '"' || opener === "'" || opener === "(")) {
    const closer = opener === "(" ? ")" : opener;
    for (i += 1; i < text.length; i += 1) {
      const char = text[i];
      if (char === "\\" && escapable(text[i + 1])) {
        i += 1;
        continue;
      }
      if (char === closer) break;
      if (opener === "(" && char === "(") return null;
      if (char === "\n" && blankLineAfter(text, i)) return null;
    }
    if (text[i] !== closer) return null;
    i = linkSpace(text, i + 1);
  }
  if (text[i] !== ")") return null;
  return { destination, end: i + 1 };
}

/**
 * The inline links and images of a text without comments, code spans and HTML elements, by the
 * bracket rules of CommonMark: an unescaped `[` or `![` opens, the next `]` closes the one opened
 * last, and a `(…)` right after it makes a link of them. The text may run over lines but not over
 * a blank line. A link deactivates the `[` opened before it (a link holds no link); an image
 * does not, so a badge, an image inside a link, gives both. One pass, each `(…)` read once.
 */
function inlineLinks(
  text: string,
): { start: number; end: number; link: string }[] {
  const found: { start: number; end: number; link: string }[] = [];
  const openers: { at: number; image: boolean }[] = [];
  /** Where the opener of the last link (not image) stood: a `[` before it is inactive. */
  let lastLink = -1;
  for (let i = 0; i < text.length; ) {
    const char = text[i];
    if (char === "\\" && escapable(text[i + 1])) {
      i += 2;
      continue;
    }
    // A backslash at a line's end is a line break; the line end itself is read below.
    if (char === "\\" && text[i + 1] === "\n") {
      i += 1;
      continue;
    }
    if (char === "\n") {
      if (blankLineAfter(text, i)) openers.length = 0;
      i += 1;
      continue;
    }
    if (char === "!" && text[i + 1] === "[") {
      openers.push({ at: i, image: true });
      i += 2;
      continue;
    }
    if (char === "[") {
      openers.push({ at: i, image: false });
      i += 1;
      continue;
    }
    if (char !== "]") {
      i += 1;
      continue;
    }
    const opener = openers.pop();
    i += 1;
    if (opener === undefined || text[i] !== "(") continue;
    if (!opener.image && opener.at < lastLink) continue;
    const tail = inlineTail(text, i + 1);
    if (tail === null) continue;
    found.push({ start: opener.at, end: tail.end, link: tail.destination });
    if (!opener.image) lastLink = opener.at;
    i = tail.end;
  }
  return found;
}

/**
 * A URL GFM ends before trailing punctuation, and before a `)` or `]` it does not open. The
 * brackets are counted once, so a long run of them is trimmed in one pass.
 */
function trimUrl(url: string): string {
  const count = (char: string) => url.split(char).length - 1;
  const open: Record<string, number> = { ")": count("("), "]": count("[") };
  const closed: Record<string, number> = { ")": count(")"), "]": count("]") };
  let end = url.length;
  for (;;) {
    const last = url[end - 1] ?? "";
    if ("?!.,:;*_~'\"".includes(last)) {
      end -= 1;
      continue;
    }
    const opened = open[last];
    const shut = closed[last];
    if (opened !== undefined && shut !== undefined && shut > opened) {
      closed[last] = shut - 1;
      end -= 1;
      continue;
    }
    return url.slice(0, end);
  }
}

/**
 * The links of a description, each once, in the order they first appear: the destination of a
 * Markdown link or image (`[text](dest)`, `![alt](dest)`, the text over lines or with escaped
 * brackets, the destination with parentheses nested up to 32 deep, a title with escaped quotes)
 * and of a link reference definition (`[name]: dest`, the destination on the same line or the
 * next, the label with escaped brackets), the `href` of an `<a>` and the `src` of an `<img>`
 * element (one used as a link's text too), an autolink (`<https://…>`), a bare URL that starts
 * with `http://`, `https://` or `www.` and has a host (it ends before white space, `<`, `>` and
 * `|`), and a code span whose whole text is a path that `isPath` finds in the repository. A
 * destination that is empty or only a fragment (`#part`, a place in the item itself) is none.
 * Nothing inside a fenced code block or an HTML comment counts, and a code span counts only as
 * a path. A reference such as `#12` is no link: it becomes one only when the tracker renders
 * it. Two links are the same when they are written the same. Each reader here moves forward
 * through the text and does not go back over it, so that a large description of a shape that
 * makes a backtracking pattern slow is still read at once (test/fields.test.ts).
 */
export function linksOf(
  description: string,
  isPath: (path: string) => boolean,
): string[] {
  const found: Found[] = [];
  let fence: string | null = null;
  const read = readComments(description);
  let text = linesOf(read.text)
    .map((line, index) => {
      if (fence !== null) {
        if (closesFence(line, fence)) fence = null;
        return " ".repeat(line.length);
      }
      const marker = read.rests.has(index) ? undefined : fenceRun(line);
      if (marker !== undefined) {
        fence = marker;
        return " ".repeat(line.length);
      }
      return line;
    })
    .join("\n");
  const spans = codeSpans(text);
  for (const span of spans) {
    const inner = span.inner.replace(re("lineFeed"), " ");
    const path = re("paddedSpan").test(inner) ? inner.slice(1, -1) : inner;
    const bare = path.endsWith("/") ? path.slice(0, -1) : path;
    if (re("spanPath").test(bare) && isPath(bare)) {
      found.push({ at: span.start, link: bare });
    }
  }
  text = blanked(
    text,
    spans.map((span) => [span.start, span.end]),
  );
  // Before the Markdown links, so an image element used as a link's text keeps its `src`.
  const tags = elements(text);
  for (const tag of tags) {
    if (tag.link !== undefined) found.push({ at: tag.start, link: tag.link });
  }
  text = blanked(
    text,
    tags.map((tag) => [tag.start, tag.end]),
  );
  const links = inlineLinks(text);
  for (const link of links) found.push({ at: link.start, link: link.link });
  text = blanked(
    text,
    links.map((link) => [link.start, link.end]),
  );
  const rest: [number, number][] = [];
  for (const match of text.matchAll(re("definition"))) {
    const link = match[1] ?? match[2];
    if (link !== undefined) found.push({ at: match.index, link });
    rest.push([match.index, match.index + match[0].length]);
  }
  // Definitions go first, so an autolink in a label is not read.
  text = blanked(text, rest);
  const autolinks: [number, number][] = [];
  for (const match of text.matchAll(re("autolink"))) {
    if (match[1] !== undefined) found.push({ at: match.index, link: match[1] });
    autolinks.push([match.index, match.index + match[0].length]);
  }
  text = blanked(text, autolinks);
  for (const match of text.matchAll(re("bareUrl"))) {
    const url = trimUrl(match[0]);
    if (re("hostedUrl").test(url)) found.push({ at: match.index, link: url });
  }
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const { link: raw } of found.sort((a, b) => a.at - b.at)) {
    const link = raw.trim();
    if (link === "" || link.startsWith("#") || seen.has(link)) continue;
    seen.add(link);
    ordered.push(link);
  }
  return ordered;
}
