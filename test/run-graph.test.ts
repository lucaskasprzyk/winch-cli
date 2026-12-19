import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { readBlock } from "../src/block.ts";
import { run } from "../src/main.ts";
import type { ExecutionRecord } from "../src/record.ts";
import { SETUP_PATH } from "../src/setup.ts";
import { git, gitEnv, makeRepos, type Repos } from "./helpers/git-repo.ts";
import { MemoryHost } from "./helpers/memory-host.ts";
import { type RunAgent, runAgent } from "./helpers/run-agent.ts";
import { MAIN_SETUP } from "./helpers/setups.ts";
import {
  BRANCH,
  envWith,
  type FaultyTracker,
  ITEM_DIR,
  onOrigin,
  trackerWith,
} from "./helpers/step-run.ts";

// The whole graph of `winch run` (#47): one item from the take to the approving code review, on a
// bare remote, with checks that really run a test of the fixture, and winch's own tables of steps
// and actions, which the context leaves out on purpose. The agent is the one stand-in that plays
// every step; the tracker and the pull request are the in-memory stand-ins.

const scratch = mkdtempSync(join(tmpdir(), "winch-run-graph-"));
const repos: Repos[] = [];
after(() => {
  for (const r of repos) r.cleanup();
  rmSync(scratch, { recursive: true, force: true });
});

const RECORD = `${ITEM_DIR}/execution-record.json`;

/**
 * The fixture's test, which the setup's checks run with `node`: red until `greet.cjs` gives each
 * case what it expects. `.cjs`, so no `package.json` above the temporary directory decides how
 * Node loads it.
 */
function checkOf(cases: ReadonlyArray<readonly [string, string]>): string {
  return `const { greet } = require("./greet.cjs");
const cases = ${JSON.stringify(cases)};
for (const [name, expected] of cases) {
  const actual = greet(name);
  if (actual !== expected) {
    console.error("greet(" + JSON.stringify(name) + ") gave " + JSON.stringify(actual) + ", expected " + JSON.stringify(expected));
    process.exit(1);
  }
}
console.log("greet: " + cases.length + " passed");
`;
}

/** The test on the default branch; the fix adds the case the review found. */
const CHECK = checkOf([["Ada", "Hello, Ada!"]]);
const CHECK_WITH_EMPTY_NAME = checkOf([
  ["Ada", "Hello, Ada!"],
  ["", "Hello, world!"],
]);

const SETUP = `${MAIN_SETUP}checks: ["node check.cjs"]
limits: { rounds: 3, fix-attempts: 2 }
`;

const GREET_WRONG = `exports.greet = (name) => "Hi, " + name;\n`;
const GREET = `exports.greet = (name) => "Hello, " + name + "!";\n`;
const GREET_WITH_DEFAULT = `exports.greet = (name) => "Hello, " + (name || "world") + "!";\n`;
const HELLO = `console.log(require("./greet.cjs").greet(process.argv[2] ?? ""));\n`;

const FINDING =
  "### F1. critical — greet has no default for an empty name — status: ";

const ASKS = `# Review: Add a greeting

Verdict: request-changes

## Ran

- \`node check.cjs\` → exit 0: greet: 1 passed
- \`node hello.cjs ""\` → exit 0, printed "Hello, !"

## Findings

${FINDING}open

Where: greet.cjs:1
What: an empty name is greeted as "Hello, !".
Evidence: \`node hello.cjs ""\` prints "Hello, !" (under ## Ran).
Fix: greet "world" when the name is empty.
`;

/** An approving review; `passed` is what the fixture's test prints at the commit reviewed. */
const APPROVES = (passed: number, finding: string) => `# Review: Add a greeting

Verdict: approve

## Ran

- \`node check.cjs\` → exit 0: greet: ${passed} passed

## Findings

${finding}`;

const FIXED = `${FINDING}fixed

Where: greet.cjs:1
What: an empty name is greeted as "Hello, !".
Evidence: \`node check.cjs\` covers it and exits 0 (under ## Ran).
Fix: greet "world" when the name is empty.
`;

interface World {
  r: Repos;
  tracker: FaultyTracker;
  host: MemoryHost;
}

