import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { stampBlock } from "../src/block.ts";
import { run } from "../src/main.ts";
import {
  emptyRecord,
  parseRecord,
  RECORD_FILE,
  serializeRecord,
} from "../src/record.ts";
import {
  advisoryContent,
  checkReview,
  itemDiff,
  parseReview,
  reviewFacts,
} from "../src/review.ts";
import { ACTIONS } from "../src/run.ts";
import { SETUP_PATH } from "../src/setup.ts";
import { type AttemptOptions, runStep } from "../src/step.ts";
import { STEP_INPUTS, STEPS } from "../src/steps.ts";
import {
  git,
  gitEnv,
  makeRepos,
  type Repos,
  writeFile,
} from "./helpers/git-repo.ts";
import { MemoryHost } from "./helpers/memory-host.ts";
import { runAgent } from "./helpers/run-agent.ts";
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

// The code review (#45): `review.md`, winch's check of it, `diff.patch`, and attempts of the real
// row of `review` in STEPS with a stand-in agent.

const scratch = mkdtempSync(join(tmpdir(), "winch-review-"));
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
  return `### F${n}. ${level} — Finding ${n} — status: ${status}\n\nWhere: hello.js:${n}\nWhat: what ${n}\nEvidence: evidence ${n}\nFix: fix ${n}\n${more}`;
}

function review(
  verdict: string,
  findings: readonly string[],
  ran = "- `npm test` → exit 0: 2 passed",
): string {
  return `# Review: Add a greeting\n\nVerdict: ${verdict}\n\n## Ran\n\n${ran}\n\n## Findings\n\n${findings.length === 0 ? "none\n" : findings.join("\n")}`;
}

