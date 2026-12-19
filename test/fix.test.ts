import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { stampBlock } from "../src/block.ts";
import { decisionsOnly } from "../src/boundary.ts";
import { isDecisionLine, parseReviewText } from "../src/plan-review.ts";
import { parseRecord, RECORD_FILE } from "../src/record.ts";
import {
  answerProblems,
  checkFix,
  checkReview,
  REVIEW_FORMAT,
  readAnswer,
  reviewFacts,
} from "../src/review.ts";
import { SETUP_PATH } from "../src/setup.ts";
import { type AttemptOptions, runStep } from "../src/step.ts";
import { STEP_INPUTS, STEP_RULES, STEPS } from "../src/steps.ts";
import { git, gitEnv, makeRepos, type Repos } from "./helpers/git-repo.ts";
import { MemoryHost } from "./helpers/memory-host.ts";
import { allowing, MAIN_SETUP } from "./helpers/setups.ts";
import {
  type StandIn,
  type StandInBehaviour,
  standInAgent,
} from "./helpers/standin-agent.ts";
import {
  ACTOR,
  BRANCH,
  envWith,
  ITEM_DIR,
  seedBranch,
  takenRequirements,
  trackerWith,
} from "./helpers/step-run.ts";

// The step fix (#46): its answers in `review.md` (`Decision:` lines), winch's check of them, and
// attempts of the real row of `fix` in STEPS with a stand-in agent.

const scratch = mkdtempSync(join(tmpdir(), "winch-fix-"));
const repos: Repos[] = [];
after(() => {
  for (const r of repos) r.cleanup();
  rmSync(scratch, { recursive: true, force: true });
});

const COMMIT = "c".repeat(40);

function stamped(text: string, round = 1): string {
  return stampBlock(text, [
    ["commit", COMMIT],
    ["round", String(round)],
    ["profile", '"opus-sub"'],
  ]);
}

function finding(n: number, level: string, status: string, more = ""): string {
  return `### F${n}. ${level} — Finding ${n} — status: ${status}\n\nWhere: src/app.ts:${n}\nWhat: what ${n}\nEvidence: evidence ${n}\nFix: fix ${n}\n${more}`;
}

function review(verdict: string, findings: readonly string[]): string {
  return `# Review: Add a greeting\n\nVerdict: ${verdict}\n\n## Ran\n\n- \`npm test\` → exit 0: 2 passed\n\n## Findings\n\n${findings.join("\n")}`;
}

/** The review of round 1 the fix answers: two critical findings and a note, none answered. */
const ROUND_ONE = stamped(
  review("request-changes", [
    finding(1, "critical", "open"),
    finding(2, "critical", "open"),
    finding(3, "note", "open"),
  ]),
);

/**
 * `text` with a `Decision:` line as the last line of each finding `answers` names, after its
 * last line that is not blank, as the skill writes it.
 */
function answered(text: string, answers: Record<number, string>): string {
  const lines = text.split("\n");
  const last = new Map<number, number>();
  let at: number | null = null;
  lines.forEach((line, i) => {
    const heading = /^### F(\d+)\./.exec(line);
    if (heading !== null) at = Number(heading[1]);
    else if (line.startsWith("#")) at = null;
    else if (at !== null && line.trim() !== "") last.set(at, i);
  });
  return lines
    .flatMap((line, i) => {
      const answer = [...last].find(([, end]) => end === i)?.[0];
      return answer !== undefined && answers[answer] !== undefined
        ? [line, `Decision: ${answers[answer]}`]
        : [line];
    })
    .join("\n");
}

