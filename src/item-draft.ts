// The reader of an item draft, the file the step `item` writes (#110): a function from the
// file's bytes to the item to publish, to a stop, or to everything wrong with the file. What is
// published is read by the run alone, without the topic it came from, so the draft has to cover
// each decision, quote only what the person said and name nothing that stays behind. It stands
// on the code the take reads an item with, so the take cannot miss a field in what passes here.

import { isUtf8 } from "node:buffer";
import { withoutBlock } from "./block.ts";
import { markdownLines } from "./completeness.ts";
import {
  criteriaOf,
  descriptionFields,
  fieldKey,
  linesOf,
  withoutComments,
} from "./fields.ts";
import {
  findMachinePaths,
  type MachinePaths,
  replaceMachinePaths,
} from "./machine-paths.ts";
import {
  type Block,
  blocksOf,
  fenceProblem,
  firstLineNotUtf8,
  headingLevel,
  isBlank,
  type Letter,
  type Line,
  numbering,
  type Part,
  type Proposal,
  pageProblems,
  paragraphsOf,
  type Refuse,
  underlines,
  withoutCode,
  withoutCodeSpans,
} from "./proposal.ts";
import type { Setup } from "./setup.ts";
import { fieldProblems, requiredFields } from "./take.ts";

/** What a draft is read against. */
export interface DraftContext {
  proposal: Proposal;
  choice: {
    /** The name of the choice's file. */
    file: string;
    /** The part chosen from, `P<n>`, one the proposal has. */
    part: string;
    option: Letter;
    /** What the person said, as it was said; may be empty. */
    words: string;
  };
  tracker: Setup["tracker"];
  topic: {
    /** The path of the topics folder from the repository root, without a `/` at its end. */
    folder: string;
    /** The names of the topic's files. */
    files: readonly string[];
  };
  paths: MachinePaths;
}

/** Why one item cannot be written. */
export type StopKind = "question" | "spec" | "split";

export type ItemDraft =
  | {
      kind: "item";
      title: string;
      /** What is published, with `\n` between its lines. */
      description: string;
      /** In the order of the file. */
      coverage: Covered[];
    }
  | { kind: "stop"; stop: StopKind; lines: string[] };

/** What became of one decision: of a `D` or `Q` of the proposal, or an `H` from the person's words. */
export interface Covered {
  id: string;
  state: "settled" | "assumption" | "open" | "rejected";
  mode: "recommendation" | "choice" | null;
  /** `this item`, `P<n>` or `out of scope: <reason>`; null for a rejected decision. */
  place: string | null;
  quote: string | null;
}

/** Each problem is `line <n>: <reason>`, counted from the start of the file, in that order. */
export type ItemDraftReading =
  | { draft: ItemDraft; problems: [] }
  | { draft: null; problems: string[] };

type Kind = "D" | "Q" | "H";
interface Shape {
  state: Covered["state"];
  mode: Covered["mode"];
  /** The identifiers a line of this shape may stand for. */
  kinds: readonly Kind[];
  place: boolean;
  quote: "none" | "optional" | "required";
}

/** The shapes of a coverage line, by how its state and mode are written. */
const SHAPES: ReadonlyMap<string, Shape> = new Map(
  (
    [
      ["settled", "recommendation", ["D"], true, "none"],
      ["assumption", "recommendation", ["D"], true, "none"],
      ["settled", "choice", ["D", "Q", "H"], true, "required"],
      ["assumption", "choice", ["D", "Q", "H"], true, "required"],
      ["open", null, ["Q"], true, "none"],
      ["rejected", null, ["D"], false, "optional"],
    ] as const
  ).map(([state, mode, kinds, place, quote]) => [
    mode === null ? state : `${state}, ${mode}`,
    { state, mode, kinds, place, quote },
  ]),
);

const STOPS: ReadonlyMap<string, { stop: StopKind; line: string }> = new Map([
  [
    "# Stop: question",
    {
      stop: "question",
      line: "- Question: <what a person has to decide>",
    },
  ],
  [
    "# Stop: spec",
    {
      stop: "spec",
      line: "- Shared decision: <a decision several parts need>",
    },
  ],
  [
    "# Stop: split",
    {
      stop: "split",
      line: "- Result: <a result that can be shown on its own>",
    },
  ],
]);

const COVERAGE = "## Coverage";
const ISSUE = "## Issue";
const QUOTE = " — quote: ";
const CHECK = " — check: ";

