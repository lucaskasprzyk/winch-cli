// What winch reads from and writes into a phase's file, `phases/<n>.md` (#43): whether its result
// field and its `## Stop` let the phase count as done, where a stop sends the run, and winch's own
// `## Checks by winch`, the report of the checks winch ran after the agent. docs/architecture.md,
// "The phase step", says why each rule is as it is.

import { isUtf8 } from "node:buffer";
import { readBlock, withoutBlock } from "./block.ts";
import { type CheckRun, type ChecksResult, keptOutput } from "./checks.ts";
import {
  dropSections,
  HEADING,
  isNone,
  markdownLines,
  stampSection,
  titleKey,
} from "./completeness.ts";
import type { ArtifactFacts } from "./steps.ts";

/** The title of winch's section at the end of a phase's file. */
export const CHECKS_SECTION = "Checks by winch";

/** The line of a `## Stop` that sends the run back to `plan` instead of to a person. */
export const ROUTE_PLAN = "Route: plan";

/** Why a phase cannot count as done, as its file says, and where that sends the run. */
export interface PhaseStop {
  /**
   * The text of `## Stop`, with the phases `again:` names; or, when the file holds no result winch
   * can count, what is wrong with it, and then the text of its `## Stop`.
   */
  why: string;
  /** The run goes back to `plan`: `## Stop` holds the one line `Route: plan`. */
  back: boolean;
  /** Set when the file holds neither a well-formed `done` nor a well-formed `stop`. */
  malformed?: true;
}

/** The agent's text: without winch's block at the start and without `## Checks by winch`. */
export function agentText(text: string): string {
  return dropSections(withoutBlock(text), CHECKS_SECTION);
}

/** The text with winch's `## Checks by winch` at its end, holding `body`. */
export function stampChecks(text: string, body: string): string {
  return stampSection(text, CHECKS_SECTION, body);
}

/** What the lines above the first `## ` heading say the phase ended in (`readResult()`). */
type PhaseResult =
  | { status: "done" }
  /** `again`: the phases `again:` names, in its order; empty without that line. */
  | { status: "stop"; again: number[] }
  | { problem: string };

/**
 * Reads the result field from the agent's text. It stands above the first `## ` heading, where
 * nothing the agent quotes can hide it, and only one title and blank lines may stand beside it:
 * every other line there is refused, not read, a second title and a heading of level 3 to 6 too.
 */
function readResult(text: string): PhaseResult {
  const statuses: string[] = [];
  const agains: string[] = [];
  const strays: string[] = [];
  let titled = false;
  for (const { line, fenced } of markdownLines(text)) {
    const level = fenced ? undefined : HEADING.exec(line)?.[1]?.length;
    if (level === 2) break;
    if (/^[ \t]*$/.test(line)) continue;
    if (level === 1 && !titled) {
      titled = true;
      continue;
    }
    const field = fenced
      ? null
      : /^(status|again): [ \t]*(.*?)[ \t]*$/.exec(line);
    if (field?.[1] === "status") statuses.push(field[2] ?? "");
    else if (field?.[1] === "again") agains.push(field[2] ?? "");
    else strays.push(line.trim());
  }
  const [status] = statuses;
  const [stray] = strays;
  const [again] = agains;
  if (status === undefined) {
    return {
      problem: `the file has no result field: one line "status: done" or "status: stop" between its title and its first "## " heading${stray === undefined ? "" : ` (${JSON.stringify(stray)} is none)`}`,
    };
  }
  if (statuses.length > 1) {
    return { problem: `the file has ${statuses.length} "status:" lines` };
  }
  if (status !== "done" && status !== "stop") {
    return {
      problem: `the file's result field says ${JSON.stringify(status)}, which is neither done nor stop`,
    };
  }
  if (stray !== undefined) {
    return {
      problem: `the file has the line ${JSON.stringify(stray)} above its first "## " heading, where only the title and the result field may stand`,
    };
  }
  if (status === "done") {
    return again === undefined
      ? { status }
      : {
          problem:
            'the file says "status: done" and has an "again:" line, which goes only with "status: stop"',
        };
  }
  if (agains.length > 1) {
    return { problem: `the file has ${agains.length} "again:" lines` };
  }
  if (again !== undefined && !/^[1-9]\d*(?:, *[1-9]\d*)*$/.test(again)) {
    return {
      problem: `the file's "again:" line says ${JSON.stringify(again)}, which is no list of phase numbers like "1, 2"`,
    };
  }
  return { status, again: again?.split(",").map(Number) ?? [] };
}