describe("winch's check of review.md (#45)", () => {
  it("passes a review whose verdict agrees with its findings, in round 1", () => {
    assert.deepEqual(checkReview(stamped(review("approve", [])), null), []);
    assert.deepEqual(
      checkReview(
        stamped(
          review("request-changes", [
            finding(1, "critical", "open"),
            finding(2, "note", "open"),
          ]),
        ),
        null,
      ),
      [],
    );
  });

  it("rejects a review with an empty ## Ran, one that says none, and one without it", () => {
    for (const ran of ["", "none", "```\n```"]) {
      const problems = checkReview(stamped(review("approve", [], ran)), null);
      assert.ok(
        problems.some((p) => /## Ran is empty/.test(p)),
        `${JSON.stringify(ran)}: ${problems.join("\n")}`,
      );
    }
    const without = stamped(
      "# Review: Add a greeting\n\nVerdict: approve\n\n## Findings\n\nnone\n",
    );
    assert.ok(
      checkReview(without, null).some((p) =>
        /there is no "## Ran" section/.test(p),
      ),
    );
  });

  it("rejects a review that dropped a finding number of the round before, and names it", () => {
    const before = stamped(
      review("request-changes", [
        finding(1, "critical", "open", "Decision: fixed\n"),
        finding(2, "note", "open", "Decision: skipped\n"),
      ]),
      1,
    );
    const lost = checkReview(
      stamped(review("approve", [finding(1, "critical", "fixed")]), 2),
      before,
    );
    assert.ok(
      lost.some((p) =>
        /the review of round 1 has F2, and this review lost it/.test(p),
      ),
      lost.join("\n"),
    );
    // Every number kept, and a new one after them, open: no problem.
    assert.deepEqual(
      checkReview(
        stamped(
          review("request-changes", [
            finding(1, "critical", "fixed"),
            finding(2, "note", "open"),
            finding(3, "critical", "open"),
          ]),
          2,
        ),
        before,
      ),
      [],
    );
    // A committed review of the same round (or of none) is no round before.
    assert.deepEqual(
      checkReview(stamped(review("approve", []), 1), before),
      [],
    );
  });

  it("passes a round 2 file in the order the skill gives, refuses critical first, and takes quoted output", () => {
    const before = stamped(
      review("request-changes", [
        finding(1, "critical", "open", "Decision: fixed\n"),
        finding(2, "note", "open", "Decision: skipped\n"),
      ]),
      1,
    );
    // The skill: the round before keeps its numbers, a new finding takes the next one.
    assert.deepEqual(
      checkReview(
        stamped(
          review("request-changes", [
            finding(1, "critical", "fixed"),
            finding(2, "note", "open"),
            finding(3, "critical", "open"),
          ]),
          2,
        ),
        before,
      ),
      [],
    );
    // What the skill said before review round 1 of #77: critical findings first.
    const first = checkReview(
      stamped(
        review("request-changes", [
          finding(3, "critical", "open"),
          finding(1, "critical", "fixed"),
          finding(2, "note", "open"),
        ]),
        2,
      ),
      before,
    );
    assert.ok(first.length > 0, "critical first passed");
    // Output quoted in backticks, as the skill says, passes; a bare output line in a list does not.
    const quoted = "- `npm test` → exit 0: `# tests 3`, `# pass 3`";
    assert.deepEqual(
      checkReview(stamped(review("approve", [], quoted)), null),
      [],
    );
    assert.ok(
      checkReview(
        stamped(review("approve", [], "- `npm test` → exit 0\n- # tests 3")),
        null,
      ).length > 0,
    );
  });

  it("rejects a Decision: whose text stands on the next line, and a ## Ran that holds only a rule, an empty item or a fenced none (#77, finding 6)", () => {
    const decided = checkReview(
      stamped(
        review("request-changes", [
          finding(1, "critical", "open", "Decision:\nfixed in abc123\n"),
        ]),
      ),
      null,
    );
    assert.ok(
      decided.some((p) => /F1 has a "Decision:" line with text/.test(p)),
      decided.join("\n"),
    );
    for (const ran of ["---", "-", "```\nnone\n```"]) {
      const problems = checkReview(stamped(review("approve", [], ran)), null);
      assert.ok(
        problems.some((p) => /## Ran is empty/.test(p)),
        `${JSON.stringify(ran)}: ${problems.join("\n")}`,
      );
    }
  });

  it("rejects a finding new in this round with another status than open", () => {
    const problems = checkReview(
      stamped(review("approve", [finding(1, "critical", "withdrawn")])),
      null,
    );
    assert.ok(
      problems.some((p) =>
        /F1 is new in this round, so its status is open; withdrawn/.test(p),
      ),
      problems.join("\n"),
    );
  });

  it("asks for changes only for a critical finding that is open or upheld", () => {
    const fixedOnly = checkReview(
      stamped(review("request-changes", [finding(1, "critical", "fixed")]), 2),
      stamped(review("request-changes", [finding(1, "critical", "open")]), 1),
    );
    assert.ok(
      fixedOnly.some((p) => /no critical finding is open or upheld/.test(p)),
      fixedOnly.join("\n"),
    );
    const upheld = checkReview(
      stamped(review("approve", [finding(1, "critical", "upheld")]), 2),
      stamped(review("request-changes", [finding(1, "critical", "open")]), 1),
    );
    assert.ok(
      upheld.some((p) =>
        /F1 \(line \d+\) is critical and open or upheld/.test(p),
      ),
      upheld.join("\n"),
    );
  });

  it("rejects a heading without a status, the four parts of the plan review, and a Decision: line with text", () => {
    const noStatus = checkReview(
      stamped(
        review("request-changes", [
          "### F1. critical — t\n\nWhere: a\nWhat: b\nEvidence: c\nFix: d\n",
        ]),
      ),
      null,
    );
    assert.ok(
      noStatus.some((p) => /F1 has no status/.test(p)),
      noStatus.join("\n"),
    );
    const why = checkReview(
      stamped(
        review("request-changes", [
          "### F1. critical — t — status: open\n\nWhere: a\nWhat: b\nWhy: c\nFix: d\n",
        ]),
      ),
      null,
    );
    assert.ok(
      why.some((p) => /F1 has no "Evidence:"/.test(p)),
      why.join("\n"),
    );
    const decided = checkReview(
      stamped(
        review("request-changes", [
          finding(1, "critical", "open", "Decision: fixed\n"),
        ]),
      ),
      null,
    );
    assert.ok(
      decided.some((p) => /F1 has a "Decision:" line with text/.test(p)),
      decided.join("\n"),
    );
    // An empty Decision: line is left as the reviewer may leave it.
    assert.deepEqual(
      checkReview(
        stamped(
          review("request-changes", [
            finding(1, "critical", "open", "Decision:\n"),
          ]),
        ),
        null,
      ),
      [],
    );
  });
});

describe("what the run reads from a committed review.md (#45)", () => {
  it("reads the round, and the verdict only with winch's block and a file that passes the format", () => {
    const text = review("request-changes", [finding(1, "critical", "open")]);
    assert.deepEqual(reviewFacts(Buffer.from(stamped(text, 2))), {
      round: 2,
      verdict: "request-changes",
    });
    // The fix's Decision: lines do not take the verdict away.
    assert.deepEqual(
      reviewFacts(
        Buffer.from(
          stamped(
            review("request-changes", [
              finding(1, "critical", "open", "Decision: fixed\n"),
            ]),
          ),
        ),
      ),
      { round: 1, verdict: "request-changes", answered: true },
    );
    assert.deepEqual(reviewFacts(Buffer.from(text)), {});
    assert.deepEqual(
      reviewFacts(Buffer.from(stampBlock(text, [["round", "1"]]))),
      { round: 1 },
    );
    assert.deepEqual(
      reviewFacts(Buffer.from(stamped(review("approve", [], "none")))),
      { round: 1 },
    );
  });
});

/** A repository whose default branch holds the setup with these checks and these files. */
function reposWith(
  checks: readonly string[],
  files: Record<string, string> = {},
): Repos {
  const r = makeRepos({
    [SETUP_PATH]: `${allowing(MAIN_SETUP, [ACTOR])}checks: [${checks.map((c) => JSON.stringify(c)).join(", ")}]\n`,
    ".gitignore": "build/\n",
    "src/app.ts": "export const app = 1;\n",
    ...files,
  });
  repos.push(r);
  seedBranch(r, { [`${ITEM_DIR}/requirements.md`]: takenRequirements() });
  return r;
}

/** Adds a commit with `files` on top of origin's `branch`, as another clone would. */
function commitOn(
  r: Repos,
  files: Record<string, string>,
  branch = BRANCH,
): string {
  const dir = mkdtempSync(join(r.root, "on-branch-"));
  git(r.root, "clone", "--quiet", "--branch", branch, r.origin, dir);
  for (const [path, text] of Object.entries(files)) {
    writeFile(join(dir, path), text);
  }
  git(dir, "add", "--all");
  git(dir, "commit", "--quiet", "-m", `On ${branch}`);
  git(dir, "push", "--quiet", "origin", branch);
  return git(dir, "rev-parse", "HEAD");
}

/** Where an earlier step leaves this clone: on the item branch, at origin's tip. */
function onBranch(r: Repos): void {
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
}

function originTip(r: Repos): string {
  return git(r.origin, "rev-parse", `refs/heads/${BRANCH}`);
}

/** One attempt of the real `review` row of STEPS. */
async function reviewIn(
  r: Repos,
  agent: StandIn,
  options: AttemptOptions = { round: 1 },
  host: MemoryHost = new MemoryHost(),
) {
  let stdout = "";
  let stderr = "";
  const code = await runStep(
    "review",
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
      host: () => host,
      steps: STEPS,
    },
    options,
  );
  return { code, stdout, stderr };
}

function reviewer(text: string, more: Partial<StandInBehaviour> = {}) {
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

const REQUEST = review("request-changes", [finding(1, "critical", "open")]);
const APPROVE = review("approve", []);

describe("the step review (#45)", () => {
  it("commits review.md with winch's block after request-changes, and leaves it uncommitted after approve", async () => {
    const r = reposWith(["npm test"]);
    onBranch(r);
    const start = originTip(r);
    const asks = await reviewIn(r, reviewer(REQUEST));
    assert.equal(asks.code, 0, asks.stderr);
    assert.notEqual(originTip(r), start);
    const committed = git(r.origin, "show", `${BRANCH}:${ITEM_DIR}/review.md`);
    assert.ok(
      committed.startsWith(
        `---\ncommit: ${start}\nround: 1\nprofile: "opus-sub"\n---\n# Review`,
      ),
      committed,
    );
    // The commit holds review.md and the record, nothing else.
    assert.deepEqual(
      git(r.origin, "diff", "--name-only", start, BRANCH).split("\n").sort(),
      [`${ITEM_DIR}/${RECORD_FILE}`, `${ITEM_DIR}/review.md`],
    );

    const s = reposWith(["npm test"]);
    onBranch(s);
    const before = originTip(s);
    const approves = await reviewIn(s, reviewer(APPROVE));
    assert.equal(approves.code, 0, approves.stderr);
    assert.equal(originTip(s), before);
    assert.equal(git(s.work, "rev-parse", "HEAD"), before);
    const left = readFileSync(join(s.work, ITEM_DIR, "review.md"), "utf8");
    assert.ok(left.startsWith(`---\ncommit: ${before}\nround: 1\n`), left);
    assert.ok(status(s.work).includes(`?? ${ITEM_DIR}/review.md`));
  });

  it("rejects a review.md with an empty ## Ran, commits nothing, and hands the next attempt review-check.txt", async () => {
    const r = reposWith(["npm test"]);
    onBranch(r);
    const start = originTip(r);
    const first = await reviewIn(r, reviewer(review("approve", [], "none")));
    assert.equal(first.code, 1);
    assert.match(first.stdout, /^Outcome: failed \(invalid-review\)$/m);
    assert.match(first.stderr, /## Ran is empty/);
    assert.equal(originTip(r), start);
    const second = reviewer(APPROVE);
    assert.equal((await reviewIn(r, second)).code, 0);
    assert.match(inputOf(second, "review-check.txt") ?? "", /## Ran is empty/);
  });

  it("rejects a review.md that lost a finding number of the round before, which the agent finds in the item folder", async () => {
    const r = reposWith(["npm test"]);
    const roundOne = stamped(
      review("request-changes", [
        finding(1, "critical", "open", "Decision: fixed\n"),
        finding(2, "note", "open", "Decision: skipped\n"),
      ]),
      1,
    );
    commitOn(r, { [`${ITEM_DIR}/review.md`]: roundOne });
    onBranch(r);
    const start = originTip(r);
    const agent = reviewer(
      review("approve", [finding(1, "critical", "fixed")]),
    );
    const result = await reviewIn(r, agent, { round: 2 });
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stdout, /^Outcome: failed \(invalid-review\)$/m);
    assert.match(
      result.stderr,
      /the review of round 1 has F2, and this review lost it/,
    );
    assert.equal(agent.record().artifactBefore, roundOne);
    assert.equal(originTip(r), start);
  });

  it("in round 2, hands review-check.txt of a file an interrupted attempt left without calling carried findings new (#77, finding 7)", async () => {
    const r = reposWith(["npm test"]);
    const roundOne = stamped(
      review("request-changes", [
        finding(1, "critical", "open", "Decision: fixed\n"),
        finding(2, "note", "open", "Decision: skipped\n"),
      ]),
      1,
    );
    commitOn(r, { [`${ITEM_DIR}/review.md`]: roundOne });
    onBranch(r);
    // What an interrupted round 2 attempt left: the agent's text, without winch's block.
    writeFile(
      join(r.work, ITEM_DIR, "review.md"),
      review(
        "approve",
        [finding(1, "critical", "fixed"), finding(2, "note", "open")],
        "",
      ),
    );
    const agent = reviewer(
      review("approve", [
        finding(1, "critical", "fixed"),
        finding(2, "note", "open"),
      ]),
    );
    const result = await reviewIn(r, agent, { round: 2 });
    assert.equal(result.code, 0, result.stderr);
    const handed = inputOf(agent, "review-check.txt") ?? "";
    assert.match(handed, /## Ran is empty/);
    assert.doesNotMatch(handed, /is new in this round/);
  });

  it("puts the round before's review.md in place of an uncommitted approve, so a review repeated with the same text is not stale", async () => {
    const r = reposWith(["npm test"]);
    const roundOne = stamped(REQUEST, 1);
    commitOn(r, { [`${ITEM_DIR}/review.md`]: roundOne });
    onBranch(r);
    const start = originTip(r);
    const text = review("approve", [finding(1, "critical", "fixed")]);
    const first = reviewer(text);
    assert.equal((await reviewIn(r, first, { round: 2 })).code, 0);
    assert.equal(first.record().artifactBefore, roundOne);
    // The approve is left uncommitted; the next run reviews again in the same round.
    const again = reviewer(text);
    const second = await reviewIn(r, again, { round: 2 });
    assert.equal(second.code, 0, second.stderr);
    assert.match(second.stdout, /^Outcome: completed$/m);
    assert.equal(again.record().artifactBefore, roundOne);
    assert.match(
      second.stderr,
      /winch removed \.winch\/items\/1-add-a-greeting\/review\.md before the agent started, .*and wrote the one it holds there/,
    );
    assert.equal(originTip(r), start);
  });

  it("hands the agent diff.patch: the change from where the item branch leaves the default branch to its tip, without the item folder", async () => {
    const r = reposWith(["npm test"], { "src/old.ts": "old\n" });
    commitOn(r, {
      "src/app.ts": "export const app = 2;\n",
      [`${ITEM_DIR}/plan.md`]: "# Plan\n",
    });
    // The default branch moves on after the item branch left it.
    const later = commitOn(r, { "src/later.ts": "later\n" }, "main");
    onBranch(r);
    const tip = originTip(r);
    const base = git(r.origin, "merge-base", "main", BRANCH);
    assert.notEqual(base, later);
    const agent = reviewer(APPROVE);
    assert.equal((await reviewIn(r, agent)).code, 0);
    const patch = inputOf(agent, "diff.patch") ?? "";
    assert.match(
      patch,
      new RegExp(`^winch: base ${base}, .* tip ${tip}\\.$`, "m"),
    );
    assert.match(patch, /^diff --git a\/src\/app\.ts b\/src\/app\.ts$/m);
    assert.match(patch, /^\+export const app = 2;$/m);
    assert.doesNotMatch(patch, /src\/later\.ts/);
    // The header names the item folder it leaves out; no diff of the patch may touch it.
    assert.doesNotMatch(patch, /^(?:diff --git|---|\+\+\+) .*\.winch\/items/m);
    assert.match(patch, /^winch: \.winch\/items\/\S+\/ is left out/m);
    assert.match(STEP_INPUTS.review?.files.join(",") ?? "", /diff\.patch/);
  });

  it("puts back a file a check wrote, fails the attempt as out-of-bounds, and the next attempt does not pass over it", async () => {
    const r = reposWith(["npm test"]);
    onBranch(r);
    const start = originTip(r);
    // A person's file, uncommitted, which the check rewrites too.
    writeFile(join(r.work, "notes.txt"), "a person's notes\n");
    const formatter = {
      "src/app.ts": "export const app = 1; // formatted\n",
      "notes.txt": "formatted notes\n",
    };
    const first = await reviewIn(
      r,
      reviewer(REQUEST, { alsoWrite: formatter }),
    );
    assert.equal(first.code, 1, first.stderr);
    assert.match(first.stdout, /^Outcome: failed \(out-of-bounds\)$/m);
    assert.match(
      first.stderr,
      /winch put back what this attempt changed outside the boundary of review/,
    );
    assert.equal(
      readFileSync(join(r.work, "src/app.ts"), "utf8"),
      "export const app = 1;\n",
    );
    assert.equal(
      readFileSync(join(r.work, "notes.txt"), "utf8"),
      "a person's notes\n",
    );
    assert.equal(originTip(r), start);
    // The same check writes the same bytes again: it is out of bounds again, not passed over.
    const second = await reviewIn(
      r,
      reviewer(REQUEST, { alsoWrite: formatter }),
    );
    assert.equal(second.code, 1, second.stderr);
    assert.match(second.stdout, /^Outcome: failed \(out-of-bounds\)$/m);
    assert.equal(originTip(r), start);
    // A request for changes whose check left the tree alone commits review.md and the record only.
    const third = await reviewIn(r, reviewer(REQUEST));
    assert.equal(third.code, 0, third.stderr);
    assert.deepEqual(
      git(r.origin, "diff", "--name-only", start, BRANCH).split("\n").sort(),
      [`${ITEM_DIR}/${RECORD_FILE}`, `${ITEM_DIR}/review.md`],
    );
    assert.deepEqual(status(r.work), ["?? notes.txt"]);
    const record = parseRecord(
      git(r.origin, "show", `${BRANCH}:${ITEM_DIR}/${RECORD_FILE}`),
    );
    assert.equal(record.counters.attempts, 3);
  });

  it("puts back a tracked file a check deleted and removes a file it created", async () => {
    const r = reposWith(["npm test"]);
    onBranch(r);
    const start = originTip(r);
    const run = await reviewIn(
      r,
      reviewer(REQUEST, {
        remove: ["src/app.ts"],
        alsoWrite: { "src/generated.ts": "export const built = 1;\n" },
      }),
    );
    assert.equal(run.code, 1, run.stderr);
    assert.match(run.stdout, /^Outcome: failed \(out-of-bounds\)$/m);
    assert.match(
      run.stderr,
      /^winch step: winch put back what this attempt changed outside the boundary of review, as it stood before the attempt: "src\/app\.ts", "src\/generated\.ts"$/m,
    );
    assert.equal(
      readFileSync(join(r.work, "src/app.ts"), "utf8"),
      "export const app = 1;\n",
    );
    assert.equal(existsSync(join(r.work, "src/generated.ts")), false);
    // Only what the failed attempt left in the item folder.
    assert.deepEqual(status(r.work), [
      `?? ${ITEM_DIR}/${RECORD_FILE}`,
      `?? ${ITEM_DIR}/review.md`,
    ]);
    assert.equal(originTip(r), start);
  });
});

describe("the review's prompt with a check it cannot run (#45)", () => {
  it("says winch does not run the check after the review either", async () => {
    const r = reposWith(["true", "echo a, b"]);
    onBranch(r);
    const agent = reviewer(REQUEST);
    const run = await reviewIn(r, agent);
    assert.equal(run.code, 0, run.stderr);
    const prompt = agent.record().args[1] ?? "";
    assert.match(
      prompt,
      /^Commands you may run, each exactly as written, with nothing added, chained or piped:\n {2}true\nChecks of the setup you may not run, and winch does not run them after this step either: what only one of them would show has not been shown; say so in your file, naming the check, and do not take it as met:\n {2}echo a, b\nThe step is complete/m,
    );
    assert.doesNotMatch(prompt, /winch runs itself after you/);
    assert.match(
      run.stderr,
      /^winch step: the agent of this attempt cannot run the check "echo a, b": it holds ",", which a permission rule of Claude Code reads as syntax$/m,
    );
  });
});

describe("the tree before the agent (#45)", () => {
  it("says a put-back is partial when a path could not be put back", async () => {
    const r = reposWith(["npm test"]);
    onBranch(r);
    const run = await reviewIn(
      r,
      reviewer(REQUEST, {
        alsoWrite: {
          "src/app.ts": "export const app = 1; // formatted\n",
          "gen/new.txt": "generated\n",
        },
        chmod: { gen: 0o555 },
      }),
    );
    chmodSync(join(r.work, "gen"), 0o755);
    assert.equal(run.code, 1, run.stderr);
    assert.match(
      run.stderr,
      /^winch step: gen\/new\.txt could not be removed: [^\n]+\nwinch step: winch put back only part of what this attempt changed outside the boundary of review \("src\/app\.ts", "gen\/new\.txt"\): what the lines above name could not be put back and stays in the working tree for a person$/m,
    );
    assert.doesNotMatch(run.stderr, /winch put back what this attempt/);
    assert.equal(
      readFileSync(join(r.work, "src/app.ts"), "utf8"),
      "export const app = 1;\n",
    );
    assert.equal(existsSync(join(r.work, "gen/new.txt")), true);
  });

  it("starts no agent when the working tree as it stands cannot be kept, since what a check wrote could not be put back", async () => {
    const r = reposWith(["npm test"]);
    onBranch(r);
    const start = originTip(r);
    // A person's file git does not hold yet; with the object store read-only, winch cannot
    // store it in the tree it keeps.
    writeFile(join(r.work, "notes.txt"), "a person's notes\n");
    const objects = join(r.work, ".git", "objects");
    const agent = reviewer(REQUEST, {
      alsoWrite: { "src/app.ts": "export const app = 1; // formatted\n" },
    });
    chmodTree(objects, 0o555);
    let run: Awaited<ReturnType<typeof reviewIn>>;
    try {
      run = await reviewIn(r, agent);
    } finally {
      chmodTree(objects, 0o755);
    }
    assert.equal(run.code, 1, run.stderr);
    assert.match(
      run.stderr,
      /^winch step: the working tree as it stands before the agent could not be kept, so winch could not put back what the attempt changes outside the boundary of review; no agent was started: /m,
    );
    assert.throws(() => agent.record());
    assert.equal(
      readFileSync(join(r.work, "src/app.ts"), "utf8"),
      "export const app = 1;\n",
    );
    assert.equal(originTip(r), start);
  });
});

function chmodTree(dir: string, mode: number): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) chmodTree(join(dir, entry.name), mode);
  }
  chmodSync(dir, mode);
}

describe("diff.patch (#45)", () => {
  it("moves its base with a merge of the default branch into the item branch", () => {
    const r = reposWith(["true"]);
    commitOn(r, { "src/app.ts": "export const app = 2;\n" });
    commitOn(r, { "src/later.ts": "later\n" }, "main");
    onBranch(r);
    git(r.work, "fetch", "--quiet", "origin");
    git(r.work, "merge", "--quiet", "--no-edit", "origin/main");
    const tip = git(r.work, "rev-parse", "HEAD");
    const main = git(r.work, "rev-parse", "origin/main");
    const patch = itemDiff(
      r.work,
      {
        defaultRef: "origin/main",
        defaultCommit: main,
        branch: BRANCH,
        tip,
        itemDir: ITEM_DIR,
        item: "1",
      },
      gitEnv,
    ).toString("utf8");
    assert.match(patch, new RegExp(`^winch: base ${main}, `, "m"));
    assert.match(patch, /^\+export const app = 2;$/m);
    assert.doesNotMatch(patch, /src\/later\.ts/);
  });

  it("shows a new and a moved submodule that ignore = all hides, as the commit it names, also with diff.submodule=log (#186)", () => {
    const [was, moved, added] = ["1", "2", "3"].map((c) => c.repeat(40));
    const r = reposWith(["true"]);
    const stage = (dir: string, commits: Record<string, string>) => {
      writeFile(
        join(dir, ".gitmodules"),
        Object.keys(commits)
          .map(
            (path) =>
              `[submodule "${path}"]\n\tpath = ${path}\n\turl = https://host.example/${path}\n\tignore = all\n`,
          )
          .join(""),
      );
      git(dir, "add", ".gitmodules");
      for (const [path, commit] of Object.entries(commits)) {
        mkdirSync(join(dir, path), { recursive: true });
        git(
          dir,
          "update-index",
          "--add",
          "--cacheinfo",
          `160000,${commit},${path}`,
        );
      }
    };
    const onMain = mkdtempSync(join(r.root, "on-main-"));
    git(r.root, "clone", "--quiet", "--branch", "main", r.origin, onMain);
    stage(onMain, { old: was as string });
    git(onMain, "commit", "--quiet", "-m", "A submodule on main");
    git(onMain, "push", "--quiet", "origin", "main");
    onBranch(r);
    git(r.work, "merge", "--quiet", "--no-edit", "origin/main");
    stage(r.work, { old: moved as string, fresh: added as string });
    git(r.work, "commit", "--quiet", "-m", "Move one submodule, add another");
    git(r.work, "config", "diff.submodule", "log");
    const tip = git(r.work, "rev-parse", "HEAD");
    const main = git(r.work, "rev-parse", "origin/main");
    const patch = itemDiff(
      r.work,
      {
        defaultRef: "origin/main",
        defaultCommit: main,
        branch: BRANCH,
        tip,
        itemDir: ITEM_DIR,
        item: "1",
      },
      gitEnv,
    ).toString("utf8");
    assert.match(patch, new RegExp(`^-Subproject commit ${was}$`, "m"));
    assert.match(patch, new RegExp(`^\\+Subproject commit ${moved}$`, "m"));
    assert.match(patch, new RegExp(`^\\+Subproject commit ${added}$`, "m"));
    assert.doesNotMatch(patch, /^Submodule /m);
  });
});

/** The record the working tree holds, whether or not a commit holds it. */
function workingRecord(r: Repos) {
  return parseRecord(readFileSync(join(r.work, ITEM_DIR, RECORD_FILE), "utf8"));
}

function originRecord(r: Repos) {
  return parseRecord(
    git(r.origin, "show", `${BRANCH}:${ITEM_DIR}/${RECORD_FILE}`),
  );
}

/** A repository whose item branch's record holds the pull request a host stand-in holds open. */
async function withPull(r: Repos): Promise<MemoryHost> {
  const host = new MemoryHost();
  const pull = await host.openPullRequest({
    branch: BRANCH,
    base: "main",
    title: "Add a greeting",
    body: { title: "Add a greeting", fields: [], sections: [] },
  });
  commitOn(r, {
    [`${ITEM_DIR}/${RECORD_FILE}`]: serializeRecord({
      ...emptyRecord("1"),
      pullRequest: {
        id: pull.id,
        url: pull.url,
        metricsComment: null,
        openedEvent: null,
        reviewComments: [],
      },
    }),
  });
  return host;
}

/** The advisory comments on the host's one pull request, in the order they were written. */
function advisories(host: MemoryHost) {
  return (host.pulls[0]?.comments ?? []).filter((comment) =>
    comment.body.startsWith("### Code review of item 1, round "),
  );
}

describe("the advisory comment of the code review (#45)", () => {
  it("writes the verdict, the round, the commit reviewed and review.md as the agent wrote it, and cuts at the host's limit", () => {
    const text = stamped(REQUEST);
    const input = {
      item: "1",
      round: 1,
      verdict: "request-changes",
      commit: COMMIT,
      review: Buffer.from(text),
      path: `${ITEM_DIR}/review.md`,
      whole: `${ITEM_DIR}/review.md on ${BRANCH} at ${COMMIT}`,
    };
    const whole = advisoryContent(input, () => true);
    assert.equal(
      whole.title,
      "Code review of item 1, round 1: request-changes",
    );
    assert.deepEqual(
      whole.fields.slice(0, 4).map((field) => [field.name, field.value]),
      [
        ["Verdict", "request-changes"],
        ["Round", "1"],
        ["Commit reviewed", COMMIT],
        ["File", `${ITEM_DIR}/review.md`],
      ],
    );
    // The agent's text after winch's block, every line of it, blank lines too.
    assert.deepEqual(whole.sections[0]?.lines, [REQUEST.trimEnd()]);

    // Cut: whole lines from the end, and a line that says where the whole text is.
    const limit = (content: typeof whole) =>
      (content.sections[0]?.lines[0] ?? "").length <= 60;
    const cut = advisoryContent(input, limit);
    const [kept, note] = cut.sections[0]?.lines ?? [];
    assert.ok(REQUEST.startsWith(`${kept}\n`), kept);
    assert.ok((kept ?? "").length <= 60);
    assert.equal(
      note,
      `Cut here to fit the host's limit for a comment; the whole text is in ${ITEM_DIR}/review.md on ${BRANCH} at ${COMMIT}.`,
    );
    // Nothing of the text fits: the comment says so and where it is.
    const none = advisoryContent(input, (content) => {
      const first = content.sections[0]?.lines[0] ?? "";
      return first.startsWith("Cut here");
    });
    assert.deepEqual(none.sections[0]?.lines, [
      `Cut here to fit the host's limit for a comment; the whole text is in ${ITEM_DIR}/review.md on ${BRANCH} at ${COMMIT}.`,
    ]);
  });

  it("writes it after request-changes and commits its identifier in the record, in the second commit", async () => {
    const r = reposWith(["npm test"]);
    const host = await withPull(r);
    onBranch(r);
    const start = originTip(r);
    const result = await reviewIn(r, reviewer(REQUEST), { round: 1 }, host);
    assert.equal(result.code, 0, result.stderr);
    const [comment, ...more] = advisories(host);
    assert.deepEqual(more, []);
    assert.ok(
      comment?.body.startsWith(
        "### Code review of item 1, round 1\\: request-changes\n",
      ),
      comment?.body,
    );
    assert.match(comment?.body ?? "", /Verdict\\: request-changes<br>/);
    assert.ok(comment?.body.includes(`**Commit reviewed:** ${start}`));
    assert.deepEqual(originRecord(r).pullRequest?.reviewComments, [
      { round: 1, id: comment?.id },
    ]);
    // The metrics comment is written beside it.
    assert.ok(originRecord(r).pullRequest?.metricsComment !== null);
    // The review's commit, then the record's with the identifiers: review.md and the record only.
    assert.deepEqual(
      git(r.origin, "log", "--format=%s", `${start}..${BRANCH}`).split("\n"),
      ["Record the publishing of item 1", "Add the review of item 1"],
    );
    assert.deepEqual(
      git(r.origin, "diff", "--name-only", start, BRANCH).split("\n").sort(),
      [`${ITEM_DIR}/${RECORD_FILE}`, `${ITEM_DIR}/review.md`],
    );
  });

  it("writes it after an approve, commits nothing, and keeps its identifier in the working tree's record", async () => {
    const r = reposWith(["npm test"]);
    const host = await withPull(r);
    onBranch(r);
    const start = originTip(r);
    const result = await reviewIn(r, reviewer(APPROVE), { round: 1 }, host);
    assert.equal(result.code, 0, result.stderr);
    const [comment, ...more] = advisories(host);
    assert.deepEqual(more, []);
    assert.ok(
      comment?.body.startsWith(
        "### Code review of item 1, round 1\\: approve\n",
      ),
    );
    assert.equal(originTip(r), start);
    assert.equal(git(r.work, "rev-parse", "HEAD"), start);
    assert.deepEqual(workingRecord(r).pullRequest?.reviewComments, [
      { round: 1, id: comment?.id },
    ]);
    assert.deepEqual(originRecord(r).pullRequest?.reviewComments, []);
    assert.ok(workingRecord(r).pullRequest?.metricsComment !== null);
  });

  it("says that a review of the round run again writes an advisory comment that failed (#77, finding 9)", async () => {
    const r = reposWith(["npm test"]);
    const host = await withPull(r);
    onBranch(r);
    // The metrics comment fails first, then the advisory comment.
    host.fail("comment", 2);
    const result = await reviewIn(r, reviewer(APPROVE), { round: 1 }, host);
    assert.equal(result.code, 0, result.stderr);
    assert.match(
      result.stderr,
      /^winch step: the advisory comment of review round 1 on \S+ was not written: [^\n]+; a review of round 1 run again writes it$/m,
    );
    assert.doesNotMatch(
      result.stderr,
      /advisory comment[^\n]*the next step writes it/,
    );
    assert.deepEqual(advisories(host), []);
    assert.deepEqual(workingRecord(r).pullRequest?.reviewComments, []);
  });

  it("overwrites its round's comment when the round is reviewed again, and writes a new one for the next round", async () => {
    const r = reposWith(["npm test"]);
    const host = await withPull(r);
    onBranch(r);
    // Round 1 asks for changes; its comment's identifier is committed.
    assert.equal(
      (await reviewIn(r, reviewer(REQUEST), { round: 1 }, host)).code,
      0,
    );
    const [first] = advisories(host);
    // Round 2 approves, and the next run reviews round 2 again in this clone.
    const approve = review("approve", [finding(1, "critical", "fixed")]);
    assert.equal(
      (await reviewIn(r, reviewer(approve), { round: 2 }, host)).code,
      0,
    );
    const afterOne = advisories(host);
    assert.equal(afterOne.length, 2);
    const second = afterOne[1];
    assert.equal(
      (await reviewIn(r, reviewer(approve), { round: 2 }, host)).code,
      0,
    );
    const afterTwo = advisories(host);
    assert.deepEqual(
      afterTwo.map((comment) => comment.id),
      [first?.id, second?.id],
    );
    assert.deepEqual(workingRecord(r).pullRequest?.reviewComments, [
      { round: 1, id: first?.id },
      { round: 2, id: second?.id },
    ]);
    assert.ok(first?.body.includes("round 1\\: request-changes"));
    assert.ok(afterTwo[1]?.body.includes("round 2\\: approve"));
  });

  it("cuts review.md to the host's limit for a comment and says where the whole text is", async () => {
    const r = reposWith(["npm test"]);
    const host = await withPull(r);
    host.commentLimit = 2000;
    onBranch(r);
    const ran = Array.from(
      { length: 200 },
      (_, n) => `- \`npm test\` → exit 1: line ${n} of the output`,
    ).join("\n");
    const result = await reviewIn(
      r,
      reviewer(
        review("request-changes", [finding(1, "critical", "open")], ran),
      ),
      { round: 1 },
      host,
    );
    assert.equal(result.code, 0, result.stderr);
    const [comment] = advisories(host);
    assert.ok(comment !== undefined);
    assert.ok(Buffer.byteLength(comment.body) <= 2000);
    assert.match(comment.body, /line 0 of the output/);
    assert.doesNotMatch(comment.body, /line 199 of the output/);
    const tip = git(r.origin, "rev-parse", `${BRANCH}~1`);
    assert.ok(
      comment.body.includes(
        `Cut here to fit the host's limit for a comment; the whole text is in ${ITEM_DIR}/review.md on ${BRANCH} at ${tip}.`,
      ),
      comment.body,
    );
  });

  it("writes no advisory comment for a review winch cannot count", async () => {
    const r = reposWith(["npm test"]);
    const host = await withPull(r);
    onBranch(r);
    const result = await reviewIn(
      r,
      reviewer(review("approve", [], "none")),
      { round: 1 },
      host,
    );
    assert.equal(result.code, 1);
    assert.match(result.stdout, /^Outcome: failed \(invalid-review\)$/m);
    assert.deepEqual(advisories(host), []);
    assert.deepEqual(workingRecord(r).pullRequest?.reviewComments, []);
  });
});

/** The registered steps without `fix`: a winch that does not have the step fix (#46). */
const STEPS_WITHOUT_FIX = Object.fromEntries(
  Object.entries(STEPS).filter(([name]) => name !== "fix"),
);

/** `winch run` of item 1 in process with the real steps and actions, against these stand-ins. */
async function runReal(
  r: Repos,
  agent: ReturnType<typeof runAgent>,
  tracker: ReturnType<typeof trackerWith>,
  host: MemoryHost,
  steps = STEPS,
) {
  let stdout = "";
  let stderr = "";
  const code = await run(
    ["run", "1"],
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
      tracker: () => tracker,
      host: () => host,
      steps,
      actions: ACTIONS,
    },
  );
  return { code, stdout, stderr };
}