describe("a fix's answers in review.md (#46)", () => {
  it("reads fixed, skipped, and disagree with its counter-proof after any separator", () => {
    assert.deepEqual(readAnswer("fixed"), { kind: "fixed" });
    assert.deepEqual(readAnswer(" Skipped "), { kind: "skipped" });
    for (const text of [
      "disagree — hello.js:3 returns first",
      "disagree – hello.js:3 returns first",
      "disagree -- hello.js:3 returns first",
      "disagree: hello.js:3 returns first",
      "disagree - hello.js:3 returns first",
    ]) {
      assert.deepEqual(readAnswer(text), {
        kind: "disagree",
        proof: "hello.js:3 returns first",
      });
    }
    assert.deepEqual(readAnswer("disagree"), { kind: "disagree", proof: "" });
    assert.deepEqual(readAnswer("done"), { kind: "other", text: "done" });
    assert.deepEqual(readAnswer("disagreed, see F2"), {
      kind: "other",
      text: "disagreed, see F2",
    });
  });

  it("passes a fix that answers every critical finding that is open, with or without the note", () => {
    const notes: Record<number, string>[] = [
      {},
      { 3: "skipped" },
      { 3: "fixed" },
    ];
    for (const note of notes) {
      const text = answered(ROUND_ONE, {
        1: "fixed",
        2: "disagree — src/app.ts:2 checks it first",
        ...note,
      });
      assert.deepEqual(checkFix(text, ROUND_ONE), []);
      assert.deepEqual(answerProblems(text), []);
    }
  });

  it("takes the paragraph above a Decision: line for the part it stands under, not for the answer (#74)", () => {
    const own = (more = "") =>
      stamped(
        review("request-changes", [
          `### F1. critical — A — status: open\n\nWhere: src/app.ts:1\nWhat: what\nEvidence: evidence\nFix:\n\nname the command\n${more}`,
        ]),
      );
    assert.deepEqual(checkReview(own(), null), []);
    // An empty Decision: line the reviewer left has no text of its own.
    assert.deepEqual(checkReview(own("Decision:\n"), null), []);
    const text = answered(own(), { 1: "fixed" });
    assert.deepEqual(checkFix(text, own()), []);
    assert.deepEqual(answerProblems(text), []);
  });

  it("refuses a critical finding that is open or upheld without an answer, also with an empty Decision: line", () => {
    const missing = answerProblems(answered(ROUND_ONE, { 1: "fixed" }));
    assert.equal(missing.length, 1, missing.join("\n"));
    assert.match(
      missing[0] ?? "",
      /F2 is critical and open, and has no answer/,
    );
    const empty = answerProblems(
      stamped(
        review("request-changes", [
          finding(1, "critical", "open", "Decision:\n"),
        ]),
      ),
    );
    assert.match(
      empty.join("\n"),
      /F1 is critical and open, and has no answer/,
    );
    const upheld = answerProblems(
      stamped(review("request-changes", [finding(1, "critical", "upheld")]), 2),
    );
    assert.match(
      upheld.join("\n"),
      /F1 is critical and upheld, and has no answer/,
    );
  });

  it("needs no answer for a finding that is fixed or withdrawn, nor for a note", () => {
    const text = stamped(
      review("request-changes", [
        finding(1, "critical", "fixed"),
        finding(2, "critical", "withdrawn"),
        finding(3, "note", "open"),
        finding(4, "critical", "open", "Decision: fixed\n"),
      ]),
      2,
    );
    assert.deepEqual(answerProblems(text), []);
  });

  it("refuses skipped on a critical finding, an unknown answer, and a disagree without a counter-proof", () => {
    const problems = answerProblems(
      answered(ROUND_ONE, { 1: "skipped", 2: "disagree", 3: "later" }),
    );
    assert.equal(problems.length, 3, problems.join("\n"));
    assert.match(
      problems.join("\n"),
      /F1 is critical, and a critical finding is not skipped/,
    );
    assert.match(problems.join("\n"), /F2 disagrees without a counter-proof/);
    assert.match(
      problems.join("\n"),
      /F3 has the answer "later", which is none of "fixed", "skipped", "disagree — <counter-proof>"/,
    );
  });

  it("refuses a second disagree on a finding the review upheld (answer 2 of the lead)", () => {
    const text = stamped(
      review("request-changes", [
        finding(1, "critical", "upheld", "Decision: disagree — still wrong\n"),
      ]),
      2,
    );
    assert.match(
      answerProblems(text).join("\n"),
      /F1 disagrees again, and the review upheld it against the counter-proof of the round before/,
    );
    // Fixing it is the answer.
    assert.deepEqual(
      answerProblems(
        stamped(
          review("request-changes", [
            finding(1, "critical", "upheld", "Decision: fixed\n"),
          ]),
          2,
        ),
      ),
      [],
    );
  });

  it("refuses two answers to one finding, and a Decision: line under no finding that the reviewer did not write", () => {
    const twice = answerProblems(
      stamped(
        review("request-changes", [
          finding(
            1,
            "critical",
            "open",
            "Decision: fixed\nDecision: skipped\n",
          ),
        ]),
      ),
    );
    assert.match(twice.join("\n"), /F1 has 2 Decision: lines with text/);
    const above = ROUND_ONE.replace("## Ran\n", "Decision: fixed\n\n## Ran\n");
    const answeredAbove = answered(above, { 1: "fixed", 2: "fixed" });
    assert.match(
      checkFix(answeredAbove, ROUND_ONE).join("\n"),
      /a "Decision:" line that stands under no finding/,
    );
    // A Decision: line in a code block of the reviewer's evidence is the reviewer's.
    const fenced = stamped(
      review("request-changes", [
        finding(
          1,
          "critical",
          "open",
          "\n```text\nDecision: from the log\n```\n",
        ),
      ]),
    );
    assert.deepEqual(checkReview(fenced, null), []);
    assert.deepEqual(checkFix(answered(fenced, { 1: "fixed" }), fenced), []);
  });

  it("keeps the reviewer's Decision: lines under no finding as they are, and lets the fix fill an empty one under a finding", () => {
    for (const line of ["Decision: none needed", "Decision:"]) {
      // Between the verdict and ## Ran, where no rule of the format reads a line.
      const before = ROUND_ONE.replace("## Ran\n", `${line}\n\n## Ran\n`);
      assert.deepEqual(checkReview(before, null), [], line);
      const kept = answered(before, { 1: "fixed", 2: "fixed" });
      assert.deepEqual(checkFix(kept, before), [], line);
      for (const after of [
        kept.replace(`${line}\n`, ""),
        kept.replace(`${line}\n`, "Decision: fixed\n"),
        kept.replace(`${line}\n`, `${line} and more\n`),
      ]) {
        assert.match(
          checkFix(after, before).join("\n"),
          /is the reviewer's: a "Decision:" line under no finding, which the fix keeps as it is/,
          line,
        );
      }
    }
    // An empty Decision: line under a finding is the fix's to fill.
    const empty = stamped(
      review("request-changes", [
        finding(1, "critical", "open", "Decision:\n"),
        finding(2, "critical", "open"),
      ]),
    );
    const filled = answered(empty.replace("Decision:\n", "Decision: fixed\n"), {
      2: "fixed",
    });
    assert.deepEqual(checkFix(filled, empty), []);
  });

  it("keeps each of the reviewer's Decision: lines under no finding where it stood and in its order", () => {
    const bytes = (text: string) => Buffer.from(text, "utf8");
    // Every move below keeps the lines that are not Decision: lines byte for byte, so the write
    // boundary lets it through, and only the check of the fix's answers can refuse it.
    const refused = (before: string, after: string, expected: RegExp) => {
      assert.equal(
        decisionsOnly("review.md", bytes(before), bytes(after)),
        null,
      );
      assert.match(checkFix(after, before).join("\n"), expected);
    };
    const one = ROUND_ONE.replace(
      "## Ran\n",
      "Decision: none needed\n\n## Ran\n",
    );
    const answeredOne = answered(one, { 1: "fixed", 2: "fixed" });
    assert.deepEqual(checkFix(answeredOne, one), []);
    // Moved from above ## Ran to above ## Findings, under no finding either way.
    refused(
      one,
      answeredOne
        .replace("Decision: none needed\n", "")
        .replace("## Findings\n", "Decision: none needed\n## Findings\n"),
      /the reviewer's "Decision:" line "Decision: none needed" under no finding, which the fix moved here/,
    );
    // Two of the reviewer's lines, one after the other, swapped.
    const pair = ROUND_ONE.replace(
      "## Ran\n",
      "Decision: one\nDecision: two\n\n## Ran\n",
    );
    const answeredPair = answered(pair, { 1: "fixed", 2: "fixed" });
    assert.deepEqual(checkFix(answeredPair, pair), []);
    refused(
      pair,
      answeredPair.replace(
        "Decision: one\nDecision: two\n",
        "Decision: two\nDecision: one\n",
      ),
      /the fix moved them \(lines \d+, \d+\): keep each where it stands/,
    );
    // Two of the reviewer's lines with a blank line between them, swapped.
    const apart = ROUND_ONE.replace(
      "## Ran\n",
      "Decision: one\n\nDecision: two\n\n## Ran\n",
    );
    const answeredApart = answered(apart, { 1: "fixed", 2: "fixed" });
    assert.deepEqual(checkFix(answeredApart, apart), []);
    refused(
      apart,
      answeredApart.replace(
        "Decision: one\n\nDecision: two\n",
        "Decision: two\n\nDecision: one\n",
      ),
      /which the fix moved here; keep it where it stood/,
    );
  });

  it("says a request for changes is answered by the rules the fix is checked by", () => {
    const yes = answered(ROUND_ONE, {
      1: "fixed",
      2: "disagree — src/app.ts:2 checks it first",
    });
    assert.equal(reviewFacts(Buffer.from(yes)).answered, true);
    for (const no of [
      ROUND_ONE,
      answered(ROUND_ONE, { 1: "fixed" }),
      answered(ROUND_ONE, { 1: "fixed", 2: "skipped" }),
      answered(ROUND_ONE, { 1: "fixed", 2: "disagree" }),
    ]) {
      assert.equal(reviewFacts(Buffer.from(no)).answered, undefined);
      assert.notDeepEqual(answerProblems(no), []);
    }
  });
});

