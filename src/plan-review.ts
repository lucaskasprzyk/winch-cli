// `plan-review.md`: what the reviewer of a plan writes, and the check winch makes of it after
// the stamp (docs/architecture.md, "The plan review"). The verdict and the findings are the
// agent's; whether they agree, and whether a run may count them, is winch's to decide.

import { isUtf8 } from "node:buffer";
import { readBlock, withoutBlock } from "./block.ts";
import { isNone, markdownLines, titleKey } from "./completeness.ts";
import type { ArtifactFacts, Verdict } from "./steps.ts";

export const VERDICTS = ["approve", "request-changes"] as const;
export const LEVELS = ["critical", "note"] as const;
export type Level = (typeof LEVELS)[number];
/** The four parts of a finding, in the order the skill writes them. */
export const PARTS = ["Where", "What", "Why", "Fix"] as const;
/** Where a finding of the code review stands (`review.md`, #45). */
export const STATUSES = ["open", "upheld", "withdrawn", "fixed"] as const;
export type Status = (typeof STATUSES)[number];

export interface Finding {
  number: number;
  level: Level;
  title: string;
  /** For a format with statuses: the status the heading ends with. */
  status?: Status;
  /** The line of the finding's heading in the file, from 1. */
  line: number;
}

export interface PlanReview {
  /** The one verdict line's value; null when there is none, more than one, or another value. */
  verdict: Verdict | null;
  findings: Finding[];
  /** One sentence for each rule of the check the text breaks; empty when it passes. */
  problems: string[];
  /**
   * For a format with `Decision:` lines: each finding's line with text after `Decision:`, by
   * its number; an empty `Decision:` line is not listed.
   */
  decisions: { number: number; line: number; text: string }[];
  /** The line of every `Decision:` line under a finding, empty or with text. */
  answerLines: number[];
}

/**
 * What a review file holds besides its verdict and its findings: `plan-review.md` (#40) and
 * `review.md` (#45) are read by the same rules, with these differences.
 */
export interface ReviewFormat {
  /** The parts every finding has, each once and not empty. */
  parts: readonly string[];
  /**
   * Each finding heading ends with `— status: <status>`, and only a critical finding that is
   * `open` or `upheld` asks for changes.
   */
  status: boolean;
  /** The file has one `## Ran` section, which is not empty and does not say "none". */
  ran: boolean;
  /** `Decision:` lines under a finding are the fix's, not text of a part (#46). */
  decisions: boolean;
}

export const PLAN_REVIEW_FORMAT: ReviewFormat = {
  parts: PARTS,
  status: false,
  ran: false,
  decisions: false,
};

