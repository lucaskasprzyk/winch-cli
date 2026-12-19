import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { codeMoved } from "../src/binding.ts";
import { stampBlock, withoutBlock } from "../src/block.ts";
import {
  FIX_PLACEHOLDER,
  fixCommandIn,
  fixCommandToCopy,
  fixOrdersText,
  readFixOrders,
} from "../src/fix-order.ts";
import { run as main } from "../src/main.ts";
import type { ExecutionRecord } from "../src/record.ts";
import {
  answerProblems,
  checkFix,
  openFindings,
  reviewFacts,
} from "../src/review.ts";
import { SETUP_PATH } from "../src/setup.ts";
import { type ItemView, locate } from "../src/stations.ts";
import type { StepDefinition } from "../src/steps.ts";
import { git, makeRepos, type Repos, writeFile } from "./helpers/git-repo.ts";
import { MemoryHost } from "./helpers/memory-host.ts";
import {
  type RunAgent,
  readFacts,
  runAgent,
  type Seen,
  STAND_IN_ACTIONS,
  STAND_IN_STEPS,
  type Turn,
} from "./helpers/run-agent.ts";
import { allowing, MAIN_SETUP } from "./helpers/setups.ts";
import {
  ACTOR,
  BRANCH,
  envWith,
  type FaultyTracker,
  ITEM_DIR,
  onOrigin,
  trackerWith,
} from "./helpers/step-run.ts";

// A round of the code review loop beyond limits.rounds, ordered by `/winch fix` on the pull
// request (#69): the command, the refusals, the stop's command to copy, and what the fix gets.

const scratch = mkdtempSync(join(tmpdir(), "winch-fix-comment-"));
const repos: Repos[] = [];
after(() => {
  for (const r of repos) r.cleanup();
});

const RECORD = `${ITEM_DIR}/execution-record.json`;
const ORDERS = `${ITEM_DIR}/fix-orders.md`;
/** After any commit of the test: the machine's clock, against which winch dates a stop. */
const LATER = "2099-01-01T00:00:00Z";
const REFUSED = "### No round taken by winch";
const READY = "### One more round on order";

/** The stand-in review's reader, with F1 and F2 open after a request for changes. */
const STEPS: Record<string, StepDefinition> = {
  ...STAND_IN_STEPS,
  review: {
    ...(STAND_IN_STEPS.review as StepDefinition),
    // winch's block, as on the registered row: the commit judged is where "ahead" is measured.
    block: ["commit", "round", "profile"],
    read: (content) => {
      const facts = readFacts(content);
      return facts.verdict === "request-changes"
        ? { ...facts, open: [1, 2] }
        : facts;
    },
  },
};

const TO_THE_LIMIT: Record<string, Turn[]> = {
  plan: [{ phases: 1 }],
  "plan-review": [{ verdict: "approve" }],
  phase: [{}],
  review: [{ verdict: "request-changes" }],
  fix: [{}],
};

interface World {
  r: Repos;
  tracker: FaultyTracker;
  host: MemoryHost;
}

/** A world with `limits.rounds: 1`, run up to the stop on the round limit of the code review. */
async function stoppedWorld(
  host = new MemoryHost(),
  check = "true",
  fixAttempts = 2,
): Promise<World> {
  const r = makeRepos({
    [SETUP_PATH]: `${allowing(MAIN_SETUP, [ACTOR])}checks: ["${check}"]\nlimits: { rounds: 1, fix-attempts: ${fixAttempts} }\n`,
  });
  repos.push(r);
  const w = { r, tracker: trackerWith(), host };
  const first = await runIn(w, agentWith(TO_THE_LIMIT));
  assert.equal(first.code, 1, first.stderr);
  assert.deepEqual(record(w).stopped, {
    reason: "rounds",
    step: "fix",
    round: 1,
  });
  return w;
}

/** `winch run 1` in process; `steps` null runs winch's own table of steps. */
async function runIn(
  w: World,
  agent: RunAgent,
  args: string[] = [],
  steps: Record<string, StepDefinition> | null = STEPS,
) {
  let stdout = "";
  let stderr = "";
  const code = await main(
    ["run", "1", ...args],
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
      ...(steps === null ? {} : { steps }),
      actions: STAND_IN_ACTIONS,
    },
  );
  return { code, stdout, stderr };
}

function agentWith(turns: Record<string, Turn[]>): RunAgent {
  return runAgent(scratch, turns);
}