interface Section {
  /** The line of its heading. */
  n: number;
  lines: Line[];
}

interface Issue extends Section {
  /** The keys of the fields below a heading that should not stand there, whose text is not read. */
  unread: ReadonlySet<string>;
}

/**
 * Reads the file after winch's block, which may be missing. It takes the bytes, so that no
 * caller can decode them first and lose what was not UTF-8.
 */
export function readItemDraft(
  content: Buffer,
  context: DraftContext,
): ItemDraftReading {
  const { proposal, choice } = context;
  const part = proposal.parts.find(({ id }) => id === choice.part);
  if (part === undefined) {
    throw new Error(`the proposal has no part ${choice.part}`);
  }
  if (!isUtf8(content)) {
    return {
      draft: null,
      problems: [
        `line ${firstLineNotUtf8(content)}: the file is not UTF-8 text`,
      ],
    };
  }
  const found: { n: number; reason: string }[] = [];
  const refuse: Refuse = (n, reason) => {
    found.push({ n, reason });
  };
  const draft = readDraft(numberedLines(content), part, context, refuse);
  if (found.length === 0) return { draft, problems: [] };
  return {
    draft: null,
    problems: found
      .sort((a, b) => a.n - b.n)
      // A problem repeats what stands in the file, and that may hold a path of the machine.
      .map(
        ({ n, reason }) =>
          `line ${n}: ${replaceMachinePaths(reason, context.paths)}`,
      ),
  };
}

function numberedLines(content: Buffer): Line[] {
  const text = content.toString("utf8");
  const agents = withoutBlock(text);
  const offset = text.slice(0, text.length - agents.length).split("\n").length;
  return markdownLines(agents).map(({ raw, line }, index) => ({
    n: offset + index,
    // A lone `\r` is no line ending of a draft: kept in the line, it fits no shape.
    text: raw.endsWith("\r") ? raw : line,
    fenced: false,
  }));
}

function readDraft(
  lines: readonly Line[],
  part: Part,
  context: DraftContext,
  refuse: Refuse,
): ItemDraft {
  const start = Math.max(
    lines.findIndex(({ text }) => !isBlank(text)),
    0,
  );
  const line = lines[start] ?? { n: 1, text: "", fenced: false };
  const top = lines[0]?.n ?? line.n;
  const first = line.text;
  const title = /^# Item: (.*)$/.exec(first)?.[1]?.trim() ?? "";
  const stop = STOPS.get(first);
  if (start > 0 || (title === "" && stop === undefined)) {
    refuse(
      top,
      'the file starts neither with "# Item: <title>" nor with "# Stop: question", "# Stop: spec" or "# Stop: split"',
    );
  }
  const below = lines.slice(headingLevel(line) === 1 ? start + 1 : start);
  if (first.startsWith("# Stop")) {
    checkHidden([line, ...below], null, refuse);
    return readStop(stop, top, below, refuse);
  }
  const { coverage, issue } = split(below, top, refuse);
  checkHidden([line], null, refuse);
  checkHidden(coverage?.lines ?? [], null, refuse);
  checkPublished([{ ...line, text: title }], context, refuse);
  return {
    kind: "item",
    title,
    coverage: readCoverage(coverage, part, context, refuse),
    description: readIssue(issue, context, refuse),
  };
}

/** A stop; without a kind (the title named none) its lines are not judged. */
function readStop(
  kind: { stop: StopKind; line: string } | undefined,
  top: number,
  below: readonly Line[],
  refuse: Refuse,
): ItemDraft {
  const { stop, line: shape } = kind ?? { stop: "question", line: "" };
  const start = shape.slice(0, shape.indexOf("<"));
  const read: string[] = [];
  for (const { n, text } of kind === undefined ? [] : below) {
    if (isBlank(text)) continue;
    const said = text.startsWith(start) ? text.slice(start.length).trim() : "";
    if (said === "") refuse(n, `not a line of a stop: "${text}"`);
    else read.push(said);
  }
  if (kind !== undefined && read.length === 0) {
    refuse(top, `the stop gives no "${shape}" line`);
  }
  if (stop === "split" && read.length === 1) {
    refuse(top, "a split needs two results");
  }
  return { kind: "stop", stop, lines: read };
}

/**
 * The two sections, each null when it is missing. No line above `## Issue` may open a code
 * block, so fences are looked at only below it.
 */