/** A repository a run can take item 1 through every built station in. */
function runRepos(): Repos {
  const r = makeRepos({
    [SETUP_PATH]: `${MAIN_SETUP}checks: ["true"]\nlimits: { rounds: 3, fix-attempts: 2 }\n`,
  });
  repos.push(r);
  return r;
}

describe("a verdict counts only when it starts a paragraph in review.md (#160)", () => {
  it("layouts A and B give no verdict and a problem naming the verdict's line", () => {
    for (const [above, below] of [
      ['[x]: /u "t\n', 'end"\n'],
      ["<1`a@b.c> `\n", "`\n"],
    ] as const) {
      const text = stamped(
        `# Review: Add a greeting\n\n${above}Verdict: approve\n${below}\n## Ran\n\n- \`npm test\` → exit 0: 2 passed\n\n## Findings\n\nnone\n`,
      );
      const line = text.split("\n").indexOf("Verdict: approve") + 1;
      const got = parseReview(text);
      assert.equal(got.verdict, null, above);
      assert.match(
        got.problems.join("\n"),
        new RegExp(`line ${line}: a verdict that does not start a paragraph`),
        above,
      );
    }
  });
});

describe("a run from the real action pull-request into the review (#45)", () => {
  it("writes the metrics comment the action could not write, at the review that follows it", async () => {
    const r = runRepos();
    const tracker = trackerWith();
    const host = new MemoryHost();
    const agent = runAgent(scratch, {
      plan: [{ phases: 1 }],
      "plan-review": [{ verdict: "approve" }],
      phase: [{}],
      review: [{ review: APPROVE }],
    });
    // The action's one comment on the pull request is the metrics comment; it fails.
    const realOpen = host.openPullRequest.bind(host);
    host.openPullRequest = async (request) => {
      const pull = await realOpen(request);
      host.fail("comment");
      return pull;
    };
    const result = await runReal(r, agent, tracker, host);
    assert.equal(result.code, 0, result.stderr);
    assert.match(
      result.stderr,
      /^winch run: the metrics comment on \S+ was not written: comment failed on purpose/m,
    );
    const metrics = (host.pulls[0]?.comments ?? []).filter((comment) =>
      comment.body.startsWith("### Metrics for "),
    );
    assert.equal(metrics.length, 1);
    assert.equal(workingRecord(r).pullRequest?.metricsComment, metrics[0]?.id);
    // The record the action committed has none: the review wrote it.
    const opened = parseRecord(
      git(r.origin, "show", `${BRANCH}:${ITEM_DIR}/${RECORD_FILE}`),
    );
    assert.equal(opened.pullRequest?.metricsComment, null);
  });

  for (const verdict of ["approve", "request-changes"] as const) {
    it(`writes the advisory comment of ${verdict} on the pull request the action opened`, async () => {
      const r = runRepos();
      const tracker = trackerWith();
      const host = new MemoryHost();
      const agent = runAgent(scratch, {
        plan: [{ phases: 1 }],
        "plan-review": [{ verdict: "approve" }],
        phase: [{}],
        review: [{ review: verdict === "approve" ? APPROVE : REQUEST }],
      });
      // A request for changes goes on to fix, which this test leaves out (#46): it shows the run
      // that reaches a step this winch does not have; the run through fix is in test/run.test.ts.
      const { code, stdout, stderr } = await runReal(
        r,
        agent,
        tracker,
        host,
        verdict === "approve" ? STEPS : STEPS_WITHOUT_FIX,
      );
      assert.match(
        stdout,
        /^Run: opened the pull request https:\/\/host\.example\/acme\/widgets\/pull\/1 for item 1$/m,
      );
      assert.equal(host.pulls.length, 1);
      const [comment, ...more] = advisories(host);
      assert.deepEqual(more, []);
      assert.ok(
        comment?.body.startsWith(
          `### Code review of item 1, round 1\\: ${verdict}\n`,
        ),
        comment?.body,
      );
      if (verdict === "approve") {
        assert.equal(code, 0, stderr);
        assert.deepEqual(workingRecord(r).pullRequest?.reviewComments, [
          { round: 1, id: comment?.id },
        ]);
        assert.deepEqual(originRecord(r).pullRequest?.reviewComments, []);
      } else {
        // A winch without the step fix goes on from the pull request into the review, and a
        // request for changes takes the run to fix, a step it does not have; nothing stops it.
        assert.equal(code, 1);
        assert.match(
          stdout,
          /^Run: take for item 1$[\s\S]*^Run: plan for item 1$[\s\S]*^Run: plan-review \(round 1\) for item 1$[\s\S]*^Run: phase 1 for item 1$[\s\S]*^Run: review \(round 1\) for item 1$/m,
        );
        assert.match(
          stderr,
          /^winch run: the run of item 1 reached fix \(round 1\), and this winch does not have the step fix yet$/m,
        );
        assert.deepEqual(
          agent.seen().map((seen) => `${seen.step} ${seen.round ?? ""}`.trim()),
          ["plan", "plan-review 1", "phase", "review 1"],
        );
        assert.equal(originRecord(r).stopped, null);
        assert.deepEqual(originRecord(r).pullRequest?.reviewComments, [
          { round: 1, id: comment?.id },
        ]);
      }
    });
  }
});