function starts(seen: Seen[]): string[] {
  return seen.map(({ step, round }) =>
    round === null ? step : `${step} round ${round}`,
  );
}

function record(w: World): ExecutionRecord {
  return JSON.parse(onOrigin(w.r, RECORD));
}

function tip(w: World): string {
  return git(w.r.origin, "rev-parse", `refs/heads/${BRANCH}`);
}

function pull(w: World) {
  const pr = w.host.pulls[0];
  assert.ok(pr !== undefined, "the run opened no pull request");
  return pr;
}

/** The bodies of winch's comments on the pull request that start with this heading. */
function winchComments(w: World, heading: string): string[] {
  return pull(w)
    .comments.map((comment) => comment.body.replace(/\\(.)/g, "$1"))
    .filter((body) => body.startsWith(heading));
}

function comment(w: World, text: string, author = ACTOR, at = LATER): string {
  return w.host.addComment(pull(w).id, author, at, text);
}

/** Pushes a commit of `path` onto the item branch on origin, as a person would. */
function pushOnBranch(w: World, path: string, content: string): void {
  const dir = mkdtempSync(join(w.r.root, "person-"));
  git(w.r.root, "clone", "--quiet", "--branch", BRANCH, w.r.origin, dir);
  writeFile(join(dir, path), content);
  git(dir, "add", path);
  git(dir, "commit", "--quiet", "-m", "A person's commit");
  git(dir, "push", "--quiet", "origin", `HEAD:${BRANCH}`);
}

/** The refusal of a command: one comment that says why, no step, nothing pushed. */
async function refused(w: World, id: string, why: RegExp): Promise<void> {
  const before = tip(w);
  const comments = winchComments(w, REFUSED).length;
  const agent = agentWith({ fix: [{}], review: [{ verdict: "approve" }] });
  const result = await runIn(w, agent, ["--fix-comment", id]);
  assert.equal(result.code, 1, result.stdout);
  assert.deepEqual(agent.seen(), []);
  assert.equal(tip(w), before);
  const now = winchComments(w, REFUSED);
  assert.equal(now.length, comments + 1);
  assert.match(now.at(-1) ?? "", why);
  assert.match(
    result.stderr,
    new RegExp(`the /winch fix of comment ${id} is refused`),
  );
}

describe("the command /winch fix (#69)", () => {
  it("reads the finding numbers and the instruction", () => {
    assert.deepEqual(
      fixCommandIn("/winch fix F2 add a test for the empty list"),
      {
        findings: [2],
        instruction: "add a test for the empty list",
      },
    );
    assert.deepEqual(
      fixCommandIn("/winch fix F3, F1 F3\tkeep it short\nand small"),
      {
        findings: [1, 3],
        instruction: "keep it short\nand small",
      },
    );
  });

  it("orders nothing for any other comment", () => {
    for (const text of [
      "thanks",
      "> /winch fix F2 x",
      "/Winch fix F2 x",
      "/winch fixes F2 x",
      " /winch fix F2 x",
    ]) {
      assert.equal(fixCommandIn(text), null, text);
    }
  });

  it("refuses a command without numbers or instruction, with a sign after it, or with the placeholder left", () => {
    for (const text of [
      "/winch fix",
      "/winch fix add a test",
      "/winch fix\nF2 add a test",
      "/winch fix F2",
      "/winch fix: F2 add a test",
      fixCommandToCopy([1, 2]),
      `/winch fix F2 ${FIX_PLACEHOLDER}`,
    ]) {
      assert.ok("malformed" in (fixCommandIn(text) ?? { findings: [] }), text);
    }
  });

  it("keeps orders in fix-orders.md and reads only a file winch would write", () => {
    const order = {
      round: 3,
      comment: "c-1",
      author: ACTOR,
      at: LATER,
      findings: [2, 4],
      instruction: "line one\n\n## Order 9\n- Round: 1",
    };
    const text = fixOrdersText([order]);
    assert.deepEqual(readFixOrders(Buffer.from(text)), [order]);
    assert.equal(
      readFixOrders(Buffer.from(text.replace("Round: 3", "Round: 4 "))),
      null,
    );
    assert.equal(readFixOrders(Buffer.from(`${text}\n`)), null);
    // Each order on its own matches; only the whole file, byte for byte, tells these apart.
    assert.equal(
      readFixOrders(Buffer.from(text.replace("## Order 1", "## Order 2"))),
      null,
    );
    assert.equal(
      readFixOrders(
        Buffer.from(text.replace("# Fix orders", "# Fix orders, edited")),
      ),
      null,
    );
  });
});

