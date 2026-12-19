// `review.md`: what the reviewer of the change writes (#45), the check winch makes of it after
// the stamp, `diff.patch`, the change it reviews, and the advisory comment that shows it on the
// pull request (docs/architecture.md, "The code review").
// The findings, their statuses and the verdict are the agent's; whether they agree with each
// other and with the round before is winch's to decide.

import { isUtf8 } from "node:buffer";
import { readBlock, withoutBlock } from "./block.ts";
import type { CommentContent } from "./content/model.ts";
import { type Env, gitBytes, gitOrFail } from "./git.ts";
import {
  decisionLines,
  type Finding,
  type PlanReview,
  parseReviewText,
  type ReviewFormat,
} from "./plan-review.ts";
import type { ArtifactFacts } from "./steps.ts";

/** The four parts of a finding of the code review, in the order the skill writes them. */
export const REVIEW_PARTS = ["Where", "What", "Evidence", "Fix"] as const;

export const REVIEW_FORMAT: ReviewFormat = {
  parts: REVIEW_PARTS,
  status: true,
  ran: true,
  decisions: true,
};

/** A commit id in winch's block: SHA-1 or SHA-256, lower-case hex. */
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ROUND = /^[1-9]\d*$/;

/** Reads `review.md` after winch's block, by the rules every review file shares. */
export function parseReview(text: string): PlanReview {
  return parseReviewText(text, REVIEW_FORMAT);
}

/** The round winch's block names, or null when the text has no block or no usable round. */
function blockRound(text: string): number | null {
  const round = readBlock(text)?.get("round");
  return round != null && ROUND.test(round) ? Number(round) : null;
}

/**
 * The findings of the round before: the `review.md` the item branch held when the attempt
 * started, when winch's block gives it a round before the stamped one. A file of the same round
 * or of none (one a person committed by hand) is no round before, and gives none. `disputed`:
 * the numbers of its findings the fix answered with `disagree` (#46).
 */
export function roundBefore(
  stamped: string,
  committed: string | null,
  attemptRound: number | null = null,
): { round: number; findings: Finding[]; disputed: number[] } | null {
  if (committed === null) return null;
  const round = attemptRound ?? blockRound(stamped);
  const was = blockRound(committed);
  if (round === null || was === null || was >= round) return null;
  const review = parseReview(committed);
  const disputed = review.decisions
    .filter((d) => readAnswer(d.text).kind === "disagree")
    .map((d) => d.number);
  return { round: was, findings: review.findings, disputed };
}

/**
 * winch's check of a stamped `review.md`, given the `review.md` the item branch held when the
 * attempt started (null when it held none): the rules of the format, no `Decision:` line with
 * text (those are the fix's, #46), every finding number of the round before kept, a finding
 * the fix disputed in the round before settled (`upheld` or `withdrawn`, #46), and a finding new
 * in this round `open`. One sentence for each rule broken.
 */
export function checkReview(
  stamped: string,
  committed: string | null,
  round: number | null = null,
): string[] {
  const review = parseReview(stamped);
  const problems = [...review.problems];
  for (const decision of review.decisions) {
    problems.push(
      `line ${decision.line}: F${decision.number} has a "Decision:" line with text; Decision: lines are the fix step's answer, and the reviewer leaves them out`,
    );
  }
  const before = roundBefore(stamped, committed, round);
  const numbers = new Set(review.findings.map((f) => f.number));
  const carried = new Set(before?.findings.map((f) => f.number) ?? []);
  if (before !== null) {
    const lost = [...carried]
      .filter((n) => !numbers.has(n))
      .sort((a, b) => a - b);
    if (lost.length > 0) {
      problems.push(
        `the review of round ${before.round} has ${lost.map((n) => `F${n}`).join(", ")}, and this review lost ${lost.length === 1 ? "it" : "them"}: a finding keeps its number in every later round, with its status (open, upheld, withdrawn or fixed)`,
      );
    }
  }
  const disputed = new Set(before?.disputed ?? []);
  for (const finding of review.findings) {
    if (
      disputed.has(finding.number) &&
      finding.status !== "upheld" &&
      finding.status !== "withdrawn"
    ) {
      problems.push(
        `line ${finding.line}: the fix disputed F${finding.number} in round ${before?.round}, and this review leaves it ${finding.status ?? "without a status"}: settle it, upheld with evidence that answers the counter-proof, or withdrawn`,
      );
    }
    if (
      !carried.has(finding.number) &&
      finding.status !== undefined &&
      finding.status !== "open"
    ) {
      problems.push(
        `line ${finding.line}: F${finding.number} is new in this round, so its status is open; ${finding.status} is for a finding of the round before`,
      );
    }
  }
  return problems;
}

