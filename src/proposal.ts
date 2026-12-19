// The reader of a proposal, the file the step `propose` writes (#109): a function from the
// file's bytes to the proposal, or to everything wrong with it. Lines for the program and text
// for the person stand in different sections, and a program section holds only lines of its own
// shapes, so nothing here looks for meaning in free text: what has no shape is refused.

import { isUtf8 } from "node:buffer";
import { withoutBlock } from "./block.ts";
import { fenceRun, isNone, markdownLines } from "./completeness.ts";

export const EXITS = [
  "one-item",
  "spec",
  "brainstorm",
  "drop",
  "postpone",
] as const;
export type Exit = (typeof EXITS)[number];

export const LETTERS = ["A", "B", "C"] as const;
export type Letter = (typeof LETTERS)[number];

/** Identifiers are kept as written: `P1`, `D1`, `Q1`, `U1`. */
export interface Proposal {
  title: string;
  parts: Part[];
}

export interface Part {
  id: string;
  title: string;
  /** Like `message`, the lines joined with `\n`, whatever line endings the file has. */
  diagnosis: string;
  notMeasured: { id: string; what: string; add: string }[];
  options: Option[];
  /** The strongest argument for doing nothing. */
  against: string;
  recommendation: { letter: Letter; because: string; exit: Exit };
  decisions: { id: string; text: string }[];
  questions: Question[];
  /** Null when the file says `None.`. */
  message: string | null;
}

export interface Option {
  letter: Letter;
  simplest: boolean;
  text: string;
  effect: string;
  cost: string;
  lacks: string;
}

/** `person` runs the topic, `source` brought it. */
export type Question =
  | { id: string; to: "person"; text: string }
  | { id: string; to: "source"; text: string; assume: string };

/** Each problem is `line <n>: <reason>`, counted from the start of the file, in that order. */
export type ProposalReading =
  | { proposal: Proposal; problems: [] }
  | { proposal: null; problems: string[] };

/** The sections of a part, in the order they stand. */
const SECTIONS = [
  "Diagnosis",
  "Not measured",
  "Options",
  "Against doing it",
  "Recommendation",
  "Decisions",
  "Questions",
  "Message",
] as const;
type SectionName = (typeof SECTIONS)[number];

/**
 * How a program line starts, for finding one in prose. Any bullet and any indent count, because
 * the rendered file shows them alike.
 */
const PROGRAM_STARTS: readonly (readonly [SectionName, RegExp])[] = [
  ["Not measured", /^\s*[-*+]\s+U\d+:/],
  [
    "Options",
    /^\s*[-*+]\s+(?:Option|Effect|Cost|Lacks) [A-Z](?: \(simplest\))?:/,
  ],
  ["Against doing it", /^\s*[-*+]\s+Against:/],
  ["Recommendation", /^\s*[-*+]\s+(?:Recommended|Exit):/],
  ["Decisions", /^\s*[-*+]\s+D\d+:/],
  ["Questions", /^\s*[-*+]\s+Q\d+(?: \([^()]*\))?:/],
];

const DETAILS = ["Effect", "Cost", "Lacks"] as const;
type Detail = (typeof DETAILS)[number];

/** A line of only `=` or `-`, which makes a heading of the paragraph line above it. */
const UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/;
const RULE = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const QUOTE = /^ {0,3}>/;
const LIST_MARK = /^( {0,3}(?:[-*+]|\d{1,9}[.)]))(?:([ \t]+)|$)/;
/** A list mark that starts a list right below text: no other number, and nothing empty, does. */
const STARTS_LIST_IN_TEXT = /^ {0,3}(?:[-*+]|0*1[.)])[ \t]+\S/;

/** A fence too far in for `markdownLines()`, which opens a code block in a list item. */
const FENCE_DEEP = /^[ \t]+(?:`{3}|~{3})/;

/** The second row of a table, without the blanks around it: `| --- | :-: |`. */
const DELIMITERS =
  /^(?=[^|]*\|)\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?$/;
/** Where GitHub cuts a row into cells, also inside a code span. */
const CELL_END = /(?<!\\)\|/g;

/** Every list mark and `>` a line starts with, each with one blank behind it. */
const MARKS = /^(?: {0,3}(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t]|$))[ \t]?)+/;

/** A comment that starts a line is a block of its own, up to the line with its `-->`. */
const COMMENT = /^ {0,3}<!--/;

/** A tag, whatever its name, which GitHub does not show (CommonMark, "Raw HTML"). */
const TAG =
  "</[a-z][a-z\\d-]*\\s*>|<[a-z][a-z\\d-]*(?:\\s+[a-z_:][\\w.:-]*(?:\\s*=\\s*(?:[^\\s\"'=<>`]+|'[^']*'|\"[^\"]*\"))?)*\\s*/?>";