/** A line's text without emphasis or code marks, which do not change what a field says. */
function plain(line: string): string {
  return line.replace(/[*_`]/g, "");
}

/** An ATX heading in CommonMark: up to three spaces, one to six `#`, then a blank or the end. */
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
/** A heading whose title starts like a finding (`F<n>`, any case) is a finding heading. */
const FINDING_LIKE = /^f\d+/i;
/** `F<n>. <level> — <title>`; the separator is `—`, `–`, `:`, `--`, or `-` with blanks around it. */
const FINDING =
  /^F(\d+)\.?[ \t]+([A-Za-z]+)(?:[ \t]*(?:—|–|:|--)|[ \t]+-(?=[ \t]))[ \t]*(\S.*?)$/;
const VERDICT = /^verdict[ \t]*:[ \t]*(.*?)[ \t]*$/i;
/** A line `<Name>: <text>` of one of the names, in a list item or not. */
function labelLine(names: readonly string[]): RegExp {
  return new RegExp(
    `^ {0,3}(?:[-+*][ \\t]+)?(${names.map((name) => name.toLowerCase()).join("|")})[ \\t]*:[ \\t]*(.*)$`,
    "i",
  );
}
/** The end of a finding's title that gives its status: `— status: <word>`, any separator. */
const STATUS_END =
  /^(.*?)[ \t]*(?:—|–|--|-|:)[ \t]*status[ \t]*:[ \t]*([A-Za-z]*)[ \t]*$/i;
/** One container mark at the start of a line: a quote, a list bullet or a list number. */
const CONTAINER =
  /^ {0,3}(?:>[ \t]?|[-+*](?:[ \t]+|$)|\d{1,9}[.)](?:[ \t]+|$))/;
/** A line that underlines the line above it into a heading (a setext heading). */
const UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/;
/** Raw HTML: a `<` that starts a tag, a comment or an instruction, outside a code span. */
const RAW_HTML = /<[A-Za-z/!?]/;
const FENCE_MARK = /^ {0,3}(?:`{3,}|~{3,})/;
/** A list item with nothing in it. */
const EMPTY_ITEM = /^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]*$/;
/** A line with nothing on it, as CommonMark takes it: it ends a paragraph. */
const BLANK = /^[ \t]*$/;
/**
 * A paragraph that starts as a link (or footnote) definition, which the rendered file does not
 * show; text after the definition in the same paragraph is not told apart from its title.
 */
const DEFINITION = /^\[(?:[^[\]\\]|\\.)+\]:/s;
/** A thematic break, which is no text of a part. */
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
/** The first word of a line that starts with a letter, whatever marks stand before it. */
const FIRST_WORD = /[A-Za-z][A-Za-z0-9]*/;
/** A `Decision:` line of the fix (#46), in a list item or not. */
const DECISION = /^ {0,3}(?:[-+*][ \t]+)?decision[ \t]*:[ \t]*(.*)$/i;
/** The indent and list mark a `Decision:` line may start with. */
const DECISION_LEAD = /^ {0,3}(?:[-+*][ \t]+)?/;

/**
 * The line matched against `DECISION`, its emphasis and code marks taken out after its indent
 * and list mark, so that a `*` bullet counts as a `-` bullet does.
 */
function decisionMatch(line: string): RegExpExecArray | null {
  const lead = DECISION_LEAD.exec(line)?.[0] ?? "";
  return DECISION.exec(lead + plain(line.slice(lead.length)));
}

/**
 * Whether a line of a review file is a `Decision:` line: outside a fenced code block, after at
 * most three spaces and an optional list mark, the word `decision` (any case, emphasis marks
 * ignored) and a colon. The one rule for the reader of a review and for the fix's write boundary
 * (#46), so a line the reader takes for the reviewer's text is one the fix may not change.
 */
export function isDecisionLine(line: string, fenced: boolean): boolean {
  return !fenced && decisionMatch(line) !== null;
}

/**
 * The text without its `Decision:` lines (`isDecisionLine()`), every other byte kept: winch's
 * block, and each other line with its line ending.
 */
export function withoutDecisionLines(text: string): string {
  const rest = withoutBlock(text);
  return (
    text.slice(0, text.length - rest.length) +
    markdownLines(rest)
      .filter(({ line, fenced }) => !isDecisionLine(line, fenced))
      .map(({ raw }) => raw)
      .join("")
  );
}

/**
 * The text's `Decision:` lines (`isDecisionLine()`), each with its 1-based number in the whole
 * file and the text on that line after the colon, wherever they stand.
 */
export function decisionLines(text: string): { line: number; text: string }[] {
  const rest = withoutBlock(text);
  const offset = text.split("\n").length - rest.split("\n").length;
  return markdownLines(rest).flatMap(({ line, fenced }, index) =>
    isDecisionLine(line, fenced)
      ? [
          {
            line: index + 1 + offset,
            text: (decisionMatch(line)?.[1] ?? "").trim(),
          },
        ]
      : [],
  );
}

/**
 * The line without its code spans, whose content the rendered file shows as written, and whether
 * a run of backticks on it opens no span that closes on the line. As in CommonMark, a run of
 * backticks is never split: a span ends at the next run of the same length, a run without one is
 * text, and a backslash takes the backtick after it out of a run outside a span.
 */
function withoutCodeSpans(line: string): { rest: string; unclosed: boolean } {
  const runs = [...line.matchAll(/`+/g)].map((run) => ({
    start: run.index,
    end: run.index + run[0].length,
  }));
  const lengthOf = (run: (typeof runs)[number] | undefined) =>
    run === undefined ? 0 : run.end - run.start;
  let rest = "";
  let from = 0;
  let unclosed = false;
  for (let i = 0; i < runs.length; i += 1) {
    const open = runs[i] as (typeof runs)[number];
    const escaped = (/\\*$/.exec(line.slice(from, open.start))?.[0] ?? "")
      .length;
    const start = open.start + (escaped % 2);
    if (start === open.end) continue;
    let close = i + 1;
    while (close < runs.length && lengthOf(runs[close]) !== open.end - start) {
      close += 1;
    }
    if (close === runs.length) {
      unclosed = true;
      continue;
    }
    rest += `${line.slice(from, start)} `;
    from = runs[close]?.end ?? line.length;
    i = close;
  }
  return { rest: rest + line.slice(from), unclosed };
}