function split(
  lines: readonly Line[],
  top: number,
  refuse: Refuse,
): { coverage: Section | null; issue: Issue | null } {
  let coverage: Section | null = null;
  const at = lines.findIndex(({ text }) => text === ISSUE);
  const above = at === -1 ? lines : lines.slice(0, at);
  /** Where a line goes: to the title, to the coverage, or nowhere below an unknown heading. */
  let place: "title" | "coverage" | null = "title";
  for (const line of above) {
    const level = headingLevel(line);
    if (level === 0 || level > 3) {
      if (place === "coverage") coverage?.lines.push(line);
      else if (place === "title" && !isBlank(line.text)) {
        refuse(line.n, `not a line of "# Item: <title>": "${line.text}"`);
      }
      continue;
    }
    place = null;
    if (line.text !== COVERAGE) {
      refuse(line.n, `unknown heading "${line.text}"`);
    } else if (coverage !== null) {
      refuse(line.n, 'section "Coverage" stands twice');
    } else {
      coverage = { n: line.n, lines: [] };
      place = "coverage";
    }
  }
  const heading = lines[at];
  let issue: Issue | null = null;
  if (heading === undefined) refuse(top, 'section "Issue" is missing');
  else {
    const below = lines.slice(at + 1);
    /** The headings of level 1 to 3 the take reads, none of a comment or a code block. */
    const headings = asTaken(below).flatMap((line, index) =>
      isHeading(line) ? [{ index, text: line.text }] : [],
    );
    const again = headings.filter(
      ({ index, text }) =>
        [COVERAGE, ISSUE].includes(text) && below[index]?.text === text,
    );
    const end = again[0]?.index ?? below.length;
    issue = {
      n: heading.n,
      lines: below.slice(0, end),
      unread: new Set(
        headings
          .filter(({ index }) => index > end)
          .map(({ text }) => fieldKey(nameOf(text))),
      ),
    };
    for (const { index, text } of again) {
      const n = below[index]?.n ?? top;
      if (text === ISSUE) refuse(n, 'section "Issue" stands twice');
      else if (coverage !== null) {
        refuse(n, 'section "Coverage" stands twice');
      } else {
        refuse(n, 'section "Coverage" is out of order');
        const next = headings.find((other) => other.index > index);
        coverage = { n, lines: below.slice(index + 1, next?.index) };
      }
    }
  }
  if (coverage === null) refuse(top, 'section "Coverage" is missing');
  return { coverage, issue };
}

/** The lines as the take reads them: without comments, and with what a code block holds. */
function asTaken(lines: readonly Line[]): Omit<Line, "n">[] {
  const text = lines.map((line) => line.text).join("\n");
  const visible = linesOf(withoutComments(text)).join("\n");
  return markdownLines(visible).map(({ line, fenced, fence }) => ({
    text: line,
    fenced,
    fence,
  }));
}

function isHeading(line: Omit<Line, "n">): boolean {
  const level = headingLevel(line);
  return level > 0 && level < 4;
}

/** The name of the field a heading of level 3 opens, as the take reads it. */
function nameOf(heading: string): string {
  return descriptionFields(heading)[0]?.name ?? heading;
}

function notCoverage(line: Line, refuse: Refuse): void {
  refuse(line.n, `not a line of "${COVERAGE}": "${line.text}"`);
}

function readCoverage(
  section: Section | null,
  part: Part,
  { proposal, choice }: DraftContext,
  refuse: Refuse,
): Covered[] {
  if (section === null) return [];
  const ids = new Set(
    [...part.decisions, ...part.questions].map(({ id }) => id),
  );
  const others = new Set(proposal.parts.map(({ id }) => id));
  others.delete(part.id);
  const said = { option: choice.option, words: oneBlank(choice.words) };
  const seen = new Set<string>();
  const number = numbering("H", refuse);
  const covered: Covered[] = [];
  const lines = section.lines.filter(({ text }) => !isBlank(text));
  const named = /^- Choice: (.*)$/.exec(lines[0]?.text ?? "")?.[1]?.trim();
  if (named === undefined || named === "") {
    refuse(
      lines[0]?.n ?? section.n,
      'the coverage does not start with "- Choice: <file name of the choice>"',
    );
  } else if (named !== choice.file) {
    refuse(
      lines[0]?.n ?? section.n,
      `the coverage names the choice ${named}, but the choice is ${choice.file}`,
    );
  }
  const isChoice = lines[0]?.text.startsWith("- Choice:") ?? false;
  for (const line of lines.slice(isChoice ? 1 : 0)) {
    const match = /^- ([DQH])(\d{1,9}):/.exec(line.text);
    if (match === null) {
      notCoverage(line, refuse);
      continue;
    }
    const kind = match[1] as Kind;
    const id = `${kind}${match[2]}`;
    if (kind === "H") number(match[2] ?? "", line.n);
    else if (!ids.has(id)) {
      refuse(line.n, `${id} is not in ${part.id} of the proposal`);
    } else if (seen.has(id)) refuse(line.n, `${id} has a second line`);
    // Counted even when its line is refused: one fault is one problem.
    seen.add(id);
    const read = readCovered(line, id, kind, line.text.slice(match[0].length), {
      recommended: part.recommendation.letter,
      others,
      choice: said,
      refuse,
    });
    if (read !== null) covered.push(read);
  }
  for (const id of ids) {
    if (!seen.has(id)) refuse(section.n, `${id} has no line in the coverage`);
  }
  return covered;
}