/** The tags that start a block wherever they start a line, also when they do not end there. */
const BLOCK_TAG =
  /^ {0,3}<(?:(?:script|pre|style|textarea)(?=[\s>]|$)|\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|source|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?=\s|\/?>|$))/i;

/** What can hide the text behind it on GitHub: a comment and its like. */
const HIDES = /<!--|<[!?]/;

/**
 * The start of a part's heading, the one line a code block may not hold: where GitHub ends a
 * block earlier than `markdownLines()`, such as one opened on a bullet's own line, the part
 * would vanish into the section above it.
 */
const PART_START = /^ {0,3}##[ \t]+P\d/;

/**
 * A fenced code block opened on a list item's own line. `markdownLines()` sees no opening there
 * and takes the closing line for one, so a section below it could vanish into the text. As for
 * any fence, a backtick after a run of backticks makes it text.
 */
const FENCE_IN_ITEM = /^\s*(?:[-*+]|\d{1,9}[.)])[ \t]+(?:`{3,}[^`]*$|~{3,})/;

export interface Line {
  n: number;
  text: string;
  fenced: boolean;
  fence?: "open" | "close" | undefined;
  /** Whether it is a list item, a quote or a rule, under which `---` is a rule. */
  item?: boolean;
}

/** What a line is in the blocks GitHub reads. */
export interface Block {
  item: boolean;
  /** Where the comment the line stands in starts, when it is a block of its own, or null. */
  html: number | null;
  /** Whether the line goes on with the paragraph of the line above it. */
  goesOn: boolean;
  /** How many cells the head of the table has that the line is a row of, or null. */
  table: number | null;
}

interface Section {
  /** The line of its heading. */
  n: number;
  lines: Line[];
}

interface RawPart {
  id: string;
  title: string;
  n: number;
  sections: Map<SectionName, Section>;
}

export type Refuse = (n: number, reason: string) => void;
/** Checks the next number of one kind of identifier and gives the identifier as written. */
type Numbering = (digits: string, n: number) => string;

/**
 * Reads the file after winch's block, which may be missing. It takes the bytes, so that no
 * caller can decode them first and lose what was not UTF-8.
 */
export function readProposal(content: Buffer): ProposalReading {
  if (!isUtf8(content)) {
    return {
      proposal: null,
      problems: [
        `line ${firstLineNotUtf8(content)}: the file is not UTF-8 text`,
      ],
    };
  }
  const found: { n: number; reason: string }[] = [];
  const refuse: Refuse = (n, reason) => {
    found.push({ n, reason });
  };
  const lines = linesOf(content, refuse);
  const { title, parts: raw } = split(lines, refuse);
  const numbers = {
    D: numbering("D", refuse),
    Q: numbering("Q", refuse),
    U: numbering("U", refuse),
  };
  const parts = raw
    .map((part) => readPart(part, numbers, refuse))
    .filter((part) => part !== null);
  if (found.length > 0) {
    return {
      proposal: null,
      problems: found
        .sort((a, b) => a.n - b.n)
        .map(({ n, reason }) => `line ${n}: ${reason}`),
    };
  }
  return { proposal: { title, parts }, problems: [] };
}

export function firstLineNotUtf8(content: Buffer): number {
  let n = 1;
  for (let start = 0; ; n++) {
    const end = content.indexOf("\n", start);
    if (end === -1 || !isUtf8(content.subarray(start, end))) return n;
    start = end + 1;
  }
}

function linesOf(content: Buffer, refuse: Refuse): Line[] {
  const text = content.toString("utf8");
  const agents = withoutBlock(text);
  const block = text.slice(0, text.length - agents.length);
  const offset = block.split("\n").length;
  const scanned = markdownLines(agents);
  let unclosed = scanned.length;
  for (const [index, { fence }] of scanned.entries()) {
    if (fence === "open") unclosed = index;
    if (fence === "close") unclosed = scanned.length;
  }
  if (unclosed < scanned.length) {
    refuse(offset + unclosed, "the fenced code block is not closed");
  }
  const lines: Line[] = scanned.map(({ raw, line, fenced, fence }, index) => ({
    n: offset + index,
    // A lone `\r` is no line ending of a proposal: kept in the line, it fits no shape.
    text: raw.endsWith("\r") ? raw : line,
    // Read on after a fence that never closes, or the sections below it would all be missing.
    fenced: fenced && index < unclosed,
    fence,
  }));
  const blocks = blocksOf(lines);
  const shown = withoutCode(lines, blocks);
  for (const [index, line] of lines.entries()) {
    const hides = HIDES.exec(shown[index] ?? "")?.[0];
    if (hides !== undefined) {
      refuse(
        line.n,
        `"${hides}" can hide what stands behind it on GitHub: leave it out, or write it in backticks on one line`,
      );
    }
    line.item = blocks[index]?.item ?? false;
  }
  for (const { index, reason } of pageProblems(lines, blocks, shown)) {
    refuse(lines[index]?.n ?? offset, reason);
  }
  return lines;
}