/**
 * The line without the quote and list marks it starts with, whether it had any, and whether one
 * of them is a quote.
 */
function uncontained(line: string): {
  inner: string;
  contained: boolean;
  quoted: boolean;
} {
  let inner = line;
  let quoted = false;
  for (let mark = CONTAINER.exec(inner); mark !== null && mark[0] !== ""; ) {
    if (mark[0].trimStart().startsWith(">")) quoted = true;
    inner = inner.slice(mark[0].length);
    mark = CONTAINER.exec(inner);
  }
  return { inner, contained: inner !== line, quoted };
}

interface BodyLine {
  /** The line's number in the file, from 1. */
  n: number;
  line: string;
  fenced: boolean;
  /** The line opens or closes the fence, rather than standing inside it. */
  fence: boolean;
}

interface Body {
  finding: Finding | null;
  n: number;
  lines: BodyLine[];
}

/**
 * Reads the review in the text after winch's block and checks it. The check refuses what it
 * would otherwise have to interpret, so that what winch counts is what the rendered file shows;
 * each problem names its line in the file and the rule (docs/architecture.md, "The plan review").
 */
export function parsePlanReview(text: string): PlanReview {
  return parseReviewText(text, PLAN_REVIEW_FORMAT);
}

/**
 * Reads a review file in `format` after winch's block and checks it by the rules of the plan
 * review, which `format` extends (docs/architecture.md, "The code review").
 */