/** A fix's answer to one finding, as its `Decision:` line gives it (#46). */
export type Answer =
  | { kind: "fixed" }
  | { kind: "skipped" }
  | { kind: "disagree"; proof: string }
  | { kind: "other"; text: string };

/** `disagree` and its counter-proof, after any of the separators a finding heading takes. */
const DISAGREE =
  /^disagree(?:[ \t]*(?:—|–|--|:)|[ \t]+-(?=[ \t])|$)[ \t]*(.*)$/i;

/** Reads the text after `Decision:`, which is never empty here. */
export function readAnswer(text: string): Answer {
  const value = text.trim();
  if (/^fixed$/i.test(value)) return { kind: "fixed" };
  if (/^skipped$/i.test(value)) return { kind: "skipped" };
  const disagree = DISAGREE.exec(value);
  if (disagree !== null) {
    return { kind: "disagree", proof: (disagree[1] ?? "").trim() };
  }
  return { kind: "other", text: value };
}

/**
 * What is wrong with the fix's answers in `review.md` (#46): one sentence for each rule broken,
 * none when every critical finding that is `open` or `upheld` has its answer. The answer of a
 * finding is its one `Decision:` line with text: `fixed`, `skipped` (for a note only) or
 * `disagree — <counter-proof>`, and a finding the round's review `upheld` takes no second
 * `disagree`, since the review settled it. A finding that is `fixed` or `withdrawn` needs no
 * answer. Both winch's check of a fix and the run's reader (`answered`) are this function, so a
 * fix winch committed is a fix the run counts as an answer.
 *
 * `named`: the findings a person's order names for a round beyond the limit (#69). Then each of
 * them needs `fixed` or `disagree — <counter-proof>`, whatever its level, and no other finding
 * may have an answer: the round fixes the named findings only, and the others stay as the
 * review left them for the next review.
 */
export function answerProblems(
  text: string,
  named: readonly number[] | null = null,
): string[] {
  const review = parseReview(text);
  const problems: string[] = [];
  const own = new Map(decisionLines(text).map((d) => [d.line, d.text]));
  const byFinding = new Map<number, { line: number; text: string }[]>();
  for (const decision of review.decisions) {
    const list = byFinding.get(decision.number) ?? [];
    list.push(decision);
    byFinding.set(decision.number, list);
  }
  for (const finding of review.findings) {
    const lines = byFinding.get(finding.number) ?? [];
    if (lines.length > 1) {
      problems.push(
        `lines ${lines.map((l) => l.line).join(", ")}: F${finding.number} has ${lines.length} Decision: lines with text; a finding has one answer`,
      );
      continue;
    }
    const [decision] = lines;
    const ordered = named?.includes(finding.number) === true;
    if (named !== null && !ordered) {
      if (decision !== undefined) {
        problems.push(
          `line ${decision.line}: F${finding.number} has an answer, and the order of this round names ${named.map((n) => `F${n}`).join(", ")} only: leave F${finding.number} without one, for the next review`,
        );
      }
      continue;
    }
    const asks =
      ordered ||
      (finding.level === "critical" &&
        (finding.status === "open" || finding.status === "upheld"));
    if (decision === undefined) {
      if (asks) {
        problems.push(
          ordered
            ? `line ${finding.line}: F${finding.number} is named by the order of this round, and has no answer: write "Decision: fixed" or "Decision: disagree — <counter-proof>" under it (an empty Decision: line is no answer)`
            : `line ${finding.line}: F${finding.number} is critical and ${finding.status}, and has no answer: write "Decision: fixed" or "Decision: disagree — <counter-proof>" under it (an empty Decision: line is no answer)`,
        );
      }
      continue;
    }
    const at = `line ${decision.line}: F${finding.number}`;
    if (decision.text !== own.get(decision.line)) {
      // The reader takes the lines after a Decision: line as part of it, as they render.
      problems.push(
        `${at} has text of the finding after its Decision: line, which reads as part of the answer (${JSON.stringify(decision.text)}): put the Decision: line last in the finding, after every line of Fix:, with nothing after it but the next finding`,
      );
      continue;
    }
    const answer = readAnswer(decision.text);
    if (answer.kind === "other") {
      problems.push(
        `${at} has the answer ${JSON.stringify(answer.text)}, which is none of "fixed", "skipped", "disagree — <counter-proof>"`,
      );
    } else if (answer.kind === "skipped" && ordered) {
      problems.push(
        `${at} is named by the order of this round, and a named finding is not skipped: fix it, or disagree with a counter-proof`,
      );
    } else if (answer.kind === "skipped" && finding.level === "critical") {
      problems.push(
        `${at} is critical, and a critical finding is not skipped: fix it, or disagree with a counter-proof`,
      );
    } else if (answer.kind === "disagree" && answer.proof === "") {
      problems.push(
        `${at} disagrees without a counter-proof: write it on the same line, "Decision: disagree — <counter-proof>"`,
      );
    } else if (answer.kind === "disagree" && finding.status === "upheld") {
      problems.push(
        `${at} disagrees again, and the review upheld it against the counter-proof of the round before: that settled it, so fix it`,
      );
    }
  }
  return problems;
}