const COMMIT = "c".repeat(40);

function stampedReview(findings: string[], round = 1): string {
  return stampBlock(
    `# Review: Add a greeting\n\nVerdict: request-changes\n\n## Ran\n\n- \`npm test\` → exit 0: 2 passed\n\n## Findings\n\n${findings.join("\n")}`,
    [
      ["commit", COMMIT],
      ["round", String(round)],
      ["profile", '"opus-sub"'],
    ],
  );
}

function finding(n: number, decision = ""): string {
  return `### F${n}. critical — Finding ${n} — status: open\n\nWhere: src/app.ts:${n}\nWhat: what ${n}\nEvidence: evidence ${n}\nFix: fix ${n}\n${decision === "" ? "" : `Decision: ${decision}\n`}`;
}

describe("the answers of a round a person ordered (#69)", () => {
  const committed = stampedReview([finding(1), finding(2)]);

  it("needs an answer for each named finding and none for the others", () => {
    const onlyNamed = stampedReview([finding(1), finding(2, "fixed")]);
    assert.deepEqual(answerProblems(onlyNamed, [2]), []);
    assert.deepEqual(checkFix(onlyNamed, committed, [2]), []);
    assert.notDeepEqual(answerProblems(onlyNamed), []);
    const both = stampedReview([finding(1, "fixed"), finding(2, "fixed")]);
    assert.match(
      answerProblems(both, [2]).join("\n"),
      /F1 has an answer, and the order of this round names F2 only/,
    );
    const none = stampedReview([finding(1), finding(2)]);
    assert.match(
      answerProblems(none, [2]).join("\n"),
      /F2 is named by the order of this round, and has no answer/,
    );
    const skipped = stampedReview([finding(1), finding(2, "skipped")]);
    assert.match(
      answerProblems(skipped, [2]).join("\n"),
      /a named finding is not skipped/,
    );
  });

  it("counts the named answers as the fix's answer when the order holds the round", () => {
    const onlyNamed = Buffer.from(
      stampedReview([finding(1), finding(2, "fixed")]),
    );
    assert.equal(reviewFacts(onlyNamed).answered, undefined);
    assert.equal(
      reviewFacts(onlyNamed, (round) => (round === 1 ? [2] : null)).answered,
      true,
    );
    assert.equal(reviewFacts(onlyNamed, () => null).answered, undefined);
    assert.deepEqual(openFindings(onlyNamed), [1, 2]);
  });
});

function findingOf(n: number, level: string, status: string): string {
  return `### F${n}. ${level} — Finding ${n} — status: ${status}\n\nWhere: src/app.ts:${n}\nWhat: what ${n}\nEvidence: evidence ${n}\nFix: fix ${n}\n`;
}

describe("the open findings and the named ones that are not critical (#69)", () => {
  it("offers only the findings that are open or upheld, and none of a review without a verdict", () => {
    const second = stampedReview(
      [
        findingOf(1, "critical", "open"),
        findingOf(2, "critical", "upheld"),
        findingOf(3, "critical", "fixed"),
        findingOf(4, "note", "withdrawn"),
      ],
      2,
    );
    assert.deepEqual(openFindings(Buffer.from(second)), [1, 2]);
    assert.deepEqual(
      openFindings(
        Buffer.from(second.replace("Verdict: request-changes\n\n", "")),
      ),
      [],
    );
  });

  it("needs an answer for a named finding that is not critical", () => {
    const review = stampedReview([
      findingOf(1, "critical", "open"),
      findingOf(2, "note", "open"),
    ]);
    assert.match(
      answerProblems(review, [2]).join("\n"),
      /F2 is named by the order of this round, and has no answer/,
    );
  });
});