export function parseReviewText(
  text: string,
  format: ReviewFormat,
): PlanReview {
  const problems: string[] = [];
  const verdicts: { n: number; value: string }[] = [];
  const findings: { finding: Finding; n: number }[] = [];
  const findingsAt: number[] = [];
  /** The level-1 or level-2 section the line is in: `findings`, `ran`, another, or none yet. */
  let section: "findings" | "ran" | "other" | null = null;
  let findingsHeading = 0;
  const ranAt: number[] = [];
  const ranLines: BodyLine[] = [];
  const before: BodyLine[] = [];
  let current: Body | null = null;
  const bodies: Body[] = [];
  const agents = withoutBlock(text);
  const offset = text.split("\n").length - agents.split("\n").length;
  const at = (n: number) => `line ${n}`;
  /** The lines a problem names already, which the two counts below do not name again. */
  const refused = new Set<number>();
  const refuse = (n: number, rule: string) => {
    refused.add(n);
    problems.push(`${at(n)}: ${rule}`);
  };
  let previous: { line: string; fenced: boolean } | null = null;
  /** A list item above may still hold the line: no line since ended it for certain. */
  let inList = false;
  /** The line of the paragraph whose run of backticks does not close on it, from 1. */
  let unclosedAt: number | null = null;
  let openFence: number | null = null;
  const words: { n: number; word: string }[] = [];

  for (const [index, { raw, line, fenced, fence }] of markdownLines(
    agents,
  ).entries()) {
    const n = index + 1 + offset;
    const last = previous;
    previous = { line, fenced };
    const word = FIRST_WORD.exec(line)?.[0];
    if (word !== undefined) words.push({ n, word });
    if (fence === "open") openFence = n;
    if (fence === "close") openFence = null;
    if (line.includes("\uFEFF")) {
      refuse(
        n,
        "a byte order mark (U+FEFF); write the file as UTF-8 without one",
      );
    }
    if (raw.endsWith("\r")) {
      refuse(
        n,
        "a carriage return (U+000D) without a line feed after it, which ends a line here and not in every reader; end each line with a line feed",
      );
    }
    const body: BodyLine = { n, line, fenced, fence: fence !== undefined };
    const marks = uncontained(line);
    if (
      (!fenced || fence !== undefined) &&
      /^(?:`{3,}|~{3,})/.test(marks.inner.trimStart()) &&
      (marks.contained || /^[ \t]/.test(line))
    ) {
      refuse(
        n,
        "a fence line that does not start at the left edge (indented, or in a list or a quote), which the rendered review may close elsewhere; start a fence at the start of the line",
      );
      continue;
    }
    if (fenced) {
      // Only a fence at the left edge gets here unrefused, and it ends a list and a paragraph.
      inList = false;
      unclosedAt = null;
      if (current !== null) current.lines.push(body);
      else if (section === "ran") ranLines.push(body);
      continue;
    }
    const startsBlock =
      last === null ||
      last.fenced ||
      BLANK.test(last.line) ||
      HEADING.test(line);
    if (marks.contained) inList = true;
    else if (startsBlock && /^[^ \t]/.test(line)) inList = false;
    if (BLANK.test(line)) unclosedAt = null;
    const spans = withoutCodeSpans(line);
    if (RAW_HTML.test(spans.rest)) {
      refuse(
        n,
        'raw HTML (a "<" followed by a letter, "/", "!" or "?" outside backticks), which the rendered review may hide or change; put such a "<" inside backticks that open and close on its line',
      );
      continue;
    }
    if (unclosedAt !== null && RAW_HTML.test(line)) {
      refuse(
        n,
        `a "<" followed by a letter, "/", "!" or "?" in backticks, after backticks on line ${unclosedAt} that do not close on that line, so the rendered review may take other text for code and this for raw HTML; close every backtick on the line that opens it`,
      );
      continue;
    }
    if (spans.unclosed) unclosedAt ??= n;
    if (marks.quoted) {
      refuse(
        n,
        'a block quote (">"), whose content the rendered review shows differently; quote with quotation marks',
      );
      continue;
    }
    if (
      UNDERLINE.test(line) &&
      last !== null &&
      !last.fenced &&
      last.line.trim() !== ""
    ) {
      refuse(
        n,
        'a line of only "-" or "=" right under text, which makes that text a heading; put a blank line before it or leave it out',
      );
      continue;
    }
    const { inner, contained } = uncontained(line);
    if (contained && HEADING.test(inner)) {
      refuse(
        n,
        "a heading inside a quote or a list item; a heading starts the line",
      );
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading !== null) {
      const level = (heading[1] ?? "").length;
      const title = plain(heading[2] ?? "")
        .replace(/(?:^|[ \t]+)#+$/, "")
        .trim();
      if (VERDICT.test(title)) {
        refuse(
          n,
          'the verdict is a heading; write it as the line "Verdict: approve" or "Verdict: request-changes"',
        );
        continue;
      }
      const findingLike = FINDING_LIKE.test(title);
      if (level <= 2) {
        if (findingLike) {
          refuse(
            n,
            `"${line.trim()}" is a finding heading of level ${level}; a finding is a heading "### F<n>. …" under ## Findings`,
          );
        }
        const key = level === 2 ? titleKey(title) : "";
        section =
          key === "findings"
            ? "findings"
            : key === "ran" && format.ran
              ? "ran"
              : "other";
        if (section === "findings") {
          findingsAt.push(n);
          findingsHeading = n;
        }
        if (section === "ran") ranAt.push(n);
        current = null;
        continue;
      }
      if (section !== "findings") {
        if (findingLike) {
          refuse(
            n,
            `the finding "${line.trim()}" stands outside ## Findings, where winch does not count it`,
          );
        }
        continue;
      }
      const match = level === 3 ? FINDING.exec(title) : null;
      const levelWord = (match?.[2] ?? "").toLowerCase();
      const shape = format.status
        ? '"### F<n>. critical — <title> — status: <status>" or "### F<n>. note — <title> — status: <status>"'
        : '"### F<n>. critical — <title>" or "### F<n>. note — <title>"';
      if (
        match === null ||
        !(LEVELS as readonly string[]).includes(levelWord)
      ) {
        refuse(
          n,
          level === 3 || !findingLike
            ? `the heading "${line.trim()}" in ## Findings is no finding: a finding is ${shape}`
            : `"${line.trim()}" is a finding heading of level ${level}; a finding is a level-3 heading "### F<n>. …"`,
        );
        current = { finding: null, n, lines: [] };
      } else {
        const finding: Finding = {
          number: Number(match[1]),
          level: levelWord as Level,
          title: match[3] ?? "",
          line: n,
        };
        if (format.status) {
          const end = STATUS_END.exec(finding.title);
          const word = (end?.[2] ?? "").toLowerCase();
          if (end === null || !(STATUSES as readonly string[]).includes(word)) {
            refuse(
              n,
              end === null
                ? `F${finding.number} has no status: its heading ends with "— status: open", "— status: upheld", "— status: withdrawn" or "— status: fixed"`
                : `F${finding.number} has the status ${JSON.stringify(end[2] ?? "")}, which is none of open, upheld, withdrawn, fixed`,
            );
          } else {
            finding.title = end[1] ?? "";
            finding.status = word as Status;
          }
        }
        findings.push({ finding, n });
        current = { finding, n, lines: [] };
      }
      bodies.push(current);
      continue;
    }
    // List marks come off before emphasis marks, so "* Verdict:" is a verdict in a list.
    const indented = /^(?: {4}|\t)/.test(line);
    const listed = uncontained(line.trimStart());
    const verdict = VERDICT.exec(plain(listed.inner).trimStart());
    if (verdict !== null) {
      if (indented || listed.contained || inList) {
        refuse(
          n,
          'a verdict in a list or an indented block; write it as a line of its own, "Verdict: approve" or "Verdict: request-changes"',
        );
      } else if (unclosedAt !== null) {
        refuse(
          n,
          `a verdict after backticks on line ${unclosedAt} that do not close on that line, so the rendered review may show it as code; put a blank line before the verdict, or close the backticks on the line that opens them`,
        );
      } else if (findingsAt.length > 0) {
        refuse(
          n,
          "a verdict below ## Findings; the one verdict line stands above ## Findings",
        );
      } else if (
        !(
          last === null ||
          last.fenced ||
          BLANK.test(last.line) ||
          HEADING.test(last.line) ||
          RULE.test(last.line)
        )
      ) {
        refuse(
          n,
          "a verdict that does not start a paragraph, which the rendered review may show as part of the text above it (a link definition's title, a code span, an autolink); put a blank line before the verdict",
        );
      } else {
        verdicts.push({ n, value: verdict[1] ?? "" });
      }
      continue;
    }
    if (current !== null) current.lines.push(body);
    else if (section === "findings") before.push(body);
    else if (section === "ran") ranLines.push(body);
  }

  let verdict: Verdict | null = null;
  const [only] = verdicts;
  if (only === undefined) {
    problems.push(
      'there is no verdict line: write one line "Verdict: approve" or "Verdict: request-changes" above ## Findings',
    );
  } else if (verdicts.length > 1) {
    problems.push(
      `lines ${verdicts.map((v) => v.n).join(", ")}: ${verdicts.length} verdict lines; a review has one`,
    );
  } else {
    const value = only.value.toLowerCase();
    if ((VERDICTS as readonly string[]).includes(value)) {
      verdict = value as Verdict;
    } else {
      problems.push(
        `${at(only.n)}: the verdict ${JSON.stringify(only.value)} is neither approve nor request-changes`,
      );
    }
  }

  if (openFence !== null) {
    refuse(
      openFence,
      "a fence that is never closed, so the rendered review shows the rest of the file as code; close it",
    );
  }
  // Two counts that do not read Markdown, so a construct the rules above miss cannot hide a
  // verdict or a finding: the first word of each line, in a fence or not.
  const verdictLines = new Set(verdicts.map((v) => v.n));
  const strays = words
    .filter(
      ({ n, word }) =>
        word.toLowerCase() === "verdict" &&
        !verdictLines.has(n) &&
        !refused.has(n),
    )
    .map(({ n }) => n);
  if (strays.length > 0) {
    problems.push(
      `${strays.length === 1 ? "line" : "lines"} ${strays.join(", ")}: ${strays.length === 1 ? "a line starts" : "lines start"} with the word "Verdict" beside the verdict line winch counts${only === undefined ? " (none)" : verdicts.length === 1 ? ` (line ${only.n})` : ""}; only the verdict line may start with it`,
    );
  }
  const headings = new Set(findings.map((f) => f.n));
  for (const { n, word } of words) {
    if (/^f\d+$/i.test(word) && !headings.has(n) && !refused.has(n)) {
      refuse(
        n,
        `the line starts with "${word}", but is no finding heading winch counts; only a finding heading "### F<n>. …" may start with F<n>`,
      );
    }
  }

  if (findingsAt.length === 0) {
    problems.push(
      'there is no "## Findings" section: write it, with "none" when there is no finding',
    );
  } else if (findingsAt.length > 1) {
    problems.push(
      `lines ${findingsAt.join(", ")}: ${findingsAt.length} "## Findings" sections; a review has one`,
    );
  }
  const saidNone = (line: BodyLine) =>
    !line.fenced && isNone(plain(line.line).trim());
  const written = before.filter((line) => line.line.trim() !== "");
  if (
    findingsAt.length > 0 &&
    bodies.length === 0 &&
    !(written.length === 1 && saidNone(written[0] as BodyLine))
  ) {
    problems.push(
      `${at(findingsHeading)}: ## Findings holds no finding and does not say "none"; write "none" alone, or the findings`,
    );
  }
  if (bodies.length > 0) {
    for (const line of [...before, ...bodies.flatMap((body) => body.lines)]) {
      if (saidNone(line)) {
        problems.push(
          `${at(line.n)}: "none" in ## Findings, which holds findings; "none" stands alone when there is no finding`,
        );
      }
    }
  }
  for (const [index, { finding, n }] of findings.entries()) {
    if (finding.number !== index + 1) {
      problems.push(
        `${at(n)}: F${finding.number} is the ${ordinal(index + 1)} finding; findings are numbered F1, F2, … in order`,
      );
      break;
    }
  }
  if (format.ran) {
    if (ranAt.length === 0) {
      problems.push(
        'there is no "## Ran" section: list each command you ran and what it gave; a review that shows nothing it ran does not count',
      );
    } else if (ranAt.length > 1) {
      problems.push(
        `lines ${ranAt.join(", ")}: ${ranAt.length} "## Ran" sections; a review has one`,
      );
    } else {
      // A thematic break and an empty list item show nothing that ran, and a fenced "none" is
      // still "none".
      const ran = ranLines.filter(
        (line) =>
          line.line.trim() !== "" &&
          !(line.fenced && FENCE_MARK.test(line.line)) &&
          !(
            !line.fenced &&
            (RULE.test(line.line) || EMPTY_ITEM.test(line.line))
          ),
      );
      if (
        ran.length === 0 ||
        (ran.length === 1 && isNone(plain((ran[0] as BodyLine).line).trim()))
      ) {
        problems.push(
          `${at(ranAt[0] ?? 0)}: ## Ran is empty${ran.length === 0 ? "" : ' (it says "none")'}; a review that shows nothing it ran does not count: list each command you ran and what it gave`,
        );
      }
    }
  }
  const decisions: PlanReview["decisions"] = [];
  const answerLines: number[] = [];
  for (const body of bodies) {
    if (body.finding === null) continue;
    const parts = partProblems(body.lines, format);
    answerLines.push(...parts.answerLines);
    for (const problem of parts.problems) {
      problems.push(`${at(body.n)}: F${body.finding.number} ${problem}`);
    }
    for (const decision of parts.decisions) {
      decisions.push({ number: body.finding.number, ...decision });
    }
  }

  // With statuses, a critical finding the review settled (withdrawn) or that is fixed asks for
  // nothing; without them, every critical finding does.
  const blocking = findings.filter(
    (f) =>
      f.finding.level === "critical" &&
      (!format.status ||
        f.finding.status === "open" ||
        f.finding.status === "upheld"),
  );
  const what = format.status ? "critical and open or upheld" : "critical";
  if (verdict === "approve" && blocking.length > 0) {
    problems.push(
      `${at(only?.n ?? 0)}: the verdict is approve, but ${blocking.map((f) => `F${f.finding.number} (line ${f.n})`).join(", ")} ${blocking.length === 1 ? "is" : "are"} ${what}; approve only with no ${format.status ? "such " : ""}critical finding`,
    );
  }
  if (verdict === "request-changes" && blocking.length === 0) {
    problems.push(
      format.status
        ? `${at(only?.n ?? 0)}: the verdict is request-changes, but no critical finding is open or upheld; request changes only for a critical finding that is open or upheld`
        : `${at(only?.n ?? 0)}: the verdict is request-changes, but no finding is critical; request changes only for a critical finding`,
    );
  }
  return {
    verdict,
    findings: findings.map((f) => f.finding),
    problems,
    decisions,
    answerLines,
  };
}