/**
 * winch's check of the `review.md` a fix leaves (#46): the rules of the format, which a
 * `Decision:` line can break too (raw HTML, say), and the fix's answers (`answerProblems()`).
 * That the fix changed no other line is the write boundary's (`decisionsOnly()` in
 * `src/boundary.ts`), before this check.
 */
export function checkFix(
  after: string,
  committed: string | null,
  named: readonly number[] | null = null,
): string[] {
  return [
    ...parseReview(after).problems,
    ...strayDecisions(after, committed),
    ...answerProblems(after, named),
  ];
}

/**
 * The `Decision:` lines under no finding of ## Findings (above it, under another heading): the
 * reviewer's, which the fix keeps as they are, and none of the fix's. The write boundary lets a
 * fix change any `Decision:` line; an answer counts only under its finding, and a line the
 * reader does not count as an answer is the reviewer's text. So the fix leaves exactly the
 * reviewer's such lines, each as written, where it stood and in its order. Where a line stands is
 * the number of lines that are not `Decision:` lines above it: the boundary keeps those lines byte
 * for byte, and an answer the fix adds above does not change the number.
 */
function strayDecisions(after: string, committed: string | null): string[] {
  const uncounted = (text: string) => {
    const counted = new Set(parseReview(text).answerLines);
    const lines = text.split("\n");
    return decisionLines(text)
      .map((d, k) => ({
        n: d.line,
        at: d.line - 1 - k,
        line: lines[d.line - 1] ?? "",
      }))
      .filter((d) => !counted.has(d.n));
  };
  const key = (d: { at: number; line: string }) => `${d.at}\n${d.line}`;
  const had = committed === null ? [] : uncounted(committed);
  const has = uncounted(after);
  const left = new Map<string, number>();
  for (const d of had) left.set(key(d), (left.get(key(d)) ?? 0) + 1);
  const problems: string[] = [];
  for (const d of has) {
    const count = left.get(key(d)) ?? 0;
    if (count > 0) {
      left.set(key(d), count - 1);
      continue;
    }
    problems.push(
      had.some((h) => h.line === d.line)
        ? `line ${d.n}: the reviewer's "Decision:" line ${JSON.stringify(d.line)} under no finding, which the fix moved here; keep it where it stood`
        : `line ${d.n}: a "Decision:" line that stands under no finding of ## Findings, where it answers nothing; a Decision: line stands under the finding it answers, as a line of its own`,
    );
  }
  const kept = new Map<string, number>();
  for (const d of has) kept.set(key(d), (kept.get(key(d)) ?? 0) + 1);
  for (const d of had) {
    const count = kept.get(key(d)) ?? 0;
    if (count > 0) {
      kept.set(key(d), count - 1);
      continue;
    }
    problems.push(
      `line ${d.n} of the review as committed, ${JSON.stringify(d.line)}, is the reviewer's: a "Decision:" line under no finding, which the fix keeps as it is and where it stood; write the fix's answers only under the findings they answer`,
    );
  }
  if (
    problems.length === 0 &&
    had.map(key).join("\n") !== has.map(key).join("\n")
  ) {
    problems.push(
      `the "Decision:" lines under no finding are the reviewer's, and the fix moved them (lines ${has.map((d) => d.n).join(", ")}): keep each where it stands`,
    );
  }
  return problems;
}