/**
 * The fuse beside the result field: whether a line starts with the word `Stop`, in any case and as
 * a whole word (`STOP`, `stop:`, not `Stopping`), once these are taken away at its start: `&nbsp;`
 * and numeric character references (decoded), each `<` up to the first `>` after it, Markdown marks
 * (of headings, quotes, lists, emphasis, code, links and tables), and blanks and format characters
 * of any kind. It strips nothing else (no other named reference, no `>` inside an attribute or a
 * comment) and need not: the result field decides whether a phase counts as done, and a line this
 * finds only keeps a `done` from counting. A false stop costs one person's look.
 */
export function startsWithStop(line: string): boolean {
  const text = line
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d{1,7});|&#x([0-9a-f]{1,6});/gi, (reference, dec, hex) => {
      const code = dec !== undefined ? Number(dec) : Number.parseInt(hex, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : reference;
    })
    .replace(
      /^(?:<[^>]*>|[\s\p{Z}\p{Cf}]|[#>*_`~=+\-|[\]()!\\<]|\d{1,9}[.)])+/u,
      "",
    );
  return /^stop(?![\p{L}\p{N}_])/iu.test(text);
}

/**
 * Whether a phase's file lets the phase count as done (null), and if not, why and where that sends
 * the run. winch's block and `## Checks by winch` are not read.
 *
 * - Done: a well-formed `status: done` (`readResult()`), exactly one `## Stop` section outside a
 *   fence, empty or saying `none`, and no other line that starts with the word `Stop`
 *   (`startsWithStop()`), because a reader of the rendered file may see a stop there.
 * - A stop: a well-formed `status: stop` and exactly one `## Stop` section with the reason. It sends
 *   the run back to `plan` when the section holds exactly one `Route:` line outside a fence and
 *   outside an HTML comment, and that line is `Route: plan`. What the section's text quotes changes
 *   nothing.
 * - Anything else is `malformed`: a stop for a person, whatever its `Route:` line says.
 */
export function phaseStop(text: string): PhaseStop | null {
  const agents = agentText(text);
  const result = readResult(agents);
  const sections: {
    body: { line: string; fenced: boolean }[];
  }[] = [];
  let current: (typeof sections)[number] | null = null;
  let others = 0;
  for (const { line, fenced } of markdownLines(agents)) {
    const atx = fenced ? null : HEADING.exec(line);
    const heading = atx !== null && (atx[1] ?? "").length <= 2 ? atx : null;
    const isSection =
      heading !== null &&
      heading[1] === "##" &&
      titleKey(heading[2] ?? "") === "stop";
    if (!isSection && startsWithStop(line)) others += 1;
    if (heading !== null) {
      current = isSection ? { body: [] } : null;
      if (current !== null) sections.push(current);
    } else {
      current?.body.push({ line, fenced });
    }
  }
  const [section] = sections;
  // Of every section, so that a reason in a second one reaches the person too.
  const body = sections
    .map((s) =>
      s.body
        .map(({ line }) => line)
        .join("\n")
        .trim(),
    )
    .filter(
      (text) => text !== "" && !isNone(text.replace(/^[*_]+|[*_]+$/g, "")),
    )
    .join("\n\n");
  const none = body === "";

  const problems: string[] = [];
  if ("problem" in result) problems.push(result.problem);
  if (section === undefined) {
    problems.push(
      'the file has no "## Stop" section; a phase counts as done only with one that says none',
    );
  } else if (sections.length > 1) {
    problems.push(
      `the file has ${sections.length} "## Stop" sections; a phase counts as done only with one, and it says none`,
    );
  } else if (none && others > 0) {
    problems.push(
      `the file has ${others === 1 ? "a line" : `${others} lines`} besides its "## Stop" heading that ${others === 1 ? "starts" : "start"} with the word "Stop" (after marks, HTML tags and blanks, in a code block too); a phase counts as done only when no other line does`,
    );
  }
  if ("status" in result && section !== undefined) {
    if (result.status === "done" && !none) {
      problems.push(
        'the file says "status: done", but its "## Stop" does not say none',
      );
    }
    if (result.status === "stop" && none) {
      problems.push(
        'the file says "status: stop", but its "## Stop" gives no reason',
      );
    }
  }
  if (problems.length > 0) {
    return {
      why: `${problems.join("\n")}${none ? "" : `\n\nIts "## Stop" says:\n${body}`}`,
      back: false,
      malformed: true,
    };
  }
  if (!("again" in result)) return null;
  const routes = routeLines(section?.body ?? []);
  const back =
    routes.length === 1 && /^route:\s*plan\.?$/i.test(plain(routes[0] ?? ""));
  const again =
    result.again.length === 0
      ? ""
      : `\n\nPhases to attempt again, as its "again:" line names them: ${result.again.join(", ")}`;
  return { why: `${body}${again}`, back };
}

/** The `Route:` lines of a section's body outside fences and outside HTML comments. */
function routeLines(
  body: readonly { line: string; fenced: boolean }[],
): string[] {
  const routes: string[] = [];
  let comment = false;
  for (const { line, fenced } of body) {
    let visible = "";
    let rest = line;
    while (rest !== "") {
      if (comment) {
        const close = rest.indexOf("-->");
        if (close === -1) rest = "";
        else {
          comment = false;
          rest = rest.slice(close + 3);
        }
      } else {
        const open = fenced ? -1 : rest.indexOf("<!--");
        if (open === -1) {
          visible += rest;
          rest = "";
        } else {
          visible += rest.slice(0, open);
          comment = true;
          rest = rest.slice(open + 4);
        }
      }
    }
    if (!fenced && /^route:/i.test(plain(visible))) routes.push(visible);
  }
  return routes;
}

/** A line without blanks around it and without emphasis marks. */
function plain(line: string): string {
  return line.replace(/[*_`]/g, "").trim();
}

/**
 * What the run reads from a committed phase file: the plan it was made under (`plan-sha256` of
 * winch's block), whether it stops, and whether the stop sends the run back to `plan`.
 */
export function phaseFacts(content: Buffer): ArtifactFacts {
  const facts: ArtifactFacts = {};
  if (!isUtf8(content)) return facts;
  const text = content.toString("utf8");
  const plan = readBlock(text)?.get("plan-sha256");
  if (plan != null && /^[0-9a-f]{64}$/.test(plan)) facts.planSha256 = plan;
  const stop = phaseStop(text);
  facts.stop = stop !== null;
  facts.back = stop?.back ?? false;
  return facts;
}

/**
 * The exit codes of the shell that are the environment's: 126 and 127 (it could not run or find
 * the command), and 137 and 143, 128 plus SIGKILL and SIGTERM (a command was killed under
 * `sh -c`, as the out-of-memory killer of a runner does; the shell survives and says so).
 */
const ENVIRONMENT_EXITS: readonly number[] = [126, 127, 137, 143];

/**
 * Whose a red run of the checks is: `code` when the phase's change can repair it (a command that
 * exited with a code other than 126, 127, 137 and 143, or ran out of `limits.check-seconds`, also
 * when the shell then exits 143 after winch's own SIGTERM), `environment` when it most likely lies
 * outside the change (the shell could not find or run the command, exit 127 or 126; a command was
 * killed by a signal, exit 137 or 143; the command could not be started; a signal winch did not
 * send ended the shell). The table is in docs/architecture.md, "Red checks, the environment and the count".
 */
export function checksFailure(run: CheckRun): "code" | "environment" {
  if (run.startError !== null) return "environment";
  if (run.timedOut) return "code";
  if (run.exitCode === null) return "environment";
  return ENVIRONMENT_EXITS.includes(run.exitCode) ? "environment" : "code";
}

/** How many lines of each command's output `## Checks by winch` keeps, from its end. */
export const REPORT_LINES = 20;

/**
 * The body of `## Checks by winch`: one row for each command of `checks`, in order, with how it
 * ended and its time, or why it was not run; then the last lines of each command's output.
 * `result` is null when winch ran no check, and `notRun` then says why.
 */
export function checksReport(
  commands: readonly string[],
  result: ChecksResult | null,
  about: string,
  limitSeconds: number,
  notRun = "",
): string {
  const lines = [
    result === null
      ? `winch did not run the checks ${about}: ${notRun}.`
      : `winch ran the checks ${about}, each through /bin/sh -c in the repository root, and stopped at the first red one.`,
    "",
    "| Command | Result | Time |",
    "| ------- | ------ | ---- |",
  ];
  const runs = result?.runs ?? [];
  for (const [index, command] of commands.entries()) {
    const run = runs[index];
    const cell = codeCell(command);
    if (run === undefined) {
      const why =
        result === null
          ? notRun
          : result.interrupted
            ? "winch was stopped"
            : "an earlier command was red";
      lines.push(`| ${cell} | not run: ${escapeCell(why)} | – |`);
    } else {
      lines.push(
        `| ${cell} | ${escapeCell(ending(run, limitSeconds))} | ${(run.ms / 1000).toFixed(1)} s |`,
      );
    }
  }
  for (const run of runs) {
    const output = lastLines(keptOutput(run).text);
    lines.push("");
    if (output.length === 0) {
      const command = codeSpan(oneLine(run.command));
      lines.push(
        run.dropped > 0
          ? `The output of ${command} was not kept: its end, which winch keeps, holds no whole word.`
          : `${command} printed nothing.`,
      );
      continue;
    }
    const fence = "~".repeat(
      Math.max(
        3,
        ...output.map(
          (line) => (/^ {0,3}(~+)/.exec(line)?.[1]?.length ?? 0) + 1,
        ),
      ),
    );
    const dropped = run.dropped > 0 || output.length === REPORT_LINES;
    lines.push(
      `${dropped ? "The last lines" : "The output"} of ${codeSpan(oneLine(run.command))}:`,
      "",
      `${fence}text`,
      ...output,
      fence,
    );
  }
  return lines.join("\n");
}

/** How a command ended, in the words of the table. */
function ending(run: CheckRun, limitSeconds: number): string {
  if (run.startError !== null) return `not started: ${oneLine(run.startError)}`;
  if (run.timedOut) {
    return `stopped at its time limit of ${limitSeconds} s (limits.check-seconds)`;
  }
  if (run.exitCode === null) return `ended by ${run.signal ?? "a signal"}`;
  return `exit ${run.exitCode}`;
}

/**
 * The last lines of a command's output as a terminal would show them: control sequences and
 * characters dropped, a carriage return keeping what follows it.
 */
function lastLines(output: string): string[] {
  const lines = output
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) =>
      (line.replace(/\r+$/, "").split("\r").at(-1) ?? "")
        // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal control sequences are dropped on purpose
        .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
        // biome-ignore lint/suspicious/noControlCharactersInRegex: so are other control characters
        .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
        .trimEnd(),
    );
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.slice(-REPORT_LINES);
}

function oneLine(text: string): string {
  return text.replace(/\s*[\r\n]+\s*/g, " ");
}

/** A code span that holds `text` whatever backticks it holds. */
function codeSpan(text: string): string {
  const longest = Math.max(
    0,
    ...(text.match(/`+/g) ?? []).map((run) => run.length),
  );
  const ticks = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${ticks}${pad}${text}${pad}${ticks}`;
}

/** A command as a table cell: a code span on one line, its `|` escaped as GFM tables need. */
function codeCell(command: string): string {
  return escapeCell(codeSpan(oneLine(command)));
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, "\\|");
}