/**
 * The blocks of the lines, as far as a refusal needs them. A line in doubt, such as one indented
 * less than the last list item, is text: that refuses a right file rather than miss a heading.
 * Tags start no block here, because a text that holds one is refused.
 */
export function blocksOf(lines: readonly Omit<Line, "n">[]): Block[] {
  const found: Block[] = [];
  let comment: number | null = null;
  /**
   * The paragraph the line above stands in: none, one of plain text, or one of a list or quote.
   * Below a row of a table it is unsure, and the reading that refuses holds.
   */
  let above: "none" | "text" | "item" | "unsure" = "none";
  let quoted = false;
  let table: number | null = null;
  /** How far a line must be indented to stand in the last list item; 0 without one. */
  let indent = 0;
  const blockOf = (line: Omit<Line, "n">, index: number): Block => {
    const { text } = line;
    const wasQuoted = quoted;
    const head = table;
    quoted = false;
    table = null;
    const alone = { item: false, html: null, goesOn: false, table: null };
    if (comment !== null) {
      const html = comment;
      if (text.includes("-->")) comment = null;
      return { ...alone, html };
    }
    if (isBlank(text)) {
      above = "none";
      return alone;
    }
    const isRule = !line.fenced && RULE.test(text);
    if (
      line.fenced ||
      headingLevel(line) > 0 ||
      isRule ||
      (above === "text" && UNDERLINE.test(text))
    ) {
      above = "none";
      indent = 0;
      return { ...alone, item: isRule };
    }
    if (COMMENT.test(text)) {
      if (!text.includes("-->")) comment = index;
      above = "none";
      indent = 0;
      return { ...alone, html: index };
    }
    const blanks = columns(/^[ \t]*/.exec(text)?.[0] ?? "");
    /** The line as one below a line of a paragraph or of a table. */
    const below = (): Block => {
      if (head !== null) {
        above = "unsure";
        if (quoted !== wasQuoted || blanks < indent) return alone;
        table = head;
        return { ...alone, table };
      }
      const first = lines[index - 1]?.text ?? "";
      if (
        DELIMITERS.test(text.replace(MARKS, "").trim()) &&
        cellsOf(text) === cellsOf(first)
      ) {
        above = "unsure";
        table = cellsOf(text);
        const row = found.at(-1);
        if (row !== undefined) Object.assign(row, { goesOn: false, table });
        return { ...alone, table };
      }
      return { ...alone, goesOn: true };
    };
    const inside = startsText(text.replace(MARKS, "")) ? "item" : "none";
    if (QUOTE.test(text)) {
      const goesOn = wasQuoted && above !== "none";
      above = inside;
      indent = 0;
      quoted = true;
      return { ...(goesOn ? below() : alone), item: true };
    }
    const mark = LIST_MARK.exec(text);
    const inText = above === "text" || above === "unsure";
    if (mark !== null && (!inText || STARTS_LIST_IN_TEXT.test(text))) {
      above = inside;
      indent = columns(`${mark[1] ?? ""}${mark[2] ?? " "}`);
      quoted = MARKS.exec(text)?.[0].includes(">") ?? false;
      return { ...alone, item: true };
    }
    if (indent > 0 && FENCE_DEEP.test(text)) {
      above = "none";
      // What follows may be its code or the end of the item, so no list is open for sure.
      indent = 0;
      return alone;
    }
    if (above !== "none") return below();
    const inItem = indent > 0 && blanks >= indent;
    if (!inItem) indent = 0;
    // Indented by four it is code, not the start of a paragraph.
    if (blanks - indent < 4) above = inItem ? "item" : "text";
    return alone;
  };
  for (const [index, line] of lines.entries()) found.push(blockOf(line, index));
  return found;
}

/** Whether what stands behind the marks of a list item or a quote starts a paragraph. */
function startsText(text: string): boolean {
  return !(
    isBlank(text) ||
    /^(?: {4}| {0,3}\t)/.test(text) ||
    headingLevel({ text, fenced: false }) > 0 ||
    RULE.test(text) ||
    fenceRun(text) !== undefined ||
    COMMENT.test(text)
  );
}