/** A line of the coverage cannot break where the person's words do. */
function oneBlank(text: string): string {
  return text.replace(/\s+/g, " ");
}

/** The line of one identifier, from after its colon; null when it fits no shape. */
function readCovered(
  line: Line,
  id: string,
  kind: Kind,
  rest: string,
  given: {
    recommended: Letter;
    /** The parts of the proposal that were not chosen. */
    others: ReadonlySet<string>;
    /** The words with each run of white space as one blank. */
    choice: Pick<DraftContext["choice"], "option" | "words">;
    refuse: Refuse;
  },
): Covered | null {
  const { recommended, others, choice, refuse } = given;
  const at = rest.lastIndexOf(QUOTE);
  const quoted = at === -1 ? null : rest.slice(at + QUOTE.length);
  const match = /^ ([a-z]+(?:, [a-z]+)?)(?: — (.*))?$/.exec(
    at === -1 ? rest : rest.slice(0, at),
  );
  const pair = match?.[1];
  if (pair === undefined) {
    notCoverage(line, refuse);
    return null;
  }
  if (pair.split(",")[0] === "proposed") {
    refuse(line.n, `${id} is still proposed: the choice settles or rejects it`);
    return null;
  }
  const shape = SHAPES.get(pair);
  if (shape === undefined || !shape.kinds.includes(kind)) {
    refuse(line.n, `${id} cannot be ${pair}`);
    return null;
  }
  const place = match?.[2] ?? null;
  if (
    shape.place !== (place !== null) ||
    (shape.quote === "none" && quoted !== null)
  ) {
    notCoverage(line, refuse);
    return null;
  }
  if (place !== null) {
    const isPart = /^P\d+$/.test(place);
    if (/^out of scope:?\s*$/.test(place)) {
      refuse(line.n, `${id} is out of scope without a reason`);
    } else if (isPart && !others.has(place)) {
      refuse(
        line.n,
        `${id} goes to ${place}, which is not another part of the proposal`,
      );
    } else if (
      !isPart &&
      place !== "this item" &&
      !place.startsWith("out of scope: ")
    ) {
      notCoverage(line, refuse);
    }
  }
  const { state, mode } = shape;
  if (state === "open" && place === "this item") {
    refuse(
      line.n,
      `${id} is open and stands in this item: a person has to answer it first`,
    );
  }
  if (mode === "recommendation" && choice.option !== recommended) {
    refuse(
      line.n,
      `${id} is taken as recommended, but option ${choice.option} was chosen, not ${recommended}`,
    );
  }
  if (
    state === "rejected" &&
    quoted === null &&
    choice.option === recommended
  ) {
    refuse(
      line.n,
      `${id} is rejected without a quote, but the recommended option was chosen`,
    );
  }
  const quote = /^"(.*)"$/.exec(quoted ?? "")?.[1] ?? "";
  if (isBlank(quote)) {
    if (quoted !== null || shape.quote === "required") {
      refuse(line.n, `${id} gives no quote`);
    }
  } else if (!choice.words.includes(oneBlank(quote))) {
    refuse(
      line.n,
      `the quote of ${id} is not in the person's words: "${quote}"`,
    );
  }
  return { id, state, mode, place, quote: quoted === null ? null : quote };
}

