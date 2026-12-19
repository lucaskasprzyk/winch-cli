// The completeness check of a plan: a function of two texts, `requirements.md` and `plan.md`,
// that says what the plan leaves out. It judges the shape only; whether a condition is worth
// checking is the plan review's question (#40).

/** What `## Vision` holds when the default branch has no vision file. */
export const VISION_NONE = "none in repo";

/** Who checks a condition: a command the agent runs, the agent reading its product, a person. */
export const CHECK_KINDS = ["agent-command", "agent-product", "human"] as const;
export type CheckKind = (typeof CHECK_KINDS)[number];

export type CompletenessResult = "complete" | "incomplete" | "open-question";

export interface Completeness {
  /** One sentence for each part the plan leaves out. */
  missing: string[];
  /** The open questions of the plan, as written. */
  questions: string[];
  /** Each condition a person checks, as `phase <n>: <condition>`. */
  human: string[];
  /**
   * The phases `## Phases to do again` names: phases a phase that sent the run back found done
   * and that no longer fit this plan, in the order written.
   */
  redo: number[];
}

/** The criteria and resources of `requirements.md`, by identifier, in order. */
export interface Requirements {
  criteria: string[];
  resources: string[];
}

/**
 * An open question stops the step whatever else is missing: the answer may change the plan, so
 * a new attempt before it is a guess.
 */
export function resultOf(check: Completeness): CompletenessResult {
  if (check.questions.length > 0) return "open-question";
  return check.missing.length > 0 ? "incomplete" : "complete";
}

interface Section {
  /** The heading's text after `## `, as written. */
  title: string;
  lines: Line[];
}

/** A line without its line ending; `fenced` for a fence and every line inside one. */
interface Line {
  text: string;
  fenced: boolean;
}

/**
 * The run that opens or closes a fenced code block. A backtick fence has no backtick after its
 * run (CommonMark), so a line such as ```` ```hello``` prints ```` is text, not a fence.
 */
const FENCE = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/;

export function fenceRun(line: string): string | undefined {
  const match = FENCE.exec(line);
  return match?.[1] ?? match?.[2];
}

/** Whether `line` closes the block `fence` (its opening run) opened. */
export function closesFence(line: string, fence: string): boolean {
  const marker = fenceRun(line);
  return (
    marker !== undefined &&
    marker[0] === fence[0] &&
    marker.length >= fence.length &&
    line.trim() === marker
  );
}

/** A line of a Markdown text with its own line ending, and what it is. */
interface Scanned {
  raw: string;
  line: string;
  /** The title of the `# ` or `## ` heading the line is, or null. */
  heading: string | null;
  /** 1 or 2 for a heading, else null. */
  level: number | null;
  fenced: boolean;
}

/** A line of a Markdown text: as written, without its line ending, and whether a fence holds it. */
export interface MarkdownLine {
  /** The line with its own line ending (`\r\n`, `\n`, `\r`, or none for the last line). */
  raw: string;
  line: string;
  /** A fence and every line inside one. */
  fenced: boolean;
  /** For a fence line: whether it opens or closes the fenced block. */
  fence?: "open" | "close";
}

/**
 * Each line of a Markdown text, ended by `\r\n`, `\n` or a lone `\r` as CommonMark ends it, with
 * whether it is a fence or inside a fenced code block, where nothing is a heading or a field.
 */
export function markdownLines(text: string): MarkdownLine[] {
  let fence: string | null = null;
  const parts = text.split(/(\r\n|\n|\r)/);
  const pieces: { raw: string; line: string }[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i] ?? "";
    pieces.push({ raw: line + (parts[i + 1] ?? ""), line });
  }
  return pieces.map(({ raw, line }) => {
    if (fence === null) {
      const marker = fenceRun(line);
      if (marker === undefined) return { raw, line, fenced: false };
      fence = marker;
      return { raw, line, fenced: true, fence: "open" };
    }
    if (closesFence(line, fence)) {
      fence = null;
      return { raw, line, fenced: true, fence: "close" };
    }
    return { raw, line, fenced: true };
  });
}

/**
 * An ATX heading as CommonMark reads it: up to three blanks, one to six `#`, then a blank or a
 * tab (or nothing). Group 1 is the marks, group 2 the title.
 */
export const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t#]*$/;