function world(): World {
  const r = makeRepos({ [SETUP_PATH]: SETUP, "check.cjs": CHECK });
  repos.push(r);
  return { r, tracker: trackerWith(), host: new MemoryHost() };
}

/** `winch run 1` in process, with winch's own steps, rows, stations and actions. */
async function runIn(w: World, agent: RunAgent) {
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
      cwd: w.r.work,
      env: envWith(agent.bin),
      tracker: () => w.tracker,
      host: () => w.host,
    },
  );
  return { code, stdout, stderr };
}

/** The subjects of the remote branch's commits, oldest first. */
function subjects(w: World): string[] {
  return git(w.r.origin, "log", "--reverse", "--format=%s", `main..${BRANCH}`)
    .split("\n")
    .filter((line) => line !== "");
}

/** The commit on the remote branch with this subject; exactly one must have it. */
function commitOf(w: World, subject: string): string {
  const found = git(w.r.origin, "log", "--format=%H%x09%s", `main..${BRANCH}`)
    .split("\n")
    .filter((line) => line.endsWith(`\t${subject}`));
  assert.equal(found.length, 1, `commits named "${subject}": ${found}`);
  return (found[0] as string).split("\t")[0] as string;
}

/**
 * winch's own record commits of a run that nothing stops: each step's publishing, and the action
 * `pull-request`'s two. Only these are left out of the list of the steps' commits, so any other
 * commit (a record of a phase made done by the run, a commit after the approve) is in it.
 */
const RECORD_COMMITS: ReadonlySet<string> = new Set([
  "Record the publishing of item 1",
  "Record the pull request of item 1",
  "Record the comments of item 1",
]);

/** The subjects of the remote branch's commits in order, without winch's record commits. */
function stepCommits(w: World): string[] {
  return subjects(w).filter((subject) => !RECORD_COMMITS.has(subject));
}

/**
 * Each check winch ran, as `<station> → <command>: <verdict>` without its time: the `Check:`
 * lines on stdout under the `Run:` line of the attempt that ran them.
 */
function checksRun(stdout: string): string[] {
  let station = "";
  const runs: string[] = [];
  for (const line of stdout.split("\n")) {
    const header = /^Run: (.+) for item 1$/.exec(line);
    if (header !== null) station = header[1] as string;
    if (line.startsWith("Check: ")) {
      const check = line
        .slice("Check: ".length)
        .replace(/ after [0-9.]+ s$/, "");
      runs.push(`${station} → ${check}`);
    }
  }
  return runs;
}

function recordOnOrigin(w: World): ExecutionRecord {
  return JSON.parse(onOrigin(w.r, RECORD));
}

function recordInWorkingTree(w: World): ExecutionRecord {
  return JSON.parse(readFileSync(join(w.r.work, RECORD), "utf8"));
}

/** SHA-256 of a file's bytes at a commit of the remote, as git holds them. */
function sha256At(w: World, commit: string, path: string): string {
  const bytes = execFileSync("git", ["show", `${commit}:${path}`], {
    cwd: w.r.origin,
    env: gitEnv,
  });
  return createHash("sha256").update(bytes).digest("hex");
}

/** The advisory comments of the code review on the item's one pull request, picked by content. */
function advisories(w: World): string[] {
  assert.equal(w.host.pulls.length, 1);
  return (w.host.pulls[0]?.comments ?? [])
    .map((comment) => comment.body)
    .filter((body) => body.startsWith("### Code review of item 1, round "));
}

/** The commit an advisory comment says the review judged. */
function commitReviewed(comment: string | undefined): string | undefined {
  return /^- \*\*Commit reviewed:\*\* ([0-9a-f]{40})$/m.exec(
    comment ?? "",
  )?.[1];
}

/**
 * Nothing was committed after the approve: the approving `review.md`, left in the working tree,
 * names the remote tip as the commit it judged, the clone has no commit of its own beyond it, and
 * nothing outside the item folder is left uncommitted. Returns the tip.
 */
function assertNothingAfterTheApprove(w: World): string {
  const tip = git(w.r.origin, "rev-parse", `refs/heads/${BRANCH}`);
  const approved = readFileSync(join(w.r.work, ITEM_DIR, "review.md"), "utf8");
  assert.match(approved, /^Verdict: approve$/m);
  assert.equal(readBlock(approved)?.get("commit"), tip);
  assert.equal(git(w.r.work, "rev-parse", "HEAD"), tip);
  assert.equal(git(w.r.work, "status", "--porcelain", "--", ":!.winch"), "");
  return tip;
}