/** The description to publish; what is wrong with it is refused at its lines. */
function readIssue(
  section: Issue | null,
  context: DraftContext,
  refuse: Refuse,
): string {
  if (section === null) return "";
  const { tracker } = context;
  const from = section.lines.findIndex(({ text }) => !isBlank(text));
  const to = section.lines.findLastIndex(({ text }) => !isBlank(text));
  const lines = section.lines
    .slice(Math.max(from, 0), to + 1)
    .map((line) => ({ ...line, text: line.text.replace("\r", "") }));
  const description = lines.map(({ text }) => text).join("\n");
  const taken = asTaken(lines);
  /** As written, but a comment holds no code block, as for the take and for GitHub. */
  const written: Line[] = lines.map((line, index) => ({
    ...line,
    fenced: taken[index]?.fenced ?? false,
  }));
  const known = new Set(requiredFields(tracker).map(fieldKey));
  const blocks = blocksOf(written);
  const broken = checkHidden(written, taken, refuse);
  const shown = lines.map((_, index) => inText(lines, taken, index));
  for (const [index, { item }] of blocksOf(shown).entries()) {
    // Without its comments a text does not show that one of them ended the list above it.
    const asWritten = blocks[index];
    shown[index] = {
      ...(shown[index] ?? { text: "", fenced: false }),
      item: item && (asWritten?.item === true || asWritten?.html !== null),
    };
  }
  /** Where each field starts, by its key. */
  const fields = new Map<string, number>();
  let unclosed: number | undefined;
  for (const [index, line] of lines.entries()) {
    const seen = taken[index] ?? { text: "", fenced: false };
    if (seen.fence === "open") unclosed = line.n;
    if (seen.fence === "close") unclosed = undefined;
    const fence = fenceProblem(seen);
    if (fence !== null) refuse(line.n, fence);
    // Also as written: the take reads nothing in a comment, and where GitHub ends one earlier
    // a heading in it would stand in the published item.
    const heading = [seen, { text: line.text, fenced: seen.fenced }].find(
      isHeading,
    );
    if (heading === undefined) {
      if (index === 0) {
        refuse(line.n, `text before the first field of "${ISSUE}"`);
      }
      if (underlines(shown[index] ?? seen, shown[index - 1])) {
        refuse(line.n - 1, `a heading of level 1 or 2 in "${ISSUE}"`);
        continue;
      }
      const start = broken.get(index);
      if (start !== undefined) {
        refuse(
          start,
          `"<!--" is closed for the run, but "${line.text}" ends its paragraph on GitHub, which shows the comment: close it on its line, or leave it out`,
        );
      }
      continue;
    }
    if (headingLevel(heading) < 3) {
      refuse(line.n, `a heading of level 1 or 2 in "${ISSUE}"`);
      continue;
    }
    const name = nameOf(heading.text);
    const key = fieldKey(name);
    if (!known.has(key)) {
      refuse(line.n, `the setup names no field "${name}"`);
    } else if (heading !== seen) {
      refuse(line.n, `the field "${name}" stands in a comment`);
    } else if (fields.has(key)) {
      refuse(line.n, `the field "${name}" stands twice`);
    } else fields.set(key, index);
  }
  if (unclosed !== undefined) {
    refuse(unclosed, "the fenced code block is not closed");
  }
  for (const { name, why } of fieldProblems(description, tracker)) {
    const at = fields.get(fieldKey(name));
    if (at === undefined && section.unread.has(fieldKey(name))) continue;
    refuse(at === undefined ? section.n : (lines[at]?.n ?? section.n), why);
  }
  checkCriteria(description, lines, taken, fields, tracker, refuse);
  checkPublished(written, context, refuse);
  return description;
}

/** What opens raw HTML that can hide text and is no tag. */
const OPENS = /<!--|<\?|<!\[cdata\[|<![a-z]/gi;
/** A comment a list item, a quote or a blank holds: GitHub can end it with the item. */
const COMMENT_IN_ITEM =
  /^(?:[ \t]|[-*+][ \t]|\d{1,9}[.)][ \t]|\[[ x]\][ \t]|>)+<!--/i;
/** A block four or more blanks in, which starts anew in a nested list: `blocksOf()` sees none. */
const DEEP_BLOCK =
  /^(?: {4}| {0,3}\t)[ \t]*(?:(?:[-*+]|\d{1,9}[.)]|#{1,6})(?=[ \t]|$)|>|<!--|([-*_])(?:[ \t]*\1){2,}[ \t]*$)/;
/** A line that can be code for its blanks: the take knows no such code. */
const DEEP_TEXT = /^(?: {4}| {0,3}\t)(?![ \t]*(?:[-*+]|\d{1,9}[.)])[ \t])/;
const IN_QUOTE = /^(?:[ \t]|[-*+][ \t]|\d{1,9}[.)][ \t])*>/;