/**
 * Each line of a Markdown text (`markdownLines()`). A line inside a fenced code block is never a
 * heading, so an example in a fence cannot open or close a section. A `## ` heading opens a
 * section; a `# ` heading ends it, as it would end it in the rendered text.
 */
function scan(text: string): Scanned[] {
  return markdownLines(text).map(({ raw, line, fenced }) => {
    const atx = fenced ? null : HEADING.exec(line);
    const heading = atx !== null && (atx[1] ?? "").length <= 2 ? atx : null;
    return {
      raw,
      line,
      heading: heading ? (heading[2] ?? "") : null,
      level: heading ? (heading[1] ?? "").length : null,
      fenced,
    };
  });
}

/** The `## ` sections of a Markdown text, in order. */
function sections(text: string): Section[] {
  const found: Section[] = [];
  let current: Section | null = null;
  for (const { line, heading, level, fenced } of scan(text)) {
    if (level === 1) {
      current = null;
    } else if (heading !== null) {
      current = { title: heading, lines: [] };
      found.push(current);
    } else {
      current?.lines.push({ text: line, fenced });
    }
  }
  return found;
}

export function titleKey(title: string): string {
  return title
    .replace(/\p{Cf}/gu, "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

/**
 * The top-level list items of a section's lines: a line that starts with `- ` or `* ` at the
 * left edge, outside a fence, joined with the indented lines that follow it. A blank line or a
 * line at the left edge ends an item.
 */
function listItems(lines: readonly Line[]): string[] {
  const items: string[] = [];
  let current: string[] | null = null;
  for (const { text: line, fenced } of lines) {
    const item = fenced ? null : /^[-*] +(.*)$/.exec(line);
    if (item) {
      current = [item[1]?.trim() ?? ""];
      items.push("");
    } else if (current !== null && /^\s+\S/.test(line)) {
      current.push(line.trim());
    } else {
      current = null;
    }
    if (current !== null) items[items.length - 1] = current.join(" ");
  }
  return items;
}

/**
 * `## Criteria` holds lines `- C<n>: <text>` and `## Resources` lines `- R<n>: <resource>`
 * (docs/architecture.md, "The plan and its completeness check"). Only the sections that stand
 * before `## Description` are winch's: the take writes both there and quotes the item's
 * description below that heading, so nothing the description holds is read. A file without
 * `## Description` holds none of winch's sections. Other lines in winch's sections name nothing.
 */
export function parseRequirements(text: string): Requirements {
  const criteria: string[] = [];
  const resources: string[] = [];
  const all = sections(text);
  const end = all.findIndex(
    (section) => titleKey(section.title) === "description",
  );
  for (const section of end === -1 ? [] : all.slice(0, end)) {
    const key = titleKey(section.title);
    const [into, prefix] =
      key === "criteria"
        ? [criteria, "C"]
        : key === "resources"
          ? [resources, "R"]
          : [null, ""];
    if (into === null) continue;
    for (const item of listItems(section.lines)) {
      const id = new RegExp(`^(${prefix}[1-9]\\d*):\\s*\\S`).exec(item)?.[1];
      if (id !== undefined && !into.includes(id)) into.push(id);
    }
  }
  return { criteria, resources };
}

/**
 * Checks `plan` against `requirements`. The plan needs one `## End state` with content; one
 * `## Phase <n> — <title>` per phase, numbered 1, 2, … in order, each with an `Intent:` line
 * and at least one condition; a `check:` of a known kind and a way to check on every condition;
 * every criterion named by a condition; an entry in `## Resources` for every resource; and one
 * `## Open questions` that is `none` or lists the questions. An optional single
 * `## Phases to do again` is `none` or lists `Phase <n>: <why>` items naming phases the plan
 * has; their numbers are `redo`. `## Vision` is winch's and is not read. With `checks` (the
 * setup's), a command code span in the `<how>` of an `agent-command` condition that is not
 * exactly one of them is missing too (`outsideChecks()`), and so is a `human` condition whose
 * `<how>` holds a command span or, outside spans, the word `diff` (`decidedWithoutPerson()`);
 * without it those rules are off.
 */
export function checkCompleteness(
  requirements: string,
  plan: string,
  checks?: readonly string[],
): Completeness {
  const wanted = parseRequirements(requirements);
  const missing: string[] = [];
  const questions: string[] = [];
  const human: string[] = [];
  const redo: number[] = [];
  const all = sections(plan);
  const named = (key: string) => all.filter((s) => titleKey(s.title) === key);
  const single = (key: string, heading: string): Section | null => {
    const found = named(key);
    if (found.length > 1) {
      missing.push(
        `plan.md has ${found.length} sections "## ${heading}"; write one.`,
      );
    }
    return found[0] ?? null;
  };

  const endState = single("end state", "End state");
  if (endState === null) {
    missing.push(
      'plan.md has no "## End state": say what is true when the item is done.',
    );
  } else if (endState.lines.every((line) => line.text.trim() === "")) {
    missing.push(
      '"## End state" is empty: say what is true when the item is done.',
    );
  }

  const resources = single("resources", "Resources");
  const entries = new Map<string, string>();
  for (const item of listItems(resources?.lines ?? [])) {
    const entry = /^(R[1-9]\d*):\s*(.*)$/.exec(item);
    const id = entry?.[1];
    if (id === undefined) continue;
    const text = entry?.[2] ?? "";
    if (!wanted.resources.includes(id)) {
      missing.push(
        `"## Resources" has an entry for ${id}, which requirements.md does not list.`,
      );
    } else if (text.trim() !== "") {
      entries.set(id, text);
    }
  }
  for (const id of wanted.resources) {
    if (!entries.has(id)) {
      missing.push(
        `${id} of requirements.md has no entry in "## Resources": write "- ${id}: " and what the plan takes from it, or "nothing".`,
      );
    }
  }

  const phases = all
    .map((section) => ({
      section,
      number: /^phase\s+(\d+)\b/i.exec(section.title.trim())?.[1],
    }))
    .filter((phase) => phase.number !== undefined);
  const numbers = phases.map((phase) => Number(phase.number));
  if (phases.length === 0) {
    missing.push(
      'plan.md has no phase: write "## Phase 1 — <title>" with an "Intent:" line and its conditions.',
    );
  } else if (numbers.some((n, index) => n !== index + 1)) {
    missing.push(
      `The phases are numbered ${numbers.join(", ")}; number them 1, 2, … in order, once each.`,
    );
  }
  const assigned = new Set<string>();
  for (const { section, number } of phases) {
    const where = `Phase ${number}`;
    const intent = section.lines.some(
      (line) => !line.fenced && /^Intent:\s*\S/i.test(line.text.trim()),
    );
    if (!intent) {
      missing.push(`${where} has no "Intent:" line with its intent.`);
    }
    const conditions = listItems(section.lines);
    if (conditions.length === 0) {
      missing.push(
        `${where} has no condition: write "- <condition> — check: <kind> — <how>" lines.`,
      );
    }
    for (const condition of conditions) {
      const parsed = parseCondition(condition);
      for (const id of parsed.criteria) {
        if (wanted.criteria.includes(id)) assigned.add(id);
        else {
          missing.push(
            `${where} names ${id} in "${shorten(condition)}", which requirements.md does not list.`,
          );
        }
      }
      for (const label of parsed.unreadable) {
        missing.push(
          `${where} names "${label}" in "${shorten(condition)}", which is not a criterion: name them as [C1] or [C1, C2].`,
        );
      }
      if (parsed.kind === null) {
        missing.push(
          `${where}: "${shorten(condition)}" has no "check: <kind> — <how>" with a kind of ${CHECK_KINDS.join(", ")}.`,
        );
      } else if (parsed.how === "") {
        missing.push(
          `${where}: "${shorten(condition)}" has "check: ${parsed.kind}" but does not say how it is checked.`,
        );
      } else if (parsed.kind === "human") {
        human.push(`phase ${Number(number)}: ${parsed.text}`);
        const decided =
          checks === undefined
            ? null
            : decidedWithoutPerson(parsed.how, checks);
        if (decided !== null) {
          missing.push(
            `${where}: "${shorten(parsed.text)}" is check: human, but its how names ${decided}, which decides it without a person; write what a file must hold as check: agent-command with the file to read, and the files the change touches, its size or a file it leaves unchanged in "## End state", which the code review holds against the diff; a criterion that only the change's scope shows goes on a check: agent-command condition whose how asks you to state, under it in the phase file, the files you edited and your own count of changed lines, which the code review holds against the diff.`,
          );
        }
      } else if (parsed.kind === "agent-command" && checks !== undefined) {
        for (const span of outsideChecks(parsed.how, checks)) {
          missing.push(
            `${where}: the command \`${span}\` is not one of the setup's checks (${checks.map((c) => `\`${c}\``).join(", ")}); the agent of a phase may run only those, exactly as written.`,
          );
        }
      }
    }
  }
  for (const id of wanted.criteria) {
    if (!assigned.has(id)) {
      missing.push(
        `${id} of requirements.md is assigned to no condition: name it as [${id}] at the start of the condition that shows it.`,
      );
    }
  }

  // Only a `## ` heading opens the section winch reads. Any other line with these words may be a
  // heading a person reads (bold, HTML, setext, another level, in any markup) that winch passes
  // over, keeping as done a phase it names; refusing them all costs at most one more attempt.
  for (const { line, heading, level, fenced } of scan(plan)) {
    if (level === 2 && titleKey(heading ?? "") === REDO_KEY) continue;
    if (!REDO_WORDS.test(line.replace(/\p{Cf}/gu, ""))) continue;
    const atx = fenced ? null : HEADING.exec(line);
    missing.push(
      atx !== null && titleKey(atx[2] ?? "") === REDO_KEY
        ? `plan.md has "${line.trim()}"; the phases to do again go under "## ${REDO_HEADING}", a heading of level 2.`
        : `plan.md has the line "${shorten(line.trim())}"; the words "${REDO_HEADING}" may stand only in the one heading "## ${REDO_HEADING}", which winch reads.`,
    );
  }
  const again = single(REDO_KEY, REDO_HEADING);
  if (again !== null) {
    const body = again.lines
      .map((line) => line.text)
      .join("\n")
      .trim();
    if (body === "") {
      missing.push(
        `"## ${REDO_HEADING}" is empty: write "none", or one "- Phase <n>: <why it no longer fits>" line per finished phase that no longer fits.`,
      );
    } else if (!isNone(body)) {
      // Any other line, indented or not (text, an item's second line, a nested item), is one a
      // reader reads and winch would pass over, and a phase it names would be kept as done.
      for (const { text, fenced } of again.lines) {
        if (!fenced && text.trim() !== "" && !/^[-*] +/.test(text)) {
          missing.push(
            `"## ${REDO_HEADING}" has the line "${shorten(text)}"; write only "- Phase <n>: <why it no longer fits>" lines.`,
          );
        }
      }
      const items = listItems(again.lines);
      if (items.length === 0) {
        missing.push(
          `"## ${REDO_HEADING}" holds no "- Phase <n>: <why>" line: write "none", or one such line per finished phase that no longer fits.`,
        );
      }
      for (const item of items) {
        const entry = /^phase\s+([1-9]\d*)\s*:\s*(\S.*)?$/i.exec(item);
        const number = entry?.[1] === undefined ? null : Number(entry[1]);
        if (number === null || entry?.[2] === undefined) {
          missing.push(
            `"## ${REDO_HEADING}" has "${shorten(item)}"; write "- Phase <n>: <why it no longer fits>".`,
          );
        } else if (number > numbers.length) {
          missing.push(
            `"## ${REDO_HEADING}" names phase ${number}, and the plan has ${numbers.length} ${numbers.length === 1 ? "phase" : "phases"}.`,
          );
        } else if (!redo.includes(number)) {
          redo.push(number);
        }
      }
    }
  }

  const open = single("open questions", "Open questions");
  if (open === null) {
    missing.push(
      'plan.md has no "## Open questions": write "none", or list the questions a person must answer.',
    );
  } else {
    const body = open.lines
      .map((line) => line.text)
      .join("\n")
      .trim();
    const items = listItems(open.lines);
    if (body === "") {
      missing.push(
        '"## Open questions" is empty: write "none", or list the questions a person must answer.',
      );
    } else if (!isNone(body)) {
      questions.push(...(items.length > 0 ? items : [body]));
    }
  }
  return { missing, questions, human, redo };
}

/**
 * The conditions of the plan's phases whose `check:` is `kind`, as `phase <n>: <condition>`, in
 * the plan's order; the same reading `checkCompleteness()` gives `human`.
 */
export function conditionsOf(plan: string, kind: CheckKind): string[] {
  const found: string[] = [];
  for (const section of sections(plan)) {
    const number = /^phase\s+(\d+)\b/i.exec(section.title.trim())?.[1];
    if (number === undefined) continue;
    for (const item of listItems(section.lines)) {
      const parsed = parseCondition(item);
      if (parsed.kind === kind && parsed.how !== "") {
        found.push(`phase ${Number(number)}: ${parsed.text}`);
      }
    }
  }
  return found;
}

/**
 * The conditions of one phase that a person checks, as the plan writes them: what decides
 * `humanCheck` in the record, for the phase's commit and for the run alike.
 */
export function humanConditions(plan: string, phase: number): string[] {
  const prefix = `phase ${phase}: `;
  return conditionsOf(plan, "human")
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length));
}

/**
 * The body of the first `## <title>` section (up to the next `# ` or `## ` heading outside a
 * fence), every line as written; null when the text has no such section.
 */
export function sectionText(text: string, title: string): string | null {
  const key = titleKey(title);
  const section = sections(text).find((s) => titleKey(s.title) === key);
  return section === undefined
    ? null
    : section.lines.map((line) => line.text).join("\n");
}

/** The title of the plan's `## Phase <n> — <title>` heading, without its number; null without one. */
export function phaseTitle(plan: string, phase: number): string | null {
  for (const section of sections(plan)) {
    const match = /^phase\s+(\d+)\b\s*[—–:-]*\s*(.*)$/i.exec(
      section.title.trim(),
    );
    if (match !== null && Number(match[1]) === phase) return match[2] ?? "";
  }
  return null;
}

/** The part of a plan written after a phase sent the run back (docs/architecture.md, "The way back to plan"). */
export const REDO_HEADING = "Phases to do again";
const REDO_KEY = titleKey(REDO_HEADING);
const REDO_WORDS = /phases\s+to\s+do\s+again/i;

/** How many `## Phase <n>` sections the plan has; the check says whether they are numbered right. */
export function phaseCount(plan: string): number {
  return sections(plan).filter((section) =>
    /^phase\s+\d+\b/i.test(section.title.trim()),
  ).length;
}

/** `none`, also as a list item or with a full stop, in any letter case. */
export function isNone(body: string): boolean {
  return /^(?:[-*] +)?none\.?$/i.test(body);
}

interface Condition {
  /** The condition without its criteria and its check. */
  text: string;
  criteria: string[];
  /** What the leading brackets hold that is not a criterion. */
  unreadable: string[];
  kind: CheckKind | null;
  how: string;
}

/**
 * `[C1, C2] <condition> — check: <kind> — <how>`. The brackets are optional: a condition that
 * shows no criterion names none.
 */
function parseCondition(item: string): Condition {
  let rest = item;
  const criteria: string[] = [];
  const unreadable: string[] = [];
  // A bracket that a `(` follows is a Markdown link, not a list of criteria.
  const tags = /^\[([^\]]*)\](?!\()\s*/.exec(rest);
  if (tags) {
    rest = rest.slice(tags[0].length);
    for (const label of (tags[1] ?? "").split(",").map((s) => s.trim())) {
      if (/^C[1-9]\d*$/.test(label)) criteria.push(label);
      else unreadable.push(label);
    }
  }
  // The last `check:` that follows a separator decides, so a condition whose own words hold
  // `check:` (`npm run check:unit`) keeps them.
  const separated = [...rest.matchAll(/(?:^|\s)(?:[—–]|--?)\s*check:/g)].at(-1);
  if (separated === undefined) {
    return { text: rest.trim(), criteria, unreadable, kind: null, how: "" };
  }
  const text = rest.slice(0, separated.index).trim();
  const after = rest.slice(separated.index + separated[0].length);
  const check = /^\s*([A-Za-z-]*)(.*)$/.exec(after);
  const kind = (check?.[1] ?? "").toLowerCase();
  const how = (check?.[2] ?? "").replace(/^[\s—–:-]+/, "").trim();
  return {
    text,
    criteria,
    unreadable,
    kind: (CHECK_KINDS as readonly string[]).includes(kind)
      ? (kind as CheckKind)
      : null,
    how,
  };
}

/** First words that make a code span a command, besides the first word of a setup check. */
const COMMAND_WORDS = [
  "git",
  "grep",
  "rg",
  "find",
  "sed",
  "awk",
  "diff",
  "wc",
  "ls",
  "cat",
  "head",
  "tail",
  "jq",
  "gh",
  "sh",
  "bash",
  "npx",
];

/**
 * The code spans of `how` that are commands but not exactly one of `checks`, in order. A span is
 * a command when it has two words or more and its first word is in `COMMAND_WORDS` or is the
 * first word of a check; a lone word, a file name or quoted text is none. Blanks at the ends of
 * a span do not count.
 */
function outsideChecks(how: string, checks: readonly string[]): string[] {
  const exact = new Set(checks.map((check) => check.trim()));
  return commandSpans(how, checks).filter((span) => !exact.has(span));
}

/**
 * The code spans of `how` that are commands, in order, whether or not one of `checks`: two
 * words or more, the first in `COMMAND_WORDS` or the first word of a check. Blanks at the ends
 * of a span do not count.
 */
function commandSpans(how: string, checks: readonly string[]): string[] {
  const first = new Set([
    ...COMMAND_WORDS,
    ...checks.flatMap((check) => check.trim().split(/\s+/).slice(0, 1)),
  ]);
  const found: string[] = [];
  for (const match of how.matchAll(/`([^`]+)`/g)) {
    const span = (match[1] ?? "").trim();
    const words = span.split(/\s+/);
    if (words.length < 2 || !first.has(words[0] ?? "")) continue;
    found.push(span);
  }
  return found;
}

/** What in the `<how>` of a `human` condition a command or the diff decides, or null. */
function decidedWithoutPerson(
  how: string,
  checks: readonly string[],
): string | null {
  const span = commandSpans(how, checks)[0];
  if (span !== undefined) return `the command \`${span}\``;
  const outside = how.replace(/`[^`]*`/g, " ");
  return /\bdiffs?\b/i.test(outside) ? "the diff" : null;
}

function shorten(text: string): string {
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

/**
 * The plan with winch's `## Vision`: every section under that heading the agent wrote is
 * dropped (up to the next `# ` or `## ` heading outside a fence), and one is put at the end,
 * holding the path of the vision file the plan was given, or `none in repo`. Every other byte
 * stays: winch only adds a `\n` when the last line has no line ending, and writes its own
 * section with `\n`.
 */
export function stampVision(plan: string, vision: string | null): string {
  return stampSection(plan, "Vision", vision ?? VISION_NONE);
}

/**
 * The text without any `## <title>` section (each up to the next `# ` or `## ` heading outside a
 * fence); every other byte stays.
 */
export function dropSections(text: string, title: string): string {
  const key = titleKey(title);
  const kept: string[] = [];
  let dropping = false;
  for (const { raw, heading, level } of scan(text)) {
    if (heading !== null) {
      dropping = level === 2 && titleKey(heading) === key;
    }
    if (!dropping) kept.push(raw);
  }
  // A section dropped at the end takes the line ending before it with it, as it always did.
  if (dropping && kept.length > 0) {
    const last = kept.length - 1;
    kept[last] = (kept[last] ?? "").replace(/(?:\r\n|\n|\r)$/, "");
  }
  return kept.join("");
}

/**
 * The text with winch's section `## <title>` at its end, holding `body`: every section of that
 * title the text holds is dropped first, so a stamped text stamped again with the same body does
 * not change. winch adds a `\n` only when the last line has none, and writes its section with
 * `\n`.
 */
export function stampSection(
  text: string,
  title: string,
  body: string,
): string {
  let kept = dropSections(text, title);
  if (kept !== "" && !kept.endsWith("\n")) kept += "\n";
  return `${kept}\n## ${title}\n\n${body}\n`;
}

/** The check's result as text, for `completeness.txt` and for stderr. */
export function completenessText(check: Completeness): string {
  const lines: string[] = [];
  if (check.missing.length > 0) {
    lines.push(
      "plan.md is not complete. Missing:",
      ...check.missing.map((line) => `- ${line}`),
    );
  }
  if (check.questions.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(
      "plan.md has open questions, which a person must answer:",
      ...check.questions.map((line) => `- ${line}`),
    );
  }
  if (lines.length === 0) lines.push("plan.md is complete.");
  return `${lines.join("\n")}\n`;
}