/**
 * The record on the remote: the plan admitted by the review of round 1, the plan the phases ran
 * on, and each phase with its commit and its count of attempts after red checks.
 */
function assertRecordOnRemote(w: World, fixAttempts: number[]): void {
  const record = recordOnOrigin(w);
  const reviewed = commitOf(w, "Add the plan-review of item 1");
  const plan = sha256At(w, reviewed, `${ITEM_DIR}/plan.md`);
  assert.deepEqual(record.admission, {
    planSha256: plan,
    way: "review",
    round: 1,
  });
  assert.equal(
    sha256At(w, BRANCH, `${ITEM_DIR}/plan.md`),
    plan,
    "the phases ran on the plan the review admitted",
  );
  assert.deepEqual(
    record.phases,
    fixAttempts.map((count, i) => ({
      phase: i + 1,
      commit: commitOf(w, `Add phase ${i + 1} of item 1`),
      fixAttempts: count,
      humanCheck: null,
    })),
  );
  assert.equal(record.stopped, null);
}

describe("winch run: the whole graph on a real remote with real checks (#47)", () => {
  it("variant A: take → plan → plan-review approve → each phase → pull request → review approve, exit 0", async () => {
    const w = world();
    const agent = runAgent(scratch, {
      plan: [{ phases: 2 }],
      "plan-review": [{ verdict: "approve" }],
      phase: [
        { files: { "greet.cjs": GREET } },
        { files: { "hello.cjs": HELLO } },
      ],
      review: [{ review: APPROVES(1, "none\n") }],
    });
    const result = await runIn(w, agent);
    assert.equal(result.code, 0, result.stderr);
    assert.match(
      result.stdout,
      /^Run: item 1 is done: the review of round 1 approved$/m,
    );
    const tip = assertNothingAfterTheApprove(w);

    // The checks ran the fixture's test on each phase's change.
    assert.deepEqual(checksRun(result.stdout), [
      "phase 1 → node check.cjs: green: exit 0",
      "phase 2 → node check.cjs: green: exit 0",
    ]);
    assert.deepEqual(stepCommits(w), [
      "Take item 1",
      "Add the plan of item 1",
      "Add the plan-review of item 1",
      "Add phase 1 of item 1",
      "Add phase 2 of item 1",
    ]);
    for (const phase of [1, 2]) {
      const file = git(
        w.r.origin,
        "show",
        `${commitOf(w, `Add phase ${phase} of item 1`)}:${ITEM_DIR}/phases/${phase}.md`,
      );
      assert.match(file, /node check\.cjs/);
      assert.match(file, /greet: 1 passed/);
    }
    assert.equal(onOrigin(w.r, "greet.cjs"), GREET.trimEnd());
    assertRecordOnRemote(w, [0, 0]);

    // The approving code review commits nothing: its round is only in the working tree's record.
    assert.deepEqual(recordOnOrigin(w).rounds, {
      planReview: [{ round: 1, fixAttempts: 0 }],
      codeReview: [],
    });
    assert.deepEqual(recordInWorkingTree(w).rounds, {
      planReview: [{ round: 1, fixAttempts: 0 }],
      codeReview: [{ round: 1, fixAttempts: 0 }],
    });
    const [advisory, ...more] = advisories(w);
    assert.deepEqual(more, []);
    assert.ok(
      advisory?.startsWith("### Code review of item 1, round 1\\: approve\n"),
      advisory,
    );
    assert.equal(commitReviewed(advisory), tip);
  });

  it("variant B: a red phase attempt made green, then review request-changes → fix → review approve, exit 0", async () => {
    const w = world();
    const agent = runAgent(scratch, {
      plan: [{ phases: 2 }],
      "plan-review": [{ verdict: "approve" }],
      phase: [
        { files: { "greet.cjs": GREET_WRONG } },
        { files: { "greet.cjs": GREET } },
        { files: { "hello.cjs": HELLO } },
      ],
      review: [{ review: ASKS }, { review: APPROVES(2, FIXED) }],
      fix: [
        {
          decisions: { 1: "fixed" },
          files: {
            "check.cjs": CHECK_WITH_EMPTY_NAME,
            "greet.cjs": GREET_WITH_DEFAULT,
          },
        },
      ],
    });
    const result = await runIn(w, agent);
    assert.equal(result.code, 0, result.stderr);
    assert.match(
      result.stdout,
      /^Run: item 1 is done: the review of round 2 approved$/m,
    );
    const tip = assertNothingAfterTheApprove(w);
    assert.deepEqual(
      agent
        .seen()
        .map(({ step, round, phase }) =>
          [step, round ?? "", phase ?? ""].join(" ").trim(),
        ),
      [
        "plan",
        "plan-review 1",
        "phase  1",
        "phase  1",
        "phase  2",
        "review 1",
        "fix 1",
        "review 2",
      ],
    );
    // The first attempt of phase 1 is red on the fixture's test, and the second gets its output.
    const [, again] = agent.seen().filter(({ step }) => step === "phase");
    assert.match(
      again?.checks ?? "",
      /greet\("Ada"\) gave "Hi, Ada", expected "Hello, Ada!"/,
    );
    assert.equal(again?.patch, true);
    // The checks ran on every attempt that changed code: red, then green, on phase 1, and green on
    // the fix's change with the case the review found.
    assert.deepEqual(checksRun(result.stdout), [
      "phase 1 → node check.cjs: red: exit 1",
      "phase 1 → node check.cjs: green: exit 0",
      "phase 2 → node check.cjs: green: exit 0",
      "fix (round 1) → node check.cjs: green: exit 0",
    ]);

    assert.deepEqual(stepCommits(w), [
      "Take item 1",
      "Add the plan of item 1",
      "Add the plan-review of item 1",
      "Add phase 1 of item 1",
      "Add phase 2 of item 1",
      "Add the review of item 1",
      "Add the fix of item 1",
    ]);
    // The review's commit holds its request for changes, judged at the tip the review started from.
    const review = commitOf(w, "Add the review of item 1");
    const asks = git(w.r.origin, "show", `${review}:${ITEM_DIR}/review.md`);
    assert.match(asks, /^Verdict: request-changes$/m);
    const reviewStart = git(w.r.origin, "rev-parse", `${review}~1`);
    assert.equal(readBlock(asks)?.get("commit"), reviewStart);
    // The fix's commit holds the case the review found, its fix and the answer.
    const fix = commitOf(w, "Add the fix of item 1");
    assert.equal(
      git(w.r.origin, "show", `${fix}:greet.cjs`),
      GREET_WITH_DEFAULT.trimEnd(),
    );
    assert.equal(
      git(w.r.origin, "show", `${fix}:check.cjs`),
      CHECK_WITH_EMPTY_NAME.trimEnd(),
    );
    assert.match(
      git(w.r.origin, "show", `${fix}:${ITEM_DIR}/review.md`),
      /^Decision: fixed$/m,
    );
    assertRecordOnRemote(w, [1, 0]);

    // The remote holds the request for changes; the approving round is only in the working tree's
    // record.
    const remote = recordOnOrigin(w);
    assert.deepEqual(remote.rounds.planReview, [{ round: 1, fixAttempts: 0 }]);
    assert.deepEqual(remote.rounds.codeReview, [{ round: 1, fixAttempts: 0 }]);
    const local = recordInWorkingTree(w);
    assert.deepEqual(local.rounds.planReview, [{ round: 1, fixAttempts: 0 }]);
    assert.deepEqual(local.rounds.codeReview, [
      { round: 1, fixAttempts: 0 },
      { round: 2, fixAttempts: 0 },
    ]);

    const [asked, approved, ...more] = advisories(w);
    assert.deepEqual(more, []);
    assert.ok(
      asked?.startsWith(
        "### Code review of item 1, round 1\\: request-changes\n",
      ),
      asked,
    );
    assert.equal(commitReviewed(asked), reviewStart);
    assert.ok(
      approved?.startsWith("### Code review of item 1, round 2\\: approve\n"),
      approved,
    );
    assert.equal(commitReviewed(approved), tip);
  });
});