/**
 * Refuses what GitHub does not show (`pageProblems()`), a comment that is still open at the end,
 * and whatever hides text that is read: the take knows no raw HTML but comments. Without `taken`,
 * the lines are read as they are written. Gives, by its index, each line that ends the paragraph
 * of a comment the take reads on as one, with the line the comment starts on.
 */
function checkHidden(
  lines: readonly Line[],
  taken: readonly Omit<Line, "n">[] | null,
  refuse: Refuse,
): Map<number, number> {
  const blocks = blocksOf(lines);
  const shown = withoutCode(lines, blocks);
  for (const { index, reason } of pageProblems(lines, blocks, shown)) {
    refuse(lines[index]?.n ?? 1, reason);
  }
  const open = (n: number, where: string) =>
    refuse(
      n,
      `"<!--" is not closed ${where}, and GitHub can hide what follows it: close it there, leave it out, or write it in backticks on one line`,
    );
  const hides = (n: number, what: string) =>
    refuse(
      n,
      `"${what}" hides what stands in it on GitHub, but the run reads it: leave it out, or write it in backticks on one line`,
    );
  const broken = new Map<number, number>();
  const goesOn = (index: number) =>
    blocks[index]?.goesOn === true &&
    !DEEP_BLOCK.test(lines[index]?.text ?? "");
  /** The line of a comment that goes on over the next lines. */
  let comment: number | null = null;
  /** The line up to which a comment inside a paragraph was looked at. */
  let passed = -1;
  for (const [index, text] of shown.entries()) {
    const n = lines[index]?.n ?? 1;
    const read = (taken ?? lines)[index]?.text ?? "";
    let at = 0;
    if (comment !== null) {
      const end = text.indexOf("-->");
      if (end === -1) continue;
      at = end + 3;
      comment = null;
    }
    const inItem = COMMENT_IN_ITEM.exec(text)?.[0].length;
    const html = blocks[index]?.html ?? null;
    const lastEnd = text.lastIndexOf("-->");
    OPENS.lastIndex = at;
    for (let match = OPENS.exec(text); match; match = OPENS.exec(text)) {
      const what = match[0];
      if (what !== "<!--") {
        hides(n, what);
        continue;
      }
      if (index < passed) continue;
      // `<!-->` is a whole comment.
      if (lastEnd >= match.index + 2) {
        // A comment at the start of the line is gone from it, so its columns are not to trust.
        if (
          html === null
            ? read.startsWith("<!--", match.index)
            : read.includes("<!--") && text.indexOf("<!--") === match.index
        ) {
          hides(n, what);
        } else if (
          html === null &&
          blocks[index]?.goesOn !== true &&
          DEEP_TEXT.test(text)
        ) {
          refuse(
            n,
            `"<!--" is closed for the run, but the line can be code on GitHub, which shows the comment: leave it out, or start the line at the left edge`,
          );
        }
        OPENS.lastIndex = text.indexOf("-->", match.index + 2) + 3;
        continue;
      }
      if (match.index === 0 && html === index) {
        if (read.includes("<!--")) hides(n, what);
        comment = n;
        break;
      }
      const isRead = read.startsWith("<!--", match.index);
      // A quote can hold blocks of its own, so there a comment that is dropped ends on its line.
      const inQuote = !isRead && IN_QUOTE.test(text);
      if (OPENS.lastIndex === inItem || html !== null || inQuote) {
        open(n, "on its line");
        continue;
      }
      let end = index + 1;
      while (goesOn(end) && !lines[end]?.text.includes("-->")) end += 1;
      passed = end;
      if (!goesOn(end)) {
        if (!isRead) broken.set(end, n);
      } else if (isRead) hides(n, what);
      break;
    }
  }
  if (comment !== null) open(comment, "before the end of the text");
  return broken;
}