describe("one rule for Decision: lines, for the reader and the fix's boundary (#46)", () => {
  /** The reviewer's file with `line` as the last line of F1, whatever it is. */
  const withLine = (line: string) =>
    stamped(
      review("request-changes", [
        finding(1, "critical", "open", `${line}\n`),
        finding(2, "critical", "open"),
      ]),
    );
  const bytes = (text: string) => Buffer.from(text);

  it("lets the fix change a line only where the reader reads a Decision: line", () => {
    for (const line of [
      "Decision:",
      "   Decision:",
      "- Decision:",
      "* Decision:",
      "   * Decision:",
      "   + **Decision:**",
      "decision:",
      "**Decision:**",
    ]) {
      const before = withLine(line);
      const after = before.replace(`${line}\n`, `${line} fixed\n`);
      assert.equal(isDecisionLine(line, false), true, line);
      assert.equal(
        decisionsOnly("review.md", bytes(before), bytes(after)),
        null,
        line,
      );
      assert.deepEqual(
        parseReviewText(after, REVIEW_FORMAT).decisions.map((d) => d.number),
        [1],
        line,
      );
    }
  });

  it("keeps a Decision: line indented four spaces or in a code block the reviewer's text, which the fix may not change", () => {
    for (const line of [
      "    Decision: fixed",
      "```text\nDecision: fixed\n```",
    ]) {
      const before = withLine(line);
      // The reader does not take it for an answer, so the review passes winch's check …
      assert.deepEqual(checkReview(before, null), [], line);
      assert.deepEqual(
        parseReviewText(before, REVIEW_FORMAT).decisions,
        [],
        line,
      );
      // … and the boundary does not let the fix change it or take it out.
      for (const after of [
        before.replace("Decision: fixed", "Decision: disagree — no"),
        before.replace("Decision: fixed\n", ""),
      ]) {
        assert.match(
          decisionsOnly("review.md", bytes(before), bytes(after)) ?? "",
          /may change only the Decision: lines of review\.md, and it changed others/,
          line,
        );
      }
    }
  });

  it("keeps a review.md that is not UTF-8 text as it is", () => {
    const latin1 = Buffer.from([
      0x44, 0x65, 0x63, 0x69, 0x73, 0x69, 0x6f, 0x6e, 0x3a, 0x20, 0xe9, 0x0a,
    ]);
    const changed = Buffer.concat([latin1, Buffer.from("Decision: fixed\n")]);
    assert.match(
      decisionsOnly("review.md", latin1, changed) ?? "",
      /may change only the Decision: lines of review\.md, and it is not UTF-8 text/,
    );
    assert.equal(decisionsOnly("review.md", latin1, Buffer.from(latin1)), null);
  });

  it("lets the fix answer the last finding of a review.md without a final line ending, and change nothing else", () => {
    const before = stamped(
      review("request-changes", [finding(1, "critical", "open")]),
    ).trimEnd();
    assert.ok(before.endsWith("Fix: fix 1"));
    for (const after of [
      `${before}\nDecision: fixed\n`,
      `${before}\nDecision: fixed`,
      `${before}\r\nDecision: fixed\r\n`,
    ]) {
      assert.equal(
        decisionsOnly("review.md", bytes(before), bytes(after)),
        null,
        JSON.stringify(after.slice(-20)),
      );
      assert.deepEqual(
        checkFix(after, before),
        [],
        JSON.stringify(after.slice(-20)),
      );
    }
    for (const after of [
      `${before} \nDecision: fixed\n`,
      `${before}\n\nDecision: fixed\n`,
      `${before.replace("Fix: fix 1", "Fix: fix 1.")}\nDecision: fixed\n`,
    ]) {
      assert.match(
        decisionsOnly("review.md", bytes(before), bytes(after)) ?? "",
        /and it changed others/,
        JSON.stringify(after.slice(-24)),
      );
    }
    // A file that ends with its line ending gets no second one.
    assert.match(
      decisionsOnly(
        "review.md",
        bytes(`${before}\n`),
        bytes(`${before}\n\nDecision: fixed\n`),
      ) ?? "",
      /and it changed others/,
    );
  });

  it("refuses an answer with text of the finding after it, which the reader takes as part of it", () => {
    const text = stamped(
      review("request-changes", [
        finding(1, "critical", "open").replace(
          "Fix: fix 1\n",
          "Fix: fix 1\nDecision: fixed\nand also the README.\n",
        ),
        finding(2, "critical", "open", "Decision: fixed\n"),
      ]),
    );
    assert.match(
      answerProblems(text).join("\n"),
      /F1 has text of the finding after its Decision: line, which reads as part of the answer \("fixed and also the README\."\): put the Decision: line last in the finding/,
    );
  });
});