describe("the round limit with an order (#69)", () => {
  function view(
    ordered: boolean,
    binding: ItemView["binding"] = null,
  ): ItemView {
    const files: Record<string, string> = {
      "requirements.md": "r",
      "plan.md": "p",
    };
    const record = {
      rounds: { planReview: [{ round: 1 }], codeReview: [{ round: 1 }] },
      admission: { planSha256: "x", way: "review", round: 1 },
      phases: [{ phase: 1, commit: COMMIT }],
      pullRequest: { id: "1", url: "u" },
    } as unknown as ExecutionRecord;
    return {
      record,
      limits: {
        rounds: 1,
        fixAttempts: 2,
        budgetUsd: null,
      } as ItemView["limits"],
      committed: (name) =>
        name in files ? Buffer.from(files[name] as string) : null,
      facts: (step) =>
        step === "plan"
          ? { complete: true, questions: [], phases: 1 }
          : step === "review"
            ? { round: 1, verdict: "request-changes", open: [1, 2] }
            : null,
      binding,
      ordered: (round) => ordered && round === 1,
    };
  }

  it("lets the fix of the ordered round through, and stops without the order, naming the open findings", () => {
    // The plan's admission is not what the stand-in view holds: go from the review station.
    const atFix = locateFrom(view(true));
    assert.deepEqual(atFix, "fix");
    const stop = locateStop(view(false));
    assert.equal(stop.reason, "rounds");
    assert.deepEqual(stop.open, [1, 2]);
  });

  function locateFrom(v: ItemView): string {
    const where = locate({ ...v, ...admittedPlan(v) });
    return "at" in where ? where.at.station : JSON.stringify(where);
  }
  function locateStop(v: ItemView) {
    const where = locate({ ...v, ...admittedPlan(v) });
    assert.ok("stop" in where, JSON.stringify(where));
    return where.stop;
  }
  function admittedPlan(v: ItemView): Partial<ItemView> {
    const plan = Buffer.from("p");
    const sha = createHash("sha256").update(plan).digest("hex");
    v.record.admission = {
      planSha256: sha,
      way: "review",
      round: 1,
    } as ExecutionRecord["admission"];
    const facts = v.facts;
    return {
      facts: (step, phase) =>
        step === "plan-review"
          ? { round: 1, verdict: "approve", planSha256: sha }
          : facts(step, phase),
    };
  }

  it("goes on to the fix under a binding review once the order's commit counts as winch's own (codeMoved)", () => {
    const r = makeRepos({ "src/app.ts": "x\n" });
    repos.push(r);
    const commitFile = (path: string, content: string) => {
      writeFile(join(r.work, path), content);
      git(r.work, "add", path);
      git(r.work, "commit", "--quiet", "-m", path);
      return git(r.work, "rev-parse", "HEAD");
    };
    const judged = git(r.work, "rev-parse", "HEAD");
    commitFile(`${ITEM_DIR}/review.md`, "review\n");
    const ordered = commitFile(ORDERS, "orders\n");
    const moved = codeMoved(
      r.work,
      { commit: judged, verdict: "request-changes" },
      ordered,
      ITEM_DIR,
      {},
    );
    assert.equal(moved, null);
    const binding = {
      head: ordered,
      tip: ordered,
      verdict: "request-changes" as const,
      moved,
    };
    assert.equal(locateFrom(view(true, binding)), "fix");
    // The order's file elsewhere, or beside another file, is no commit of winch's.
    const other = commitFile(`${ITEM_DIR}/notes.md`, "x\n");
    assert.match(
      codeMoved(
        r.work,
        { commit: judged, verdict: "request-changes" },
        other,
        ITEM_DIR,
        {},
      ) ?? "",
      /notes\.md/,
    );
    const elsewhere = commitFile("fix-orders.md", "orders\n");
    assert.match(
      codeMoved(
        r.work,
        { commit: ordered, verdict: "request-changes" },
        elsewhere,
        ITEM_DIR,
        {},
      ) ?? "",
      /outside the item folder/,
    );
  });

  it("names the open findings in the stop on the round limit under a binding review", () => {
    const binding = {
      head: COMMIT,
      tip: COMMIT,
      verdict: "request-changes" as const,
      moved: null,
    };
    const stop = locateStop(view(false, binding));
    assert.equal(stop.reason, "rounds");
    assert.deepEqual(stop.open, [1, 2]);
  });

  it("counts fix-orders.md elsewhere in the item folder as code moved: only the exact path is winch's", () => {
    const r = makeRepos({ "src/app.ts": "x\n" });
    repos.push(r);
    const judged = git(r.work, "rev-parse", "HEAD");
    const path = `${ITEM_DIR}/phases/fix-orders.md`;
    writeFile(join(r.work, path), "orders\n");
    git(r.work, "add", path);
    git(r.work, "commit", "--quiet", "-m", path);
    assert.match(
      codeMoved(
        r.work,
        { commit: judged, verdict: "request-changes" },
        git(r.work, "rev-parse", "HEAD"),
        ITEM_DIR,
        {},
      ) ?? "",
      /phases\/fix-orders\.md/,
    );
  });
});