function checkCriteria(
  description: string,
  lines: readonly Line[],
  taken: readonly Omit<Line, "n">[],
  fields: ReadonlyMap<string, number>,
  tracker: Setup["tracker"],
  refuse: Refuse,
): void {
  const key = fieldKey(tracker.criteriaField);
  const field = descriptionFields(description).find(
    ({ name }) => fieldKey(name) === key,
  );
  const heading = fields.get(key);
  if (field === undefined || heading === undefined) return;
  const parts = criteriaLines(taken, heading + 1);
  let at = 0;
  for (const criterion of criteriaOf(field.text)) {
    const whole = `${criterion} `;
    while (at < parts.length && !whole.startsWith(`${parts[at]?.first} `)) {
      at += 1;
    }
    if (!criterion.includes(CHECK)) {
      refuse(
        lines[parts[at]?.index ?? heading]?.n ?? 1,
        `a criterion does not say how to check it: "${criterion}"`,
      );
    }
    let read = parts[at]?.first.length ?? 0;
    for (at += 1; at < parts.length && read < criterion.length; at += 1) {
      read += (parts[at]?.more.length ?? 0) + 1;
    }
  }
}

/** A line that gives a criterion text: as the first line of one, and as a line that goes on. */
interface CriterionLine {
  index: number;
  first: string;
  more: string;
}

/** Without the lines that give none: blank ones, rules, and a code block with nothing in it. */
function criteriaLines(
  taken: readonly Omit<Line, "n">[],
  from: number,
): CriterionLine[] {
  const parts: CriterionLine[] = [];
  let opened = 0;
  for (let index = from; index < taken.length; index += 1) {
    const { text, fenced, fence } = taken[index] ?? { text: "", fenced: false };
    const more = text.trim();
    if (fence === "open") opened = parts.length;
    if (fence === "close" && parts.length === opened + 1) parts.pop();
    else if (fenced && more !== "") parts.push({ index, first: more, more });
    else {
      // With another criterion below it, or `_No response_` alone would be an empty field.
      const [first, second] = criteriaOf(`${text}\n\nx`);
      if (first !== undefined && second !== undefined) {
        parts.push({ index, first, more });
      }
    }
  }
  return parts;
}

/**
 * A line as the paragraph around it sees it. A comment inside a line belongs to its paragraph,
 * and `withoutComments()` leaves blanks in its place, so such a line is given as it is written;
 * not one that a comment starts, which is a block of its own.
 */
function inText(
  lines: readonly Line[],
  taken: readonly Omit<Line, "n">[],
  index: number,
): Omit<Line, "n"> {
  const seen = taken[index] ?? { text: "", fenced: false };
  const { text } = lines[index] ?? seen;
  if (seen.text === "" || !isBlank(seen.text) || /^ {0,3}<!--/.test(text)) {
    return seen;
  }
  return { ...seen, text };
}

/** Stands for `%20`, which is written only inside a path, so it joins what it stands between. */
const JOIN = "\uE000";

/** One form for the ways a link, a file system or a person writes the same name. */
function oneSpelling(text: string): string {
  return text
    .replaceAll("%20", JOIN)
    .replace(/(?:%[0-9a-f]{2})+/gi, (bytes) =>
      Buffer.from(bytes.replaceAll("%", ""), "hex").toString("utf8"),
    )
    .normalize("NFC")
    .toLowerCase();
}

/**
 * The lines with each `_` that opens or closes an emphasis as `*`, which is part of no name. An
 * emphasis runs over the lines of its paragraph; `_` in code and in a link's target is none.
 */
function withoutEmphasis(
  lines: readonly Omit<Line, "n">[],
  blocks: readonly Block[],
): string[] {
  const out = lines.map(({ text }) => text);
  for (const paragraph of paragraphsOf(lines, blocks)) {
    const text = paragraph.map((index) => out[index] ?? "").join("\n");
    if (!text.includes("_")) continue;
    const marks = text.split("");
    for (const [start, end] of emphasisMarks(text)) marks.fill("*", start, end);
    const read = marks.join("").split("\n");
    for (const [at, index] of paragraph.entries()) out[index] = read[at] ?? "";
  }
  return out;
}

/** The target of a link with its title, and a bare address without the marks at its end. */
const LINK_TARGET =
  /(?<=\]\()(?:<[^<>\n]*>|(?:[^()\s]|\([^()\s]*\))*)(?:\s+(?:"[^"]*"|'[^']*'))?(?=\))|https?:\/\/[^\s<]*[^\s<?!.,:*_~'")]/gi;