/**
 * What is wrong with the four parts of one finding's lines: a part missing, twice, or empty.
 * The lines after a part, a fenced block among them, are its text; a line in a fence is never a
 * part of its own.
 */
function partProblems(
  lines: readonly BodyLine[],
  format: ReviewFormat,
): {
  problems: string[];
  decisions: { line: number; text: string }[];
  answerLines: number[];
} {
  const parts: {
    name: string;
    n: number;
    text: string;
    /** A definition stands under the part, which is no text of it. */
    definition?: true;
  }[] = [];
  const decisions: { line: number; text: string }[] = [];
  const partLine = labelLine(format.parts);
  /** The lines of the paragraph under way that does not go on a part's own line. */
  let paragraph: string[] = [];
  const endParagraph = () => {
    const text = paragraph.join("\n");
    paragraph = [];
    const last = parts[parts.length - 1];
    if (last === undefined) return;
    if (DEFINITION.test(uncontained(text).inner)) {
      last.definition = true;
      return;
    }
    last.text = `${last.text} ${text.replaceAll("\n", " ")}`.trim();
  };
  /** The line above is a part's own line or goes on from one. */
  let onPart = false;
  for (const { n, line, fenced, fence } of lines) {
    const decision =
      format.decisions && isDecisionLine(line, fenced)
        ? decisionMatch(line)
        : null;
    if (decision !== null) {
      // A Decision: line ends the part above it: what follows is the fix's answer, on its line
      // or on the lines after it, which render as one paragraph with it.
      endParagraph();
      onPart = true;
      parts.push({ name: "decision", n, text: (decision[1] ?? "").trim() });
      continue;
    }
    const match = fenced ? null : partLine.exec(plain(line));
    if (match !== null) {
      endParagraph();
      onPart = true;
      parts.push({
        name: (match[1] ?? "").toLowerCase(),
        n,
        text: (match[2] ?? "").trim(),
      });
      continue;
    }
    const last = parts[parts.length - 1];
    const rule = !fenced && RULE.test(line);
    if (fenced || rule || BLANK.test(line) || uncontained(line).contained) {
      endParagraph();
      onPart = false;
    }
    if (last === undefined || fence || rule || line.trim() === "") continue;
    // A definition cannot start in the middle of a paragraph, so on a part's own line and the
    // lines right after it the same characters are text.
    if (fenced || onPart) last.text = `${last.text} ${line.trim()}`.trim();
    else paragraph.push(line.trim());
  }
  endParagraph();
  for (const part of parts) {
    if (part.name === "decision" && part.text !== "") {
      decisions.push({ line: part.n, text: part.text });
    }
  }
  const problems: string[] = [];
  for (const part of format.parts) {
    const found = parts.filter((p) => p.name === part.toLowerCase());
    if (found.length === 0) problems.push(`has no "${part}:"`);
    else if (found.length > 1) {
      problems.push(
        `has "${part}:" ${found.length} times (lines ${found.map((p) => p.n).join(", ")})`,
      );
    } else if (found[0]?.text === "") {
      problems.push(
        `has an empty "${part}:" (line ${found[0].n})${found[0].definition ? '; a link definition ("[x]: …") is no text, since the rendered review does not show it' : ""}`,
      );
    }
  }
  return {
    problems,
    decisions,
    answerLines: parts.filter((p) => p.name === "decision").map((p) => p.n),
  };
}