describe("the next review settles a dispute (#46, answer 2 of the lead)", () => {
  const disputed = answered(ROUND_ONE, {
    1: "fixed",
    2: "disagree — src/app.ts:2 checks it first",
  });

  it("refuses a review that leaves a disputed finding open or calls it fixed", () => {
    for (const status of ["open", "fixed"]) {
      const problems = checkReview(
        stamped(
          review("request-changes", [
            finding(1, "critical", "fixed"),
            finding(2, "critical", status),
            finding(3, "note", "open"),
          ]),
          2,
        ),
        disputed,
      );
      assert.match(
        problems.join("\n"),
        new RegExp(
          `the fix disputed F2 in round 1, and this review leaves it ${status}`,
        ),
      );
    }
  });

  it("passes a review that upholds or withdraws it", () => {
    for (const [status, verdict] of [
      ["upheld", "request-changes"],
      ["withdrawn", "approve"],
    ]) {
      assert.deepEqual(
        checkReview(
          stamped(
            review(verdict as string, [
              finding(1, "critical", "fixed"),
              finding(2, "critical", status as string),
              finding(3, "note", "open"),
            ]),
            2,
          ),
          disputed,
        ),
        [],
      );
    }
  });
});

/** A repository whose default branch holds the setup with these checks, and an item branch with `review.md`. */
function reposWith(checks: readonly string[], text = ROUND_ONE): Repos {
  const r = makeRepos({
    [SETUP_PATH]: `${allowing(MAIN_SETUP, [ACTOR])}checks: [${checks.map((c) => JSON.stringify(c)).join(", ")}]\n`,
    "src/app.ts": "export const app = 1;\n",
  });
  repos.push(r);
  seedBranch(r, {
    [`${ITEM_DIR}/requirements.md`]: takenRequirements(),
    [`${ITEM_DIR}/review.md`]: text,
  });
  git(r.work, "fetch", "--quiet", "origin");
  git(
    r.work,
    "switch",
    "--quiet",
    "--no-track",
    "-c",
    BRANCH,
    `origin/${BRANCH}`,
  );
  return r;
}