/** Where the runs of `_` stand that open or close an emphasis (CommonMark, "Emphasis"). */
function emphasisMarks(text: string): [start: number, end: number][] {
  const read = withoutCodeSpans(text).replace(LINK_TARGET, (target) =>
    "x".repeat(target.length),
  );
  const found: [number, number][] = [];
  const openers: { start: number; end: number; left: number }[] = [];
  for (const { 0: run, index: start } of read.matchAll(/_+/g)) {
    const end = start + run.length;
    const before = read[start - 1] ?? " ";
    const after = read[end] ?? " ";
    const opens = !isSpace(after) && (isMark(before) || isSpace(before));
    const closes = !isSpace(before) && (isMark(after) || isSpace(after));
    let left = run.length;
    while (closes && left > 0) {
      const opener = openers.at(-1);
      if (opener === undefined) break;
      const used = Math.min(opener.left, left);
      // Each run once: one long run can pair with very many short ones.
      if (opener.left === opener.end - opener.start) {
        found.push([opener.start, opener.end]);
      }
      if (left === run.length) found.push([start, end]);
      opener.left -= used;
      left -= used;
      if (opener.left === 0) openers.pop();
    }
    if (opens && left > 0) openers.push({ start, end, left });
  }
  return found;
}

function isSpace(char: string): boolean {
  return /\s/.test(char);
}

function isMark(char: string): boolean {
  // Half of a character beyond U+FFFF is taken for one: nearly all of them in a text are emoji.
  return /[\p{P}\p{S}\uD800-\uDFFF]/u.test(char);
}

const LETTER = "\\p{L}\\p{N}\\p{M}";
/** What makes a name behind it the rest of a longer name, or the end of another path. */
const LONGER = `[${LETTER}./][-_+@~${JOIN}]*`;
/** After a name: it goes on as another one (`notes.md.bak`). A script without blanks does not. */
const GOES_ON = `[-.+@~%${JOIN}]*[\\p{Script=Latin}\\p{Nd}]`;

function literal(name: string): string {
  return name
    .replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&")
    .replace(new RegExp(`[ ${JOIN}]`, "g"), `[ ${JOIN}]`);
}

/**
 * Finds a name where no longer name and no other path ends with it (`release-notes.md` and
 * `src/notes.md` for `notes.md`). `./` before it is no other path, and a `_` left by
 * `withoutEmphasis()` is part of a name. The name comes first in the pattern, so that nothing is
 * looked at where it does not stand.
 */
function standing(text: string, after = ""): RegExp {
  const name = literal(text);
  return new RegExp(
    `${name}${after}(?:(?<!${LONGER}${name})|(?<=(?<!${LONGER})\\./${name}))(?<!_${name})`,
    "u",
  );
}

/**
 * The same for a folder at the root of the repository, also written from the root (`/topics/`),
 * from a folder below it (`../topics/`) or as a link to a file of one branch.
 */
function atRoot(folder: string): RegExp {
  return new RegExp(
    `${standing(folder).source}|(?:(?<![${LETTER}./_+@~)}>\\]${JOIN}-]|/\\*+)|\\.\\.|/(?:blob|tree|raw)/[^/\\s]+)/${literal(folder)}`,
    "u",
  );
}

/** The same, and the name ends there too. */
function wholeName(name: string): RegExp {
  return standing(name, `(?!${GOES_ON})`);
}

/** What may stand in no line that is published, comments and code included. */
function checkPublished(
  lines: readonly Line[],
  { topic, paths }: DraftContext,
  refuse: Refuse,
): void {
  // A name without a `/` or a `.` may be an ordinary word of the text, so it counts only as a path.
  const oneName = !topic.folder.includes("/");
  const folder = oneName ? `${topic.folder}/` : topic.folder;
  const path = oneSpelling(folder);
  const blank = (text: string) => text.replaceAll(JOIN, " ");
  const inFolder = atRoot(path);
  const fromHere = wholeName(oneSpelling(`./${topic.folder}`));
  const files = topic.files.map((name) => ({
    name,
    pattern: wholeName(oneSpelling(name.includes(".") ? name : `./${name}`)),
  }));
  const read = withoutEmphasis(lines, blocksOf(lines));
  for (const [index, line] of lines.entries()) {
    const text = oneSpelling(read[index] ?? "");
    const names = files.filter(({ pattern }) => pattern.test(text));
    const named = oneName
      ? inFolder.test(text)
      : blank(text).includes(blank(path));
    if (named || fromHere.test(text)) {
      names.unshift({ name: folder, pattern: fromHere });
    }
    for (const { name } of names) {
      refuse(line.n, `the issue names a file of the topic: "${name}"`);
    }
  }
  const text = lines.map((line) => line.text).join("\n");
  for (const { line, what } of findMachinePaths(text, paths)) {
    refuse(lines[line - 1]?.n ?? 1, `the issue holds ${what}`);
  }
}