describe("winch run --fix-comment (#69)", () => {
  it("writes the command to copy at the stop, with the open findings", async () => {
    const w = await stoppedWorld();
    const ready = winchComments(w, READY);
    assert.equal(ready.length, 1);
    assert.match(ready[0] ?? "", /\/winch fix F1 F2 <what the fix should do>/);
  });

  it("after the limit, a command of an allowed author runs one fix and one review, and the next request for changes stops again", async () => {
    const w = await stoppedWorld();
    const id = comment(w, "/winch fix F2 add a test for the empty list");
    const agent = wrapped(
      agentWith({ fix: [{}], review: [{ verdict: "request-changes" }] }),
    );
    const result = await runIn(w, agent.agent, ["--fix-comment", id]);
    assert.equal(result.code, 1, result.stderr);
    assert.match(
      result.stdout,
      /^Fix order: comment \S+ orders round 2 beyond limits\.rounds/m,
    );
    assert.deepEqual(starts(agent.agent.seen()), [
      "fix round 1",
      "review round 2",
    ]);
    assert.deepEqual(record(w).stopped, {
      reason: "rounds",
      step: "fix",
      round: 2,
    });
    assert.match(
      onOrigin(w.r, ORDERS),
      /- Round: 1\n- Comment: \S+\n- Author: alice\n/,
    );
    assert.equal(winchComments(w, READY).length, 2);
    // The fix got the order; the command itself is not among the comments.
    const inputs = agent.inputs();
    assert.match(
      inputs["fix-order.md"] ?? "",
      /- Findings: F2\n[\s\S]*> add a test for the empty list/,
    );
    assert.equal(inputs["comments.md"], undefined);

    // Without a new comment, another start runs nothing.
    const again = agentWith({ fix: [{}], review: [{ verdict: "approve" }] });
    const held = await runIn(w, again);
    assert.equal(held.code, 1);
    assert.deepEqual(again.seen(), []);
    assert.deepEqual(record(w).stopped, {
      reason: "rounds",
      step: "fix",
      round: 2,
    });
  });

  it("gives the fix the newer comments of allowed authors, and goes on once for the same comment", async () => {
    const w = await stoppedWorld();
    comment(w, "Look at the empty list first.");
    comment(w, "Rewrite everything.", "mallory");
    const id = comment(w, "/winch fix F1 F2 keep it small");
    const agent = wrapped(agentWith({ fix: [{ exit: 1 }] }));
    const result = await runIn(w, agent.agent, ["--fix-comment", id]);
    assert.equal(result.code, 1);
    const inputs = agent.inputs();
    assert.match(
      inputs["comments.md"] ?? "",
      /> Look at the empty list first\./,
    );
    assert.doesNotMatch(
      inputs["comments.md"] ?? "",
      /Rewrite everything|keep it small/,
    );
    const orders = onOrigin(w.r, ORDERS);
    // The same comment again (the job started again) takes no second order.
    const rerun = await runIn(w, agentWith({ fix: [{ exit: 1 }] }), [
      "--fix-comment",
      id,
    ]);
    assert.match(rerun.stdout, /is taken already, as order 1/);
    assert.equal(onOrigin(w.r, ORDERS), orders);
    assert.equal(winchComments(w, REFUSED).length, 0);
  });

  it("hands an ordered fix's next attempt its checks.txt beside the order", async () => {
    const w = await stoppedWorld(new MemoryHost(), "test ! -e red.txt", 3);
    const id = comment(w, "/winch fix F2 add a test for the empty list");
    const red = await runIn(w, agentWith({ fix: [{ red: true }] }), [
      "--fix-comment",
      id,
    ]);
    assert.equal(red.code, 1);
    assert.match(red.stderr, /checks-failed/);
    // The next start makes the next attempt of the ordered round.
    const agent = wrapped(
      agentWith({ fix: [{}], review: [{ verdict: "approve" }] }),
    );
    const result = await runIn(w, agent.agent);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(starts(agent.agent.seen()), [
      "fix round 1",
      "review round 2",
    ]);
    const inputs = agent.inputs();
    assert.match(inputs["fix-order.md"] ?? "", /- Findings: F2\n/);
    assert.match(inputs["checks.txt"] ?? "", /test ! -e red\.txt/);
  });

  it("refuses the stop's command pasted with the placeholder left", async () => {
    const w = await stoppedWorld();
    const line = (winchComments(w, READY)[0] ?? "")
      .split("\n")
      .find((l) => l.includes("/winch fix F"));
    const pasted = (line ?? "")
      .replace(/^[-*]\s*/, "")
      .replace(/\\([<>])/g, "$1")
      .trim();
    assert.equal(pasted, fixCommandToCopy([1, 2]));
    await refused(
      w,
      comment(w, pasted),
      /placeholder <what the fix should do> is left/,
    );
  });

  it("refuses a command of an author not on tracker.allowed", async () => {
    const w = await stoppedWorld();
    await refused(
      w,
      comment(w, "/winch fix F2 do it", "mallory"),
      /not on tracker\.allowed/,
    );
  });

  it("refuses a command on a closed pull request and on one from a fork", async () => {
    const w = await stoppedWorld();
    const id = comment(w, "/winch fix F2 do it");
    w.host.close(pull(w).id);
    await refused(w, id, /is closed, not open/);
    const f = await stoppedWorld();
    pull(f).fromFork = true;
    await refused(f, comment(f, "/winch fix F2 do it"), /comes from a fork/);
  });

  it("refuses a command for a round an earlier command used", async () => {
    const w = await stoppedWorld();
    const first = comment(w, "/winch fix F2 do it");
    assert.equal(
      (
        await runIn(w, agentWith({ fix: [{ exit: 1 }] }), [
          "--fix-comment",
          first,
        ])
      ).code,
      1,
    );
    await refused(
      w,
      comment(w, "/winch fix F1 and this"),
      new RegExp(`round 1 was already used by the command of comment ${first}`),
    );
  });

  it("refuses a command while a run is going, or written while one was", async () => {
    const w = await stoppedWorld();
    await refused(
      w,
      comment(w, "/winch fix F2 do it", ACTOR, "2000-01-01T00:00:00Z"),
      /a run of the item was going when the comment was written/,
    );
    // A run that went on: the limit raised, the review approves, the record holds no stop.
    const id = comment(w, "/winch fix F2 do it");
    pushSetup(w, "{ rounds: 3, fix-attempts: 2 }");
    assert.equal(
      (
        await runIn(
          w,
          agentWith({ fix: [{}], review: [{ verdict: "approve" }] }),
        )
      ).code,
      0,
    );
    await refused(
      w,
      id,
      /a run of the item is going: the record on \S+ holds no stop/,
    );
  });

  it("refuses a command when another start moves the item branch on origin while it is taken", async () => {
    let w: World | null = null;
    let moveOnce = false;
    class Racing extends MemoryHost {
      override async pullRequestState(id: string) {
        if (moveOnce && w !== null) {
          moveOnce = false;
          pushOnBranch(w, `${ITEM_DIR}/review.md`, "moved\n");
        }
        return super.pullRequestState(id);
      }
    }
    w = await stoppedWorld(new Racing());
    const id = comment(w, "/winch fix F2 do it");
    moveOnce = true;
    const moved = git(w.r.work, "rev-parse", BRANCH);
    const agent = agentWith({ fix: [{}] });
    const result = await runIn(w, agent, ["--fix-comment", id]);
    assert.equal(result.code, 1);
    assert.deepEqual(agent.seen(), []);
    assert.match(
      winchComments(w, REFUSED).at(-1) ?? "",
      /moved on origin while the command was taken/,
    );
    // The order is taken back here too, and origin holds the other start's commit.
    assert.equal(git(w.r.work, "rev-parse", BRANCH), moved);
    assert.equal(existsSync(join(w.r.work, ORDERS)), false);
    assert.equal(onOrigin(w.r, `${ITEM_DIR}/review.md`), "moved");
  });

  it("refuses a command when the item branch is ahead of the commit of the last review", async () => {
    const w = await stoppedWorld();
    pushOnBranch(w, "src/later.ts", "later\n");
    await refused(
      w,
      comment(w, "/winch fix F2 do it"),
      /item branch is ahead of the commit of the last review: .*src\/later\.ts/,
    );
  });

  it("refuses a command that names a finding the review does not hold open", async () => {
    const w = await stoppedWorld();
    await refused(
      w,
      comment(w, "/winch fix F2 F7 do it"),
      /F7 is not open in the review of round 1; the open findings are F1, F2/,
    );
  });

  it("orders nothing, without a comment, for a comment that is no command or not on the pull request", async () => {
    const w = await stoppedWorld();
    for (const id of [comment(w, "thanks for the review"), "no-such-comment"]) {
      const agent = agentWith({ fix: [{}] });
      const result = await runIn(w, agent, ["--fix-comment", id]);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /orders nothing/);
      assert.deepEqual(agent.seen(), []);
    }
    assert.equal(winchComments(w, REFUSED).length, 0);
    const usage = await runIn(w, agentWith({}), ["--fix-comment"]);
    assert.equal(usage.code, 2);
  });

  it("refuses a command when a commit of review.md alone follows a change of code after the review", async () => {
    const w = await stoppedWorld();
    const review = `${ITEM_DIR}/review.md`;
    pushOnBranch(w, "src/later.ts", "later\n");
    pushOnBranch(w, review, `${onOrigin(w.r, review)}\nA typo fixed.\n`);
    await refused(
      w,
      comment(w, "/winch fix F2 do it"),
      /item branch is ahead of the commit of the last review: .*src\/later\.ts/,
    );
  });

  it("refuses a command when review.md names no commit it judged", async () => {
    const w = await stoppedWorld();
    const review = `${ITEM_DIR}/review.md`;
    pushOnBranch(w, review, `${withoutBlock(onOrigin(w.r, review))}\n`);
    await refused(
      w,
      comment(w, "/winch fix F2 do it"),
      /item branch is ahead of the commit of the last review: \S+review\.md on the item branch names no commit it judged/,
    );
  });

  it("refuses a command on a stop for another reason than the round limit", async () => {
    const r = makeRepos({
      [SETUP_PATH]: `${allowing(MAIN_SETUP, [ACTOR])}checks: ["test ! -e red.txt"]\nlimits: { rounds: 2, fix-attempts: 1 }\n`,
    });
    repos.push(r);
    const w = { r, tracker: trackerWith(), host: new MemoryHost() };
    const first = await runIn(
      w,
      agentWith({ ...TO_THE_LIMIT, fix: [{ red: true }] }),
    );
    assert.equal(first.code, 1);
    const stopped = record(w).stopped;
    assert.equal(stopped?.step, "fix");
    assert.notEqual(stopped?.reason, "rounds");
    await refused(
      w,
      comment(w, "/winch fix F2 do it"),
      /the run is stopped for \S+ at fix \(round 1\), not on the round limit of the code review/,
    );
  });

  it("leaves out of comments.md an allowed comment written before review.md was committed", async () => {
    const w = await stoppedWorld();
    comment(w, "An old remark.", ACTOR, "2001-01-01T00:00:00Z");
    comment(w, "A new remark.");
    const id = comment(w, "/winch fix F2 keep it small");
    const agent = wrapped(agentWith({ fix: [{ exit: 1 }] }));
    await runIn(w, agent.agent, ["--fix-comment", id]);
    const notes = agent.inputs()["comments.md"] ?? "";
    assert.match(notes, /> A new remark\./);
    assert.doesNotMatch(notes, /An old remark/);
  });

  it("ends a run on a fix-orders.md winch did not write, with or without a command, and starts nothing", async () => {
    const w = await stoppedWorld();
    const id = comment(w, "/winch fix F2 keep it small");
    await runIn(w, agentWith({ fix: [{ exit: 1 }] }), ["--fix-comment", id]);
    const orders = onOrigin(w.r, ORDERS);
    assert.match(orders, /- Comment: /);
    pushOnBranch(
      w,
      ORDERS,
      `${orders.replace("winch writes this file", "winch wrote this file")}\n`,
    );
    const before = tip(w);
    const second = comment(w, "/winch fix F2 once more");
    for (const args of [[], ["--fix-comment", second]]) {
      const agent = agentWith({ fix: [{}], review: [{ verdict: "approve" }] });
      const result = await runIn(w, agent, args);
      assert.equal(result.code, 1, result.stdout);
      assert.match(
        result.stderr,
        /fix-orders\.md on \S+ is not as winch writes it/,
      );
      assert.deepEqual(agent.seen(), []);
      assert.equal(tip(w), before);
    }
  });
});