/**
 * What the run needs from a committed `review.md`: the round from winch's block, and the verdict
 * only from UTF-8 text whose block holds the round and the commit reviewed and which passes the
 * rules of the format, so a file winch did not stamp and check decides nothing. The rules that
 * need the round before, and the one against `Decision:` lines, are the step's check after the
 * attempt: the fix adds `Decision:` lines to the committed file (#46). `answered`: a request
 * for changes whose every critical `open` or `upheld` finding has the fix's answer, by the rules
 * winch checks a fix with (`answerProblems()`), with the findings `named(round)` gives when a
 * person's order holds the round (#69).
 */
export function reviewFacts(
  content: Buffer,
  named: (round: number) => readonly number[] | null = () => null,
): ArtifactFacts {
  const facts: ArtifactFacts = {};
  if (!isUtf8(content)) return facts;
  const text = content.toString("utf8");
  const block = readBlock(text);
  const round = block?.get("round");
  if (round != null && ROUND.test(round)) facts.round = Number(round);
  const commit = block?.get("commit");
  if (facts.round === undefined || commit == null || !COMMIT.test(commit)) {
    return facts;
  }
  const review = parseReview(text);
  if (review.problems.length === 0 && review.verdict !== null) {
    facts.verdict = review.verdict;
    if (
      review.verdict === "request-changes" &&
      answerProblems(text, named(facts.round)).length === 0
    ) {
      facts.answered = true;
    }
  }
  return facts;
}

/**
 * The findings of a `review.md` that are `open` or `upheld`, for the command that orders one more
 * round (#69); none for a file without a verdict winch can count.
 */
export function openFindings(content: Buffer): number[] {
  const facts = reviewFacts(content);
  if (facts.verdict === undefined) return [];
  return parseReview(content.toString("utf8"))
    .findings.filter((f) => f.status === "open" || f.status === "upheld")
    .map((f) => f.number);
}

/**
 * `diff.patch`: the change of the item from its base to `tip`, the tip of its branch when the
 * review started. The base is where the item branch leaves the default branch: the merge base of
 * the default branch as this attempt fetched it and `tip`. A default branch that moved since the
 * item branch was made does not put its own later commits into the diff, and a merge of the
 * default branch into the item branch moves the base with it: the diff is what the pull request
 * shows as its change. The item's own folder is left out; its files are in the item folder.
 */
export function itemDiff(
  repoDir: string,
  at: {
    defaultRef: string;
    defaultCommit: string;
    branch: string;
    tip: string;
    itemDir: string;
    item: string;
  },
  env: Env,
): Buffer {
  const base = gitOrFail(
    repoDir,
    ["merge-base", at.defaultCommit, at.tip],
    `cannot find where ${at.branch} leaves ${at.defaultRef}`,
    env,
  ).trim();
  const diff = gitBytes(
    repoDir,
    [
      "diff",
      "--binary",
      "--full-index",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--no-relative",
      "--ignore-submodules=none",
      "--submodule=short",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      base,
      at.tip,
      "--",
      ".",
      `:(top,exclude)${at.itemDir}`,
    ],
    "cannot write diff.patch",
    env,
  );
  // git apply passes over these lines, as over the header of failed-attempt.patch.
  const header = [
    `winch: the change of item ${at.item} from its base to the tip of ${at.branch}, for the review.`,
    `winch: base ${base}, where ${at.branch} leaves ${at.defaultRef} (the merge base with ${at.defaultRef} at ${at.defaultCommit}); tip ${at.tip}.`,
    `winch: ${at.itemDir}/ is left out: its files are in the item folder.${diff.length === 0 ? " The change holds nothing else." : ""}`,
    "",
  ].join("\n");
  return Buffer.concat([Buffer.from(header), diff]);
}