/** How many cells a row of a table has; a `|` at either end is none of its own. */
function cellsOf(row: string): number {
  const cells = row.replace(MARKS, "").trim().split(CELL_END);
  if (cells.length > 1 && cells[0] === "") cells.shift();
  if (cells.length > 1 && cells.at(-1) === "") cells.pop();
  return cells.length;
}

/** How wide the start of a line is: a tab goes on to the next fourth column. */
function columns(start: string): number {
  let width = 0;
  for (const char of start) width += char === "\t" ? 4 - (width % 4) : 1;
  return width;
}

/** The lines of each paragraph, heading and list item, as their indexes; none of code or comments. */
export function paragraphsOf(
  lines: readonly Omit<Line, "n">[],
  blocks: readonly Block[],
): number[][] {
  const found: number[][] = [];
  for (const [index, { fenced }] of lines.entries()) {
    const block = blocks[index];
    if (fenced || block === undefined || block.html !== null) continue;
    if (block.goesOn) found.at(-1)?.push(index);
    else found.push([index]);
  }
  return found;
}

/**
 * The text with what its code spans hold as blanks. A span ends at the next run of as many
 * backticks. Each length's runs are walked once, so that a long text takes linear time.
 */
export function withoutCodeSpans(text: string): string {
  const runs = new Map<number, number[]>();
  for (const { 0: run, index } of text.matchAll(/`+/g)) {
    const same = runs.get(run.length);
    if (same === undefined) runs.set(run.length, [index]);
    else same.push(index);
  }
  for (const same of runs.values()) same.reverse();
  let out = "";
  let from = 0;
  const token = /\\[^\n]|`+/g;
  for (let match = token.exec(text); match; match = token.exec(text)) {
    if (match[0].startsWith("\\")) continue;
    const inner = token.lastIndex;
    const same = runs.get(match[0].length) ?? [];
    while ((same.at(-1) ?? inner) < inner) same.pop();
    const end = same.at(-1);
    if (end === undefined) continue;
    out += text.slice(from, inner);
    out += text.slice(inner, end).replace(/[^\n]/g, " ");
    from = end;
    token.lastIndex = end + match[0].length;
  }
  return out + text.slice(from);
}

/**
 * Each line without its code. A span counts only when it stands on one line and also in the whole
 * paragraph: a run of backticks may belong to the line above. In a table it ends with its cell.
 */
export function withoutCode(
  lines: readonly Omit<Line, "n">[],
  blocks: readonly Block[],
): string[] {
  const out = lines.map(({ text, fenced }) => (fenced ? "" : text));
  for (const paragraph of paragraphsOf(lines, blocks)) {
    const texts = paragraph.map((index) => lines[index]?.text ?? "");
    const [first = 0] = paragraph;
    if (blocks[first]?.table !== null) {
      const cells = (texts[0] ?? "").split(CELL_END);
      out[first] = cells.map(withoutCodeSpans).join("|");
      continue;
    }
    const whole = withoutCodeSpans(texts.join("\n")).split("\n");
    for (const [at, index] of paragraph.entries()) {
      const alone = withoutCodeSpans(texts[at] ?? "");
      const together = whole[at] ?? "";
      out[index] =
        alone === together
          ? alone
          : Array.from({ length: alone.length }, (_, i) =>
              alone[i] === " " ? together[i] : alone[i],
            ).join("");
    }
  }
  return out;
}

/** The tags of a text without its code; none of a comment. `html` is one that starts with it. */
function tagsOf(text: string, html: boolean): { at: number; tag: string }[] {
  const found: { at: number; tag: string }[] = [];
  // A backslash escapes nothing on the lines of a comment.
  const token = new RegExp(`${html ? "" : "\\\\.|"}<!--|${TAG}`, "gi");
  let closes = true;
  for (let match = token.exec(text); match; match = token.exec(text)) {
    const [tag] = match;
    if (tag.startsWith("\\")) continue;
    if (tag === "<!--") {
      const end: number = closes ? text.indexOf("-->", match.index + 2) : -1;
      closes = end !== -1;
      if (closes) token.lastIndex = end + 3;
    } else found.push({ at: match.index, tag });
  }
  return found;
}

/**
 * What GitHub does not show of the lines: tags, and the cells of a row that the head of its table
 * has no place for. `shown` are the lines without their code.
 */
export function pageProblems(
  lines: readonly Omit<Line, "n">[],
  blocks: readonly Block[],
  shown: readonly string[],
): { index: number; reason: string }[] {
  const texts: { start: number; html: boolean; lines: string[] }[] = [];
  const tags = shown.map(() => new Set<string>());
  for (const [index, text] of shown.entries()) {
    const { html = null, goesOn = false } = blocks[index] ?? {};
    if (goesOn || (html !== null && html !== index)) {
      // The mark of a quote stands in no tag that goes over the end of a line.
      texts.at(-1)?.lines.push(goesOn ? text.replace(/^[ \t>]+/, "") : text);
    } else texts.push({ start: index, html: html !== null, lines: [text] });
  }
  for (const { start, html, lines: parts } of texts) {
    const text = parts.join("\n");
    let index = start;
    let from = 0;
    for (const { at, tag } of tagsOf(text, html)) {
      index += text.slice(from, at).split("\n").length - 1;
      from = at;
      tags[index]?.add(tag.replace(/\s+/g, " "));
    }
  }
  return shown.flatMap((text, index) => {
    const { html = null, table = null } = blocks[index] ?? {};
    const named = tags[index] ?? new Set();
    // It ends the paragraph above it, so it is a tag also where a comment seems to hold it.
    const starts = BLOCK_TAG.exec(text.replace(MARKS, ""))?.[0].trim();
    if (named.size === 0 && html === null && starts !== undefined) {
      named.add(starts);
    }
    const reasons = [...named].map(
      (tag) =>
        `"${tag}" is a tag, which GitHub does not show: write it in backticks on one line, or leave it out`,
    );
    if (table !== null && cellsOf(lines[index]?.text ?? "") > table) {
      reasons.push(
        "the row has more cells than the head of its table, and GitHub drops the rest: write `\\|` for a `|` inside a cell",
      );
    }
    return reasons.map((reason) => ({ index, reason }));
  });
}

export function numbering(prefix: string, refuse: Refuse): Numbering {
  let next = 1;
  return (digits, n) => {
    const id = `${prefix}${digits}`;
    if (id !== `${prefix}${next}`) {
      refuse(n, `expected ${prefix}${next}, got ${id}`);
    }
    // Goes on from what stands there, so one wrong number is one problem.
    next = Number(digits) + 1;
    return id;
  };
}

/**
 * Why a line of free text may not open a code block, or null. Inside a list item GitHub also ends
 * a block with the item, and reads its indent from the item's text, so it can end at another line
 * than in `markdownLines()`, and what stands between the two lines vanishes for one of them. A
 * block that starts at the left edge is in no list item.
 */
export function fenceProblem(line: Omit<Line, "n">): string | null {
  if (line.fence === "open" && /^\s/.test(line.text)) {
    return `"${line.text}" is read as the opening of a code block, but has a blank before it: start the block at the left edge`;
  }
  if (!line.fenced && FENCE_IN_ITEM.test(line.text)) {
    return `"${line.text}" opens a code block on the line of a list item: start the block on a line of its own`;
  }
  return null;
}

export function isBlank(text: string): boolean {
  return text.trim() === "";
}

/** The level of the ATX heading a line is in the rendered file, or 0. */
export function headingLevel({ text, fenced }: Omit<Line, "n">): number {
  const marks = fenced ? null : /^ {0,3}(#{1,6})(?:\s|$)/.exec(text);
  return marks?.[1]?.length ?? 0;
}

/** Whether a line outside a code block makes a heading of the line above it. */
export function underlines(
  line: Omit<Line, "n">,
  above: Omit<Line, "n"> | undefined,
): boolean {
  return (
    UNDERLINE.test(line.text) &&
    above !== undefined &&
    !above.fenced &&
    !isBlank(above.text) &&
    !UNDERLINE.test(above.text) &&
    above.item !== true &&
    headingLevel(above) === 0
  );
}

function notALine(section: string, line: Line, refuse: Refuse): void {
  refuse(line.n, `not a line of "${section}": "${line.text}"`);
}

/** The title and the parts with the lines of their sections; checks headings, not content. */
function split(
  lines: readonly Line[],
  refuse: Refuse,
): { title: string; parts: RawPart[] } {
  const top = lines[0]?.n ?? 1;
  const start = lines.findIndex(({ text }) => !isBlank(text));
  const first = lines[start];
  const title =
    start === 0
      ? (/^# Proposal: (.*)$/.exec(first?.text ?? "")?.[1]?.trim() ?? "")
      : "";
  if (title === "") {
    refuse(top, 'the file does not start with "# Proposal: <title>"');
  }
  const titled = first !== undefined && headingLevel(first) === 1;

  const parts: RawPart[] = [];
  const number = numbering("P", refuse);
  const open = (digits: string, partTitle: string, n: number): RawPart => {
    const part = {
      id: number(digits, n),
      title: partTitle,
      n,
      sections: new Map(),
    };
    parts.push(part);
    return part;
  };
  let part: RawPart | undefined;
  let section: Section | undefined;
  /** What a line outside every section stands in; null below an unknown heading. */
  let outside: string | null = "Proposal";
  let previous = -1;
  for (const line of lines.slice(titled ? start + 1 : Math.max(start, 0))) {
    const level = headingLevel(line);
    if (level === 0 || level > 3) {
      if (section !== undefined) section.lines.push(line);
      else if (outside !== null && !isBlank(line.text)) {
        notALine(outside, line, refuse);
      }
      continue;
    }
    section = undefined;
    outside = null;
    const heading = /^## P(\d{1,9}): (.*)$/.exec(line.text);
    const partTitle = heading?.[2]?.trim() ?? "";
    if (partTitle !== "") {
      part = open(heading?.[1] ?? "", partTitle, line.n);
      outside = part.id;
      previous = -1;
      continue;
    }
    const index = SECTIONS.findIndex((name) => line.text === `### ${name}`);
    const name = SECTIONS[index];
    if (name === undefined) {
      refuse(line.n, `unknown heading "${line.text}"`);
      continue;
    }
    if (part === undefined) {
      refuse(top, 'no part "## P1: <title>"');
      part = open("1", "", top);
    }
    section = part.sections.get(name);
    if (section !== undefined) {
      refuse(line.n, `section "${name}" stands twice`);
      continue;
    }
    if (index < previous) {
      refuse(line.n, `section "${name}" is out of order`);
    }
    previous = index;
    section = { n: line.n, lines: [] };
    part.sections.set(name, section);
  }
  if (parts.length === 0) refuse(top, 'no part "## P1: <title>"');
  return { title, parts };
}

/** The part, or null when something it needs was refused. */
function readPart(
  part: RawPart,
  numbers: Record<"D" | "Q" | "U", Numbering>,
  refuse: Refuse,
): Part | null {
  for (const name of SECTIONS) {
    if (!part.sections.has(name)) {
      refuse(part.n, `section "${name}" is missing`);
    }
  }
  const diagnosis = readProse("Diagnosis", part, refuse);
  const notMeasured = readNotMeasured(part, numbers.U, refuse);
  const options = readOptions(part, refuse);
  const against = readAgainst(part, refuse);
  const recommendation = readRecommendation(part, options, refuse);
  const decisions = readDecisions(part, numbers.D, refuse);
  const message = readProse("Message", part, refuse);
  const questions = readQuestions(part, numbers.Q, message === null, refuse);
  if (
    typeof diagnosis !== "string" ||
    message === undefined ||
    against === undefined ||
    recommendation === undefined
  ) {
    return null;
  }
  return {
    id: part.id,
    title: part.title,
    diagnosis,
    notMeasured,
    options,
    against,
    recommendation,
    decisions,
    questions,
    message,
  };
}

/**
 * The text of a prose section without the blank lines at its ends; null for a message that is
 * `None.`, undefined when the section is missing or says nothing.
 */
function readProse(
  name: "Diagnosis" | "Message",
  part: RawPart,
  refuse: Refuse,
): string | null | undefined {
  const section = part.sections.get(name);
  if (section === undefined) return undefined;
  const { lines } = section;
  for (const [index, line] of lines.entries()) {
    const fence = fenceProblem(line);
    if (fence !== null) refuse(line.n, fence);
    if (line.fenced) {
      if (PART_START.test(line.text)) {
        refuse(
          line.n,
          `"${line.text}" looks like the heading of a part, but stands in a fenced code block`,
        );
      }
      continue;
    }
    const like = PROGRAM_STARTS.find(([, start]) => start.test(line.text));
    if (like !== undefined) {
      refuse(
        line.n,
        `"${line.text}" looks like a line of "${like[0]}", but stands in prose`,
      );
    }
    const above = lines[index - 1];
    if (above !== undefined && underlines(line, above)) {
      refuse(above.n, `unknown heading "${above.text}"`);
    }
  }
  const first = lines.findIndex(({ text }) => !isBlank(text));
  const last = lines.findLastIndex(({ text }) => !isBlank(text));
  const text = lines
    .slice(Math.max(first, 0), last + 1)
    .map((line) => line.text)
    .join("\n");
  if (name === "Message") {
    if (text === "None.") return null;
    const none = lines.find((line) => !line.fenced && line.text === "None.");
    if (none !== undefined) {
      refuse(none.n, '"None." stands beside other lines');
    }
  }
  // "none" in another spelling would otherwise be the diagnosis, or go out as the message.
  if (text === "" || isNone(text.trim())) {
    refuse(section.n, `section "${name}" is empty`);
    return undefined;
  }
  return text;
}

/** The lines of a program section that are not blank, and the line of its heading. */
function programLines(
  name: SectionName,
  part: RawPart,
  refuse: Refuse,
): Section | undefined {
  const section = part.sections.get(name);
  if (section === undefined) return undefined;
  const lines = section.lines.filter(({ text }) => !isBlank(text));
  if (lines.length === 0) refuse(section.n, `section "${name}" is empty`);
  return { n: section.n, lines };
}

/** The lines of a section that may say `None.` instead. */
function listLines(
  name: "Not measured" | "Decisions" | "Questions",
  part: RawPart,
  refuse: Refuse,
): Line[] {
  const lines = programLines(name, part, refuse)?.lines ?? [];
  const none = lines.find(({ text }) => text === "None.");
  if (none !== undefined && lines.length > 1) {
    refuse(none.n, '"None." stands beside other lines');
  }
  return lines.filter(({ text }) => text !== "None.");
}

/**
 * The text on both sides of ` — <word>: `, with `after` empty when the separator is missing, or
 * null when it stands twice. A separator the line ends with counts without its last blank.
 */
function cut(
  text: string,
  word: "add" | "because" | "assume",
): { before: string; after: string } | null {
  const separator = ` — ${word}: `;
  const whole = `${text} `;
  const at = whole.indexOf(separator);
  if (at === -1) return { before: text.trim(), after: "" };
  if (whole.lastIndexOf(separator) !== at) return null;
  return {
    before: whole.slice(0, at).trim(),
    after: whole.slice(at + separator.length).trim(),
  };
}

function readNotMeasured(
  part: RawPart,
  number: Numbering,
  refuse: Refuse,
): Part["notMeasured"] {
  return listLines("Not measured", part, refuse).flatMap((line) => {
    const match = /^- U(\d{1,9}):( .*)$/.exec(line.text);
    const id = match === null ? "" : number(match[1] ?? "", line.n);
    const sides = cut(match?.[2] ?? "", "add");
    if (sides === null || sides.before === "") {
      notALine("Not measured", line, refuse);
      return [];
    }
    if (sides.after === "") {
      refuse(line.n, `${id} does not say what to add`);
      return [];
    }
    return [{ id, what: sides.before, add: sides.after }];
  });
}

function readDecisions(
  part: RawPart,
  number: Numbering,
  refuse: Refuse,
): Part["decisions"] {
  return listLines("Decisions", part, refuse).flatMap((line) => {
    const match = /^- D(\d{1,9}): (.*)$/.exec(line.text);
    const id = match === null ? "" : number(match[1] ?? "", line.n);
    const text = match?.[2]?.trim() ?? "";
    if (text === "") {
      notALine("Decisions", line, refuse);
      return [];
    }
    return [{ id, text }];
  });
}

function readQuestions(
  part: RawPart,
  number: Numbering,
  noMessage: boolean,
  refuse: Refuse,
): Question[] {
  return listLines("Questions", part, refuse).flatMap((line): Question[] => {
    const match = /^- Q(\d{1,9}) \(([^()]*)\):( .*)$/.exec(line.text);
    const id = match === null ? "" : number(match[1] ?? "", line.n);
    const to = match?.[2];
    const sides = cut(match?.[3] ?? "", "assume");
    if (
      sides === null ||
      sides.before === "" ||
      // A question to a person has no place for an answer, and it is no part of the question.
      (to === "person" && ` ${line.text} `.includes(" — assume: "))
    ) {
      notALine("Questions", line, refuse);
      return [];
    }
    if (to === "person") return [{ id, to, text: sides.before }];
    if (to !== "source") {
      refuse(line.n, `${id} is for "${to}": use person or source`);
      return [];
    }
    if (noMessage) {
      refuse(line.n, `${id} is for the source, but there is no message`);
    }
    if (sides.after === "") {
      refuse(line.n, `${id} is for the source and assumes nothing`);
      return [];
    }
    return [{ id, to, text: sides.before, assume: sides.after }];
  });
}

function readAgainst(part: RawPart, refuse: Refuse): string | undefined {
  const section = programLines("Against doing it", part, refuse);
  if (section === undefined) return undefined;
  let against: string | undefined;
  for (const line of section.lines) {
    const text = /^- Against: (.*)$/.exec(line.text)?.[1]?.trim() ?? "";
    if (text === "") notALine("Against doing it", line, refuse);
    else if (against === undefined) against = text;
    else refuse(line.n, "a second argument against doing it");
  }
  if (against === undefined) refuse(section.n, "no argument against doing it");
  return against;
}

function readOptions(part: RawPart, refuse: Refuse): Option[] {
  const section = programLines("Options", part, refuse);
  if (section === undefined) return [];
  const drafts: {
    n: number;
    letter: string | undefined;
    simplest: boolean;
    text: string;
    details: Map<Detail, string>;
  }[] = [];
  for (const line of section.lines) {
    if (line.text.startsWith("- Option ")) {
      const match = /^- Option ([A-Z])( \(simplest\))?: (.*)$/.exec(line.text);
      const text = match?.[3]?.trim() ?? "";
      const expected = LETTERS[drafts.length];
      const letter = match?.[1] ?? expected;
      if (text === "") notALine("Options", line, refuse);
      if (expected !== undefined && letter !== expected) {
        refuse(line.n, `expected option ${expected}, got ${letter}`);
      }
      // Counted even when refused, so the lines below it are read as its own.
      drafts.push({
        n: line.n,
        letter,
        simplest: match?.[2] !== undefined,
        text,
        details: new Map(),
      });
      continue;
    }
    const match = /^- (Effect|Cost|Lacks) ([A-Z]): (.*)$/.exec(line.text);
    const detail = match?.[1] as Detail | undefined;
    const text = match?.[3]?.trim() ?? "";
    const option = drafts.at(-1);
    if (detail === undefined || text === "" || option === undefined) {
      notALine("Options", line, refuse);
      continue;
    }
    const place = DETAILS.indexOf(detail);
    if (DETAILS.slice(place).some((later) => option.details.has(later))) {
      notALine("Options", line, refuse);
    } else if (option.letter !== undefined && match?.[2] !== option.letter) {
      refuse(line.n, `expected option ${option.letter}, got ${match?.[2]}`);
    }
    option.details.set(detail, text);
  }
  if (drafts.length < 2 || drafts.length > 3) {
    refuse(
      section.n,
      `${part.id} has ${drafts.length} options; it needs two or three`,
    );
  }
  for (const { n, letter, details } of drafts) {
    // A fourth option of no shape has no letter, and the count refuses it already.
    if (letter === undefined) continue;
    for (const detail of DETAILS) {
      if (!details.has(detail)) {
        refuse(n, `option ${letter} has no ${detail} line`);
      }
    }
  }
  const simplest = drafts.filter((option) => option.simplest).length;
  if (simplest === 0 && drafts.length > 0) {
    refuse(section.n, `no option of ${part.id} is marked (simplest)`);
  }
  if (simplest > 1) {
    refuse(
      section.n,
      `${simplest} options of ${part.id} are marked (simplest)`,
    );
  }
  return drafts.map(({ letter, simplest, text, details }) => ({
    letter: letter as Letter,
    simplest,
    text,
    effect: details.get("Effect") ?? "",
    cost: details.get("Cost") ?? "",
    lacks: details.get("Lacks") ?? "",
  }));
}

function readRecommendation(
  part: RawPart,
  options: readonly Option[],
  refuse: Refuse,
): Part["recommendation"] | undefined {
  const name = "Recommendation";
  const section = programLines(name, part, refuse);
  if (section === undefined) return undefined;
  const recommended: Line[] = [];
  const exits: Line[] = [];
  for (const line of section.lines) {
    if (line.text.startsWith("- Recommended:")) {
      if (recommended.length > 0) refuse(line.n, "a second recommendation");
      recommended.push(line);
    } else if (line.text.startsWith("- Exit:")) {
      if (exits.length > 0) refuse(line.n, "a second exit");
      exits.push(line);
    } else notALine(name, line, refuse);
  }
  const [choice] = recommended;
  const [exitLine] = exits;
  let chosen: { letter: Letter; because: string } | undefined;
  if (choice === undefined) refuse(section.n, "no recommendation");
  else {
    const match = /^- Recommended: ([A-Z])( .*)?$/.exec(choice.text);
    const sides = cut(match?.[2] ?? "", "because");
    if (match === null || sides === null || sides.before !== "") {
      notALine(name, choice, refuse);
    } else {
      const letter = match[1] as Letter;
      if (options.length > 0 && options.every((o) => o.letter !== letter)) {
        refuse(
          choice.n,
          `the recommendation names option ${letter}, which ${part.id} does not have`,
        );
      }
      if (sides.after === "") {
        refuse(choice.n, "the recommendation gives no reason");
      }
      chosen = { letter, because: sides.after };
    }
  }
  let exit: Exit | undefined;
  if (exitLine === undefined) refuse(section.n, "no exit");
  else {
    const value = exitLine.text.slice("- Exit:".length).replace(/^ /, "");
    exit = EXITS.find((known) => exitLine.text === `- Exit: ${known}`);
    if (exit === undefined) {
      refuse(
        exitLine.n,
        `"${value}" is not an exit: use one-item, spec, brainstorm, drop or postpone`,
      );
    }
    if (choice !== undefined && exitLine.n < choice.n) {
      notALine(name, exitLine, refuse);
    }
  }
  return chosen === undefined || exit === undefined
    ? undefined
    : { ...chosen, exit };
}