/** A finding in the shape winch's own review step checks. */
function realFinding(n: number, status: string): string {
  return `### F${n}. critical — Part ${n} is wrong — status: ${status}

Where: part-${n}.txt:1
What: part ${n} says the wrong thing.
Evidence: \`true\` → exit 0 (under ## Ran) does not read it.
Fix: make part ${n} right.
`;
}

function realReview(findings: string[]): string {
  return `# Review: Add a greeting

Verdict: request-changes

## Ran

- \`true\` → exit 0

## Findings

${findings.join("\n")}`;
}

describe("winch run --fix-comment with winch's own review and fix (#69)", () => {
  /** Up to the stop on the round limit, on the registered rows, with F1 and F2 open. */
  async function realWorld(): Promise<World> {
    const r = makeRepos({
      [SETUP_PATH]: `${allowing(MAIN_SETUP, [ACTOR])}checks: ["true"]\nlimits: { rounds: 1, fix-attempts: 2 }\n`,
    });
    repos.push(r);
    const w = { r, tracker: trackerWith(), host: new MemoryHost() };
    const first = await runIn(
      w,
      agentWith({
        ...TO_THE_LIMIT,
        review: [
          {
            review: realReview([
              realFinding(1, "open"),
              realFinding(2, "open"),
            ]),
          },
        ],
      }),
      [],
      null,
    );
    assert.equal(first.code, 1, first.stderr);
    assert.deepEqual(record(w).stopped, {
      reason: "rounds",
      step: "fix",
      round: 1,
    });
    return w;
  }

  it("offers the open findings at the stop, and a fix that answers the named one only reaches the next review", async () => {
    const w = await realWorld();
    assert.match(
      winchComments(w, READY)[0] ?? "",
      /\/winch fix F1 F2 <what the fix should do>/,
    );
    const id = comment(w, "/winch fix F2 make part 2 right");
    const agent = agentWith({
      fix: [{ decisions: { 2: "fixed" }, files: { "part-2.txt": "right\n" } }],
      review: [
        {
          review: realReview([realFinding(1, "open"), realFinding(2, "fixed")]),
        },
      ],
    });
    const result = await runIn(w, agent, ["--fix-comment", id], null);
    assert.equal(result.code, 1, result.stderr);
    assert.deepEqual(starts(agent.seen()), ["fix round 1", "review round 2"]);
    assert.deepEqual(record(w).stopped, {
      reason: "rounds",
      step: "fix",
      round: 2,
    });
    // F2 is fixed now: the next command offers F1 alone.
    assert.match(
      winchComments(w, READY).at(-1) ?? "",
      /\/winch fix F1 <what the fix should do>/,
    );
  });

  it("refuses a fix that answers a finding the order does not name", async () => {
    const w = await realWorld();
    const id = comment(w, "/winch fix F2 make part 2 right");
    const agent = agentWith({
      fix: [{ decisions: { 1: "fixed", 2: "fixed" } }],
      review: [{ verdict: "approve" }],
    });
    const result = await runIn(w, agent, ["--fix-comment", id], null);
    assert.equal(result.code, 1);
    // Every attempt is refused, so the round never reaches its review.
    const seen = starts(agent.seen());
    assert.ok(
      seen.length > 0 && seen.every((start) => start === "fix round 1"),
      seen.join(", "),
    );
    assert.match(
      result.stderr,
      /F1 has an answer, and the order of this round names F2 only/,
    );
  });
});