function ordinal(n: number): string {
  const words = ["first", "second", "third", "fourth", "fifth"];
  return words[n - 1] ?? `${n}th`;
}

/** The check's result as text, for `review-check.txt` and for stderr. */
export function reviewCheckText(
  artifact: string,
  problems: readonly string[],
): string {
  if (problems.length === 0) return `${artifact} passes winch's check.\n`;
  return `${[
    `${artifact} is not a review winch can count:`,
    ...problems.map((line) => `- ${line}`),
  ].join("\n")}\n`;
}

/**
 * What the run needs from a committed `plan-review.md`: the round and the plan from winch's block,
 * and the verdict only from UTF-8 text whose block holds both and which passes the check, so a
 * file winch did not stamp and check approves nothing.
 */
export function planReviewFacts(content: Buffer): ArtifactFacts {
  const facts: ArtifactFacts = {};
  if (!isUtf8(content)) return facts;
  const text = content.toString("utf8");
  const block = readBlock(text);
  const round = block?.get("round");
  if (round != null && /^[1-9]\d*$/.test(round)) facts.round = Number(round);
  const plan = block?.get("plan-sha256");
  if (plan != null && /^[0-9a-f]{64}$/.test(plan)) facts.planSha256 = plan;
  if (facts.round === undefined || facts.planSha256 === undefined) return facts;
  const review = parsePlanReview(text);
  if (review.problems.length === 0 && review.verdict !== null) {
    facts.verdict = review.verdict;
  }
  return facts;
}