function originTip(r: Repos): string {
  return git(r.origin, "rev-parse", `refs/heads/${BRANCH}`);
}

/** One attempt of the real `fix` row of STEPS. */
async function fixIn(
  r: Repos,
  agent: StandIn,
  options: AttemptOptions = { round: 1 },
) {
  let stdout = "";
  let stderr = "";
  const code = await runStep(
    "fix",
    "1",
    {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    },
    {
      cwd: r.work,
      env: envWith(agent.bin),
      tracker: () => trackerWith(),
      host: () => new MemoryHost(),
      steps: STEPS,
    },
    options,
  );
  return { code, stdout, stderr };
}

function fixer(text: string, more: Partial<StandInBehaviour> = {}) {
  return standInAgent(scratch, {
    artifact: "write",
    artifactName: "review.md",
    plan: text,
    ...more,
  });
}

function inputOf(agent: StandIn, name: string): string | null {
  const content = agent.record().inputs?.[name];
  return content === undefined
    ? null
    : Buffer.from(content, "base64").toString("utf8");
}

/** The paths `git status` lists, untracked files included. */
function status(work: string): string[] {
  return execFileSync(
    "git",
    ["status", "--porcelain=v1", "--untracked-files=all"],
    { cwd: work, env: gitEnv, encoding: "utf8" },
  )
    .split("\n")
    .filter((line) => line !== "")
    .sort();
}