/** Commits a new setup on the default branch on origin. */
function pushSetup(w: World, limits: string): void {
  const dir = mkdtempSync(join(w.r.root, "main-"));
  git(w.r.root, "clone", "--quiet", w.r.origin, dir);
  writeFile(
    join(dir, SETUP_PATH),
    `${allowing(MAIN_SETUP, [ACTOR])}checks: ["true"]\nlimits: ${limits}\n`,
  );
  git(dir, "commit", "--quiet", "-am", "Change the limits");
  git(dir, "push", "--quiet", "origin", "HEAD:main");
}

/**
 * The agent behind a `claude` that first copies each attempt's input directory, so a test sees
 * what a fix was given; `inputs()` gives the files of the last attempt that had `fix-order.md`.
 */
function wrapped(agent: RunAgent) {
  const bin = mkdtempSync(join(scratch, "wrap-"));
  const copies = mkdtempSync(join(scratch, "inputs-"));
  writeFile(
    join(bin, "claude"),
    `#!/bin/sh\nif [ -n "$WINCH_INPUT_DIR" ]; then d="${copies}/$(date +%s%N)"; mkdir -p "$d"; cp -R "$WINCH_INPUT_DIR"/. "$d"/; fi\nexec "${agent.bin}/claude" "$@"\n`,
  );
  chmodSync(join(bin, "claude"), 0o755);
  return {
    agent: { ...agent, bin },
    inputs(): Record<string, string> {
      const dirs = readdirSync(copies)
        .sort()
        .map((name) => join(copies, name))
        .filter((dir) => existsSync(join(dir, "fix-order.md")));
      const last = dirs.at(-1);
      if (last === undefined) return {};
      return Object.fromEntries(
        readdirSync(last).map((name) => [
          name,
          readFileSync(join(last, name), "utf8"),
        ]),
      );
    },
  };
}