/** What the advisory comment of one code review round is made of. */
export interface AdvisoryInput {
  item: string;
  round: number;
  verdict: string;
  /** The commit the review reviewed, from winch's block. */
  commit: string;
  /** `review.md` as winch stamped it. */
  review: Buffer;
  /** The file's path, relative to the repository root. */
  path: string;
  /** Where the whole file is, for a reader of a comment the host's limit cut. */
  whole: string;
}

/** What a binding review's body says besides what an advisory comment says (#67). */
export interface BindingInput extends AdvisoryInput {
  /** The account the review is published under. */
  identity: string;
  /** The commit the review is pinned to: the pull request's head, whose code `commit`'s is. */
  head: string;
}

/**
 * The advisory comment of a code review round: winch's fields, then the text of `review.md`
 * after winch's block as the agent wrote it, every line of it, which the renderer shows as plain
 * text, then the findings that are open or upheld with their numbers. When the host would not
 * take it (`fits`), lines go from the end of the text until it does, and a line says where the
 * whole text is.
 */
export function advisoryContent(
  input: AdvisoryInput,
  fits: (content: CommentContent) => boolean,
): CommentContent {
  return reviewContent(
    input,
    [
      {
        name: "Advisory",
        value:
          "an agent of winch wrote this review; it does not count toward the merge, which a person decides",
      },
    ],
    fits,
  );
}

/**
 * The body of the native review a binding code review is published as (#67): the advisory
 * comment's content, with the commit it is pinned to and a field that says it counts toward
 * the merge under the reviewer's identity.
 */
export function bindingContent(
  input: BindingInput,
  fits: (content: CommentContent) => boolean,
): CommentContent {
  return reviewContent(
    input,
    [
      ...(input.head === input.commit
        ? []
        : [
            {
              name: "Published on",
              value: `${input.head}, on the commit reviewed, with commits that change only review.md and the record`,
            },
          ]),
      {
        name: "Binding",
        value: `the native review of ${input.identity}, which counts toward the merge; winch published it after its guard: the base is the default branch, the code reviewed is the head's, and an approval changes no reserved place outside the item's folder`,
      },
    ],
    fits,
  );
}

function reviewContent(
  input: AdvisoryInput,
  weight: CommentContent["fields"],
  fits: (content: CommentContent) => boolean,
): CommentContent {
  const text = withoutBlock(input.review.toString("utf8"))
    .replace(/^(?:\r\n|\r|\n)+/, "")
    .replace(/(?:\r\n|\r|\n)+$/, "");
  const lines = text.split(/\r\n|\r|\n/);
  // Each finding a person may order a round on by its number (#69); never cut.
  const open = parseReview(text)
    .findings.filter(
      (finding) => finding.status === "open" || finding.status === "upheld",
    )
    .map(
      (finding) =>
        `F${finding.number} — ${finding.level} — ${finding.title} — ${finding.status}`,
    );
  const content = (kept: number): CommentContent => ({
    title: `Code review of item ${input.item}, round ${input.round}: ${input.verdict}`,
    fields: [
      { name: "Verdict", value: input.verdict },
      { name: "Round", value: String(input.round) },
      { name: "Commit reviewed", value: input.commit },
      { name: "File", value: input.path },
      ...weight,
    ],
    sections: [
      {
        heading: `${input.path}, as the reviewer wrote it`,
        lines: [
          ...(kept === 0 ? [] : [lines.slice(0, kept).join("\n")]),
          ...(kept < lines.length
            ? [
                `Cut here to fit the host's limit for a comment; the whole text is in ${input.whole}.`,
              ]
            : []),
        ],
      },
      ...(open.length === 0
        ? []
        : [{ heading: "Open findings, by number", lines: open }]),
    ],
  });
  if (fits(content(lines.length))) return content(lines.length);
  // The longest text that fits, found by halving: each try renders the whole comment once.
  let low = 0;
  let high = lines.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(content(middle))) low = middle;
    else high = middle - 1;
  }
  return content(low);
}