const ANSWERED = answered(ROUND_ONE, {
  1: "fixed",
  2: "disagree — src/app.ts:2 checks it first",
  3: "skipped",
});
const FIXED_CODE = { "src/app.ts": "export const app = 2;\n" };

describe("the step fix (#46)", () => {
  it("is registered with the rows of #36 and #41: the Decision: lines of review.md, code, the checks", () => {
    assert.equal(STEPS.fix?.skill, "winch-fix");
    assert.equal(STEPS.fix?.artifact, "review.md");
    assert.deepEqual(STEP_RULES.fix?.decisionLines, ["review.md"]);
    assert.deepEqual(STEP_RULES.fix?.itemFiles, []);
    assert.equal(STEP_RULES.fix?.code, true);
    assert.equal(STEP_RULES.fix?.checks, true);
    assert.ok(STEP_INPUTS.fix?.files.includes("review-check.txt"));
  });

  it("commits the change and review.md with its Decision: lines when they answer, the boundary holds and the checks are green", async () => {
    const r = reposWith(["test ! -e red.txt"]);
    const start = originTip(r);
    const agent = fixer(ANSWERED, { alsoWrite: FIXED_CODE });
    const result = await fixIn(r, agent);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^Outcome: completed$/m);
    // The agent found the committed review where it stands.
    assert.equal(agent.record().artifactBefore, ROUND_ONE);
    assert.notEqual(originTip(r), start);
    assert.equal(
      git(r.origin, "show", `${BRANCH}:${ITEM_DIR}/review.md`),
      ANSWERED.trimEnd(),
    );
    assert.deepEqual(
      git(r.origin, "diff", "--name-only", start, BRANCH).split("\n").sort(),
      [`${ITEM_DIR}/${RECORD_FILE}`, `${ITEM_DIR}/review.md`, "src/app.ts"],
    );
    assert.equal(
      reviewFacts(
        Buffer.from(git(r.origin, "show", `${BRANCH}:${ITEM_DIR}/review.md`)),
      ).answered,
      true,
    );
  });

  it("does not commit a fix that changed a line of review.md other than a Decision: line", async () => {
    const r = reposWith(["test ! -e red.txt"]);
    const start = originTip(r);
    // The status of F2 changed by the fix, which only the reviewer may set.
    const edited = ANSWERED.replace(
      "Finding 2 — status: open",
      "Finding 2 — status: withdrawn",
    );
    const result = await fixIn(r, fixer(edited, { alsoWrite: FIXED_CODE }));
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stdout, /^Outcome: failed \(out-of-bounds\)$/m);
    assert.match(
      result.stderr,
      /the step may change only the Decision: lines of \.winch\/items\/1-add-a-greeting\/review\.md, and it changed others/,
    );
    assert.equal(originTip(r), start);
    // Nothing of the attempt stays in the working tree, and the committed review is back.
    assert.equal(
      readFileSync(join(r.work, ITEM_DIR, "review.md"), "utf8"),
      ROUND_ONE,
    );
    assert.equal(
      readFileSync(join(r.work, "src/app.ts"), "utf8"),
      "export const app = 1;\n",
    );
  });

  it("does not commit a fix that leaves a critical open finding without an answer, and hands the next attempt review-check.txt and the patch", async () => {
    const r = reposWith(["test ! -e red.txt"]);
    const start = originTip(r);
    const partial = answered(ROUND_ONE, { 1: "fixed", 3: "skipped" });
    const first = await fixIn(r, fixer(partial, { alsoWrite: FIXED_CODE }));
    assert.equal(first.code, 1, first.stderr);
    assert.match(first.stdout, /^Outcome: failed \(invalid-review\)$/m);
    assert.match(first.stderr, /F2 is critical and open, and has no answer/);
    assert.equal(originTip(r), start);
    assert.deepEqual(
      status(r.work).filter((line) => !line.includes(RECORD_FILE)),
      [],
    );
    const second = fixer(ANSWERED, { alsoWrite: FIXED_CODE });
    const again = await fixIn(r, second);
    assert.equal(again.code, 0, again.stderr);
    assert.match(
      inputOf(second, "review-check.txt") ?? "",
      /F2 is critical and open, and has no answer/,
    );
    assert.match(
      inputOf(second, "failed-attempt.patch") ?? "",
      /^\+Decision: fixed$/m,
    );
    assert.equal(second.record().artifactBefore, ROUND_ONE);
    const record = parseRecord(
      git(r.origin, "show", `${BRANCH}:${ITEM_DIR}/${RECORD_FILE}`),
    );
    assert.equal(record.counters.attempts, 2);
  });

  it("does not commit a fix that disagrees again with a finding the review upheld", async () => {
    const roundTwo = stamped(
      review("request-changes", [
        finding(1, "critical", "fixed"),
        finding(2, "critical", "upheld"),
      ]),
      2,
    );
    const r = reposWith(["test ! -e red.txt"], roundTwo);
    const start = originTip(r);
    const result = await fixIn(
      r,
      fixer(answered(roundTwo, { 2: "disagree — still wrong" })),
      { round: 2 },
    );
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stdout, /^Outcome: failed \(invalid-review\)$/m);
    assert.match(result.stderr, /F2 disagrees again, and the review upheld it/);
    assert.equal(originTip(r), start);
  });

  it("does not commit a fix whose checks are red, and keeps checks.txt for the next attempt", async () => {
    const r = reposWith(["test ! -e red.txt"]);
    const start = originTip(r);
    const result = await fixIn(
      r,
      fixer(ANSWERED, { alsoWrite: { ...FIXED_CODE, "red.txt": "red\n" } }),
    );
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stdout, /^Outcome: failed \(checks-failed\)$/m);
    assert.equal(originTip(r), start);
    const second = fixer(ANSWERED, { alsoWrite: FIXED_CODE });
    assert.equal((await fixIn(r, second)).code, 0);
    assert.match(inputOf(second, "checks.txt") ?? "", /test ! -e red\.txt/);
    assert.equal(inputOf(second, "review-check.txt"), null);
  });

  it("calls a review.md left as it was stale, commits nothing, and tells the next attempt what it lacks", async () => {
    const r = reposWith(["test ! -e red.txt"]);
    const start = originTip(r);
    const result = await fixIn(r, fixer(ROUND_ONE, { alsoWrite: FIXED_CODE }));
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stdout, /^Outcome: failed \(stale-artifact\)$/m);
    // A review.md left as it was answers nothing: like a missing answer, it is neither committed
    // nor published; the record, with the attempt counted, stays in the working tree.
    assert.equal(originTip(r), start);
    assert.match(
      result.stderr,
      /review\.md is not committed, and nothing was published/,
    );
    assert.equal(
      parseRecord(readFileSync(join(r.work, ITEM_DIR, RECORD_FILE), "utf8"))
        .counters.attempts,
      1,
    );
    assert.equal(
      readFileSync(join(r.work, "src/app.ts"), "utf8"),
      "export const app = 1;\n",
    );
    const second = fixer(ANSWERED, { alsoWrite: FIXED_CODE });
    assert.equal((await fixIn(r, second)).code, 0);
    assert.match(
      inputOf(second, "review-check.txt") ?? "",
      /F1 is critical and open, and has no answer/,
    );
    assert.deepEqual(STEPS.fix?.retry, [
      "checks-failed",
      "invalid-review",
      "stale-artifact",
    ]);
  });

  it("commits a fix that answers the last finding of a review.md without a final line ending", async () => {
    const bare = stamped(
      review("request-changes", [finding(1, "critical", "open")]),
    ).trimEnd();
    const r = reposWith(["test ! -e red.txt"], bare);
    const start = originTip(r);
    const result = await fixIn(
      r,
      fixer(`${bare}\nDecision: fixed\n`, { alsoWrite: FIXED_CODE }),
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^Outcome: completed$/m);
    assert.notEqual(originTip(r), start);
    assert.match(
      git(r.origin, "show", `${BRANCH}:${ITEM_DIR}/review.md`),
      /^Fix: fix 1\nDecision: fixed$/m,
    );
    // Any other byte added is still out of bounds.
    const other = reposWith(["test ! -e red.txt"], bare);
    const refused = await fixIn(
      other,
      fixer(`${bare}.\nDecision: fixed\n`, { alsoWrite: FIXED_CODE }),
    );
    assert.match(refused.stdout, /^Outcome: failed \(out-of-bounds\)$/m);
  });

  it("fails a fix that leaves review.md as it was and writes outside its boundary as out-of-bounds, not stale", async () => {
    for (const path of [".github/workflows/x.yml", `${ITEM_DIR}/plan.md`]) {
      const r = reposWith(["test ! -e red.txt"]);
      const start = originTip(r);
      const result = await fixIn(
        r,
        fixer(ROUND_ONE, { alsoWrite: { [path]: "written by the fix\n" } }),
      );
      assert.equal(result.code, 1, result.stderr);
      assert.match(result.stdout, /^Outcome: failed \(out-of-bounds\)$/m, path);
      assert.equal(originTip(r), start);
      assert.deepEqual(
        status(r.work).filter((line) => !line.includes(RECORD_FILE)),
        [],
        path,
      );
    }
  });

  it("refuses a fix that writes a second line under its Decision:, so a counter-proof fits on one line", async () => {
    const r = reposWith(["test ! -e red.txt"]);
    const start = originTip(r);
    const twoLines = ANSWERED.replace(
      "Decision: disagree — src/app.ts:2 checks it first",
      "Decision: disagree — src/app.ts:2 checks it first\nsee also src/app.ts:3",
    );
    const result = await fixIn(r, fixer(twoLines));
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stdout, /^Outcome: failed \(out-of-bounds\)$/m);
    assert.equal(originTip(r), start);
  });
});
